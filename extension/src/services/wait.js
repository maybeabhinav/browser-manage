// @ts-check
// wait_for (and browser_action's expect_*): polls from the worker rather than in-page, since hidden tabs throttle page
// timers (down to once a minute) and a navigation mid-wait would kill an in-page loop. The text test is the page's
// one matcher (the same as click text=), through waitProbe.
import { CDP_MS, LIMITS } from '../gen/contract.js';
import { sleep } from '../core/async.js';
import { fail, messageOf } from '../core/errors.js';
import { clampTo } from '../core/numbers.js';
import { runInPageMaybe } from '../platform/scripting.js';
import { requireTab } from '../platform/tabs.js';
import { waitProbe } from '../gen/page.js';
import { needsFrames, pumpOnce } from './paint.js';
import { badRef, targetSelector } from './targets.js';

/**
 * @typedef {{ tabId?: unknown, selector?: string | null, ref?: unknown, text?: string | null,
 *   urlContains?: string | null, gone?: unknown, timeoutMs?: unknown, paint?: unknown }} WaitParams
 * @typedef {{ selector?: boolean, text?: boolean, url?: boolean }} Probe
 */

const WAIT_POLL_MS = 200;
const ISOLATED = Object.freeze({ ms: CDP_MS, world: /** @type {const} */ ('ISOLATED') });
// Pumps in a row that failed (the debugger is refused here): stop asking
const PUMP_MAX_FAILURES = 3;

/**
 * Wait until the page shows (or, gone=true, no longer shows) the selector/ref and the text, and the tab's URL contains
 * urlContains (never inverted: it's a "navigated there" condition). A hidden tab gets one pumped frame per poll
 * (paint, default on; `painted` says whether any was made): content that renders on the next frame or when seen (lazy
 * lists) never appears in a tab without frames. A probe that fails mid-navigation is retried; its error is kept as
 * lastError while nothing was compared since, and a page that never takes scripts says so at the timeout.
 * @param {unknown} tabId
 * @param {WaitParams} [p]
 */
export async function waitFor(tabId, p = {}) {
  if (typeof tabId !== 'number') return fail('tabId (number) required');
  // A ref without digits is refused (TG2), also beside text or url_contains: the wait must not run on those alone
  const bad = badRef(p);
  if (bad) return fail(bad);
  const selector = targetSelector(p);
  const { text, urlContains } = p;
  if (!selector && !text && !urlContains) return fail('wait_for needs selector, ref, text or url_contains');
  const t0 = Date.now();
  const w = {
    tabId, selector, text, urlContains, gone: !!p.gone,
    want: `${p.gone ? 'gone: ' : ''}${wanted(selector, text, urlContains)}`,
    // A timeout that isn't a number (NaN would never be reached, so the poll ran forever) gets the default
    timeout: clampTo(p.timeoutMs, LIMITS.WAIT_TIMEOUT_MS),
    // swallow: a gone tab is reported by the first poll
    pump: p.paint !== false && await needsFrames(tabId).catch(() => false),
  };
  return poll(w, t0);
}

/**
 * What is waited for, in words ("selector #a and text \"Saved\"").
 * @param {string | null | undefined} selector
 * @param {string | null | undefined} text
 * @param {string | null | undefined} urlContains
 */
const wanted = (selector, text, urlContains) => [
  selector && `selector ${selector}`, text && `text "${text}"`, urlContains && `url containing "${urlContains}"`,
].filter(Boolean).join(' and ');

/**
 * @typedef {{ tabId: number, selector: string | null | undefined, text?: string | null, urlContains?: string | null,
 *   gone: boolean, want: string, timeout: number, pump: boolean }} Wait
 * @typedef {{ last: Probe, lastError: string | null | undefined, painted: boolean, pumpFailures: number }} Polls
 */

/**
 * Poll until matched, a probe answers with an error, the tab is gone, or the timeout.
 * @param {Wait} w
 * @param {number} t0
 */
async function poll(w, t0) {
  /** @type {Polls} */
  const st = { last: {}, lastError: undefined, painted: false, pumpFailures: 0 };
  for (;;) {
    const done = await look(w, t0, st);
    if (done) return done;
    if (Date.now() - t0 >= w.timeout) return timedOut(w, t0, st);
    await pump(w, st);
    await sleep(WAIT_POLL_MS);
  }
}

/**
 * One poll: the answer when it ends the wait (matched, or a failure), else null (st updated).
 * @param {Wait} w
 * @param {number} t0
 * @param {Polls} st
 */
async function look(w, t0, st) {
  try {
    const { url, probe } = await probeOnce(w);
    if (probe?.error) return fail(String(probe.error));
    st.last = { ...(probe || {}), ...(w.urlContains ? { url: url.includes(w.urlContains) } : {}) };
    st.lastError = null;
    if (!matched(w, st.last)) return null;
    return { ok: true, matched: w.want, elapsedMs: Date.now() - t0, url, painted: st.painted };
  } catch (e) {
    // swallow: a gone tab ends the wait (failure); any other probe error is kept as lastError and polled again
    const message = messageOf(e);
    if (/No tab with id/.test(message)) return fail(message);
    // Page mid-navigation (frame gone / not yet scriptable): keep polling, but keep the reason: a page that never
    // takes scripts (an error page) fails every poll, and the timeout must say so rather than "not found"
    st.lastError = message;
    return null;
  }
}

/**
 * One pumped frame for a hidden tab; three pumps in a row that failed (the debugger is refused here) stop it.
 * @param {Wait} w
 * @param {Polls} st
 */
async function pump(w, st) {
  if (!w.pump || st.pumpFailures >= PUMP_MAX_FAILURES) return;
  if (await pumpOnce(w.tabId)) {
    st.painted = true;
    st.pumpFailures = 0;
  } else st.pumpFailures++;
}

/**
 * One look: the tab's url, and the page's answer for the selector and text (none needed for url_contains alone).
 * @param {Wait} w
 */
async function probeOnce(w) {
  const url = (await requireTab(w.tabId)).url || '';
  const probe = w.selector || w.text
    ? await runInPageMaybe(w.tabId, waitProbe, [{ selector: w.selector, text: w.text }], ISOLATED)
    : {};
  return { url, probe };
}

/**
 * @param {Wait} w
 * @param {Probe} last
 */
const matched = (w, last) => (!w.selector || last.selector === !w.gone) && (!w.text || last.text === !w.gone)
  && (!w.urlContains || !!last.url);

/**
 * The timeout's failure: what the last poll saw, and (nothing was checked at all) why the page couldn't be.
 * @param {Wait} w
 * @param {number} t0
 * @param {Polls} st
 */
function timedOut(w, t0, { last, lastError, painted }) {
  const unchecked = lastError && !Object.keys(last).length ? `; the page could not be checked: ${lastError}` : '';
  return fail(`timed out after ${w.timeout}ms waiting for ${w.want}${unchecked}`, {
    last, elapsedMs: Date.now() - t0, painted, ...(lastError ? { lastError } : {}),
  });
}
