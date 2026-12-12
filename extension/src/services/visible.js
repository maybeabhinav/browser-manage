// @ts-check
// Fake visible mode: a background tab that renders and believes it is seen, without taking focus. Pages pause what the
// user can't see: chats stop loading, lazy lists never grow (IntersectionObserver and requestAnimationFrame need
// frames, which a hidden tab doesn't produce), polling stops on visibilitychange, and apps ignore synthetic clicks.
// While the mode is on: the page is told it is visible and focused, the browser streams frames for it (a tiny
// screencast), it isn't put to sleep or discarded, and clicks go in as real input. The browser itself still treats
// the tab as hidden, so background timer throttling stays, and the user's focused tab never changes.
// The mode lives in worker memory: a worker restart forgets it (no expiry, ms=0 says "not on"). Chrome may keep the
// session meanwhile; the next worker start detaches it and undoes the live page's spoof (platform/cdp.js reconcile),
// but the tab stays exempt from discarding (autoDiscardable is not restored).
import { LIMITS } from '../gen/contract.js';
import { serialByKey, sleep } from '../core/async.js';
import { fail, messageOf, noDebugger } from '../core/errors.js';
import { clampTo } from '../core/numbers.js';
import {
  HAS_DEBUGGER, SCREENCAST_TINY, ackFrame, evalValue, getDialog, onDebuggerEvent, onDetach, onLeftoverCleanup, pageCall,
  pin, unpin, withDebugger,
} from '../platform/cdp.js';
import { runInFrames } from '../platform/scripting.js';
import { requireTab, setAutoDiscardable } from '../platform/tabs.js';

/** @typedef {import('../platform/cdp.js').Cmd} Cmd */
/**
 * @typedef {{ timer: ReturnType<typeof setTimeout> | undefined, scriptId: string | null, autoDiscardable: boolean,
 *   frames: number }} Mode
 */

// A tab still loading its first page refuses a screencast ("Unable to capture screenshot"): retried this often
const SCREENCAST_TRIES = 8;
const SCREENCAST_RETRY_MS = 750;

/** @type {Map<number, Mode>} */
const on = new Map();
// On, extend and off run one at a time per tab: each awaits a pin or the page between checking `on` and changing it
const serial = serialByKey();

// Runs in every new document before the page's own scripts (and once in the live page's main frame; iframes that were
// already loaded aren't covered): visibilityState/hidden say visible, and the browser's own visibilitychange events are
// swallowed so the app never hears "hidden" (pagehide/blur still go through). Own properties on `document` shadow the
// prototype's getters, so turning the mode off just deletes them, in the main frame and in every iframe the script ran
// in while the mode was on
function spoof() {
  const w = /** @type {any} */ (window);
  if (w.__bmVisible) return 'already';
  const props = { visibilityState: 'visible', hidden: false, webkitVisibilityState: 'visible', webkitHidden: false };
  for (const [k, v] of Object.entries(props)) Object.defineProperty(document, k, { configurable: true, get: () => v });
  let allow = false;
  const swallow = (/** @type {Event} */ e) => { if (!allow) e.stopImmediatePropagation(); };
  window.addEventListener('visibilitychange', swallow, true);
  const wake = () => {
    if (!w.__bmVisible) return;
    allow = true;
    try {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    } finally {
      allow = false;
    }
  };
  w.__bmVisible = { off: () => {
    for (const k of Object.keys(props)) delete /** @type {any} */ (document)[k];
    window.removeEventListener('visibilitychange', swallow, true);
    delete w.__bmVisible;
    document.dispatchEvent(new Event('visibilitychange'));
  } };
  // Apps that paused when the tab went hidden resume on this
  if (document.readyState !== 'loading') wake();
  else document.addEventListener('DOMContentLoaded', wake, { once: true });
  return 'on';
}
function unspoof() {
  const w = /** @type {any} */ (window);
  return w.__bmVisible ? (w.__bmVisible.off(), 'off') : 'none';
}
const SPOOF = pageCall(spoof);
const UNSPOOF = pageCall(unspoof);
// A session left from before a worker restart: its page may still be spoofed
onLeftoverCleanup(UNSPOOF);

