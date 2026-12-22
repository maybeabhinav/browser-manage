// @ts-check
// browser_download: fetch a URL with the page's own session (cookies, origin, Referer) and hand its bytes to the
// server, which writes the file. page mode (default): fetch() in the page's main world through run_script's path (the
// same allowlist check, frozen-tab wake, script log and result cap: services/evaluate.js), which also reaches blob:
// URLs the page made. extension mode, the fallback when the page's fetch throws (CORS, network: a TypeError) or the
// page can't run it (no debugger and its CSP refuses eval, a frozen tab): the service worker fetches with credentials
// (host permission <all_urls>), only from a host the script allowlist allows. Downloads a navigation starts (no
// downloads permission) and POST forms are not covered.
import { DOWNLOAD_MAX_BYTES, FIELDS_ROOM_BYTES, LIMITS } from '../gen/contract.js';
import { hostAllowed } from '../core/allowlist.js';
import { NOT_SCRIPTABLE, fail, isFailure } from '../core/errors.js';
import { HTTP_ERROR, MIB, TENTHS, clampTo } from '../core/numbers.js';
import { pageCall } from '../platform/cdp.js';
import { ISOLATED, runInPageMaybe } from '../platform/scripting.js';
import { requireTab } from '../platform/tabs.js';
import { allowlist, isScriptTimeout, runScriptCapped } from '../services/evaluate.js';
import { notFound, targetSelector, textMark } from '../services/targets.js';
import { linkTarget, markByText, pageDownload } from '../gen/page.js';

/** @typedef {import('../core/errors.js').Failure} Failure */
/** @typedef {import('../gen/contract.js').DownloadPayload} DownloadPayload */
/** @typedef {{ fallback: string }} Fallback */

const TARGETS = /** @type {const} */ (['url', 'selector', 'ref', 'text']);
// base64 turns every 3 bytes into 4 characters
const B64_IN = 3, B64_OUT = 4;
// The page's answer: the file's base64 plus a few short fields
const PAGE_ANSWER_CAP = Math.ceil(DOWNLOAD_MAX_BYTES / B64_IN) * B64_OUT + FIELDS_ROOM_BYTES;
// How much of an error a fallback quotes; how much of a text body an HTTP error quotes
const FALLBACK_QUOTE = 200;
const BODY_START_CHARS = 300;
// The most bytes those characters take in UTF-8 (a character is at most 4 bytes, and one of them is 2 UTF-16 units)
const UTF8_MAX_BYTES = 4;
// btoa's input is built this many bytes at a time
const B64_CHUNK = 0x8000;

/**
 * The URL of the element given by selector, ref or text (click's text rule: the clickable element a user means).
 * @param {number} tabId
 * @param {DownloadPayload} p
 * @returns {Promise<{ url: string } | Failure>}
 */
async function elementUrl(tabId, p) {
  if (p.text != null) {
    const { mark, release } = textMark(tabId);
    const m = await runInPageMaybe(tabId, markByText, [String(p.text), mark]);
    if (!m || m.error) return fail(m?.error || `no element with text "${p.text}"`);
    try {
      return await linkOf(tabId, m.selector, p, `the element with text "${p.text}"`);
    } finally {
      release();
    }
  }
  const sel = targetSelector(p);
  if (!sel) return fail(`bad ref: ${p.ref}`);
  // (without a ref, sel is the selector)
  return linkOf(tabId, sel, p, p.ref != null ? `ref ${p.ref}` : sel);
}

/**
 * The URL an element links to or loads (href, src, data), or why there is none.
 * @param {number} tabId
 * @param {string} sel
 * @param {DownloadPayload} p
 * @param {string} what the element, as the error names it
 */
async function linkOf(tabId, sel, p, what) {
  const r = await runInPageMaybe(tabId, linkTarget, [sel], ISOLATED);
  if (!r) return fail(NOT_SCRIPTABLE);
  if (r.error === 'not found') return fail(p.ref != null ? notFound(p) : `selector not found: ${sel}`);
  if (r.error === 'no url') {
    return fail(`${what} (<${r.tag}>) has no URL to fetch (no href, src or data): click it instead, `
      + 'then save what it loaded with browser_read_network request_id=… out_path=…');
  }
  return r.error ? fail(r.error) : r;
}

/**
 * A fetch's answer as download's result, or its failure (HTTP 400+, over the size limit: DL2).
 * @param {Record<string, any>} v
 * @param {string} mode
 * @param {string} url
 */
function finish(v, mode, url) {
  if (v.status >= HTTP_ERROR) {
    const fields = { status: v.status, bodyStart: v.bodyStart || '' };
    return fail(`GET ${v.url || url} returned ${v.status}; nothing written`, fields);
  }
  if (v.tooBig) {
    const cap = Math.floor(DOWNLOAD_MAX_BYTES / (MIB / TENTHS)) / TENTHS;
    const size = v.stopped ? `at least ${v.tooBig} bytes (the read stopped there)` : `${v.tooBig} bytes`;
    return fail(`${url} is ${size}, over the ${cap} MB limit; nothing written`, { status: v.status });
  }
  return {
    status: v.status, mime: v.mime, url: v.url || url, disposition: v.disposition || null, bytes: v.bytes, b64: v.b64,
    mode,
  };
}

