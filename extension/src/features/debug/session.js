// @ts-check
// browser_debug's capture sessions (debugCapture): a capture per tab over a pinned debugger session, started (after a
// reload, or as a one-shot that stops itself) and stopped one at a time per tab; the CDP events of an active one are
// folded in (events.js); the "debugging this browser" infobar stays visible while a capture is on.
import { CAPTURE_LOAD_WAIT_MS, DURATION_MAX_MS } from '../../gen/contract.js';
import { serialByKey, sleep } from '../../core/async.js';
import { debuggerRefusal, fail, isDebuggerUnavailable, isFailure, messageOf } from '../../core/errors.js';
import { onDebuggerEvent, onDetach, pin, unpin, withDebugger } from '../../platform/cdp.js';
import { onTabEvent, waitForComplete } from '../../platform/tabs.js';
import { stillLoading } from '../../services/navigation.js';
import { newCapture, reduceEvent } from './events.js';

/** @typedef {import('../../core/errors.js').Failure} Failure */
/** @typedef {import('../../gen/contract.js').DebugCapturePayload} DebugCapturePayload */
/** @typedef {import('./events.js').Capture} Capture */

// tabId -> capture. A stopped capture keeps its buffers (active=false) so it can still be read after the session is
// released and the infobar is gone; it's replaced by the next start, dropped when the tab closes
/** @type {Map<number, Capture>} */
const captures = new Map();
// The notes a read gets (read.js): a capture that started with it, or one that is stopped
export const STARTED_NOTE = 'Capture started just now: only what was logged before this (console) is here. '
  + 'Reproduce, then read again.';
export const STARTED_NOTE_NETWORK = 'Capture started just now: only what was logged before this (nothing for network) '
  + 'is here. Reproduce, then read again.';
export const STOPPED_NOTE = 'Capture is stopped: showing what it recorded. browser_debug action=start begins a new '
  + 'one.';
// Right after a reload the status can still read 'complete' for the page being left
const RELOAD_COMMIT_MS = 300;
// Start and stop run one at a time per tab: two starts racing past the "already on" check would both pin, and the
// single stop leaves one pin behind (infobar forever, no idle detach)
const serial = serialByKey();
const OWNER = 'capture';

onDebuggerEvent(({ tabId }, method, params) => {
  const cap = tabId == null ? undefined : captures.get(tabId);
  if (cap?.active) reduceEvent(cap, method, params || {});
});

// User hit Cancel on the infobar or the session dropped: capture ends, what it recorded stays readable
onDetach(({ tabId }) => {
  const cap = tabId == null ? undefined : captures.get(tabId);
  if (cap?.active) {
    cap.active = false;
    cap.endedAt = Date.now();
  }
});
onTabEvent('removed', (/** @type {number} */ tabId) => { captures.delete(tabId); });

/** @param {unknown} e */
const refusal = e => (isDebuggerUnavailable(e) ? debuggerRefusal('Console/network capture', e) : fail(messageOf(e)));

/** @param {number} tabId */
function status(tabId) {
  const cap = captures.get(tabId);
  if (!cap) return { capturing: false };
  /** @type {Record<string, any>} */
  const s = {
    capturing: cap.active, startedAt: cap.startedAt, console: cap.console.length, network: cap.network.size,
    dropped: cap.dropped,
  };
  if (!cap.active) s.endedAt = cap.endedAt;
  return s;
}

/**
 * Start a capture (after reload, wait for the page); durationMs > 0 is a one-shot that stops itself.
 * @param {number} tabId
 * @param {unknown} reload
 * @param {number} durationMs
 */
async function start(tabId, reload, durationMs) {
  const early = await serial(tabId, () => begin(tabId, reload));
  if (early) return early;
  const mine = captures.get(tabId);
  /** @type {Record<string, unknown>} */
  let loading = {};
  if (reload) {
    await sleep(RELOAD_COMMIT_MS);
    if (!(await waitForComplete(tabId, CAPTURE_LOAD_WAIT_MS))) loading = stillLoading(CAPTURE_LOAD_WAIT_MS);
  }
  if (!durationMs) return { ...status(tabId), started: true, reloaded: !!reload, ...loading };
  return oneShot(tabId, mine, { reload, loading, durationMs: Math.min(durationMs, DURATION_MAX_MS) });
}

