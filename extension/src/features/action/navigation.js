// @ts-check
// browser_action's tab-level sub-actions (activate, navigate, back/forward) and reload, each followed by the wait for
// the load it started (services/navigation.js afterNavigation).
import { fail, isFailure, messageOf } from '../../core/errors.js';
import { HAS_DEBUGGER, getDialog, onDebuggerEvent, sendDebuggerCommand, withDebugger } from '../../platform/cdp.js';
import { runInPageMaybe } from '../../platform/scripting.js';
import {
  focusTab, goHistory as historyStep, navigateTab as loadUrl, reloadTab as browserReload,
} from '../../platform/tabs.js';
import { answerDialog } from '../../services/dialog.js';
import { afterNavigation } from '../../services/navigation.js';
import { historyGo } from '../../gen/page.js';

/** @typedef {import('./validate.js').Query} Query */

/**
 * activate: the tab to the front of its window, and the window to the front (the action pipeline gated it: focus is
 * the activate trait's).
 * @param {number} tabId
 */
export async function activateTab(tabId) {
  await focusTab(tabId);
  return { ok: true };
}

/**
 * navigate: load q.url (checked by validation) in the tab.
 * @param {number} tabId
 * @param {Query} q
 */
export async function navigateTab(tabId, q) {
  await loadUrl(tabId, /** @type {string} */ (q.url));
  return afterNavigation(tabId, q);
}

/**
 * back/forward. chrome.tabs.goBack/goForward act like the browser's back button, which skips entries the user never
 * interacted with (Chrome's history intervention): on a tab only an agent has driven, they say "Cannot find a next
 * page in history" although the page has history. The page's own history.go doesn't skip them.
 * @param {number} tabId
 * @param {Query} q
 */
export async function goHistory(tabId, q) {
  const step = q.action === 'back' ? -1 : 1;
  try {
    await historyStep(tabId, step);
  } catch (e) {
    if (!/cannot find a (next|previous) page in history/i.test(messageOf(e))) throw e;
    // swallow: a page that can't be scripted has no history to go to either
    const went = await runInPageMaybe(tabId, historyGo, [step], { world: 'ISOLATED' }).catch(() => null);
    if (!went) throw e; // really nothing to go to (or a page that can't be scripted)
  }
  return afterNavigation(tabId, q);
}

/**
 * The reload itself, with its debugger session: a beforeunload prompt already open is accepted (the caller asked for
 * the reload; whether it was is in accepted.yes), any other open dialog refuses it.
 * @param {number} tabId
 * @param {Query} q
 * @param {{ yes: boolean }} accepted
 */
function reloadPage(tabId, q, accepted) {
  return withDebugger(tabId, async cmd => {
    const open = getDialog(tabId);
    if (open && open.type !== 'beforeunload') {
      return fail(`the page is showing a ${open.type} dialog; close it with action=dialog first`);
    }
    if (open && await answerDialog(tabId, cmd, { accept: true })) {
      accepted.yes = true;
      return {};
    }
    await cmd('Page.enable');
    await cmd('Page.reload', { ignoreCache: !!q.hard });
    return {};
  }, { allowDialog: true });
}

/**
 * reload, through CDP. A beforeunload "Reload site?" prompt is accepted, the one this reload raises and one left open
 * by an earlier location.reload(): the caller asked for the reload. Other dialogs are left to action=dialog. A browser
 * without a debugger reloads the tab itself (AC5); a tab that only blocks the debugger stays refused.
 * @param {number} tabId
 * @param {Query} q
 */
export async function reloadTab(tabId, q) {
  if (!HAS_DEBUGGER) {
    await browserReload(tabId, { bypassCache: !!q.hard });
    return afterNavigation(tabId, q);
  }
  const accepted = { yes: false };
  const off = onDebuggerEvent(({ tabId: t }, method, params) => {
    if (t !== tabId || method !== 'Page.javascriptDialogOpening' || params.type !== 'beforeunload') return;
    // acceptedBeforeunload is reported only for an accept that went through
    sendDebuggerCommand(tabId, 'Page.handleJavaScriptDialog', { accept: true })
      .then(() => { accepted.yes = true; }, () => {}); // swallow: not accepted, so not reported
  });
  try {
    const r = await reloadPage(tabId, q, accepted);
    if (isFailure(r)) return r;
    const out = await afterNavigation(tabId, q);
    return accepted.yes ? { ...out, acceptedBeforeunload: true } : out;
  } finally {
    off();
  }
}
