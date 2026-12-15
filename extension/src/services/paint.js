// @ts-check
// Frames for hidden tabs, and the waits after a load: a hidden tab renders no frames, so requestAnimationFrame never
// runs and apps that apply input or render content on the next frame (Google Sheets, lazy lists) never do. Frames are
// made with tiny captures (a pump) or a tiny screencast; visible mode's own stream is used while it is on.
import { LIMITS, OFFSCREEN_SHOT_MS, SETTLE_MAX_MS, SETTLE_QUIET_MS, SNAPSHOT_MS } from '../gen/contract.js';
import { sleep, withTimeout } from '../core/async.js';
import { isTimeout, messageOf } from '../core/errors.js';
import { clampTo } from '../core/numbers.js';
import { isBrowserPage } from '../core/urls.js';
import { HAS_DEBUGGER, SCREENCAST_TINY, ackFrame, onDebuggerEvent, withDebugger } from '../platform/cdp.js';
import { runInPageMaybe } from '../platform/scripting.js';
import { getTab, isPainting, requireTab, waitForComplete } from '../platform/tabs.js';
import { domSize } from '../gen/page.js';
import { isVisibleMode, visibleFrames } from './visible.js';

/** @typedef {import('../platform/cdp.js').Cmd} Cmd */

// A frame pump is a nudge, never a step that must work
const PUMP_MS = 3000;
// Captures without captureBeyondViewport: a hidden tab's frame made as it is on screen, with no resize event (the
// flag's view emulation fires one, and a list that keeps its place on resize from scroll state it updates a frame late
// jumps back: an agent's scroll undone). One that doesn't answer within its caller's bound is taken again with the
// flag; such captures go off for this worker's life only when that one still hasn't answered by OFFSCREEN_SHOT_MS (a
// browser that won't render a hidden tab's frame for it, as a plain capture hung in Edge, bb2397a): a late answer is
// a slow frame (a busy page), and proves they work
let flagless = true;
// action=paint method=pump: a tiny capture this often
const PAINT_PUMP_MS = 50;
// settle polls this often; this many failed probes in a row mean the page takes no scripts
const SETTLE_POLL_MS = 100;
const SETTLE_MAX_FAILURES = 3;

/**
 * Page.captureScreenshot without captureBeyondViewport within ms: its answer, or null when such captures are off or
 * this one didn't answer in time (take it with the flag then; both said in the worker's log). Other failures reject.
 * @param {Cmd} cmd
 * @param {object} params
 * @param {number} ms
 * @param {string} what the log lines' subject
 * @returns {Promise<{ data: string } | null>}
 */
export async function flaglessCapture(cmd, params, ms, what) {
  if (!flagless) return null;
  const shot = cmd('Page.captureScreenshot', params, OFFSCREEN_SHOT_MS);
  try {
    return await withTimeout(shot, ms, what);
  } catch (e) {
    if (!isTimeout(e)) throw e;
    console.debug(`${what}: no answer without captureBeyondViewport in ${ms}ms; taken with it this time`);
    shot.catch(late => {
      if (!isTimeout(late) || !flagless) return;
      flagless = false;
      console.debug(`${what}: none in ${OFFSCREEN_SHOT_MS}ms either; captures use the flag from now on`);
    });
    return null;
  }
}

/**
 * One frame for a hidden tab in the caller's session: a 1x1 capture at page point (x, y), without
 * captureBeyondViewport while such captures answer (flaglessCapture), else with it. Rejects when no frame was made.
 * @param {Cmd} cmd
 * @param {number} x
 * @param {number} y
 */
async function frameAt(cmd, x, y) {
  const tiny = { format: 'jpeg', quality: 1, clip: { x, y, width: 1, height: 1, scale: 1 } };
  if (await flaglessCapture(cmd, tiny, PUMP_MS, 'frame pump')) return;
  await cmd('Page.captureScreenshot', { ...tiny, captureBeyondViewport: true }, PUMP_MS);
}

