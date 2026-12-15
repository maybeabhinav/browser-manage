// @ts-check
// browser_debug's capture as data, and the CDP events it folds in (pure): console calls, exceptions and log entries
// into the console ring buffer, request events into the network one, each capped (the oldest dropped and counted).
import { DEBUG_BUFFER_CAP } from '../../gen/contract.js';

/** @typedef {Record<string, any>} Entry */
/**
 * @typedef {{ startedAt: number, active: boolean, console: Entry[], network: Map<string, Entry>,
 *   dropped: { console: number, network: number }, endedAt?: number }} Capture
 */

const MS_PER_S = 1000;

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
