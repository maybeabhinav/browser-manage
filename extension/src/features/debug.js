// @ts-check
// Console + network capture for a tab over a pinned debugger session (debugCapture, readConsole, readNetwork). CDP
// events are folded into per-tab ring buffers; the "debugging this browser" infobar stays visible while a capture is
// on.
import {
  BODY_CAP, BODY_FULL_CAP, CAPTURE_LOAD_WAIT_MS, DEBUG_BUFFER_CAP, DURATION_MAX_MS, LIMITS,
} from '../gen/contract.js';
import { serialByKey, sleep } from '../core/async.js';
import { debuggerRefusal, fail, isDebuggerUnavailable, isFailure, messageOf } from '../core/errors.js';
import { clampTo } from '../core/numbers.js';
import { onDebuggerEvent, onDetach, pin, unpin, withDebugger } from '../platform/cdp.js';
import { onTabEvent, waitForComplete } from '../platform/tabs.js';
import { stillLoading } from '../services/navigation.js';

/** @typedef {import('../core/errors.js').Failure} Failure */
/** @typedef {Record<string, any>} Payload */
/** @typedef {Record<string, any>} Entry */
/**
 * @typedef {{ startedAt: number, active: boolean, console: Entry[], network: Map<string, Entry>,
 *   dropped: { console: number, network: number }, endedAt?: number }} Capture
 */

// tabId -> capture. A stopped capture keeps its buffers (active=false) so it can still be read after the session is
// released and the infobar is gone; it's replaced by the next start, dropped when the tab closes
/** @type {Map<number, Capture>} */
const captures = new Map();
const STARTED_NOTE = 'Capture started just now: only what was logged before this (console) is here. Reproduce, then '
  + 'read again.';
const STARTED_NOTE_NETWORK = 'Capture started just now: only what was logged before this (nothing for network) is '
  + 'here. Reproduce, then read again.';
const STOPPED_NOTE = 'Capture is stopped: showing what it recorded. browser_debug action=start begins a new one.';
// Right after a reload the status can still read 'complete' for the page being left
const RELOAD_COMMIT_MS = 300;
// Start and stop run one at a time per tab: two starts racing past the "already on" check would both pin, and the
// single stop leaves one pin behind (infobar forever, no idle detach)
const serial = serialByKey();
const OWNER = 'capture';
const MS_PER_S = 1000;
// onlyFailed: a request that failed, or answered with this status or above
const HTTP_ERROR = 400;

/** @param {number} [now] */
export function newCapture(now = Date.now()) {
  return { startedAt: now, active: true, console: [], network: new Map(), dropped: { console: 0, network: 0 } };
}

// Not the page's own output: other extensions' scripts, DevTools hook banners, and the browser's interventions /
// tracking-prevention notices
const EXTENSION_URL = /^(chrome-extension|extension|moz-extension):\/\//;
const NOISE_TEXT = /React DevTools|Redux DevTools|__REACT_DEVTOOLS|Tracking Prevention/i;

/** @param {Record<string, any>} e */
export function isPageMessage(e) {
  if (EXTENSION_URL.test(e.url || '') && !e.shallow) return false;
  if (e.source === 'intervention') return false;
  return !NOISE_TEXT.test(e.text || '');
}

/**
 * A console argument preview's properties as text.
 * @param {Record<string, any>} a
 * @param {Record<string, any>[]} props
 */
function previewText(a, props) {
  const value = (/** @type {Record<string, any>} */ p) => (p.type === 'string' ? JSON.stringify(p.value) : p.value);
  const body = props.map(p => (a.subtype === 'array' ? '' : `${p.name}: `) + value(p)).join(', ');
  const more = a.preview.overflow ? ', …' : '';
  return a.subtype === 'array' ? `[${body}${more}]` : `{${body}${more}}`;
}

/**
 * One console argument (a CDP RemoteObject) as readable text.
 * @param {Record<string, any> | undefined} a
 */
function formatArg(a) {
  if (!a) return '';
  if ('value' in a) return typeof a.value === 'string' ? a.value : JSON.stringify(a.value);
  if (a.unserializableValue) return a.unserializableValue;
  const props = a.preview?.properties;
  if (props?.length) return previewText(a, props);
  return a.description || a.type || '';
}

/**
 * @param {Capture} cap
 * @param {Record<string, any>} entry
 */
function pushConsole(cap, entry) {
  cap.console.push(entry);
  if (cap.console.length > DEBUG_BUFFER_CAP) {
    cap.console.shift();
    cap.dropped.console++;
  }
}

/**
 * The capture's entry for a request, made (and the oldest dropped past the cap) when it's new.
 * @param {Capture} cap
 * @param {string} id
 * @param {number} now
 */
function netEntry(cap, id, now) {
  let e = cap.network.get(id);
  if (!e) {
    e = { requestId: id, ts: now };
    cap.network.set(id, e);
    if (cap.network.size > DEBUG_BUFFER_CAP) {
      cap.network.delete(/** @type {string} */ (cap.network.keys().next().value));
      cap.dropped.network++;
    }
  }
  return e;
}

