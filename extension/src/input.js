// --- browser_action's input sub-actions (click, type, key, scroll): real CDP mouse/keyboard input through the
// debugger (works on React-style apps), or synthetic DOM events where it can't run ---
import { withDebugger, inPage, evalValue, pageCall, isDebuggerUnavailable, unavailableReason } from './cdp.js';
import {
  domAction, selectorCenter, focusForTyping, describePoint, activeEditable, markEditor, inEditor, clearEditorMark, resetInputCounter,
  inputCount,
} from './page.js';
import { sleep, isTimeout, TimeoutError, tabUrl, isPainting } from './util.js';
import { notFound } from './target.js';
import { isVisibleMode } from './visible.js';
import { charEvent, keyEvent, selectAllEvent } from './keys.js';
import { pumpFrames } from './observe.js';
import { raceDialog } from './dialog.js';

const HIDDEN_KEY_TIMEOUT_MS = 3000;
// How long type waits for its target to exist, take focus and be editable (a slow app may still be booting), polled
const TYPE_READY_MS = 5000, TYPE_POLL_MS = 200;
// After an Enter, how long typing waits for focus to come back to the field (rich editors re-render and refocus)
const REFOCUS_TRIES = 6, REFOCUS_POLL_MS = 100;
// Where a scroll without x/y or selector turns the wheel (viewport CSS px)
const WHEEL_X = 400, WHEEL_Y = 300;
const MS_PER_S = 1000;

const SHORTCUT_RISK = 'typing would press keys on the page itself, and many sites map single keys to shortcuts '
  + '(Gmail: e archives, # deletes). Pass selector/ref for the field, or use key for a deliberate shortcut';
const NO_INPUT_WARNING = 'no input event reached the page while typing: the text probably went nowhere '
  + '(focus lost, or the app still loading). Read the result back; retry after waiting for the page';
// DOM-fallback results say so: untrusted events fill plain forms but editors ignore them, so ok alone isn't proof
export const SYNTHETIC_WARNING = 'synthetic DOM events, not real input: plain forms take them, but editors like Google Sheets/Docs '
  + 'and canvas apps ignore them. Read the result back; for editors focus with type/key + selector (real input, works on hidden '
  + 'tabs too)';

// An input action's success: after q.wait (the page reacts), with the tab's url (null, and tabClosed, once it's gone)
export async function settled(tabId, q, extra = {}) {
  await sleep(q.wait);
  // Several elements carried that text: the visible one was clicked; say so, so the caller can check `hit`
  const many = q.textMatches > 1 ? { textMatches: q.textMatches } : {};
  const url = await tabUrl(tabId);
  return { ok: true, ...extra, ...many, url, ...(url === null ? { tabClosed: true } : {}) };
}

// The DOM fallback's answer ('ok', { ok, hit } or a reason) as the action's result
export function domResult(tabId, q, r, mode) {
  if (r !== 'ok' && !r?.ok) return { error: r === 'no element' && q.selector ? notFound(q) : `${q.action} (${mode}): ${r}` };
  return settled(tabId, q, { mode, ...(r?.hit ? { hit: r.hit } : {}), warning: SYNTHETIC_WARNING });
}

// click/type/key/scroll (q normalized, its target resolved): real CDP input, or the DOM fallback where the debugger
// is refused or missing
export async function runInput(tabId, q) {
  let refused;
  try {
    return await withDebugger(tabId, cmd => raceDialog(tabId, q.action, stop => viaDebugger(tabId, q, cmd, stop)));
  } catch (e) {
    if (!isDebuggerUnavailable(e)) return { error: e.message };
    refused = e;
  }
  // Debugger refused by another extension's frame, or none in this browser: DOM fallback through chrome.scripting
  try {
    return await domResult(tabId, q, await inPage(tabId, domAction, [q]), `dom-fallback (${unavailableReason(refused)})`);
  } catch (e) {
    return { error: e.message };
  }
}

