// @ts-check
// The only module that touches chrome.debugger: shared, refcounted debugger sessions (one attachment per tab, idle
// detach, owned pins), the dialogs they report, and the page-expression helpers. A browser without the debugger API
// (Firefox-based) only needs this file to know: subscriptions are no-ops there and every entry fails with
// DebuggerUnavailableError('missing'), which callers treat like a foreign-frame refusal (a debugger-free fallback, or a
// refusal with unsupported: true).
import { CDP_MS, IDLE_DETACH_MS } from '../gen/contract.js';
import { withTimeout } from '../core/async.js';
import { DebuggerUnavailableError, PageScriptError, isTimeout, messageOf } from '../core/errors.js';
import { countForeignFrames, dropForeignFrames } from '../gen/page.js';
import { runInFrames } from './scripting.js';

/** @typedef {(method: string, params?: object, ms?: number, label?: string) => Promise<any>} Cmd */
/** @typedef {{ type: string, message?: string, url?: string }} Dialog */
/** @typedef {(ids: string[]) => void} OnDrop told of the frames dropped: the id of the extension each was from */
/**
 * @typedef {{ tabId: number, refs: number, pinners: Set<string>, attached: boolean,
 *   attaching: Promise<void> | null, idleTimer: ReturnType<typeof setTimeout> | undefined,
 *   dropAfter: boolean, droppers: Set<OnDrop>,
 *   attachBy: number }} Session (droppers: the callers of the attach under way that may drop
 *   other extensions' frames, C11; attachBy: when that attach, a drop and second try included, must have ended)
 */

// --- The debugger API, or its absence ---
const api = globalThis.chrome?.debugger;
export const HAS_DEBUGGER = !!api;
const MISSING = 'the debugger isn\'t available in this browser (no chrome.debugger API)';
const missing = () => new DebuggerUnavailableError('missing', MISSING);
// debugger.attach refuses any tab holding another extension's frame (e.g. an injected overlay iframe), which kills
// every CDP tool on that tab
const FOREIGN_FRAME_RE = /URL of different extension/;
// This extension's own origin (chrome-extension://<id>/): its frames are never dropped
const OWN_ORIGIN = new URL('/', import.meta.url).href;
const DEBUGGER_VERSION = '1.3';
// A startup cleanup command on a leftover attachment: short, a tab blocked by a dialog must not hold up the first call
const LEFTOVER_CMD_MS = 2000;
// How much of a dialog's message the "showing a dialog" error quotes
const DIALOG_ERROR_QUOTE = 120;


/**
 * Debugger events for every tab: fn gets ({ tabId }, method, params). Returns the unsubscribe.
 * @param {(source: { tabId?: number }, method: string, params?: any) => void} fn
 */
export function onDebuggerEvent(fn) {
  api?.onEvent.addListener(fn);
  return () => api?.onEvent.removeListener(fn);
}

/**
 * Detaches (tab closed, navigated to a non-debuggable page, the user hit Cancel on the infobar): fn gets ({ tabId }).
 * Returns the unsubscribe.
 * @param {(source: { tabId?: number }) => void} fn
 */
export function onDetach(fn) {
  api?.onDetach.addListener(fn);
  return () => api?.onDetach.removeListener(fn);
}

/**
 * A command on the tab's attachment outside withDebugger: no timeout, no session bookkeeping (event handlers, probes
 * that race their own timeout).
 * @param {number} tabId
 * @param {string} method
 * @param {object} [params]
 * @returns {Promise<any>}
 */
export const sendDebuggerCommand = (tabId, method, params) =>
  (api ? api.sendCommand({ tabId }, method, params) : Promise.reject(missing()));

// One debugger attachment per tab, shared by every caller. Sessions stay attached between calls (no infobar flicker,
// no re-attach cost) and detach after IDLE_DETACH_MS without use, unless pinned (a console/network capture, viewport
// emulation, visible mode). Refcounting keeps one call from detaching under another. All of this is worker memory:
// after a worker restart a pinned tab's mode is forgotten here while Chrome may keep the attachment; reconcile below
// detaches those at worker start.
/** @type {Map<number, Session>} */
const sessions = new Map();
// JS dialogs (alert/confirm/prompt/beforeunload) open in a tab we're attached to. A dialog blocks the page, so every
// command would just time out; with the Page domain on from attach, its opening is reported and known
/** @type {Map<number, Dialog>} */
const dialogs = new Map();

