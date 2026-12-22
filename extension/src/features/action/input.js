// @ts-check
// browser_action's input sub-actions (click, type, key, scroll): real CDP mouse/keyboard input through the debugger
// (works on React-style apps), or synthetic DOM events where it can't run (AC2: the channel table).
import { fail, isDebuggerUnavailable, isFailure, messageOf, unavailableReason } from '../../core/errors.js';
import { evalValue, pageCall, withDebugger } from '../../platform/cdp.js';
import { runInPageMaybe } from '../../platform/scripting.js';
import { isPainting, requireTab } from '../../platform/tabs.js';
import { guardedInput, raceDialog } from '../../services/dialog.js';
import { pumpFrames } from '../../services/paint.js';
import { isVisibleMode } from '../../services/visible.js';
import { domAction } from '../../gen/page.js';
import { aimPoint, clickAt, wheel } from './pointer.js';
import { domResult } from './result.js';
import { aimKey, aimTyping, pressKey, typeText } from './typing.js';

/** @typedef {import('../../platform/cdp.js').Cmd} Cmd */
/** @typedef {import('../../services/dialog.js').Stop} Stop */
/** @typedef {import('./pointer.js').Io} Io */
/** @typedef {import('./validate.js').Query} Query */
/**
 * @typedef {{ aim: (io: Io) => Promise<any>, domWhenHidden: (q: Query) => boolean,
 *   send: (io: Io, aimed: any) => Promise<any> }} Driver
 */

// The input sub-actions, one driver each: aim (where the input goes: { x, y } for the mouse, {} once the target has
// focus; or a Failure), domWhenHidden (a hidden tab takes it as DOM events instead: mouse input needs a rendered frame
// to hit-test on) and send (the CDP input, then settled)
/** @type {Record<string, Driver>} */
export const DRIVERS = {
  click: { aim: io => aimPoint(io, true), domWhenHidden: q => !q.real, send: clickAt },
  scroll: { aim: io => aimPoint(io), domWhenHidden: () => true, send: wheel },
  type: { aim: aimTyping, domWhenHidden: () => false, send: typeText },
  key: { aim: aimKey, domWhenHidden: () => false, send: pressKey },
};

/**
 * click/type/key/scroll (q normalized, its target resolved): real CDP input, raced against a JS dialog it raises, or
 * the DOM fallback where the debugger is refused or missing.
 * @param {number} tabId
 * @param {Query} q
 * @param {import('../../platform/cdp.js').OnDrop} [onDrop]
 */
export async function runInput(tabId, q, onDrop) {
  let refused;
  try {
    return await withDebugger(tabId, cmd => raceDialog(tabId, q.action, stop => viaDebugger(tabId, q, cmd, stop)),
      { onDrop });
  } catch (e) {
    if (!isDebuggerUnavailable(e)) return fail(messageOf(e));
    refused = e;
  }
  // Debugger refused by another extension's frame, or none in this browser: DOM fallback through chrome.scripting
  try {
    const r = await runInPageMaybe(tabId, domAction, [q]);
    return await domResult(tabId, q, r, `dom-fallback (${unavailableReason(refused)})`);
  } catch (e) {
    return fail(messageOf(e));
  }
}

/**
 * Whether the tab takes no real mouse input. The page's own answer can't be trusted alone: emulated focus makes it
 * report visible, and that emulation can outlive this worker's memory of turning it on. So it must also be the tab
 * that paints (platform/tabs.js isPainting).
 * @param {number} tabId
 * @param {Cmd} cmd
 */
async function isHidden(tabId, cmd) {
  const t = await requireTab(tabId);
  const vis = await evalValue(cmd, 'document.visibilityState');
  return vis !== 'visible' || !(await isPainting(t));
}

/**
 * With a debugger session: real CDP input on visible tabs, DOM fallback for mouse input on hidden ones. Keys and text
 * don't need a rendered frame: real CDP key events move focus and set :focus-visible on hidden tabs too (Tab/Shift+Tab
 * traversal), and Input.insertText reaches editors (Google Sheets) that ignore synthetic events. Only mouse actions
 * need hit-testing on a frame, so click/scroll take the DOM path there. real=true asks for real CDP mouse input on a
 * hidden tab anyway (some controls ignore synthetic clicks); it's guarded like hidden keys and gets frames pumped
 * around it. Visible mode streams frames for the tab, so its clicks and scrolls go in as real input (isTrusted).
 * @param {number} tabId
 * @param {Query} q
 * @param {Cmd} cmd
 * @param {Stop} stop
 */
async function viaDebugger(tabId, q, cmd, stop) {
  const hidden = await isHidden(tabId, cmd);
  const driver = DRIVERS[q.action];
  if (hidden && !isVisibleMode(tabId) && driver.domWhenHidden(q)) {
    const r = await evalValue(cmd, pageCall(domAction, q), { userGesture: true });
    return domResult(tabId, q, r, 'dom-fallback (tab hidden)');
  }
  // Editors check that their document has focus before taking input; a hidden tab's document doesn't. It stays on for
  // the session: switching it off between steps blurs the page and editors drop their state. Sent on every hidden
  // action (turning it on again is a no-op): a remembered "already on" outlived sessions we detached ourselves. Best
  // effort: plain fields take input without it, and type warns when no input reached the page
  // swallow: see above
  if (hidden) await cmd('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  /** @type {Io} */
  const io = { tabId, q, cmd, hidden, input: guardedInput(cmd, hidden, stop) };
  const aimed = await driver.aim(io);
  const out = isFailure(aimed) ? aimed : await driver.send(io, aimed);
  if (hidden && !isFailure(out)) await pumpFrames(cmd);
  return out;
}