// The page's own answer can't be trusted alone: emulated focus makes it report visible, and that emulation can
// outlive this worker's memory of turning it on. So it must also be the tab that paints (util.js isPainting)
async function isHidden(tabId, cmd) {
  const t = await chrome.tabs.get(tabId);
  const vis = await evalValue(cmd, 'document.visibilityState');
  return vis !== 'visible' || !(await isPainting(t));
}

// The input sub-actions, one driver each: aim (where the input goes: { x, y } for the mouse, {} once the target has
// focus; or the error result), domWhenHidden (a hidden tab takes it as DOM events instead: mouse input needs a
// rendered frame to hit-test on) and send (the CDP input, then settled)
export const DRIVERS = {
  click: { aim: io => aimPoint(io, true), domWhenHidden: q => !q.real, send: clickAt },
  scroll: { aim: io => aimPoint(io), domWhenHidden: () => true, send: wheel },
  type: { aim: aimTyping, domWhenHidden: () => false, send: typeText },
  key: { aim: aimKey, domWhenHidden: () => false, send: pressKey },
};

// With a debugger session: real CDP input on visible tabs, DOM fallback for mouse input on hidden ones
async function viaDebugger(tabId, q, cmd, stop) {
  const hidden = await isHidden(tabId, cmd);
  const driver = DRIVERS[q.action];
  // Keys and text don't need a rendered frame: real CDP key events move focus and set :focus-visible on hidden
  // tabs too (Tab/Shift+Tab traversal), and Input.insertText reaches editors (Google Sheets) that ignore
  // synthetic events. Only mouse actions need hit-testing on a frame, so click/scroll take the DOM path there.
  // real=true asks for real CDP mouse input on a hidden tab anyway (some controls ignore synthetic clicks); it's
  // guarded like hidden keys and gets frames pumped around it.
  // Visible mode streams frames for the tab, so its clicks and scrolls go in as real input (isTrusted) instead.
  if (hidden && !isVisibleMode(tabId) && driver.domWhenHidden(q)) {
    const r = await evalValue(cmd, pageCall(domAction, q), { userGesture: true });
    return domResult(tabId, q, r, 'dom-fallback (tab hidden)');
  }
  // Editors check that their document has focus before taking input; a hidden tab's document doesn't. It stays
  // on for the session: switching it off between steps blurs the page and editors drop their state. Sent on every
  // hidden action (turning it on again is a no-op): a remembered "already on" outlived sessions we detached
  // ourselves. Best effort: plain fields take input without it, and type warns when no input reached the page
  if (hidden) await cmd('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  const io = { tabId, q, cmd, hidden, input: guardedInput(cmd, hidden, stop) };
  const aimed = await driver.aim(io);
  const out = aimed.error ? aimed : await driver.send(io, aimed);
  if (hidden && !out.error) await pumpFrames(cmd);
  return out;
}

// A hidden tab normally answers in ms; guard anyway, and never retry: a stuck input event stays
// queued and fires when the tab wakes, so a retry would type it twice
export function guardedInput(cmd, hidden, stop) {
  return async (method, params, what) => {
    if (stop?.dialog) throw new Error(`${what} not sent: a ${stop.dialog.type} dialog opened during the input`);
    try {
      await cmd(method, params, hidden ? HIDDEN_KEY_TIMEOUT_MS : undefined);
    } catch (e) {
      // Still a TimeoutError, so the stuck session is dropped
      if (hidden && isTimeout(e)) {
        throw new TimeoutError(`${what} timed out on a hidden tab; not retried (it may still arrive when the tab wakes)`);
      }
      throw e;
    }
  };
}

// Where a click/scroll goes: x,y as given, or the centre of the selector's element. onTop (click): refused when
// something else is on top there
async function aimPoint({ q, cmd }, onTop = false) {
  if (!q.selector) return { x: q.x, y: q.y };
  const c = await evalValue(cmd, pageCall(selectorCenter, q.selector));
  if (!c) return { error: notFound(q) };
  // A real click goes to whatever is on top at that point: when that isn't the target (a modal not open yet, an
  // overlay, the target off-screen) it would land on something else, on X a feed post. Refuse instead
  if (onTop && !c.onTop) {
    const what = q.ref != null ? `ref ${q.ref}` : q.byText ? `the element with text "${q.text}"` : q.selector;
    return {
      error: `click refused: ${what} is not what's on top at its centre (${c.top} is); nothing was clicked. `
        + 'Read the page again for the right element',
    };
  }
  return { x: c.x, y: c.y };
}

// type goes to the focused element, so a target given by selector/ref gets focus first. It waits (pumping frames on
// a hidden tab, where an app boots slowly) until the target exists, holds focus and takes text, and fails otherwise
// instead of typing into nothing
async function aimTyping({ q, cmd, hidden }) {
  if (!q.selector) return {};
  const end = Date.now() + TYPE_READY_MS;
  for (;;) {
    const f = await evalValue(cmd, pageCall(focusForTyping, q.selector));
    if (f.found && f.focused && f.editable) return {};
    if (Date.now() > end) {
      if (!f.found) return { error: notFound(q) };
      const why = !f.editable ? "isn't an editable field" : `didn't take focus (focus is on ${f.active})`;
      return { error: `type: ${q.selector} ${why} after ${TYPE_READY_MS / MS_PER_S}s; the page may still be loading. Nothing was typed` };
    }
    if (hidden) await pumpFrames(cmd, 1);
    await sleep(TYPE_POLL_MS);
  }
}

// key goes to the focused element too: a target given by selector/ref is focused first
async function aimKey({ q, cmd }) {
  if (!q.selector) return {};
  const f = await evalValue(cmd, pageCall(domAction, { action: 'focus', selector: q.selector }));
  return f === 'ok' ? {} : { error: notFound(q) };
}

async function clickAt({ tabId, q, cmd, hidden, input }, { x, y }) {
  // An empty selector: validateAction only refuses a click with no selector at all
  if (x == null || y == null) return { error: 'click needs x,y, selector or ref' };
  const button = q.button || 'left', clickCount = q.double ? 2 : 1;
  const steps = [['mouseMoved', {}], ['mousePressed', { button, clickCount }], ['mouseReleased', { button, clickCount }]];
  // Viewport CSS px of the click, for recordings to mark where it landed
  const at = { x: Math.round(x), y: Math.round(y) };
  // Guarded on a visible tab too: once a dialog the press raised is answered, the release must not follow it
  if (!hidden) {
    for (const [type, extra] of steps) await input('Input.dispatchMouseEvent', { type, x, y, ...extra }, `click ${type}`);
    return settled(tabId, q, { at });
  }
  // What's under the point in this tab's own layout: x,y read off another view can land beside the target
  const hit = await evalValue(cmd, pageCall(describePoint, x, y));
  // real=true on a hidden tab: hit-testing needs a frame, so pump one first (guarded, no retry). Press and
  // release go back to back: a pump in between re-lays-out the page (the capture), and on X the release then
  // hit another element, so the click went to their common ancestor instead of the button
  await pumpFrames(cmd, 1);
  for (const [type, extra] of steps) await input('Input.dispatchMouseEvent', { type, x, y, ...extra }, `click ${type}`);
  await pumpFrames(cmd, 1);
  return settled(tabId, q, { mode: isVisibleMode(tabId) ? 'cdp mouse (visible mode, real)' : 'cdp mouse (tab hidden, real)', at, hit });
}

async function wheel({ tabId, q, input }, { x, y }) {
  await input('Input.dispatchMouseEvent', { type: 'mouseWheel', x: x ?? WHEEL_X, y: y ?? WHEEL_Y, deltaX: q.deltaX, deltaY: q.deltaY }, 'scroll');
  return settled(tabId, q);
}

// q.text was checked by validateAction (actions.js) before anything was sent
async function typeText({ tabId, q, cmd, hidden, input }) {
  if (!(await evalValue(cmd, pageCall(activeEditable)))) return { error: `type: no editable field has focus; ${SHORTCUT_RISK}. Nothing was typed` };
  // The editor typing starts in (outermost contenteditable around the focus, else the field): rich editors
  // (X's Draft.js) re-render on Enter, so focus inside it again counts as still in the field
  await evalValue(cmd, pageCall(markEditor));
  try {
    if (q.clear) {
      // Select what's in the field first so the text replaces it (Cmd/Ctrl+A, with the editing command spelled out)
      const sel = selectAllEvent();
      await input('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...sel, commands: ['selectAll'] }, 'type');
      await input('Input.dispatchKeyEvent', { type: 'keyUp', ...sel }, 'type');
    }
    await evalValue(cmd, pageCall(resetInputCounter));
    // Let a hidden app run what it queued for the next frame before the first keystroke
    if (hidden) await pumpFrames(cmd, 1);
    const stopped = await typeChars(cmd, hidden, input, [...q.text]);
    if (stopped) return stopped;
    const mode = hidden ? { mode: 'cdp (tab hidden)' } : {};
    if (/[^\n]/.test(q.text) && (await evalValue(cmd, pageCall(inputCount))) === 0) return settled(tabId, q, { ...mode, warning: NO_INPUT_WARNING });
    return settled(tabId, q, mode);
  } finally {
    // Every way out, errors included: the editor mark must not stay on the page (short: the tab may be stuck)
    await cmd('Runtime.evaluate', { expression: pageCall(clearEditorMark) }, HIDDEN_KEY_TIMEOUT_MS).catch(() => {});
  }
}

// One keystroke per character, as a real keyboard sends: editors that act on keydown (Sheets) ignore bare text
// insertion. The error result when focus left the field after an Enter, else null
async function typeChars(cmd, hidden, input, chars) {
  for (const [i, ch] of chars.entries()) {
    try {
      await typeChar(input, ch);
    } catch (e) {
      // Still a TimeoutError (the stuck session is dropped), now saying how far typing got
      if (isTimeout(e)) throw new TimeoutError(`${e.message}; ${i} of ${chars.length} characters were typed before it`);
      throw e;
    }
    // Enter commits a line (a cell in Sheets); on a hidden tab give the app frames to finish before the next
    if (ch === '\n' && hidden) await pumpFrames(cmd, 1);
    // Enter can submit a form and drop focus; then the rest would land on the page as shortcuts, so stop
    if (ch === '\n' && i < chars.length - 1 && !(await backInField(cmd, hidden))) {
      const typed = JSON.stringify(chars.slice(0, i + 1).join(''));
      return {
        error: `type: focus left the field after typing ${typed} (Enter may have submitted a form); stopped, since ${SHORTCUT_RISK}`,
      };
    }
  }
  return null;
}

// One character as a real keyboard sends it; characters with no key (emoji, accents) are inserted as text
async function typeChar(input, ch) {
  const k = charEvent(ch);
  if (!k) return input('Input.insertText', { text: ch }, 'type');
  await input('Input.dispatchKeyEvent', { type: 'keyDown', ...k.ev, text: k.text, unmodifiedText: k.text }, 'type');
  await input('Input.dispatchKeyEvent', { type: 'keyUp', ...k.ev }, 'type');
}

// After an Enter: focus is (back) in the field typing started in, or another editable one. Rich editors re-render
// and refocus a moment later, so this waits a little
async function backInField(cmd, hidden) {
  for (let i = 0; i < REFOCUS_TRIES; i++) {
    if (await evalValue(cmd, pageCall(inEditor))) return true;
    if (hidden) await pumpFrames(cmd, 1);
    await sleep(REFOCUS_POLL_MS);
  }
  return false;
}

// q.key was checked by validateAction (actions.js) before anything was sent
async function pressKey({ tabId, q, hidden, input }) {
  const { base, extra } = keyEvent(q.key);
  await input('Input.dispatchKeyEvent', { type: extra.text ? 'keyDown' : 'rawKeyDown', ...base, ...extra }, `key ${q.key}`);
  await input('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, `key ${q.key}`);
  return settled(tabId, q, hidden ? { mode: 'cdp (tab hidden)' } : {});
}