/** @param {number} tabId */
export const getDialog = tabId => dialogs.get(tabId) || null;
/**
 * Forget a tab's dialog that Chrome says is no longer showing (its close event was missed, e.g. a navigation tore it
 * down).
 * @param {number} tabId
 */
export const clearDialog = tabId => { dialogs.delete(tabId); };

/** @param {Dialog} d */
const dialogError = d => `the page is showing a ${d.type} dialog ("${(d.message || '').slice(0, DIALOG_ERROR_QUOTE)}"`
  + '), which blocks it; close it with browser_action action=dialog accept=true|false';

onDebuggerEvent(({ tabId }, method, params) => {
  if (tabId == null) return;
  if (method === 'Page.javascriptDialogOpening') {
    dialogs.set(tabId, { type: params.type, message: params.message, url: params.url });
  } else if (method === 'Page.javascriptDialogClosed') dialogs.delete(tabId);
});

// Page-level leftovers of a mode that a detach doesn't undo (visible mode's spoof in the live page): expressions
// modules register at import, run on each leftover attachment before reconcile detaches it
/** @type {string[]} */
const leftoverCleanups = [];
/** @param {string} expression */
export const onLeftoverCleanup = expression => { leftoverCleanups.push(expression); };

// Worker start: detach every attached tab, since no session can exist yet (acquire waits for this). Chrome may have
// kept attachments of ours across a worker restart, with their infobar, emulation and screencast, which nothing here
// owns any more. Detach only ever ends this extension's own attachment (one held by DevTools or another extension is
// refused, as is a tab we're not attached to), so trying every attached target is safe whoever else is attached
async function reconcile() {
  if (!api?.getTargets) return;
  const targets = await withTimeout(api.getTargets(), CDP_MS, 'debugger targets');
  const ours = targets.filter(t => t.attached && t.tabId != null);
  await Promise.all(ours.map(t => cleanLeftover(/** @type {number} */ (t.tabId))));
}

/** @param {number} tabId */
async function cleanLeftover(tabId) {
  const d = /** @type {typeof chrome.debugger} */ (api);
  for (const expression of leftoverCleanups) {
    await withTimeout(d.sendCommand({ tabId }, 'Runtime.evaluate', { expression }), LEFTOVER_CMD_MS, 'leftover cleanup')
      .catch(() => {}); // swallow: best effort, the detach below ends the attachment either way
  }
  await d.detach({ tabId }).catch(() => {}); // swallow: not ours (refused) or already gone
}
// swallow: logged; the first acquire must not fail on a cleanup that couldn't run
const reconciled = reconcile().catch(e => console.warn('debugger reconcile failed:', messageOf(e)));

/**
 * The tab's session, made when it has none.
 * @param {number} tabId
 * @returns {Session}
 */
function sessionFor(tabId) {
  let s = sessions.get(tabId);
  if (!s) {
    s = {
      tabId, refs: 0, pinners: new Set(), attached: false, attaching: null, idleTimer: undefined, dropAfter: false,
      droppers: new Set(), attachBy: 0,
    };
    sessions.set(tabId, s);
  }
  return s;
}

/**
 * @param {number} tabId
 * @param {OnDrop} [onDrop] given: a refusal over another extension's frame may drop such frames, and tells it (C11)
 */
async function acquire(tabId, onDrop) {
  if (!api) throw missing();
  await reconciled;
  const s = sessionFor(tabId);
  clearTimeout(s.idleTimer);
  s.refs++; // counted before awaiting so a concurrent release can't detach mid-attach
  try {
    if (!s.attached) {
      // A caller joining an attach under way can still allow the drop: the refusal reads it when it comes
      if (onDrop) s.droppers.add(onDrop);
      s.attaching ||= attach(s);
      await s.attaching;
    }
    return s;
  } catch (e) {
    s.refs--;
    if (!s.refs && !s.pinners.size && sessions.get(tabId) === s) sessions.delete(tabId);
    throw e;
  }
}