/** @param {number} tabId */
export const isVisibleMode = tabId => on.has(tabId);
/**
 * Screencast frames seen so far while the mode is on (0 when it's off).
 * @param {number} tabId
 */
export const visibleFrames = tabId => on.get(tabId)?.frames ?? 0;

// Count and acknowledge the mode's screencast frames
onDebuggerEvent(({ tabId }, method, params) => {
  const v = tabId == null ? undefined : on.get(tabId);
  if (!v || method !== 'Page.screencastFrame') return;
  v.frames++;
  ackFrame(/** @type {number} */ (tabId), params);
});

// Session gone (tab closed, the user hit Cancel on the infobar): the mode went with it
onDetach(({ tabId }) => {
  const v = tabId == null ? undefined : on.get(tabId);
  if (!v) return;
  clearTimeout(v.timer);
  on.delete(/** @type {number} */ (tabId));
  setAutoDiscardable(/** @type {number} */ (tabId), v.autoDiscardable).catch(() => {}); // swallow: a closed tab
});

/**
 * action=visible: ms > 0 turns the mode on (or extends it) for that long, ms=0 turns it off. Focus emulation, the
 * spoof script and the screencast all need the debugger.
 * @param {number} tabId
 * @param {{ ms?: unknown }} [p]
 * @returns {Promise<Record<string, unknown>>}
 */
export function setVisible(tabId, p = {}) {
  if (!HAS_DEBUGGER) return Promise.resolve(noDebugger('visible mode'));
  return serial(tabId, () => (Number(p.ms) === 0 ? stop(tabId, 'stopped') : start(tabId, p)));
}

/**
 * The expiry timer's way in, through the same queue.
 * @param {number} tabId
 * @param {string} why
 */
const stopVisible = (tabId, why) => serial(tabId, () => stop(tabId, why));

/**
 * @param {number} tabId
 * @param {{ ms?: unknown }} p
 * @returns {Promise<Record<string, unknown>>}
 */
async function start(tabId, p) {
  const ms = clampTo(Number(p.ms) || LIMITS.VISIBLE_MS.value, LIMITS.VISIBLE_MS);
  const cur = on.get(tabId);
  if (cur) {
    clearTimeout(cur.timer);
    cur.timer = setTimeout(() => stopVisible(tabId, 'expired'), ms);
    return { ok: true, visible: true, extended: true, ms, frames: cur.frames };
  }
  const tab = await requireTab(tabId);
  /** @type {Mode} */
  const v = { timer: undefined, scriptId: null, autoDiscardable: tab.autoDiscardable !== false, frames: 0 };
  /** @type {string[]} */
  const warnings = [];
  let pinned = false;
  try {
    // Pinned: focus emulation, the injected script and the screencast all live in this one session. The mode is
    // recorded only once the pin holds
    await pin(tabId, 'visible');
    pinned = true;
    on.set(tabId, v);
    const live = await withDebugger(tabId, cmd => enterMode(cmd, v, warnings));
    await keepLoaded(tabId, v, warnings);
    v.timer = setTimeout(() => stopVisible(tabId, 'expired'), ms);
    return { ok: true, visible: true, ms, page: live, ...(warnings.length ? { warning: warnings.join('; ') } : {}) };
  } catch (e) {
    on.delete(tabId);
    // Another pin (capture, viewport) can keep the session alive, and with it the spoof and the screencast
    if (pinned) {
      await teardown(tabId, v);
      unpin(tabId, 'visible');
    }
    return fail(`visible mode failed: ${messageOf(e)}`);
  }
}

/**
 * The tab exempt from discarding while the mode is on; throws when the session ended meanwhile (the detach handler
 * already forgot the mode then).
 * @param {number} tabId
 * @param {Mode} v
 * @param {string[]} warnings
 */
async function keepLoaded(tabId, v, warnings) {
  // swallow: reported as a warning
  await setAutoDiscardable(tabId, false).catch(e => warnings.push(`the tab can still be discarded (${messageOf(e)})`));
  if (on.get(tabId) === v) return;
  await setAutoDiscardable(tabId, v.autoDiscardable).catch(() => {}); // swallow: the tab may be gone too
  throw new Error('the debugger session ended while it was starting (tab closed, or the debugging infobar was '
    + 'cancelled)');
}

