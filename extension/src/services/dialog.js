// @ts-check
// JS dialogs (alert/confirm/prompt/beforeunload) in browser_action: answering one (action=dialog), an input action
// that ends as soon as it raises one, and input commands that stop once one opened.
import { TimeoutError, fail, isTimeout } from '../core/errors.js';
import { clearDialog, getDialog, onDebuggerEvent, withDebugger } from '../platform/cdp.js';

/** @typedef {import('../platform/cdp.js').Cmd} Cmd */
/** @typedef {{ type: string, message?: string }} Dialog */
/** @typedef {{ dialog: Dialog | null }} Stop */

// How much of a dialog's message a result quotes
const DIALOG_QUOTE_MAX = 120;
// One input command on a hidden tab normally answers in ms; it gets this long
export const HIDDEN_INPUT_TIMEOUT_MS = 3000;

/** @param {{ message?: unknown }} d */
export const dialogQuote = d => String(d.message || '').slice(0, DIALOG_QUOTE_MAX);

/**
 * Answer the tab's open dialog: false when Chrome says none is showing (its close event was missed). The stale record
 * is dropped then, or every later call on the tab would keep failing with "showing a dialog".
 * @param {number} tabId
 * @param {Cmd} cmd
 * @param {{ accept: boolean, promptText?: string }} params
 */
export async function answerDialog(tabId, cmd, params) {
  try {
    await cmd('Page.handleJavaScriptDialog', params);
    return true;
  } catch (e) {
    // swallow: "no dialog is showing" is an answer (false); anything else is rethrown
    if (!/no dialog is showing/i.test(/** @type {any} */ (e)?.message || '')) throw e;
    clearDialog(tabId);
    return false;
  }
}

/**
 * action=dialog: close the JS dialog open in the tab (accept=false cancels; text answers a prompt).
 * @param {number} tabId
 * @param {{ accept?: unknown, text?: unknown }} p
 */
export async function handleDialog(tabId, p) {
  return withDebugger(tabId, async cmd => {
    const d = getDialog(tabId);
    if (!d) return fail('no dialog is open in this tab (or it opened before browser-manage attached to it)');
    const params = { accept: p.accept !== false, ...(p.text != null ? { promptText: String(p.text) } : {}) };
    if (!(await answerDialog(tabId, cmd, params))) {
      const note = 'the dialog had already closed; the tab is usable again';
      return { ok: true, dialog: d, alreadyClosed: true, note };
    }
    return { ok: true, dialog: d, accepted: p.accept !== false };
  }, { allowDialog: true });
}

/**
 * run(stop), an input action, raced against a JS dialog opening in the tab. A dialog the input raises blocks the page,
 * and with it the input command, until someone answers it: the action ends as soon as one opens (the change report
 * has it as js_dialog) instead of timing out. stop.dialog makes the rest of the input (typing after an Enter) stop,
 * rather than go on once it's answered (guardedInput).
 * @template T
 * @param {number} tabId
 * @param {string} action
 * @param {(stop: Stop) => Promise<T>} run
 * @returns {Promise<T | { ok: true, warning: string }>}
 */
export async function raceDialog(tabId, action, run) {
  /** @type {Stop} */
  const stop = { dialog: null };
  /** @type {() => void} */
  let off = () => {};
  /** @type {Promise<Dialog>} */
  const opened = new Promise(res => {
    off = onDebuggerEvent(({ tabId: t }, method, params) => {
      if (t !== tabId || method !== 'Page.javascriptDialogOpening') return;
      res(stop.dialog = { type: params.type, message: params.message || '' });
    });
  });
  try {
    const first = await Promise.race([run(stop).then(r => ({ r, d: null })), opened.then(d => ({ r: null, d }))]);
    if (!first.d) return /** @type {T} */ (first.r);
    return {
      ok: true,
      warning: `the ${action} opened a ${first.d.type} dialog ("${dialogQuote(first.d)}"), which blocks the page; `
        + 'answer it with action=dialog accept=true|false',
    };
  } finally {
    off();
  }
}

/**
 * The way input commands are sent: nothing once stop.dialog is set (a dialog opened during the input, on a hidden or a
 * visible tab), and on a hidden tab bounded by HIDDEN_INPUT_TIMEOUT_MS and never retried: a stuck input event stays
 * queued and fires when the tab wakes, so a retry would type it twice. input(method, params, what).
 * @param {Cmd} cmd
 * @param {boolean} hidden
 * @param {Stop | null | undefined} stop
 */
export function guardedInput(cmd, hidden, stop) {
  return async (/** @type {string} */ method, /** @type {object} */ params, /** @type {string} */ what) => {
    if (stop?.dialog) throw new Error(`${what} not sent: a ${stop.dialog.type} dialog opened during the input`);
    try {
      await cmd(method, params, hidden ? HIDDEN_INPUT_TIMEOUT_MS : undefined);
    } catch (e) {
      // Still a TimeoutError, so the stuck session is dropped
      if (hidden && isTimeout(e)) {
        throw new TimeoutError(`${what} timed out on a hidden tab; not retried (it may still arrive when the tab `
          + 'wakes)');
      }
      throw e;
    }
  };
}
