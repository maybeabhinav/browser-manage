// @ts-check
// L1 platform: the native port to the host (native-host/), the only module that calls chrome.runtime.connectNative.
// The host relays the MCP server's requests as {id, action, payload}; each gets one {id, result} back (wire unchanged,
// D2). identify also tells the host the extension's version and the wire protocol, which go into the registry entry
import { messageOf } from '../core/errors.js';
import { MIB } from '../core/numbers.js';
import { NATIVE_REPLY_MAX, RECONNECT_MAX_MS, RECONNECT_MIN_MS, WIRE_PROTOCOL } from '../gen/contract.js';

const NATIVE_HOST = 'com.tabmanager.host';
// What identify carries as `protocol`: contract rules.wireProtocol (the host and shared/wire.py read the same value),
// bumped only by a wire change both ends must agree on
export const PROTOCOL = WIRE_PROTOCOL;
// connectNative itself threw (no host manifest, a bad name): try again after this long
const CONNECT_RETRY_MS = 5000;
// UTF-8 bytes per UTF-16 code unit: at most 3 (a surrogate pair is 4 bytes for 2 units); 2 from U+0080, 3 from U+0800
const UTF8_MAX_PER_UNIT = 3;
const TWO_BYTES_FROM = 0x80;
const THREE_BYTES_FROM = 0x800;
const SURROGATE_FIRST = 0xd800;
const SURROGATE_LAST = 0xdfff;

/** @typedef {{ source: 'native' }} NativeCtx */
/** @typedef {(action: string, payload: Record<string, unknown>, ctx: NativeCtx) => Promise<unknown>} OnCall */
/** @typedef {() => Promise<{ browser: string, profile: string, name: string | null }>} Identify */

/** @type {chrome.runtime.Port | null} */
let port = null;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let reconnectTimer;
// A host that is missing or keeps exiting would be spawned every 2s: back off up to 30s, back to 2s once one answers
// (N2)
let reconnectDelay = RECONNECT_MIN_MS;
/** @type {OnCall | null} */
let onCall = null;
/** @type {Identify | null} */
let identify = null;
// The port the host knows us on (identify went out on it), and the port an identify is on its way to: one that failed
// (a storage read at start) is sent again by the next startNative (the keepalive), or the host would never register
// this profile while the port stays up. Per port: a reconnect while an identify for the dropped port is pending
// identifies the new one at once
/** @type {chrome.runtime.Port | null} */
let identified = null;
/** @type {chrome.runtime.Port | null} */
let identifying = null;

/**
 * One reply as the port carries it, or BASE's error for one that can't go: over the 64 MB message cap, or not JSON
 * (N3).
 * @param {unknown} id
 * @param {unknown} result
 * @param {number} [max]
 */
export function sizedReply(id, result, max = NATIVE_REPLY_MAX) {
  let size;
  try {
    // Encoded once here (postMessage encodes it again): no UTF-8 copy to measure it, and the bytes are counted only
    // when 3 per code unit could pass the cap
    const json = JSON.stringify({ id, result });
    size = json.length * UTF8_MAX_PER_UNIT <= max ? json.length : utf8Bytes(json);
  } catch (e) {
    // swallow: answered as an error reply below. A BigInt or a cycle (TypeError) is not JSON at all, whatever its size;
    // only a RangeError means too big to encode
    if (!(e instanceof RangeError)) {
      return { id, result: { error: `the answer can't be encoded as JSON (${messageOf(e)}): return plain data` } };
    }
    size = Infinity;
  }
  // A bigger reply was dropped by the browser and the caller waited out its whole timeout as if the tab hung
  if (size <= max) return { id, result };
  const what = size === Infinity ? 'too big to encode' : `${Math.round(size / MIB)} MB`;
  const error = `the answer is ${what}, over the 64 MB one native message can carry: narrow it (a smaller selection or `
    + 'filter) or split it';
  return { id, result: { error } };
}

/**
 * How many bytes UTF-8 takes for s, counted without encoding it. JSON.stringify's output has no lone surrogate: a pair
 * counts 2 + 2.
 * @param {string} s
 */
function utf8Bytes(s) {
  let n = s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < TWO_BYTES_FROM) continue;
    n += c < THREE_BYTES_FROM || (c >= SURROGATE_FIRST && c <= SURROGATE_LAST) ? 1 : 2;
  }
  return n;
}

/**
 * Connect to the host (once: a call while a port is open or about to reopen opens no other, N1). The keepalive alarm
 * calls it again to reconnect a dropped port, or to identify again on an open one whose identify failed.
 * @param {OnCall} handle answers each request (dispatch); its result goes back through sizedReply
 * @param {Identify} who the browser, profile id and popup name identify sends
 */
export function startNative(handle, who) {
  onCall = handle;
  identify = who;
  connect();
}

/**
 * Tell the host this profile's new popup name (it updates the registry entry; the socket stays up).
 * @param {string | null} name
 */
export function postRename(name) {
  if (port) port.postMessage({ action: 'rename', payload: { name: name || null } });
}

/** @param {number} ms */
function scheduleReconnect(ms) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, ms);
}

function connect() {
  // One port per worker: the keepalive alarm and a pending reconnect can both get here, and a second port would start a
  // second host for this profile (N1)
  if (port) {
    sendIdentify(port);
    return;
  }
  if (!onCall || !identify) return;
  clearTimeout(reconnectTimer);
  /** @type {chrome.runtime.Port} */
  let p;
  try {
    p = chrome.runtime.connectNative(NATIVE_HOST);
  } catch (err) {
    // swallow: logged, and the port is tried again later
    console.error('Failed to connect to native host:', err);
    scheduleReconnect(CONNECT_RETRY_MS);
    return;
  }
  port = p;
  console.log('Connected to native host');
  sendIdentify(p);
  listen(p, onCall);
}

/**
 * Tell the host who we are on this port, unless it knows already or an identify is on its way.
 * @param {chrome.runtime.Port} p
 */
function sendIdentify(p) {
  if (!identify || identifying === p || identified === p) return;
  identifying = p;
  const version = chrome.runtime.getManifest().version;
  identify().then(info => {
    p.postMessage({ action: 'identify', payload: { ...info, version, protocol: PROTOCOL } });
    identified = p;
  })
    // swallow: logged, as BASE did; the next startNative (the keepalive alarm) sends it again
    .catch(e => console.error('identify failed:', messageOf(e)))
    .finally(() => { if (identifying === p) identifying = null; });
}

/**
 * The port's listeners. They use this connection's own port: the global one may already be null or a newer one.
 * @param {chrome.runtime.Port} p
 * @param {OnCall} call
 */
function listen(p, call) {
  p.onMessage.addListener(async message => {
    // Any message proves the host works: the next reconnect starts from the shortest wait again (N2)
    reconnectDelay = RECONNECT_MIN_MS;
    const { action, id, payload } = message;
    // The action only: payloads carry whole scripts and base64 files
    console.log('Received from native:', action);
    const result = await call(action, payload || {}, { source: 'native' });
    // Back to the host that asked; it may have gone meanwhile (N4)
    try {
      p.postMessage(sizedReply(id, result));
    } catch (e) {
      // swallow: a dead port has nobody to answer; the warning names the action
      console.warn(`reply to ${action} dropped:`, messageOf(e));
    }
  });
  p.onDisconnect.addListener(() => {
    console.log('Native host disconnected:', chrome.runtime.lastError?.message);
    if (port === p) port = null;
    scheduleReconnect(reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
  });
}