/**
 * A line number as people count them (CDP counts from 0), or undefined.
 * @param {unknown} n
 */
const lineOf = n => (n != null ? /** @type {any} */ (n) + 1 : undefined);

/**
 * A console call's level as the capture lists it.
 * @param {unknown} type
 */
const levelOf = type => (type === 'warning' ? 'warning' : (type === 'error' || type === 'assert') ? 'error' : type);

/**
 * A console API call. Its first non-extension frame names the source: another extension wrapping console.* puts its
 * own frame on top of the page's call.
 * @param {Capture} cap
 * @param {Record<string, any>} params
 * @param {number} now
 */
function consoleCalled(cap, params, now) {
  /** @type {Entry[]} */
  const frames = params.stackTrace?.callFrames || [];
  const frame = frames.find(f => !EXTENSION_URL.test(f.url || '')) || frames[0];
  /** @type {Entry} */
  const entry = {
    ts: params.timestamp || now, level: levelOf(params.type), source: 'console',
    text: (params.args || []).map(formatArg).join(' '), url: frame?.url, line: frame ? frame.lineNumber + 1 : undefined,
  };
  // Messages logged before capture started replay with only the top frame, so a page call through a wrapper looks
  // like the extension's own log: keep those visible rather than hide real page output
  if (frames.length === 1) entry.shallow = true;
  pushConsole(cap, entry);
}

/**
 * A request's duration from its start, once it has one.
 * @param {Record<string, any>} e
 * @param {Record<string, any>} params
 */
function setDuration(e, params) {
  if (e._t0 != null) e.durationMs = Math.round((params.timestamp - e._t0) * MS_PER_S);
}

/** @type {Record<string, (cap: Capture, params: Record<string, any>, now: number) => void>} */
const REDUCERS = {
  'Runtime.consoleAPICalled': consoleCalled,
  'Runtime.exceptionThrown': (cap, params, now) => {
    const d = params.exceptionDetails || {};
    pushConsole(cap, {
      ts: params.timestamp || now, level: 'error', source: 'exception',
      text: d.exception?.description || d.text || 'Uncaught exception', url: d.url, line: lineOf(d.lineNumber),
    });
  },
  'Log.entryAdded': (cap, params, now) => {
    const e = params.entry || {};
    pushConsole(cap, {
      ts: e.timestamp || now, level: e.level, source: e.source, text: e.text, url: e.url, line: lineOf(e.lineNumber),
    });
  },
  'Network.requestWillBeSent': (cap, params, now) => {
    const e = netEntry(cap, params.requestId, now);
    if (params.redirectResponse) e.redirects = (e.redirects || 0) + 1; // same requestId reused for the hop
    Object.assign(e, {
      method: params.request?.method, url: params.request?.url, type: params.type,
      ts: params.wallTime ? params.wallTime * MS_PER_S : now, _t0: params.timestamp,
    });
    delete e.status;
    delete e.error;
  },
  'Network.responseReceived': (cap, params, now) => {
    const e = netEntry(cap, params.requestId, now);
    const r = params.response || {};
    Object.assign(e, {
      status: r.status, statusText: r.statusText, mime: r.mimeType, type: e.type || params.type, url: e.url || r.url,
    });
    if (r.fromDiskCache || r.fromServiceWorker) e.cached = true;
  },
  'Network.loadingFinished': (cap, params, now) => {
    const e = netEntry(cap, params.requestId, now);
    e.size = params.encodedDataLength;
    setDuration(e, params);
  },
  'Network.loadingFailed': (cap, params, now) => {
    const e = netEntry(cap, params.requestId, now);
    e.error = params.blockedReason ? `blocked: ${params.blockedReason}` : params.errorText;
    if (params.canceled) e.canceled = true;
    setDuration(e, params);
  },
};

/**
 * Fold one CDP event into a capture (pure): whether it was one we track.
 * @param {Capture} cap
 * @param {string} method
 * @param {Record<string, any>} params
 * @param {number} [now]
 */
export function reduceEvent(cap, method, params, now = Date.now()) {
  if (!Object.hasOwn(REDUCERS, method)) return false;
  REDUCERS[method](cap, params, now);
  return true;
}

onDebuggerEvent(({ tabId }, method, params) => {
  const cap = tabId == null ? undefined : captures.get(tabId);
  if (cap?.active) reduceEvent(cap, method, params || {});
});

// User hit Cancel on the infobar or the session dropped: capture ends, what it recorded stays readable
onDetach(({ tabId }) => {
  const cap = tabId == null ? undefined : captures.get(tabId);
  if (cap?.active) {
    cap.active = false;
    cap.endedAt = Date.now();
  }
});
onTabEvent('removed', (/** @type {number} */ tabId) => { captures.delete(tabId); });

/** @param {unknown} e */
const refusal = e => (isDebuggerUnavailable(e) ? debuggerRefusal('Console/network capture', e) : fail(messageOf(e)));