/**
 * @param {Session} s
 * @returns {Promise<void>}
 */
function attach(s) {
  const { tabId } = s;
  const d = /** @type {typeof chrome.debugger} */ (api);
  s.attachBy = Date.now() + CDP_MS;
  const raw = d.attach({ tabId }, DEBUGGER_VERSION);
  // Bounded: an attach that never settles (tab mid-navigation, busy renderer) would hang the whole command
  const attaching = withTimeout(raw, CDP_MS, 'debugger attach')
    .catch(e => attachFailed(tabId, raw, e, s))
    .then(() => {
      s.attached = true;
      // Not awaited: Page.enable waits behind a dialog that's already open, and attach must not
      d.sendCommand({ tabId }, 'Page.enable').catch(() => {}); // swallow: dialogs just go unreported then
    })
    // Only this attach's own slot: a refusal that kept the frames may have freed it for a newer attach already
    .finally(() => { if (s.attaching === attaching) endAttach(s); });
  return attaching;
}

/** @param {Session} s */
const endAttach = s => { s.attaching = null; s.droppers = new Set(); };

/**
 * An attach that failed: resolves when the attachment is ours after all, else rejects (a foreign frame as
 * DebuggerUnavailableError).
 * @param {number} tabId
 * @param {Promise<unknown>} raw the attach itself, which may still land
 * @param {unknown} e
 * @param {Session | null} s the session whose attach this is, when a refusal over another extension's frame may drop
 *   such frames (its droppers say); null for the attach after a drop
 * @param {number} [ms] how long the check of an "already attached" may take
 * @returns {Promise<void>}
 */
async function attachFailed(tabId, raw, e, s, ms = CDP_MS) {
  if (isTimeout(e)) {
    // The attach can still land later, with no session here to own it (infobar stuck, no idle detach): detach it then,
    // unless a newer session for the tab exists by then (it adopts the attachment)
    raw.then(() => { if (!sessions.has(tabId)) detachQuietly(tabId); }, () => {}); // swallow: an attach that failed
    throw e;
  }
  if (FOREIGN_FRAME_RE.test(messageOf(e))) {
    if (s?.droppers.size) return attachDroppingForeignFrames(s, e);
    // The frames stay: free the slot now, so a caller that may drop and comes from here on attaches on its own
    if (s) endAttach(s);
    throw new DebuggerUnavailableError('foreign-frame', messageOf(e));
  }
  if (!/already attached/i.test(messageOf(e))) throw e;
  // Survives a service worker restart where Chrome kept our attachment but this map was lost. Chrome words that
  // "Another debugger is already attached"; a command only goes through an attachment that is ours, so the attachment
  // is adopted only when one does (one refused, e.g. "not attached", means someone else holds the tab)
  const d = /** @type {typeof chrome.debugger} */ (api);
  const probe = withTimeout(d.sendCommand({ tabId }, 'Page.getNavigationHistory'), ms, 'debugger attach check');
  if (!(await probe.then(() => true, () => false))) throw e;
}

/**
 * Another extension's frame (a password manager's inline menu) makes Chrome refuse the attach: count such frames
 * (read-only), and only when there are some, drop them and attach once more, all within the first attach's CDP_MS (the
 * server's IPC waits count one per attach: BU1). Nothing found, a count or drop that fails, or a second attach that
 * fails rejects with DebuggerUnavailableError, so callers take their debugger-free path. The droppers are told as soon
 * as frames went, whatever the second attach then does.
 * @param {Session} s the session whose attach was refused
 * @param {unknown} e the refusal
 * @returns {Promise<void>}
 */