/**
 * One-shot: record for durationMs, then release the session so the infobar goes away; buffers stay readable. Only
 * this call's capture is stopped: if it was stopped and a newer one started meanwhile, that one keeps running (DB1). A
 * tab closed meanwhile took its capture with it: said so.
 * @param {number} tabId
 * @param {Capture | undefined} mine
 * @param {{ reload: unknown, loading: Record<string, unknown>, durationMs: number }} o
 */
async function oneShot(tabId, mine, { reload, loading, durationMs }) {
  await sleep(durationMs);
  // Only the tab's close drops its capture (a newer start replaces it; a failed one puts this one back)
  if (!captures.has(tabId)) {
    return fail(`tab ${tabId} closed during the ${durationMs}ms capture: what it recorded went with it`);
  }
  const superseded = await serial(tabId, () => (captures.get(tabId) === mine ? end(tabId).then(() => false) : true));
  return {
    ...status(tabId), started: true, reloaded: !!reload, ...loading, stopped: !superseded, durationMs,
    ...(superseded ? { superseded: true } : {}),
  };
}

/**
 * Pin the session and turn the domains on: null once capturing, else the answer to give (already on, a refusal).
 * @param {number} tabId
 * @param {unknown} reload
 */
async function begin(tabId, reload) {
  if (captures.get(tabId)?.active) return { ...status(tabId), already: true };
  try {
    await pin(tabId, OWNER);
  } catch (e) {
    return refusal(e);
  }
  // Buffer before enabling: Runtime.enable replays console messages logged so far, Log.enable its entries
  const prev = captures.get(tabId);
  captures.set(tabId, newCapture());
  try {
    await withDebugger(tabId, async cmd => {
      await cmd('Runtime.enable');
      await cmd('Log.enable');
      await cmd('Network.enable', { maxPostDataSize: 0 });
      if (reload) await cmd('Page.reload', { ignoreCache: false });
    });
  } catch (e) {
    // The stopped capture this one replaced stays readable
    if (prev) captures.set(tabId, prev);
    else captures.delete(tabId);
    unpin(tabId, OWNER);
    return refusal(e);
  }
  return null;
}

/** @param {number} tabId */
const stop = tabId => serial(tabId, () => end(tabId));

/** @param {number} tabId */
async function end(tabId) {
  const cap = captures.get(tabId);
  if (!cap?.active) return { capturing: false, stopped: false };
  cap.active = false;
  cap.endedAt = Date.now();
  // swallow: best effort, the session may be gone already, the unpin below usually ends it, and an inactive capture
  // ignores whatever events still arrive
  await withDebugger(tabId, async cmd => {
    await cmd('Network.disable');
    await cmd('Log.disable');
  }).catch(() => {});
  unpin(tabId, OWNER);
  return { capturing: false, stopped: true, console: cap.console.length, network: cap.network.size };
}

/**
 * debugCapture (browser_debug): mode 'start' (reload, durationMs), 'stop', or 'status' (default).
 * @param {DebugCapturePayload} p
 */
export async function debugCapture(p) {
  const { tabId, mode = 'status', reload = false, durationMs = 0 } = p;
  if (typeof tabId !== 'number') return fail('tabId (number) required');
  if (mode === 'start') return start(tabId, reload, Number(durationMs) > 0 ? Number(durationMs) : 0);
  if (mode === 'stop') return stop(tabId);
  return status(tabId);
}

/**
 * The tab's capture to read: a tab with none starts one (that read is necessarily near empty); a stopped capture is
 * read as-is, without restarting it.
 * @param {number} tabId
 * @returns {Promise<{ cap: Capture, started: boolean } | Failure>}
 */
export async function ensure(tabId) {
  const had = captures.get(tabId);
  if (had) return { cap: had, started: false };
  const r = await start(tabId, false, 0);
  if (isFailure(r)) return r;
  return { cap: /** @type {Capture} */ (captures.get(tabId)), started: true };
}
