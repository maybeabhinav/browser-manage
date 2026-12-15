// @ts-check
// An action with its change report: the page before and after it (observe.js), the load it started, expect_*, and
// the result agents read (its key order is part of the contract).
import { sleep } from '../core/async.js';
import { fail, isFailure } from '../core/errors.js';
import { targetUrl } from '../core/urls.js';
import { getDialog } from '../platform/cdp.js';
import { getTab } from '../platform/tabs.js';
import { dialogQuote } from './dialog.js';
import { followNavigation } from './navigation.js';
import { observeAround } from './observe.js';
import { waitFor } from './wait.js';

/** @typedef {import('../core/errors.js').Failure} Failure */
/** @typedef {import('./observe.js').Watch} Watch */
/** @typedef {{ selector?: string, text?: string, urlContains?: string, gone: boolean }} Expectation */
/** @typedef {{ type: string, message?: string }} Dialog */
/**
 * What the report reads of a call: its change-report keys (browser_action's and browser_upload's payloads have them
 * alike), its action named
 * @typedef {Pick<import('../gen/contract.js').UploadFilesPayload, 'report' | 'waitUntil' | 'paint' | 'timeoutMs'
 *   | 'expectText' | 'expectSelector' | 'expectUrl' | 'expectGone'> & { action: string }} Call
 */
/**
 * @typedef {{ nav: boolean, timeoutMs: number, target?: string | null, actionKeys?: boolean,
 *   pause?: number }} ReportOpts
 */

// A DOM-fallback click that changed nothing: never retried by itself, since a retry could toggle something twice
export const NOTHING_CHANGED_WARNING = 'no visible change detected: if the click should have changed the page, '
  + 'retry with real=true or action=visible first; if it toggles state, check before retrying';

/**
 * act() with its change report. A click, key, dialog answer or upload that started a navigation waits for it the way
 * navigate does; expect_* is then waited for within what is left of timeoutMs (nav: navigations count their load in
 * it), never behind an open dialog. The result: ok, action, tab_id, url, title, ready (actionKeys; upload keeps its
 * own keys), then the action's own keys, then painted, tabClosed, changed (none with report=false) and expect. A
 * Failure from act is returned as it is; an expectation not met is a Failure that keeps changed. pause: a moment for
 * the page to react before the second look.
 * @param {number} tabId
 * @param {Call} q
 * @param {() => Promise<Record<string, any> | Failure>} act
 * @param {ReportOpts} opts
 */
export async function reportAround(tabId, q, act, { nav, timeoutMs, target, actionKeys = true, pause = 0 }) {
  // wait_until=none on a navigation: there is no new page to look at yet
  const report = q.report !== false && !(nav && q.waitUntil === 'none');
  const o = { nav, timeoutMs, actionKeys, pause, exp: expectation(q) };
  return observeAround(tabId, { report, target }, watch => reported(tabId, q, act, watch, o));
}

/**
 * @typedef {{ nav: boolean, timeoutMs: number, actionKeys: boolean, pause: number, exp: Expectation | null }} Steps
 */

/**
 * The steps inside the watch: act (and follow its load), expect_*, the second look, the result.
 * @param {number} tabId
 * @param {Call} q
 * @param {() => Promise<Record<string, any> | Failure>} act
 * @param {Watch} watch
 * @param {Steps} o
 */
async function reported(tabId, q, act, watch, o) {
  const acted = await actAndFollow(tabId, q, act, watch, o);
  if (isFailure(acted)) return acted;
  const { out, deadline } = acted;
  const checked = o.exp && await checkExpectation(tabId, q, o.exp, deadline);
  const { tab, changed } = await watch.changes({ loading: out.ready === 'loading' });
  if (checked && !checked.w.ok) {
    const { exp, w, dialog } = checked;
    return expectFailure({ action: q.action, exp, w, timeoutMs: o.timeoutMs, dialog, tab, changed });
  }
  const painted = checked?.w.painted ? true : out.painted;
  const { actionKeys } = o;
  return assemble({ action: q.action, tabId, out, tab, changed, painted, expect: checked?.expect, actionKeys });
}

/**
 * act(); a load it started (it isn't a navigation itself) waited for until the deadline; the pause. The action's
 * answer with the deadline (nav: counted from before act, so a navigation's load counts in it), or act's Failure.
 * @param {number} tabId
 * @param {Call} q
 * @param {() => Promise<Record<string, any> | Failure>} act
 * @param {Watch} watch
 * @param {Steps} o
 */
async function actAndFollow(tabId, q, act, watch, o) {
  const t0 = Date.now();
  let out = await act();
  if (isFailure(out)) return out;
  const deadline = (o.nav ? t0 : Date.now()) + o.timeoutMs;
  if (!o.nav && await startedLoad(tabId, q, out, watch)) out = await followNavigation(tabId, q, out, deadline);
  if (o.pause) await sleep(o.pause);
  return { out, deadline };
}

/**
 * Whether an action that isn't a navigation itself started one (the watch saw it, or the tab is loading) that the
 * result should wait for: not behind an open dialog, with wait_until=none, or once the tab closed.
 * @param {number} tabId
 * @param {Call} q
 * @param {Record<string, any>} out
 * @param {Watch} watch
 */
async function startedLoad(tabId, q, out, watch) {
  if (getDialog(tabId) || q.waitUntil === 'none' || out.tabClosed) return false;
  return watch.seen.navigated || (await getTab(tabId))?.status === 'loading';
}

/**
 * expect_*: the condition waited for after the action (wait.js waitFor's), or null.
 * @param {Call} q
 * @returns {Expectation | null}
 */
export function expectation(q) {
  const e = {
    selector: q.expectSelector || undefined, text: q.expectText || undefined, urlContains: q.expectUrl || undefined,
    gone: !!q.expectGone,
  };
  return e.selector || e.text || e.urlContains ? e : null;
}