async function attachDroppingForeignFrames(s, e) {
  const { tabId, droppers, attachBy: deadline } = s;
  const left = () => Math.max(1, deadline - Date.now());
  const refused = () => new DebuggerUnavailableError('foreign-frame', messageOf(e));
  // Nothing more is started once the time is up: no drop, no second attach
  const inTime = () => { if (Date.now() >= deadline) throw refused(); };
  /** @param {Function} fn */
  const inFrames = fn => runInFrames(tabId, fn, [OWN_ORIGIN], { world: 'ISOLATED', ms: left(), now: true });
  try {
    const found = await inFrames(countForeignFrames);
    if (!found.some(n => n > 0)) throw refused();
    inTime();
    const ids = (await inFrames(dropForeignFrames)).flatMap(r => r ?? []);
    if (ids.length) droppers.forEach(told => told(ids));
    inTime();
  } catch (err) {
    // A tab that takes no scripts, or a count or drop that failed or ran out of time: the refusal stands
    throw err instanceof DebuggerUnavailableError ? err : refused();
  }
  const raw = /** @type {typeof chrome.debugger} */ (api).attach({ tabId }, DEBUGGER_VERSION);
  return withTimeout(raw, left(), 'debugger attach').catch(e2 => attachFailed(tabId, raw, e2, null, left()))
    .catch(() => { throw refused(); }); // however it failed: the callers' debugger-free path still works
}

/** @param {number} tabId */
const detachQuietly = tabId => {
  /** @type {typeof chrome.debugger} */ (api).detach({ tabId }).catch(() => {}); // swallow: already detached
};

/**
 * @param {Session} s
 * @param {{ keep?: boolean }} [opts]
 */
function release(s, { keep = true } = {}) {
  s.refs = Math.max(0, s.refs - 1);
  if (s.refs || s.pinners.size) return;
  if (!keep || s.dropAfter) {
    detachNow(s);
    return;
  }
  clearTimeout(s.idleTimer);
  s.idleTimer = setTimeout(() => { if (!s.refs && !s.pinners.size) detachNow(s); }, IDLE_DETACH_MS);
}

/** @param {Session} s */
function detachNow(s) {
  clearTimeout(s.idleTimer);
  if (sessions.get(s.tabId) !== s) return; // already gone (onDetach or replaced)
  sessions.delete(s.tabId);
  // Chrome fires no onDetach for our own detach, so the dialog bookkeeping ends here too: a dialog the user closes
  // while we're detached would otherwise fail every later call on the tab with "showing a dialog"
  dialogs.delete(s.tabId);
  if (s.attached) {
    s.attached = false;
    detachQuietly(s.tabId);
  }
}

// Tab closed, navigated to a non-debuggable page, or the user hit Cancel on the infobar
onDetach(({ tabId }) => {
  const s = tabId == null ? undefined : sessions.get(tabId);
  if (!s) return;
  clearTimeout(s.idleTimer);
  s.attached = false;
  sessions.delete(s.tabId);
  dialogs.delete(s.tabId);
});

/**
 * Run fn(cmd) with the tab's debugger session; cmd(method, params, ms = CDP_MS, label = method) is a timed
 * sendCommand. Attach errors (DebuggerUnavailableError included) propagate so callers can fall back. keep=false
 * detaches right after (bulk scans); any timeout drops the session at its last release, so a hung command dies with
 * it (a pinned session at its last unpin: detaching would take the pin owner's state with it). A dialog known to be
 * open fails the call at once with what it says, unless allowDialog (the call that handles it); a timeout with a
 * dialog open is reported as that dialog and keeps the session, so the dialog can be answered. onDrop: an
 * attach refused over another extension's frame may remove such frames, and tells onDrop; without it they stay (calls
 * that only read or watch the page).
 * @template T
 * @param {number} tabId
 * @param {(cmd: Cmd) => Promise<T>} fn
 * @param {{ keep?: boolean, allowDialog?: boolean, onDrop?: OnDrop }} [opts]
 * @returns {Promise<T>}
 */