/**
 * A fetch that ran out of the caller's budget (named: the budget, not what was left of it).
 * @param {string} url
 * @param {number} ms
 */
const timedOut = (url, ms) => fail(`fetching ${url} timed out after ${ms}ms; nothing written `
  + `(timeout_ms goes up to ${LIMITS.DOWNLOAD_TIMEOUT_MS.max})`);

/**
 * page mode: download's result, a failure to stop at (allowlist, the page script's own timeout, HTTP 400+), or
 * { fallback: why } for extension mode to try (any other timeout on its way: an attach, a host check). ms: what is left
 * of the caller's budget.
 * @param {number} tabId
 * @param {string} url
 * @param {number} ms
 * @param {number} budgetMs
 * @returns {Promise<Record<string, any> | Fallback>}
 */
async function pageMode(tabId, url, ms, budgetMs) {
  const r = await runScriptCapped(tabId, pageCall(pageDownload, url, DOWNLOAD_MAX_BYTES), ms, PAGE_ANSWER_CAP);
  if (isFailure(r)) {
    if (r.allowlist) return r;
    if (isScriptTimeout(r)) return timedOut(url, budgetMs);
    return { fallback: r.error.split('\n')[0].slice(0, FALLBACK_QUOTE) };
  }
  const v = r.result;
  if (!v || typeof v !== 'object' || r.truncated) return { fallback: 'the page gave no usable answer' };
  if (v.fetchError) return { fallback: v.fetchError };
  return finish(v, 'page', url);
}

/**
 * Bytes as base64.
 * @param {Uint8Array} bytes
 */
const toBase64 = bytes => {
  const native = /** @type {any} */ (bytes).toBase64;
  if (native) return native.call(bytes);
  let s = '';
  for (let i = 0; i < bytes.length; i += B64_CHUNK) {
    s += String.fromCharCode.apply(null, /** @type {any} */ (bytes.subarray(i, i + B64_CHUNK)));
  }
  return btoa(s);
};

/**
 * extension mode: the service worker's own fetch, with the browser's cookies for that site (blob: URLs exist only in
 * the page). { fallbackError } when the fetch itself failed. ms: what is left of the caller's budget.
 * @param {string} url
 * @param {number} ms
 * @param {number} budgetMs
 */
async function extensionMode(url, ms, budgetMs) {
  const u = new URL(url);
  if (u.protocol === 'blob:') return { fallbackError: 'a blob: URL exists only inside the page that made it' };
  const refused = await notAllowed(u);
  if (refused) return refused;
  return fetchBytes(url, ms).catch(e => fetchFailed(e, url, budgetMs));
}

/**
 * The extension's fetch threw: out of time (the caller's budget named), or { fallbackError }.
 * @param {any} e
 * @param {string} url
 * @param {number} budgetMs
 */
function fetchFailed(e, url, budgetMs) {
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return timedOut(url, budgetMs);
  return { fallbackError: String(e?.message || e) };
}

/**
 * The extension fetches only from a host the script allowlist allows (a data: URL has none): the refusal, or null.
 * @param {URL} url
 */
async function notAllowed({ protocol, hostname: host }) {
  if (protocol === 'data:') return null;
  const list = await allowlist.get();
  if (hostAllowed(host, list)) return null;
  return fail(`Domain '${host}' is not in the script allowlist, so the extension does not fetch from it either. `
    + 'Add it from the extension popup (Script allowlist).', { allowlist: list });
}

/**
 * The refusal when redirects ended on a host off the allowlist, or null. That host was asked (fetch can't stop at a
 * redirect and say where it goes), but nothing it answered is read or given back.
 * @param {Response} r
 * @param {string} url the one fetched
 */
async function redirectRefused(r, url) {
  const refused = await notAllowed(new URL(r.url || url));
  if (refused) r.body?.cancel().catch(() => {}); // swallow: the answer is already decided; the connection just closes
  return refused;
}

/**
 * The fetch itself: download's result or failure (a redirect off the allowlist, HTTP 400+, over the size limit
 * before or after reading).
 * @param {string} url
 * @param {number} ms
 */
