// --- browser_action as one pipeline: validate → normalize → (change report around:) resolve the target → act (input
// through CDP or the DOM, or the sub-action's own run) → follow a navigation → expect_* → the result ---
import { isDebuggerUnavailable, debuggerRefusal } from './cdp.js';
import { uploadFiles } from './upload.js';
import { setVisible } from './visible.js';
import { keyEvent } from './keys.js';
import { paintFor } from './observe.js';
import { handleDialog } from './dialog.js';
import { activateTab, navigateTab, goHistory, reloadTab } from './navigation.js';
import { actionTimeout, MAX_COORD, MAX_WAIT_MS, SETTLE_MS, SCROLL_DELTA_Y, UPLOAD_PAUSE_MS } from './limits.js';
import { runInput } from './input.js';
import { refSelector, targetSelector, resolveTarget } from './target.js';
import { reportAround } from './report.js';

// browser_action's sub-actions, each with all of its traits:
// - input: real mouse/keyboard input (input.js runInput: CDP input events, or the DOM fallback); the others have their run
// - tabLevel: it acts on the tab itself through chrome.tabs (no page script, no debugger), so it works on a browser
//   page and needs no loaded page; the others attach the debugger to the page, so main.js refuses browser pages and
//   loads a never-loaded tab first (isTabLevel)
// - navigation: it loads another page; its result waits for that load, and with wait_until=none there is no report
// - reported: its result says what it changed (`changed`, expect_*); paint, visible and activate change nothing there
// A new sub-action goes here with all four (registry.test checks), and in tools/actions.py's enum
export const SUB_ACTIONS = {
  click: { input: true, tabLevel: false, navigation: false, reported: true },
  type: { input: true, tabLevel: false, navigation: false, reported: true },
  key: { input: true, tabLevel: false, navigation: false, reported: true },
  scroll: { input: true, tabLevel: false, navigation: false, reported: true },
  activate: { input: false, tabLevel: true, navigation: false, reported: false, run: activateTab },
  navigate: { input: false, tabLevel: true, navigation: true, reported: true, run: navigateTab },
  back: { input: false, tabLevel: true, navigation: true, reported: true, run: goHistory },
  forward: { input: false, tabLevel: true, navigation: true, reported: true, run: goHistory },
  reload: { input: false, tabLevel: false, navigation: true, reported: true, run: reloadTab },
  paint: { input: false, tabLevel: false, navigation: false, reported: false, run: paintFor },
  visible: { input: false, tabLevel: false, navigation: false, reported: false, run: setVisible },
  dialog: { input: false, tabLevel: false, navigation: false, reported: true, run: handleDialog },
};
export const SUB_ACTION_NAMES = Object.keys(SUB_ACTIONS);
export const isTabLevel = action => !!SUB_ACTIONS[action]?.tabLevel;

// What's wrong with an action's arguments, or null. Pure, and checked before anything else (snapshot, attach, page
// script), so a call refused here changed nothing; the first problem found is the one named
export function validateAction(tabId, p) {
  if (typeof tabId !== 'number') return 'tabId (number) required';
  if (!Object.hasOwn(SUB_ACTIONS, p.action)) return `unknown action: ${p.action}`;
  return badNumbers(p) || badKey(p) || badTarget(p);
}

// What's wrong with the numbers an action was given, or null
function badNumbers(p) {
  const num = (v, lo, hi) => typeof v === 'number' && v >= lo && v <= hi; // false for NaN too
  for (const k of ['x', 'y']) if (p[k] != null && !num(p[k], 0, MAX_COORD)) return `${k} must be a number of CSS px in 0..${MAX_COORD}`;
  for (const k of ['deltaX', 'deltaY']) {
    if (p[k] != null && !num(p[k], -MAX_COORD, MAX_COORD)) return `${k} must be a number of px within ±${MAX_COORD}`;
  }
  if (p.wait != null && !num(p.wait, 0, MAX_WAIT_MS)) return `wait must be 0..${MAX_WAIT_MS} ms`;
  return null;
}

// What's wrong with a key action's key, or null: checked before anything is sent, since key with a selector focuses
// that element first, and an unknown key name or modifier would then fail after the focus had already moved
function badKey(p) {
  if (p.action !== 'key') return null;
  if (!p.key) return 'key needs key (e.g. Enter, Tab, Escape, ArrowDown, Shift+Tab, Meta+a)';
  try {
    keyEvent(p.key);
    return null;
  } catch (e) {
    return e.message;
  }
}

// What's wrong with what the action goes to (its ref, a url, a click's target, type's text), or null
function badTarget(p) {
  if (p.ref != null && !refSelector(p.ref)) return `bad ref: ${p.ref}`;
  if (p.action === 'navigate' && !/^https?:\/\//.test(p.url || '')) return 'navigate needs an http(s) url';
  const untargeted = p.action === 'click' && p.selector == null && p.ref == null;
  // Without a target the click would go to document.activeElement (<body>) and report ok for nothing
  if (untargeted && p.x == null && (typeof p.text !== 'string' || !p.text.trim())) return 'click needs a target: selector, ref, text or x/y';
  if (untargeted && p.x != null && p.y == null) return 'click needs x,y, selector or ref';
  if (p.action === 'type' && typeof p.text !== 'string') return 'type needs text';
  return null;
}

// The action as the steps after validation read it: a ref as its selector, the defaults filled in. Pure (p unchanged)
export const normalizeAction = p => ({
  ...p, selector: p.ref != null ? refSelector(p.ref) : p.selector, wait: p.wait ?? SETTLE_MS,
  deltaX: p.deltaX || 0, deltaY: p.deltaY ?? SCROLL_DELTA_Y,
});

export async function doAction(tabId, p, ctx) {
  const bad = validateAction(tabId, p);
  if (bad) return { error: bad };
  const q = normalizeAction(p);
  const sub = SUB_ACTIONS[q.action];
  const act = sub.input ? () => actInput(tabId, q) : () => runSub(sub, tabId, q, ctx);
  if (!sub.reported) return act();
  return reportAround(tabId, q, act, { nav: sub.navigation, timeoutMs: actionTimeout(q), target: q.selector ?? null });
}

// click/type/key/scroll: the target resolved (a text click marks its element), the input sent, the mark released
async function actInput(tabId, q) {
  const t = await resolveTarget(tabId, q);
  if (t.error) return t;
  try {
    return await runInput(tabId, t.q);
  } finally {
    t.release();
  }
}

// Every other sub-action: its own run. One that needs the debugger where there is none (or it's blocked) says so
async function runSub(sub, tabId, q, ctx) {
  try {
    return await sub.run(tabId, q, ctx);
  } catch (e) {
    return isDebuggerUnavailable(e) ? debuggerRefusal(q.action, e) : { error: e.message };
  }
}

// browser_upload: the file input gets the files (upload.js), with browser_action's change report and expect_*; the
// page is given a moment to react before the second snapshot (a preview, a status line)
export async function uploadReported(tabId, p = {}) {
  if (typeof tabId !== 'number') return { error: 'tabId (number) required' };
  return reportAround(tabId, { ...p, action: 'upload' }, () => uploadFiles(tabId, p),
    { nav: false, timeoutMs: actionTimeout(p), target: targetSelector(p) ?? null, actionKeys: false, pause: UPLOAD_PAUSE_MS });
}
