// --- Page reading (read_page / find / page text) and wait_for ---
// Reading runs through chrome.scripting in the isolated world: no debugger needed, so it works on hidden
// tabs, on tabs where another extension's frame blocks the debugger, and never flashes the infobar.
import { inPage, NOT_SCRIPTABLE } from './cdp.js';
import { snapshotPage, pageText, waitProbe } from './page.js';
import { targetSelector, notFound } from './target.js';
import { needsFrames, pumpOnce } from './observe.js';
import { sleep, clampNumber, isTimeout, CDP_TIMEOUT_MS } from './util.js';

const WAIT_POLL_MS = 200;
const WAIT_MAX_MS = 60000;

const isolated = (tabId, func, args) => inPage(tabId, func, args, CDP_TIMEOUT_MS, 'ISOLATED');

export async function readPage(tabId, p = {}) {
  if (typeof tabId !== 'number') return { error: 'tabId (number) required' };
  const filter = p.filter === 'all' ? 'all' : 'interactive';
  const r = await isolated(tabId, snapshotPage, [{ mode: 'tree', filter, maxChars: p.maxChars || 30000, ref: p.ref ?? null }]);
  return r ?? { error: NOT_SCRIPTABLE };
}

export async function findInPage(tabId, query) {
  if (typeof tabId !== 'number' || !query) return { error: 'tabId (number) and query required' };
  const r = await isolated(tabId, snapshotPage, [{ mode: 'find', query }]);
  return r ?? { error: NOT_SCRIPTABLE };
}

const PAGE_TEXT_MAX_CHARS = 8000;
// A fixed 8s timed out on big pages; the caller can give up to a minute
const PAGE_TEXT_TIMEOUT_MS = 15000;

// get_page_text: p.selector or p.ref scopes it, p.offset/p.maxChars page through it (100..100000 chars at a time)
export async function getPageText(tabId, p = {}) {
  if (typeof tabId !== 'number') return { error: 'tabId (number) required' };
  const selector = targetSelector(p);
  if (p.ref != null && !selector) return { error: `bad ref: ${p.ref}` };
  const maxChars = Math.round(clampNumber(p.maxChars, 100, 100000, PAGE_TEXT_MAX_CHARS));
  const offset = Math.round(clampNumber(p.offset, 0, Number.MAX_SAFE_INTEGER, 0));
  const timeoutMs = clampNumber(p.timeoutMs, 1000, 60000, PAGE_TEXT_TIMEOUT_MS);
  let r;
  try {
    const scope = p.ref != null ? ` (ref ${p.ref})` : ' (selector)';
    r = await inPage(tabId, pageText, [{ selector, scope, offset, maxChars }], timeoutMs, 'ISOLATED');
  } catch (e) {
    if (!isTimeout(e)) throw e;
    return {
      error: `reading the page text timed out after ${timeoutMs}ms (a big or busy page); `
        + 'pass selector for a smaller part of it, or a larger timeout_ms',
    };
  }
  if (r?.notFound) {
    const why = `selector not found: ${selector} (the page has ${r.pageChars} chars without a selector)`;
    return { error: p.ref != null ? notFound(p) : why };
  }
  return r ?? { error: NOT_SCRIPTABLE };
}

// Polls from here rather than in-page: hidden tabs throttle page timers (down to once a minute),
// and a navigation mid-wait would kill an in-page loop. A hidden tab gets one pumped frame per poll (p.paint, default
// on; painted says whether any was made): content that renders on the next frame or when seen (lazy lists) never
// appears in a tab without frames
export async function waitFor(tabId, p = {}) {
  if (typeof tabId !== 'number') return { error: 'tabId (number) required' };
  const selector = targetSelector(p);
  const { text, urlContains } = p;
  if (!selector && !text && !urlContains) return { error: 'wait_for needs selector, ref, text or url_contains' };
  const gone = !!p.gone;
  // A timeout that isn't a number (NaN would never be reached, so the poll ran forever) gets the default
  const timeout = clampNumber(p.timeoutMs, 0, WAIT_MAX_MS, 10000);
  const want = [selector && `selector ${selector}`, text && `text "${text}"`, urlContains && `url containing "${urlContains}"`]
    .filter(Boolean).join(' and ');
  const t0 = Date.now();
  const pump = p.paint !== false && await needsFrames(tabId).catch(() => false);
  // lastError: why the latest poll failed (null once one went through)
  let last = {}, lastError, painted = false, pumpFailures = 0;
  for (;;) {
    try {
      const url = (await chrome.tabs.get(tabId)).url || '';
      const probe = selector || text ? await isolated(tabId, waitProbe, [{ selector, text }]) : {};
      if (probe?.error) return { error: probe.error };
      last = { ...(probe || {}), ...(urlContains ? { url: url.includes(urlContains) } : {}) };
      lastError = null;
      // url is never inverted by `gone`: it's a "navigated there" condition
      const ok = (!selector || last.selector === !gone) && (!text || last.text === !gone) && (!urlContains || last.url);
      if (ok) return { ok: true, matched: `${gone ? 'gone: ' : ''}${want}`, elapsedMs: Date.now() - t0, url, painted };
    } catch (e) {
      if (/No tab with id/.test(e.message)) return { error: e.message };
      // page mid-navigation (frame gone / not yet scriptable): keep polling, but keep the reason: a page that never
      // takes scripts (an error page) fails every poll, and the timeout must say so rather than "not found"
      lastError = e.message;
    }
    if (Date.now() - t0 >= timeout) {
      // Nothing was checked at all: the reason, not just the timeout
      const unchecked = lastError && !Object.keys(last).length ? `; the page could not be checked: ${lastError}` : '';
      return {
        error: `timed out after ${timeout}ms waiting for ${gone ? 'gone: ' : ''}${want}${unchecked}`,
        last, elapsedMs: Date.now() - t0, painted,
        ...(lastError ? { lastError } : {}),
      };
    }
    // Three pumps in a row that failed (the debugger is refused here): stop asking
    if (pump && pumpFailures < 3) {
      if (await pumpOnce(tabId)) { painted = true; pumpFailures = 0; } else pumpFailures++;
    }
    await sleep(WAIT_POLL_MS);
  }
}
