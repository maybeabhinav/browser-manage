// @ts-check
// Keyboard input through the debugger: type (one real keystroke per character, into the focused field) and key (one
// key or chord). Both go to the focused element, so a target given by selector/ref gets focus first.
import { TimeoutError, fail, isTimeout, messageOf } from '../../core/errors.js';
import { charEvent, keyEvent, selectAllEvent } from '../../core/keys.js';
import { sleep } from '../../core/async.js';
import { evalValue, pageCall } from '../../platform/cdp.js';
import { HIDDEN_INPUT_TIMEOUT_MS } from '../../services/dialog.js';
import { pumpFrames } from '../../services/paint.js';
import { notFound } from '../../services/targets.js';
import {
  activeEditable, clearEditorMark, domAction, focusForTyping, inEditor, inputCount, markEditor, resetInputCounter,
} from '../../gen/page.js';
import { settled } from './result.js';

/** @typedef {import('./pointer.js').Io} Io */
/** @typedef {import('../../platform/cdp.js').Cmd} Cmd */
/** @typedef {Io['input']} Input */

// How long type waits for its target to exist, take focus and be editable (a slow app may still be booting), polled
const TYPE_READY_MS = 5000, TYPE_POLL_MS = 200;
// After an Enter, how long typing waits for focus to come back to the field (rich editors re-render and refocus)
const REFOCUS_TRIES = 6, REFOCUS_POLL_MS = 100;

const SHORTCUT_RISK = 'typing would press keys on the page itself, and many sites map single keys to shortcuts '
  + '(Gmail: e archives, # deletes). Pass selector/ref for the field, or use key for a deliberate shortcut';
const NO_INPUT_WARNING = 'no input event reached the page while typing: the text probably went nowhere '
  + '(focus lost, or the app still loading). Read the result back; retry after waiting for the page';

/**
 * type's aim: a target given by selector/ref gets focus first. It waits (pumping frames on a hidden tab, where an app
 * boots slowly) until the target exists, holds focus and takes text, and fails otherwise instead of typing into
 * nothing.
 * @param {Io} io
 */
export async function aimTyping({ q, cmd, hidden }) {
  if (!q.selector) return {};
  const end = Date.now() + TYPE_READY_MS;
  for (;;) {
    const f = await evalValue(cmd, pageCall(focusForTyping, q.selector));
    if (f.found && f.focused && f.editable) return {};
    if (Date.now() > end) {
      if (!f.found) return fail(notFound(q));
      const why = !f.editable ? "isn't an editable field" : `didn't take focus (focus is on ${f.active})`;
      return fail(`type: ${q.selector} ${why} after ${TYPE_READY_MS / 1000}s; the page may still be loading. `
        + 'Nothing was typed');
    }
    if (hidden) await pumpFrames(cmd, 1);
    await sleep(TYPE_POLL_MS);
  }
}

/**
 * key's aim: a target given by selector/ref is focused first.
 * @param {Io} io
 */
export async function aimKey({ q, cmd }) {
  if (!q.selector) return {};
  const f = await evalValue(cmd, pageCall(domAction, { action: 'focus', selector: q.selector }));
  return f === 'ok' ? {} : fail(notFound(q));
}

/**
 * Select what's in the field first so the text replaces it (Cmd/Ctrl+A, with the editing command spelled out).
 * @param {Input} input
 */