export async function withDebugger(tabId, fn, { keep = true, allowDialog = false, onDrop } = {}) {
  const s = await acquire(tabId, onDrop);
  const d = /** @type {typeof chrome.debugger} */ (api);
  /** @type {Cmd} */
  const cmd = (method, params, ms = CDP_MS, label = method) =>
    withTimeout(d.sendCommand({ tabId }, method, params), ms, label);
  try {
    const open = dialogs.get(tabId);
    if (!allowDialog && open) throw new Error(dialogError(open));
    return await fn(cmd);
  } catch (e) {
    if (isTimeout(e)) {
      const open = dialogs.get(tabId);
      if (open) throw new Error(dialogError(open), { cause: e });
      s.dropAfter = true;
    }
    throw e;
  } finally {
    release(s, { keep });
  }
}

/**
 * Hold a tab's session open regardless of idle time, for owner (the mode that needs it: 'capture', 'viewport',
 * 'visible'). An owner holds at most one pin on a session and only its own unpin ends it, so an unpin from an owner
 * whose pin went with an earlier session (detached meanwhile) can't drop another owner's pin on the new one.
 * @param {number} tabId
 * @param {string} owner
 */
export async function pin(tabId, owner) {
  if (!owner) throw new Error('pin needs an owner');
  const s = await acquire(tabId);
  s.pinners.add(owner);
  release(s);
}

/**
 * End owner's pin. A pin ending (viewport reset, capture stopped) means the caller is done: the session detaches now
 * when nothing else holds it, not after the idle time.
 * @param {number} tabId
 * @param {string} owner
 */
export function unpin(tabId, owner) {
  const s = sessions.get(tabId);
  if (!s || !s.pinners.delete(owner)) return;
  s.refs++;
  release(s, { keep: false });
}

/**
 * The value of an expression evaluated in the page (by value). Rejects with a PageScriptError carrying the page's
 * own error when it threw (first line, no stack), so callers report that instead of failing on an undefined value.
 * @param {Cmd} cmd
 * @param {string} expression
 * @param {object} [extra]
 */
export const evalValue = (cmd, expression, extra = {}) =>
  cmd('Runtime.evaluate', { expression, returnByValue: true, ...extra }).then(r => {
    const x = r.exceptionDetails;
    if (x) {
      const why = x.exception?.description || x.text || 'unknown error';
      throw new PageScriptError(`page script failed: ${why.split('\n')[0]}`);
    }
    return r.result?.value;
  });

// The isolated world evalIsolated runs in (one per frame: Chrome gives the same world back for the same name)
const ISOLATED_WORLD = 'browser-manage';

/**
 * evalValue in an isolated world of the tab's top frame: the page's DOM, but the browser's own globals, which the
 * page's scripts can't redefine. For measures a limit rests on. Over CDP, so it works where executeScript doesn't
 * (an error page) and doesn't wait for the document to load.
 * @param {Cmd} cmd
 * @param {string} expression
 */
export async function evalIsolated(cmd, expression) {
  const { frameTree } = await cmd('Page.getFrameTree');
  const world = { frameId: frameTree?.frame.id, worldName: ISOLATED_WORLD };
  const { executionContextId } = await cmd('Page.createIsolatedWorld', world);
  return evalValue(cmd, expression, { contextId: executionContextId });
}

/**
 * A call of an in-page function (gen/page.js) as an expression for Runtime.evaluate: its source applied to the
 * arguments as JSON; undefined stays a positional undefined (JSON has none). The one way page code is built.
 * @param {Function} fn
 * @param {...unknown} args
 */
export const pageCall = (fn, ...args) =>
  `(${fn})(${args.map(a => (a === undefined ? 'undefined' : JSON.stringify(a))).join(', ')})`;

// The smallest screencast that still makes the renderer produce frames for a hidden tab (paint, visible mode)
export const SCREENCAST_TINY = Object.freeze({
  format: 'jpeg', quality: 1, maxWidth: 32, maxHeight: 32, everyNthFrame: 1,
});

/**
 * Acknowledge a screencast frame: unacknowledged, the browser stops sending them.
 * @param {number} tabId
 * @param {{ sessionId: number }} params the frame event's
 */
export const ackFrame = (tabId, params) => {
  sendDebuggerCommand(tabId, 'Page.screencastFrameAck', { sessionId: params.sessionId })
    .catch(() => {}); // swallow: the session may have ended with the frame in flight
};