/**
 * One frame for a hidden tab in the caller's session (frameAt). A nudge, never a step that must work: true when a
 * frame was made.
 * @param {Cmd} cmd
 * @param {number} [x]
 * @param {number} [y]
 */
export const pumpFrameAt = (cmd, x = 0, y = 0) => frameAt(cmd, x, y).then(() => true, () => false);

/**
 * Make n frames with tiny captures in the action's own session. A nudge, not a step that must work: the input that
 * follows has its own timeout guard.
 * @param {Cmd} cmd
 * @param {number} [n]
 */
export async function pumpFrames(cmd, n = 2) {
  for (let i = 0; i < n; i++) await pumpFrameAt(cmd);
}

/**
 * One frame for a hidden tab, from outside an action's own session (wait_for polls): true when it was produced. The
 * flagged try's timeout leaves the session as any timeout does (withDebugger drops it)
 * @param {number} tabId
 */
export const pumpOnce = tabId => withDebugger(tabId, cmd => frameAt(cmd, 0, 0)).then(() => true, () => false);

/**
 * Whether frames have to be made for a tab: it paints none of its own unless it's the active tab of the focused
 * window. Visible mode streams them already; browser pages and a browser without the debugger can't get any.
 * Rejects when the tab is gone.
 * @param {number} tabId
 */
export async function needsFrames(tabId) {
  if (!HAS_DEBUGGER || isVisibleMode(tabId)) return false;
  const t = await requireTab(tabId);
  if (isBrowserPage(t.url)) return false;
  return !(await isPainting(t));
}

/**
 * Keep a hidden tab painting while fn runs: its page gets frames all along, so work that runs across frames and
 * timers can finish. The browser streams tiny screencast frames (each acknowledged), or visible mode's own stream is
 * used (starting or stopping a screencast would end that one; only our own is stopped). Resolves { value, frames,
 * method }. When the stream can't start (no debugger, a dialog, a page still loading) fn runs unpainted (frames 0,
 * unpainted: why), unless strict, which throws instead.
 * @template T
 * @param {number} tabId
 * @param {() => Promise<T>} fn
 * @param {{ strict?: boolean }} [opts]
 * @returns {Promise<{ value: T, frames: number, method: string, unpainted?: string }>}
 */
export async function paintWhile(tabId, fn, { strict = false } = {}) {
  if (isVisibleMode(tabId)) {
    const before = visibleFrames(tabId);
    const value = await fn();
    return { value, frames: Math.max(0, visibleFrames(tabId) - before), method: 'visible-mode' };
  }
  let frames = 0, entered = false;
  const off = onDebuggerEvent(({ tabId: t }, method, params) => {
    if (t !== tabId || method !== 'Page.screencastFrame') return;
    frames++;
    ackFrame(tabId, params);
  });
  try {
    return await withDebugger(tabId, async cmd => {
      await cmd('Page.enable');
      await cmd('Page.startScreencast', SCREENCAST_TINY);
      entered = true;
      try {
        const value = await fn();
        return { value, frames, method: 'screencast' };
      } finally {
        // Visible mode may have started meanwhile, on this same screencast: leave it running then
        if (!isVisibleMode(tabId)) await cmd('Page.stopScreencast').catch(() => {}); // swallow: ends with the session
      }
    });
  } catch (e) {
    // swallow: a stream that couldn't start leaves fn unpainted (said in unpainted), unless strict
    if (entered || strict) throw e;
    return { value: await fn(), frames: 0, method: 'none', unpainted: messageOf(e) };
  } finally {
    off();
  }
}

/**
 * browser_action action=paint: keep a hidden tab painting for p.ms (PAINT_MS range), its page thinking it's focused,
 * so a multi-step flow that runs across frames and timers (an image editor, an upload pipeline) can finish. method:
 * 'screencast' (default; visible mode's own stream when that is on) or 'pump' (a tiny capture every ~50ms).
 * @param {number} tabId
 * @param {{ ms?: unknown, method?: unknown }} p
 */