async function fetchBytes(url, ms) {
  const r = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(ms) });
  const refused = await redirectRefused(r, url);
  if (refused) return refused;
  const mime = (r.headers.get('content-type') || '').split(';')[0].trim();
  const head = { status: r.status, mime, url: r.url || url, disposition: r.headers.get('content-disposition') };
  if (r.status >= HTTP_ERROR) {
    const bodyStart = /^text\/|json|xml/.test(mime) ? await textStart(r) : '';
    return finish({ ...head, bodyStart }, 'extension', url);
  }
  const len = Number(r.headers.get('content-length'));
  if (len > DOWNLOAD_MAX_BYTES) return finish({ ...head, tooBig: len }, 'extension', url);
  const body = await readCapped(r, DOWNLOAD_MAX_BYTES);
  if (body.stopped) return finish({ ...head, tooBig: body.n, stopped: true }, 'extension', url);
  if (body.n > DOWNLOAD_MAX_BYTES) return finish({ ...head, tooBig: body.n }, 'extension', url);
  return finish({ ...head, bytes: body.n, b64: base64Of(body.chunks) }, 'extension', url);
}

/**
 * A response's body, read as it arrives: its chunks and their length, the read stopped once more than max bytes
 * came, so a big body is never held whole in the worker, whatever its Content-Length said (none, a wrong one, or the
 * compressed size). Page mode's reader (page-src/lib/body.js) follows the same rule.
 * @param {Response} r
 * @param {number} max
 * @returns {Promise<{ chunks: Uint8Array[], n: number, stopped: boolean }>}
 */
async function readCapped(r, max) {
  if (!r.body) { // a body-less answer (204, 304)
    const bytes = new Uint8Array(await r.arrayBuffer());
    return { chunks: [bytes], n: bytes.length, stopped: false };
  }
  const reader = r.body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let n = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    n += next.value.length;
    chunks.push(next.value);
    if (n > max) {
      reader.cancel().catch(() => {}); // swallow: the answer is already decided; the connection just closes
      return { chunks, n, stopped: true };
    }
  }
  return { chunks, n, stopped: false };
}

/**
 * The start of a text body (an HTTP error's, quoted): its first BODY_START_CHARS characters, read no further.
 * @param {Response} r
 */
async function textStart(r) {
  const { chunks } = await readCapped(r, BODY_START_CHARS * UTF8_MAX_BYTES);
  const utf8 = new TextDecoder();
  return (chunks.map(c => utf8.decode(c, { stream: true })).join('') + utf8.decode()).slice(0, BODY_START_CHARS);
}

/**
 * Chunks' bytes, in order, as one base64 text, without joining them into one copy first: each chunk is encoded up to
 * a multiple of 3 bytes, its last 1-2 bytes carried into the next.
 * @param {Uint8Array[]} chunks
 */
function base64Of(chunks) {
  let out = '';
  /** @type {number[]} */
  let carry = [];
  for (const c of chunks) {
    let at = 0;
    if (carry.length) {
      at = Math.min(B64_IN - carry.length, c.length);
      carry.push(...c.subarray(0, at));
      if (carry.length < B64_IN) continue;
      out += toBase64(Uint8Array.from(carry));
    }
    const whole = at + Math.floor((c.length - at) / B64_IN) * B64_IN;
    out += toBase64(c.subarray(at, whole));
    carry = [...c.subarray(whole)];
  }
  return out + (carry.length ? toBase64(Uint8Array.from(carry)) : '');
}

/**
 * What the caller gave to download: a failure unless exactly one of url, selector, ref, text.
 * @param {DownloadPayload} p
 */
function badTargets(p) {
  const given = TARGETS.filter(k => p[k] != null && p[k] !== '');
  if (given.length === 1) return null;
  if (!given.length) return fail('download needs url, selector, ref or text');
  return fail(`give exactly one of url, selector, ref, text (got ${given.join(' and ')})`);
}

/**
 * download (browser_download): exactly one of url (absolute, relative to the page, blob: or data:), selector, ref,
 * text. One budget for finding the element and both modes (DL1): the server's wait is timeout_ms plus a little, not
 * twice it. Each step gets what is left of it (at least 1s: a step is never started with no time at all).
 * @param {DownloadPayload} p
 */
export async function download(p) {
  const { tabId } = p;
  if (typeof tabId !== 'number') return fail('tabId (number) required');
  const bad = badTargets(p);
  if (bad) return bad;
  const timeoutMs = clampTo(p.timeoutMs, LIMITS.DOWNLOAD_TIMEOUT_MS);
  const end = Date.now() + timeoutMs;
  const left = () => Math.max(1000, end - Date.now());
  const target = p.url != null ? { url: String(p.url) } : await elementUrl(tabId, p);
  if (isFailure(target)) return target;
  const tab = await requireTab(tabId);
  let url;
  try {
    url = new URL(target.url, tab.url || undefined).href;
  } catch {
    return fail(`bad url ${JSON.stringify(target.url)}: absolute, relative to the page, blob: or data:`);
  }
  const page = await pageMode(tabId, url, left(), timeoutMs);
  if (!('fallback' in page)) return page;
  const ext = await extensionMode(url, left(), timeoutMs);
  if ('fallbackError' in ext) {
    return fail(`fetching ${url} failed in the page (${page.fallback}) and from the extension (${ext.fallbackError}); `
      + 'nothing written');
  }
  return ext;
}