/** @param {number} tabId */
function status(tabId) {
  const cap = captures.get(tabId);
  if (!cap) return { capturing: false };
  /** @type {Record<string, any>} */
  const s = {
    capturing: cap.active, startedAt: cap.startedAt, console: cap.console.length, network: cap.network.size,
    dropped: cap.dropped,
  };
  if (!cap.active) s.endedAt = cap.endedAt;
  return s;
}

/**
 * Start a capture (after reload, wait for the page); durationMs > 0 is a one-shot that stops itself.
 * @param {number} tabId
 * @param {unknown} reload
 * @param {number} durationMs
 */
async function start(tabId, reload, durationMs) {
  const early = await serial(tabId, () => begin(tabId, reload));
  if (early) return early;
  const mine = captures.get(tabId);
  /** @type {Record<string, unknown>} */
  let loading = {};
  if (reload) {
    await sleep(RELOAD_COMMIT_MS);
    if (!(await waitForComplete(tabId, CAPTURE_LOAD_WAIT_MS))) loading = stillLoading(CAPTURE_LOAD_WAIT_MS);
  }
  if (!durationMs) return { ...status(tabId), started: true, reloaded: !!reload, ...loading };
  return oneShot(tabId, mine, { reload, loading, durationMs: Math.min(durationMs, DURATION_MAX_MS) });
}

/**
 * One-shot: record for durationMs, then release the session so the infobar goes away; buffers stay readable. Only
 * this call's capture is stopped: if it was stopped and a newer one started meanwhile, that one keeps running (DB1).
 * @param {number} tabId
 * @param {Capture | undefined} mine
 * @param {{ reload: unknown, loading: Record<string, unknown>, durationMs: number }} o
 */
async function oneShot(tabId, mine, { reload, loading, durationMs }) {
  await sleep(durationMs);
  const superseded = await serial(tabId, () => (captures.get(tabId) === mine ? end(tabId).then(() => false) : true));
  return {
    ...status(tabId), started: true, reloaded: !!reload, ...loading, stopped: !superseded, durationMs,
    ...(superseded ? { superseded: true } : {}),
  };
}

/**
 * Pin the session and turn the domains on: null once capturing, else the answer to give (already on, a refusal).
 * @param {number} tabId
 * @param {unknown} reload
 */
async function begin(tabId, reload) {
  if (captures.get(tabId)?.active) return { ...status(tabId), already: true };
  try {
    await pin(tabId, OWNER);
  } catch (e) {
    return refusal(e);
  }
  // Buffer before enabling: Runtime.enable replays console messages logged so far, Log.enable its entries
  const prev = captures.get(tabId);
  captures.set(tabId, newCapture());
  try {
    await withDebugger(tabId, async cmd => {
      await cmd('Runtime.enable');
      await cmd('Log.enable');
      await cmd('Network.enable', { maxPostDataSize: 0 });
      if (reload) await cmd('Page.reload', { ignoreCache: false });
    });
  } catch (e) {
    // The stopped capture this one replaced stays readable
    if (prev) captures.set(tabId, prev);
    else captures.delete(tabId);
    unpin(tabId, OWNER);
    return refusal(e);
  }
  return null;
}

/** @param {number} tabId */
const stop = tabId => serial(tabId, () => end(tabId));

/** @param {number} tabId */
async function end(tabId) {
  const cap = captures.get(tabId);
  if (!cap?.active) return { capturing: false, stopped: false };
  cap.active = false;
  cap.endedAt = Date.now();
  // swallow: best effort, the session may be gone already, the unpin below usually ends it, and an inactive capture
  // ignores whatever events still arrive
  await withDebugger(tabId, async cmd => {
    await cmd('Network.disable');
    await cmd('Log.disable');
  }).catch(() => {});
  unpin(tabId, OWNER);
  return { capturing: false, stopped: true, console: cap.console.length, network: cap.network.size };
}

/**
 * debugCapture (browser_debug): mode 'start' (reload, durationMs), 'stop', or 'status' (default).
 * @param {Payload} p
 */
export async function debugCapture(p) {
  const { tabId, mode = 'status', reload = false, durationMs = 0 } = p;
  if (typeof tabId !== 'number') return fail('tabId (number) required');
  if (mode === 'start') return start(tabId, reload, Number(durationMs) > 0 ? Number(durationMs) : 0);
  if (mode === 'stop') return stop(tabId);
  return status(tabId);
}

/**
 * The tab's capture to read: a tab with none starts one (that read is necessarily near empty); a stopped capture is
 * read as-is, without restarting it.
 * @param {number} tabId
 * @returns {Promise<{ cap: Capture, started: boolean } | Failure>}
 */
async function ensure(tabId) {
  const had = captures.get(tabId);
  if (had) return { cap: had, started: false };
  const r = await start(tabId, false, 0);
  if (isFailure(r)) return r;
  return { cap: /** @type {Capture} */ (captures.get(tabId)), started: true };
}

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
 * @param {Payload} p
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
 * @param {Payload} p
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
 * @param {Payload} p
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
 * @param {Payload} p
 */
function requests({ cap, started }, p) {
  const { urlPattern, onlyFailed = false, limit = LIMITS.READ_LIMIT.value, clear = false } = p;
  const all = [...cap.network.values()];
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
