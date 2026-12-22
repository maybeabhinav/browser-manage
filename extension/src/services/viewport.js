// @ts-check
// Viewport / device emulation for a tab (works on background tabs, no focus change). Emulation lives in the debugger
// session: the override disappears the moment it detaches, so a tab with an override keeps its session pinned until
// reset (the debugging infobar stays up meanwhile).
import {
  MAX_SIDE_PX, VIEWPORT_DPR, VIEWPORT_DPR_MAX, VIEWPORT_DPR_MIN, VIEWPORT_MAX_PX, VIEWPORT_MIN_PX,
} from '../gen/contract.js';
import { serialByKey } from '../core/async.js';
import { debuggerRefusal, fail, isDebuggerUnavailable, messageOf } from '../core/errors.js';
import { evalValue, onDetach, pin, unpin, withDebugger } from '../platform/cdp.js';

/** @typedef {import('../platform/cdp.js').Cmd} Cmd */
/** @typedef {{ width: number, height: number, dpr: number, mobile: boolean }} Viewport */

/** @type {Map<number, Viewport>} */
const overrides = new Map();
// One change at a time per tab: two first-time sets would both pin, and the single reset unpins once
const serial = serialByKey();
// Touch points an emulated mobile device reports
const MOBILE_TOUCH_POINTS = 5;

/**
 * The tab's emulated viewport, or null.
 * @param {number} tabId
 */
export const getViewportOverride = tabId => overrides.get(tabId) || null;

// Detach (tab closed, user cancelled the infobar) took the override with it
onDetach(({ tabId }) => { if (tabId != null) overrides.delete(tabId); });

const MEASURE = '({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio, '
  + 'touch: navigator.maxTouchPoints > 0 })';
/** @param {Cmd} cmd */
const measure = cmd => evalValue(cmd, MEASURE);

// How long each step of a failed set's cleanup may take on top of the set itself
const CLEANUP_MS = 2000;

/**
 * End the emulation in the tab's session: touch goes off even when clearing the size fails (that failure is the
 * answer).
 * @param {Cmd} cmd
 * @param {number} [ms] a step's budget (default: the command's own)
 */
async function clearOverride(cmd, ms) {
  try {
    await cmd('Emulation.clearDeviceMetricsOverride', {}, ms);
  } finally {
    await cmd('Emulation.setTouchEmulationEnabled', { enabled: false }, ms);
  }
}

/**
 * What's wrong with a requested viewport, or null. Sane emulated viewports only, checked before any CDP call: the
 * browser renders the whole emulated surface, and a 40000px one (with a screenshot after it) crashed the whole
 * browser (a CHECK in its main process). Device px per side (CSS px x dpr) stay within the GPU texture limit.
 * @param {unknown} width
 * @param {unknown} height
 * @param {unknown} dpr
 */
function badViewport(width, height, dpr) {
  const size = (/** @type {unknown} */ n) => Number.isInteger(n) && /** @type {number} */ (n) >= VIEWPORT_MIN_PX
    && /** @type {number} */ (n) <= VIEWPORT_MAX_PX;
  if (!size(width) || !size(height)) {
    return `width and height must be whole CSS px in ${VIEWPORT_MIN_PX}..${VIEWPORT_MAX_PX}`;
  }
  if (!(typeof dpr === 'number' && dpr >= VIEWPORT_DPR_MIN && dpr <= VIEWPORT_DPR_MAX)) {
    return `dpr must be ${VIEWPORT_DPR_MIN}..${VIEWPORT_DPR_MAX}`;
  }
  if (/** @type {number} */ (width) * dpr > MAX_SIDE_PX || /** @type {number} */ (height) * dpr > MAX_SIDE_PX) {
    return `width x dpr and height x dpr must stay within ${MAX_SIDE_PX} device px`;
  }
  return null;
}

/**
 * browser_set_viewport. p: { width, height, dpr=1, mobile=false } sets; { reset: true } clears; neither reports the
 * current state (and what the page measures).
 * @param {unknown} tabId
 * @param {{ width?: unknown, height?: unknown, dpr?: unknown, mobile?: unknown, reset?: unknown }} [p]
 */
export async function setViewport(tabId, p = {}) {
  if (typeof tabId !== 'number') return fail('tabId (number) required');
  return serial(tabId, () => applyViewport(tabId, p).catch(e => (isDebuggerUnavailable(e)
    ? debuggerRefusal('Viewport emulation', e) : fail(messageOf(e)))));
}

/**
 * @param {number} tabId
 * @param {{ width?: unknown, height?: unknown, dpr?: unknown, mobile?: unknown, reset?: unknown }} p
 */
async function applyViewport(tabId, p) {
  const current = overrides.get(tabId) || null;
  if (p.reset) return reset(tabId, current);
  if (p.width == null && p.height == null) return { viewport: current, measured: await withDebugger(tabId, measure) };
  const dpr = p.dpr ?? VIEWPORT_DPR;
  const bad = badViewport(p.width, p.height, dpr);
  if (bad) return fail(bad);
  const v = { width: Number(p.width), height: Number(p.height), dpr: Number(dpr), mobile: !!p.mobile };
  // Pinned before the override is sent, recorded only once it took
  if (!current) await pin(tabId, 'viewport');
  try {
    const measured = await withDebugger(tabId, async cmd => {
      await cmd('Emulation.setDeviceMetricsOverride', {
        width: v.width, height: v.height, deviceScaleFactor: v.dpr, mobile: v.mobile, screenWidth: v.width,
        screenHeight: v.height,
      });
      await cmd('Emulation.setTouchEmulationEnabled', v.mobile ? { enabled: true, maxTouchPoints: MOBILE_TOUCH_POINTS }
        : { enabled: false });
      return measure(cmd);
    });
    overrides.set(tabId, v);
    const note = 'Override stays (debugging infobar visible) until browser_set_viewport reset=true';
    return { ok: true, viewport: v, measured, note };
  } catch (e) {
    if (!current) {
      // The override may be in already, and another owner's pin (a capture, visible mode) keeps the session, so the
      // unpin alone wouldn't end it. keep: false: when the user cancelled the set's session, this one ends at once.
      // swallow: the set's own failure is the answer
      await withDebugger(tabId, cmd => clearOverride(cmd, CLEANUP_MS), { keep: false, allowDialog: true })
        .catch(() => {});
      unpin(tabId, 'viewport');
    }
    throw e;
  }
}

/**
 * Clear the override and end its pin.
 * @param {number} tabId
 * @param {Viewport | null} current
 */
async function reset(tabId, current) {
  if (!current) return { ok: true, viewport: null, note: 'no override was set' };
  const measured = await withDebugger(tabId, async cmd => {
    await clearOverride(cmd);
    return measure(cmd);
  });
  overrides.delete(tabId);
  unpin(tabId, 'viewport');
  return { ok: true, viewport: null, measured };
}
