// --- browser_download: fetch a URL with the page's own session (cookies, origin, Referer) and hand its bytes to the
// server, which writes the file ---
// page mode (default): fetch() in the page's main world through run_script's path (the same allowlist check, frozen-tab
// wake, script log and result cap), which also reaches blob: URLs the page made. extension mode, the fallback when the
// page's fetch throws (CORS, network: a TypeError) or the page can't run it (no debugger and its CSP refuses eval, a
// frozen tab): the service worker fetches with credentials (host permission <all_urls>), only from a host the script
// allowlist allows. Downloads a navigation starts (no downloads permission) and POST forms are not covered
import { inPage, pageCall } from './cdp.js';
import { markByText, unmarkText, linkTarget, pageDownload } from './page.js';
import { runScriptCapped, hostAllowed } from './script.js';
import { clampNumber, CDP_TIMEOUT_MS } from './util.js';
import { SCRIPT_ALLOWLIST_DEFAULT } from './shared.js';
import { targetSelector, notFound } from './target.js';

const DOWNLOAD_TIMEOUT_MS = 30000;
const DOWNLOAD_TIMEOUT_MAX_MS = 90000;
// The file itself. Its base64 (4/3 of it) plus a few short fields cross to the server in one native message, which the
// browser caps at 64 MiB: (64 MiB - 64 KiB for the fields) * 3/4 = 50282496, about 47.9 MiB (tools/download.py has the
// same; test_extension_drift checks)
const DOWNLOAD_MAX_BYTES = 50282496;
// The page's answer: that base64 plus a few short fields
const PAGE_ANSWER_CAP = Math.ceil(DOWNLOAD_MAX_BYTES / 3) * 4 + 64 * 1024;
const TARGETS = ['url', 'selector', 'ref', 'text'];

// The URL of the element given by selector, ref or text (click's text rule: the clickable element a user means)
async function elementUrl(tabId, p) {
  if (p.text != null) {
    const mark = `data-bm-text-${crypto.randomUUID().slice(0, 8)}`;
    const m = await inPage(tabId, markByText, [String(p.text), mark]);
    if (!m || m.error) return { error: m?.error || `no element with text "${p.text}"` };
    try {
      return await linkOf(tabId, m.selector, p, `the element with text "${p.text}"`);
    } finally {
      inPage(tabId, unmarkText, [mark]).catch(() => {});
    }
  }
  const sel = targetSelector(p);
  if (!sel) return { error: `bad ref: ${p.ref}` };
  return linkOf(tabId, sel, p, p.ref != null ? `ref ${p.ref}` : p.selector);
}

async function linkOf(tabId, sel, p, what) {
  const r = await inPage(tabId, linkTarget, [sel], CDP_TIMEOUT_MS, 'ISOLATED');
  if (!r) return { error: 'page returned nothing (not scriptable: browser/extension page?)' };
  if (r.error === 'not found') return { error: p.ref != null ? notFound(p) : `selector not found: ${sel}` };
  if (r.error === 'no url') {
    return {
      error: `${what} (<${r.tag}>) has no URL to fetch (no href, src or data): click it instead, `
        + 'then save what it loaded with browser_read_network request_id=… out_path=…',
    };
  }
  return r;
}

// A fetch's answer as download's result, or its error (HTTP 400+, over the size limit)
function finish(v, mode, url) {
  if (v.status >= 400) {
    return { error: `GET ${v.url || url} returned ${v.status}; nothing written`, status: v.status, bodyStart: v.bodyStart || '' };
  }
  if (v.tooBig) {
    const cap = Math.floor(DOWNLOAD_MAX_BYTES / 104857.6) / 10;
    return { error: `${url} is ${v.tooBig} bytes, over the ${cap} MB limit; nothing written`, status: v.status };
  }
  return { status: v.status, mime: v.mime, url: v.url || url, disposition: v.disposition || null, bytes: v.bytes, b64: v.b64, mode };
}

const timedOut = (url, ms) => ({
  error: `fetching ${url} timed out after ${ms}ms; nothing written (timeout_ms goes up to ${DOWNLOAD_TIMEOUT_MAX_MS})`,
});

