// @ts-check
// What a capture recorded, read back (readConsole, readNetwork): filtered, the newest limit, cleared on request; one
// response body while the capture is on. A tab with no capture gets one started (session.js).
import { BODY_CAP, BODY_FULL_CAP, LIMITS } from '../../gen/contract.js';
import { fail, isFailure, messageOf } from '../../core/errors.js';
import { HTTP_ERROR, clampTo } from '../../core/numbers.js';
import { withDebugger } from '../../platform/cdp.js';
import { isPageMessage } from './events.js';
import { STARTED_NOTE, STARTED_NOTE_NETWORK, STOPPED_NOTE, ensure } from './session.js';

/** @typedef {import('../../gen/contract.js').ReadConsolePayload} ReadConsolePayload */
/** @typedef {import('../../gen/contract.js').ReadNetworkPayload} ReadNetworkPayload */
/** @typedef {Record<string, any>} Entry */
/** @typedef {import('./events.js').Capture} Capture */

/**
 * The newest limit entries: 0 (or less) returns none, a missing limit the default (DB3).
 * @template T
 * @param {T[]} list
 * @param {unknown} limit
 */
const newest = (list, limit) => {
  const n = Math.round(clampTo(limit, LIMITS.READ_LIMIT));
  return n ? list.slice(-n) : []; // slice(-0) would be the whole list
};

/**
 * pattern: a case-insensitive regex, or a plain substring when it isn't a valid regex.
 * @param {unknown} pattern
 * @returns {(s: unknown) => boolean}
 */
function patternMatcher(pattern) {
  if (!pattern) return () => true;
  try {
    const re = new RegExp(String(pattern), 'i');
    return s => re.test(String(s || ''));
  } catch {
    // swallow: not a regex, so a substring
    const sub = String(pattern).toLowerCase();
    return s => String(s || '').toLowerCase().includes(sub);
  }
}

/**
 * readConsole (browser_read_console): the capture's console messages (the page's own only, unless pageOnly=false),
 * filtered, newest limit; clear empties the buffer and its dropped count (DB2).
 * @param {ReadConsolePayload} p
 */
export async function readConsole(p) {
  const { tabId } = p;
  if (typeof tabId !== 'number') return fail('tabId (number) required');
  const got = await ensure(tabId);
  return isFailure(got) ? got : messages(got, p);
}

/**
 * The capture's console messages as readConsole lists them.
 * @param {{ cap: Capture, started: boolean }} got
 * @param {ReadConsolePayload} p
 */
function messages({ cap, started }, p) {
  const { pattern, onlyErrors = false, limit = LIMITS.READ_LIMIT.value, clear = false, pageOnly = true } = p;
  const m = patternMatcher(pattern);
  const own = pageOnly ? cap.console.filter(isPageMessage) : cap.console;
  const hits = own.filter(e => (!onlyErrors || e.level === 'error') && (m(e.text) || m(e.url)));
  /** @type {Record<string, any>} */
  const out = {
    total: cap.console.length, matched: hits.length, dropped: cap.dropped.console, messages: newest(hits, limit),
  };
  if (pageOnly) out.hiddenNoise = cap.console.length - own.length;
  if (started) out.note = STARTED_NOTE;
  else if (!cap.active) out.note = STOPPED_NOTE;
  // The drops counted so far went with the buffer: the next read counts from here
  if (clear) {
    cap.console = [];
    cap.dropped.console = 0;
  }
  return out;
}

/**
 * A response body as text when its mime type is text-like, else as base64.
 * @param {string} body
 * @param {boolean} base64
 * @param {string | undefined} mime
 */
function decodeBody(body, base64, mime) {
  if (!base64) return { body };
  if (/^(text\/|application\/(json|javascript|xml|x-www-form-urlencoded))|\+json|\+xml/.test(mime || '')) {
    try {
      return { body: new TextDecoder().decode(Uint8Array.from(atob(body), c => c.charCodeAt(0))) };
    } catch {
      // swallow: not decodable as text, so it stays base64
    }
  }
  return { body, base64: true };
}

/**
 * One request's response body (only while capture is on: the browser drops bodies with it).
 * @param {number} tabId
 * @param {Capture} cap
 * @param {string} requestId
 * @param {unknown} full no cap beyond the worker's (out_path)
 */
async function responseBody(tabId, cap, requestId, full) {
  if (!cap.active) {
    return fail('Capture is stopped, and the browser drops response bodies with it. '
      + 'Start a capture (browser_debug action=start) and repeat the request.');
  }
  const e = cap.network.get(requestId);
  try {
    const r = await withDebugger(tabId, cmd => cmd('Network.getResponseBody', { requestId }));
    const { body, base64 } = decodeBody(r.body, r.base64Encoded, e?.mime);
    const bodyCap = full ? BODY_FULL_CAP : BODY_CAP;
    return {
      requestId, url: e?.url, status: e?.status, mime: e?.mime, base64: !!base64,
      length: body.length, truncated: body.length > bodyCap, body: body.slice(0, bodyCap),
    };
  } catch (err) {
    return fail(`no body for ${requestId}: ${messageOf(err)}`);
  }
}

/**
 * readNetwork (browser_read_network): the capture's requests, filtered, newest limit (clear empties them), or with
 * requestId one response body.
 * @param {ReadNetworkPayload} p
 */
export async function readNetwork(p) {
  const { tabId, requestId, full = false } = p;
  if (typeof tabId !== 'number') return fail('tabId (number) required');
  const got = await ensure(tabId);
  if (isFailure(got)) return got;
  if (requestId) return responseBody(tabId, got.cap, requestId, full);
  return requests(got, p);
}

/**
 * The capture's requests as readNetwork lists them (urlPattern, onlyFailed, the newest limit; clear empties them).
 * @param {{ cap: Capture, started: boolean }} got
 * @param {ReadNetworkPayload} p
 */
function requests({ cap, started }, p) {
  const { urlPattern, onlyFailed = false, limit = LIMITS.READ_LIMIT.value, clear = false } = p;
  const all = [...cap.network.values()];
  // onlyFailed: a request that failed, or answered with an HTTP error status (HTTP_ERROR or above)
  const failed = (/** @type {Entry} */ e) => e.error || e.status >= HTTP_ERROR;
  const hits = all.filter(e => (!urlPattern || (e.url || '').includes(urlPattern)) && (!onlyFailed || failed(e)));
  /** @type {Record<string, any>} */
  const out = {
    total: all.length, matched: hits.length, dropped: cap.dropped.network,
    requests: newest(hits, limit).map(({ _t0, ...e }) => e),
  };
  if (started) out.note = STARTED_NOTE_NETWORK;
  else if (!cap.active) out.note = `${STOPPED_NOTE} Response bodies are only available while capture is on.`;
  if (clear) {
    cap.network.clear();
    cap.dropped.network = 0;
  }
  return out;
}