async function selectAll(input) {
  const sel = selectAllEvent();
  await input('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...sel, commands: ['selectAll'] }, 'type');
  await input('Input.dispatchKeyEvent', { type: 'keyUp', ...sel }, 'type');
}

/**
 * type: q.text (checked by validation) into the focused field, which must be editable. The editor typing starts in is
 * marked (rich editors re-render on Enter, so focus inside it again counts as still in the field); the mark is cleared
 * on every way out, errors included (short: the tab may be stuck).
 * @param {Io} io
 */
export async function typeText({ tabId, q, cmd, hidden, input }) {
  const text = /** @type {string} */ (q.text);
  if (!(await evalValue(cmd, pageCall(activeEditable)))) {
    return fail(`type: no editable field has focus; ${SHORTCUT_RISK}. Nothing was typed`);
  }
  await evalValue(cmd, pageCall(markEditor));
  try {
    if (q.clear) await selectAll(input);
    await evalValue(cmd, pageCall(resetInputCounter));
    // Let a hidden app run what it queued for the next frame before the first keystroke
    if (hidden) await pumpFrames(cmd, 1);
    const stopped = await typeChars(cmd, hidden, input, [...text]);
    if (stopped) return stopped;
    const mode = hidden ? { mode: 'cdp (tab hidden)' } : {};
    if (/[^\n]/.test(text) && (await evalValue(cmd, pageCall(inputCount))) === 0) {
      return settled(tabId, q, { ...mode, warning: NO_INPUT_WARNING });
    }
    return settled(tabId, q, mode);
  } finally {
    // swallow: best effort
    await cmd('Runtime.evaluate', { expression: pageCall(clearEditorMark) }, HIDDEN_INPUT_TIMEOUT_MS).catch(() => {});
  }
}

/**
 * One keystroke per character, as a real keyboard sends: editors that act on keydown (Sheets) ignore bare text
 * insertion. The failure when focus left the field after an Enter, else null.
 * @param {Cmd} cmd
 * @param {boolean} hidden
 * @param {Input} input
 * @param {string[]} chars
 */
async function typeChars(cmd, hidden, input, chars) {
  for (const [i, ch] of chars.entries()) {
    try {
      await typeChar(input, ch);
    } catch (e) {
      // Still a TimeoutError (the stuck session is dropped), now saying how far typing got
      if (isTimeout(e)) {
        throw new TimeoutError(`${messageOf(e)}; ${i} of ${chars.length} characters were typed before it`);
      }
      throw e;
    }
    // Enter commits a line (a cell in Sheets); on a hidden tab give the app frames to finish before the next
    if (ch === '\n' && hidden) await pumpFrames(cmd, 1);
    // Enter can submit a form and drop focus; then the rest would land on the page as shortcuts, so stop
    if (ch === '\n' && i < chars.length - 1 && !(await backInField(cmd, hidden))) {
      const typed = JSON.stringify(chars.slice(0, i + 1).join(''));
      return fail(`type: focus left the field after typing ${typed} (Enter may have submitted a form); stopped, since `
        + SHORTCUT_RISK);
    }
  }
  return null;
}

/**
 * One character as a real keyboard sends it; characters with no key (emoji, accents) are inserted as text.
 * @param {Input} input
 * @param {string} ch
 */
async function typeChar(input, ch) {
  const k = charEvent(ch);
  if (!k) return input('Input.insertText', { text: ch }, 'type');
  await input('Input.dispatchKeyEvent', { type: 'keyDown', ...k.ev, text: k.text, unmodifiedText: k.text }, 'type');
  await input('Input.dispatchKeyEvent', { type: 'keyUp', ...k.ev }, 'type');
}

/**
 * After an Enter: focus is (back) in the field typing started in, or another editable one. Rich editors re-render and
 * refocus a moment later, so this waits a little.
 * @param {Cmd} cmd
 * @param {boolean} hidden
 */
async function backInField(cmd, hidden) {
  for (let i = 0; i < REFOCUS_TRIES; i++) {
    if (await evalValue(cmd, pageCall(inEditor))) return true;
    if (hidden) await pumpFrames(cmd, 1);
    await sleep(REFOCUS_POLL_MS);
  }
  return false;
}

/**
 * key: q.key (checked by validation) pressed and released.
 * @param {Io} io
 */
export async function pressKey({ tabId, q, hidden, input }) {
  const { base, extra } = keyEvent(q.key);
  const down = { type: extra.text ? 'keyDown' : 'rawKeyDown', ...base, ...extra };
  await input('Input.dispatchKeyEvent', down, `key ${q.key}`);
  await input('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, `key ${q.key}`);
  return settled(tabId, q, hidden ? { mode: 'cdp (tab hidden)' } : {});
}