// page mode: download's result, an error to stop at (allowlist, a timeout, HTTP 400+), or
// { fallback: why } for extension mode to try. ms: what is left of the caller's budget; a timeout names the budget
async function pageMode(tabId, url, ms, budgetMs) {
  const r = await runScriptCapped(tabId, pageCall(pageDownload, url, DOWNLOAD_MAX_BYTES), ms, PAGE_ANSWER_CAP);
  if (r.allowlist) return r;
  if (r.error) return /timed out/.test(r.error) ? timedOut(url, budgetMs) : { fallback: r.error.split('\n')[0].slice(0, 200) };
  const v = r.result;
  if (!v || typeof v !== 'object' || r.truncated) return { fallback: 'the page gave no usable answer' };
  if (v.fetchError) return { fallback: v.fetchError };
  return finish(v, 'page', url);
}

const toBase64 = bytes => {
  if (bytes.toBase64) return bytes.toBase64();
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

// extension mode: the service worker's own fetch, with the browser's cookies for that site. { fallbackError } when the
// fetch itself failed. ms: what is left of the caller's budget; a timeout names the budget
async function extensionMode(url, ms, budgetMs) {
  const u = new URL(url);
  if (u.protocol === 'blob:') return { fallbackError: 'a blob: URL exists only inside the page that made it' };
  if (u.protocol !== 'data:') {
    const { scriptAllowlist = SCRIPT_ALLOWLIST_DEFAULT } = await chrome.storage.local.get('scriptAllowlist');
    if (!hostAllowed(u.hostname, scriptAllowlist)) {
      return {
        error: `Domain '${u.hostname}' is not in the script allowlist, so the extension does not fetch from it either. `
          + 'Add it from the extension popup (Script allowlist).',
        allowlist: scriptAllowlist,
      };
    }
  }
  try {
    const r = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(ms) });
    const mime = (r.headers.get('content-type') || '').split(';')[0].trim();
    const head = { status: r.status, mime, url: r.url || url, disposition: r.headers.get('content-disposition') };
    if (r.status >= 400) {
      return finish({ ...head, bodyStart: /^text\/|json|xml/.test(mime) ? (await r.text()).slice(0, 300) : '' }, 'extension', url);
    }
    const len = Number(r.headers.get('content-length'));
    if (len > DOWNLOAD_MAX_BYTES) return finish({ ...head, tooBig: len }, 'extension', url);
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (bytes.length > DOWNLOAD_MAX_BYTES) return finish({ ...head, tooBig: bytes.length }, 'extension', url);
    return finish({ ...head, bytes: bytes.length, b64: toBase64(bytes) }, 'extension', url);
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return timedOut(url, budgetMs);
    return { fallbackError: String(e?.message || e) };
  }
}

// browser_download: exactly one of p.url (absolute, relative to the page, blob: or data:), p.selector, p.ref, p.text
export async function download(tabId, p = {}) {
  if (typeof tabId !== 'number') return { error: 'tabId (number) required' };
  const given = TARGETS.filter(k => p[k] != null && p[k] !== '');
  if (given.length !== 1) {
    if (!given.length) return { error: 'download needs url, selector, ref or text' };
    return { error: `give exactly one of url, selector, ref, text (got ${given.join(' and ')})` };
  }
  // One budget for finding the element and both modes: the server's wait is timeout_ms plus a little, not twice it.
  // Each step gets what is left of it (at least 1s: a step is never started with no time at all)
  const timeoutMs = clampNumber(p.timeoutMs, 1000, DOWNLOAD_TIMEOUT_MAX_MS, DOWNLOAD_TIMEOUT_MS);
  const end = Date.now() + timeoutMs;
  const left = () => Math.max(1000, end - Date.now());
  const target = p.url != null ? { url: String(p.url) } : await elementUrl(tabId, p);
  if (target.error) return target;
  const tab = await chrome.tabs.get(tabId);
  let url;
  try {
    url = new URL(target.url, tab.url || undefined).href;
  } catch {
    return { error: `bad url ${JSON.stringify(target.url)}: absolute, relative to the page, blob: or data:` };
  }
  const page = await pageMode(tabId, url, left(), timeoutMs);
  if (!page.fallback) return page;
  const ext = await extensionMode(url, left(), timeoutMs);
  if (ext.fallbackError) {
    return {
      error: `fetching ${url} failed in the page (${page.fallback}) and from the extension (${ext.fallbackError}); nothing written`,
    };
  }
  return ext;
}
