// @ts-check
// Mouse input through the debugger: where a click or scroll goes, the click itself, the wheel.
import { fail } from '../../core/errors.js';
import { evalValue, pageCall } from '../../platform/cdp.js';
import { pumpFrames } from '../../services/paint.js';
import { notFound } from '../../services/targets.js';
import { isVisibleMode } from '../../services/visible.js';
import { describePoint, selectorCenter } from '../../gen/page.js';
import { settled } from './result.js';

/** @typedef {import('../../platform/cdp.js').Cmd} Cmd */
/** @typedef {import('../../core/errors.js').Failure} Failure */
/**
 * @typedef {{ tabId: number, q: import('./validate.js').Query, cmd: Cmd, hidden: boolean,
 *   input: (method: string, params: object, what: string) => Promise<void> }} Io
 */
/** @typedef {{ x?: number | null, y?: number | null }} Point */

// Where a scroll without x/y or selector turns the wheel (viewport CSS px)
const WHEEL_X = 400, WHEEL_Y = 300;

/**
 * Where a click/scroll goes: x,y as given, or the centre of the selector's element. onTop (click): refused when
 * something else is on top there.
 * @param {Io} io
 * @param {boolean} [onTop]
 * @returns {Promise<Point | Failure>}
 */
export async function aimPoint({ q, cmd }, onTop = false) {
  if (!q.selector) return { x: q.x, y: q.y };
  const c = await evalValue(cmd, pageCall(selectorCenter, q.selector));
  if (!c) return fail(notFound(q));
  // A real click goes to whatever is on top at that point: when that isn't the target (a modal not open yet, an
  // overlay, the target off-screen) it would land on something else, on X a feed post. Refuse instead
  if (onTop && !c.onTop) {
    const what = q.ref != null ? `ref ${q.ref}` : q.byText ? `the element with text "${q.text}"` : q.selector;
    return fail(`click refused: ${what} is not what's on top at its centre (${c.top} is); nothing was clicked. `
      + 'Read the page again for the right element');
  }
  return { x: c.x, y: c.y };
}

/**
 * The click: move, press, release at x,y (each guarded: once a dialog the press raised is answered, the release must
 * not follow it). On a hidden tab (real=true) hit-testing needs a frame, so one is pumped first, and the result names
 * what was under the point.
 * @param {Io} io
 * @param {Point} point
 */
export async function clickAt({ tabId, q, cmd, hidden, input }, { x, y }) {
  // An empty selector: validation only refuses a click with no selector at all
  if (x == null || y == null) return fail('click needs x,y, selector or ref');
  const button = q.button || 'left', clickCount = q.double ? 2 : 1;
  /** @type {[string, object][]} */
  const steps = [
    ['mouseMoved', {}], ['mousePressed', { button, clickCount }], ['mouseReleased', { button, clickCount }],
  ];
  // Viewport CSS px of the click, for recordings to mark where it landed
  const at = { x: Math.round(x), y: Math.round(y) };
  const press = async () => {
    for (const [type, extra] of steps) {
      await input('Input.dispatchMouseEvent', { type, x, y, ...extra }, `click ${type}`);
    }
  };
  if (!hidden) {
    await press();
    return settled(tabId, q, { at });
  }
  // What's under the point in this tab's own layout: x,y read off another view can land beside the target
  const hit = await evalValue(cmd, pageCall(describePoint, x, y));
  // Press and release go back to back: a pump in between re-lays-out the page (the capture), and on X the release then
  // hit another element, so the click went to their common ancestor instead of the button
  await pumpFrames(cmd, 1);
  await press();
  await pumpFrames(cmd, 1);
  const mode = isVisibleMode(tabId) ? 'cdp mouse (visible mode, real)' : 'cdp mouse (tab hidden, real)';
  return settled(tabId, q, { mode, at, hit });
}

/**
 * The wheel at x,y (else WHEEL_X, WHEEL_Y) by deltaX/deltaY.
 * @param {Io} io
 * @param {Point} point
 */
export async function wheel({ tabId, q, input }, { x, y }) {
  const params = { type: 'mouseWheel', x: x ?? WHEEL_X, y: y ?? WHEEL_Y, deltaX: q.deltaX, deltaY: q.deltaY };
  await input('Input.dispatchMouseEvent', params, 'scroll');
  return settled(tabId, q);
}