/**
 * Wait for the expectation until deadline (not at all behind an open dialog): { w (waitFor's answer), dialog, expect }.
 * @param {number} tabId
 * @param {Call} q
 * @param {Expectation} exp
 * @param {number} deadline
 */
async function checkExpectation(tabId, q, exp, deadline) {
  const ms = Math.max(0, deadline - Date.now());
  const dialog = getDialog(tabId);
  /** @type {Record<string, any>} */
  const w = dialog ? { last: null } : await waitFor(tabId, { ...exp, timeoutMs: ms, paint: q.paint });
  const expect = w.ok ? { met: true, matched: w.matched, waited_ms: w.elapsedMs }
    : { met: false, last: w.last ?? null };
  return { w, dialog, expect, exp };
}

/**
 * An expectation that failed, as the error the agent hears: the action itself went through, so it must not be repeated
 * blindly. w is waitFor's answer (last: what the final poll saw); ms the timeout_ms budget; dialog: a JS dialog
 * blocking the page.
 * @param {string} what
 * @param {Expectation} e
 * @param {Record<string, any>} w
 * @param {number} ms
 * @param {Dialog | null | undefined} dialog
 */
export function expectError(what, e, w, ms, dialog) {
  const tail = `The ${what} was sent; don't repeat it blindly.`;
  if (dialog) {
    return `${what} done, but it opened a ${dialog.type} dialog ("${dialogQuote(dialog)}") that blocks the page, `
      + `so the expectation could not be checked; answer it with action=dialog. ${tail}`;
  }
  const unchecked = uncheckedReason(w);
  if (unchecked) {
    const why = String(unchecked).replace(/No tab with id: \d+\.?/, 'the tab closed');
    return `${what} done, but the expectation could not be checked: ${why}. ${tail}`;
  }
  const missed = missedParts(e, w.last).join(' and ') || 'the expectation was not met';
  return `${what} done, but ${missed} within ${ms}ms. ${tail}`;
}

/**
 * Why nothing was compared, or null: no answer at all (the tab closed), or every poll failed (a page that takes no
 * scripts).
 * @param {Record<string, any>} w
 */
function uncheckedReason(w) {
  if (!w.last) return w.error;
  return w.lastError && !Object.keys(w.last).length ? w.lastError : null;
}

/**
 * Each condition the last poll saw unmet, in words.
 * @param {Expectation} e
 * @param {Record<string, any>} last
 */
function missedParts(e, last) {
  const appear = e.gone ? 'disappear' : 'appear', match = e.gone ? 'disappear' : 'match';
  return [
    e.text && last.text !== !e.gone && `expect_text ${JSON.stringify(e.text)} did not ${appear}`,
    e.selector && last.selector !== !e.gone && `expect_selector ${JSON.stringify(e.selector)} did not ${match}`,
    e.urlContains && !last.url && `expect_url ${JSON.stringify(e.urlContains)} never matched the URL`,
  ].filter(Boolean);
}

/**
 * The result of an expectation not met: the error, what changed, what the last poll saw, where the tab is. Pure.
 * @param {{ action: string, exp: Expectation, w: Record<string, any>, timeoutMs: number,
 *   dialog?: Dialog | null, tab: chrome.tabs.Tab | null, changed?: Record<string, unknown> }} r
 */
export function expectFailure({ action, exp, w, timeoutMs, dialog, tab, changed }) {
  return fail(expectError(action, exp, w, timeoutMs, dialog), {
    ...(changed ? { changed } : {}), expect: { met: false, last: w.last ?? null },
    url: tab ? targetUrl(tab) : null, title: tab?.title,
  });
}

/**
 * A reported action's success, in the order agents read it: ok, action, tab_id, url, title, ready (actionKeys), the
 * action's own keys (out minus ok/url), then painted, tabClosed, changed, expect. tab: the tab after it (null once
 * gone). Pure.
 * @param {{ action: string, tabId: number, out: Record<string, any>, tab: chrome.tabs.Tab | null,
 *   changed?: Record<string, unknown>, painted?: unknown, expect?: Record<string, unknown>, actionKeys?: boolean }} r
 */
export function assemble({ action, tabId, out, tab, changed, painted, expect, actionKeys = true }) {
  const { ok, url, ...rest } = out;
  if (nothingClicked(action, rest, changed)) rest.warning = NOTHING_CHANGED_WARNING;
  const tail = {
    ...(painted != null ? { painted } : {}), ...(tab ? {} : { tabClosed: true }),
    ...(changed ? { changed } : {}), ...(expect ? { expect } : {}),
  };
  if (!actionKeys) return { ok: true, ...rest, ...tail };
  return { ok: true, ...actionHead(action, tabId, tab, url, rest.ready), ...rest, ...tail };
}

/**
 * A DOM-fallback click whose report saw no change at all.
 * @param {string} action
 * @param {Record<string, any>} rest
 * @param {Record<string, unknown> | undefined} changed
 */
const nothingClicked = (action, rest, changed) =>
  action === 'click' && /^dom-fallback/.test(rest.mode || '') && !!changed?.nothing;

/**
 * The keys every reported action's result starts with: action, tab_id, url, title, ready.
 * @param {string} action
 * @param {number} tabId
 * @param {chrome.tabs.Tab | null} tab
 * @param {unknown} url the action's own url (when the tab has none)
 * @param {unknown} ready the action's own ready
 */
function actionHead(action, tabId, tab, url, ready) {
  return {
    action, tab_id: tabId,
    url: tab ? targetUrl(tab) || url : null, title: tab?.title,
    ready: ready ?? (tab ? (tab.status === 'complete' ? 'complete' : 'loading') : undefined),
  };
}