export async function paintFor(tabId, p) {
  const ms = clampTo(Number(p.ms) || LIMITS.PAINT_MS.value, LIMITS.PAINT_MS);
  return withDebugger(tabId, async cmd => {
    await cmd('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {}); // swallow: frames still help
    if (p.method === 'pump') {
      const end = Date.now() + ms;
      let frames = 0;
      while (Date.now() < end) {
        await pumpFrames(cmd, 1);
        frames++;
        await sleep(PAINT_PUMP_MS);
      }
      return { ok: true, method: 'pump', ms, frames };
    }
    const r = await paintWhile(tabId, () => sleep(ms), { strict: true });
    return { ok: true, method: r.method, ms, frames: r.frames };
  });
}

/**
 * Wait for the DOM to settle after a load: no change in element count or text length for SETTLE_QUIET_MS, at most
 * SETTLE_MAX_MS (or what is left of the caller's budgetMs); three failed probes in a row (a page that takes no
 * scripts) end it. paint: screencast frames meanwhile, so a hidden tab renders what it would only render with frames.
 * Resolves { settled_ms, painted }.
 * @param {number} tabId
 * @param {{ budgetMs?: number, paint?: boolean }} [opts]
 */
export async function settle(tabId, { budgetMs = SETTLE_MAX_MS, paint = false } = {}) {
  const maxMs = Math.max(0, Math.min(SETTLE_MAX_MS, budgetMs));
  // A browser page takes no scripts, so there is nothing to poll (and a closed tab nothing to wait for)
  const tab = await getTab(tabId);
  if (!tab || isBrowserPage(tab.url)) return { settled_ms: 0, painted: false };
  if (!paint) return { settled_ms: await quiet(tabId, maxMs), painted: false };
  const r = await paintWhile(tabId, () => quiet(tabId, maxMs));
  return { settled_ms: r.value, painted: r.frames > 0 };
}

/**
 * Poll the DOM's size until it stays the same for SETTLE_QUIET_MS (or maxMs passed, or three probes failed): the ms it
 * took.
 * @param {number} tabId
 * @param {number} maxMs
 */
async function quiet(tabId, maxMs) {
  const t0 = Date.now();
  /** @type {string | null} */
  let last = null;
  let since = t0, failures = 0;
  while (Date.now() - t0 < maxMs) {
    // A failed probe (still navigating) counts as a change
    const size = await domSizeKey(tabId);
    failures = size === null ? failures + 1 : 0;
    if (failures >= SETTLE_MAX_FAILURES) break;
    if (size === null || size !== last) {
      last = size;
      since = Date.now();
    } else if (Date.now() - since >= SETTLE_QUIET_MS) break;
    await sleep(SETTLE_POLL_MS);
  }
  return Date.now() - t0;
}

/**
 * The page's element count and text length as one comparable string, or null when the probe failed.
 * @param {number} tabId
 * @returns {Promise<string | null>}
 */
const domSizeKey = tabId => runInPageMaybe(tabId, domSize, [], { ms: SNAPSHOT_MS, world: 'ISOLATED' })
  .then(s => (Array.isArray(s) ? s.join(',') : null), () => null);

/**
 * Wait for a tab's page to load within timeoutMs, then for its DOM to settle in what is left of it (a hidden tab gets
 * screencast frames while it settles, unless paint=false). Resolves { loaded, settled_ms, painted } (the last two once
 * loaded).
 * @param {number} tabId
 * @param {{ timeoutMs: number, paint?: unknown }} opts
 */
export async function waitLoaded(tabId, { timeoutMs, paint }) {
  const end = Date.now() + timeoutMs;
  const loaded = await waitForComplete(tabId, timeoutMs);
  if (!loaded) return { loaded };
  // swallow: a tab gone meanwhile needs no frames; the caller's next call reports it
  const frames = paint !== false && await needsFrames(tabId).catch(() => false);
  return { loaded, ...(await settle(tabId, { budgetMs: end - Date.now(), paint: frames })) };
}