/**
 * The mode set up in its pinned session: the spoof for new documents (v.scriptId), focus emulation, the page woken,
 * the screencast, then the spoof in the live page. Resolves what the live page answered ('on', 'already', 'failed');
 * what isn't fatal goes to warnings.
 * @param {Cmd} cmd
 * @param {Mode} v
 * @param {string[]} warnings
 */
async function enterMode(cmd, v, warnings) {
  await cmd('Page.enable');
  v.scriptId = (await cmd('Page.addScriptToEvaluateOnNewDocument', { source: SPOOF })).identifier;
  // Not fatal, but the caller hears about it: the page then may not believe it is focused, or stays frozen
  // swallow (both): reported as warnings
  await cmd('Emulation.setFocusEmulationEnabled', { enabled: true })
    .catch(e => warnings.push(`focus emulation failed (${messageOf(e)})`));
  await cmd('Page.setWebLifecycleState', { state: 'active' })
    .catch(e => warnings.push(`waking the page failed (${messageOf(e)})`));
  await startScreencast(cmd);
  // swallow: the live page is not fatal (new documents get the script anyway), but the caller hears about it
  return evalValue(cmd, SPOOF).catch(e => {
    warnings.push(`the live page was not told it is visible (${messageOf(e)})`);
    return 'failed';
  });
}

/** @param {Cmd} cmd */
async function startScreencast(cmd) {
  for (let i = 0; ; i++) {
    try {
      await cmd('Page.startScreencast', SCREENCAST_TINY);
      return;
    } catch (e) {
      if (i >= SCREENCAST_TRIES || !/capture screenshot/i.test(/** @type {any} */ (e)?.message || '')) throw e;
      await sleep(SCREENCAST_RETRY_MS);
    }
  }
}

/**
 * Undo the mode in its session and in the live page; false when the page may still be spoofed. allowDialog: a dialog
 * open at stop doesn't block the session commands, only the page itself, which is left alone then.
 * @param {number} tabId
 * @param {Mode} v
 */
async function teardown(tabId, v) {
  let clean;
  try {
    clean = await withDebugger(tabId, async cmd => {
      // The screencast ends with the session anyway; only the spoof can outlive a failure here
      await cmd('Page.stopScreencast').catch(() => {}); // swallow: see above
      const removed = !v.scriptId
        || await cmd('Page.removeScriptToEvaluateOnNewDocument', { identifier: v.scriptId })
          .then(() => true, () => false);
      // swallow: a page that didn't answer counts as still spoofed (not clean)
      const page = getDialog(tabId) ? null : await evalValue(cmd, UNSPOOF).catch(() => null);
      return removed && (page === 'off' || page === 'none');
    }, { allowDialog: true });
  } catch {
    // swallow: the answer is "not clean", and stop says so
    return false;
  }
  // Iframes the script spoofed (the evaluate above reaches only the main frame). Best effort: frames that refuse
  // scripts can't be reached, and a failure here doesn't count against the main frame's answer
  if (!getDialog(tabId)) await runInFrames(tabId, unspoof).catch(() => {}); // swallow: see above
  return clean;
}

/**
 * Turn the mode off; reports what the unspoof really did (a warning when the page may still think it is visible).
 * @param {number} tabId
 * @param {string} why 'stopped' or 'expired'
 * @returns {Promise<Record<string, unknown>>}
 */
async function stop(tabId, why) {
  const v = on.get(tabId);
  if (!v) return { ok: true, visible: false, note: 'visible mode was not on' };
  clearTimeout(v.timer);
  on.delete(tabId);
  const clean = await teardown(tabId, v);
  // Read now: the unpin below can detach, and that forgets the dialog
  const reason = getDialog(tabId) ? 'a dialog blocks the page, so it could not be told' : 'undoing the spoof failed';
  // Fails quietly for a closed tab; logged since an open one stays exempt from discarding
  await setAutoDiscardable(tabId, v.autoDiscardable)
    .catch(e => console.warn('visible mode: autoDiscardable not restored', messageOf(e))); // swallow: logged
  unpin(tabId, 'visible');
  const warning = clean ? {} : { warning: `the page may still think it is visible (${reason}); reload it to be sure` };
  return { ok: true, visible: false, [why]: true, frames: v.frames, ...warning };
}
