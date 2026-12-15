// @ts-check
// The extension's error model (architecture.md §3.1): a handler signals failure only with fail() (a frozen, branded
// Failure whose own keys are its wire keys, in order); anything thrown becomes one through classify(); toWire() gives
// what the native caller reads. The error classes the platform layer throws live here too, so every layer can tell
// them apart by class instead of by message text. Pure: no chrome.*, nothing runs at import.
import { RULES } from '../gen/contract.js';

/** @typedef {Readonly<{ error: string, [field: string]: unknown }>} Failure */

// A registered symbol, so a Failure made by another copy of this module (imported by another URL) still counts
const BRAND = Symbol.for('browser-manage.failure');
const FIELDS = new Set(RULES.failureFields);

// What withTimeout rejects with. Checked by class, not message text: callers that re-word a timeout throw one too, so
// the debugger session still gets dropped (platform/cdp.js)
export class TimeoutError extends Error {}
export const isTimeout = (/** @type {unknown} */ e) => e instanceof TimeoutError;
// A caller's script that ran out of its own time (services/evaluate.js), told apart from the other timeouts on its way
// (a debugger attach, a host check); still a TimeoutError, so the session is dropped
export class ScriptTimeoutError extends TimeoutError {}

// The debugger can't be had: none in this browser ('missing'), or this tab holds another extension's frame, which
// makes Chrome refuse every attach ('foreign-frame'). Callers fall back to debugger-free APIs, or refuse
export class DebuggerUnavailableError extends Error {
  /**
   * @param {'missing' | 'foreign-frame'} reason
   * @param {string} message
   */
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

// A page function or expression that threw, or a page that gave no answer at all
export class PageScriptError extends Error {}

// What a caller answers when a page script got no answer at all: the page couldn't be scripted
export const NOT_SCRIPTABLE = 'page returned nothing (not scriptable: browser/extension page?)';
export const isNotScriptable = (/** @type {unknown} */ e) =>
  e instanceof PageScriptError && e.message === NOT_SCRIPTABLE;

// Chrome's words for the refusal a tab with another extension's frame gives every debugger attach
const FOREIGN_FRAME_RE = /URL of different extension/;

/**
 * Whether e says the debugger can't be had (missing, or blocked by a foreign frame), however it was raised.
 * @param {unknown} e
 */
export function isDebuggerUnavailable(e) {
  return e instanceof DebuggerUnavailableError || FOREIGN_FRAME_RE.test(messageOf(e));
}

/**
 * Why the debugger can't be had, as a phrase for modes and messages.
 * @param {unknown} e
 */
export const unavailableReason = e => (isMissing(e) ? 'no debugger in this browser'
  : "debugger blocked by another extension's frame");

const isMissing = (/** @type {unknown} */ e) => e instanceof DebuggerUnavailableError && e.reason === 'missing';

const UNDESCRIBED = 'the action failed with an error that cannot be described';

// E4's checks catch contract slips (a field fail() may not have). Tests throw on one, so the slip fails a test: strict
// is on under node (every test and golden replay runs there), and setStrictFailures switches it for a test of the
// other path. The extension in a browser drops the field with a warning instead: the agent still gets the real error
let strict = typeof (/** @type {any} */ (globalThis).process?.versions?.node) === 'string';

/**
 * Throw on contract slips (tests), or drop the offending field with a warning (the extension). Returns the previous
 * setting.
 * @param {boolean} on
 */
export function setStrictFailures(on) {
  const was = strict;
  strict = !!on;
  return was;
}

/** Whether contract slips throw (tests) or are dropped with a warning (the extension). */
export const isStrictFailures = () => strict;

/**
 * A contract slip: thrown when strict, else logged (names only, never values).
 * @param {string} what
 */
function slip(what) {
  if (strict) throw new TypeError(what);
  console.warn(`${what}: dropped`);
}

/**
 * A Failure: error first, then fields in their order. A field named `error`, or one that rules.failureFields lacks
 * (a new failure field is a contract edit), throws in tests and is dropped (with a warning) in the extension.
 * @param {string} message
 * @param {Record<string, unknown>} [fields]
 * @returns {Failure}
 */
export function fail(message, fields = {}) {
  const { error, ...rest } = fields;
  if (Object.hasOwn(fields, 'error')) slip('fail(): fields may not contain error');
  return toFailure({ error: message, ...rest });
}

/**
 * A wire failure (its error key anywhere in its key order, as some BASE answers have it) as a Failure. A non-string
 * error, or a field outside rules.failureFields, throws in tests; the extension keeps the error (as text) and drops
 * the field.
 * @param {Record<string, unknown>} wire
 * @returns {Failure}
 */
export function toFailure(wire) {
  if (typeof wire.error !== 'string') slip('a failure needs a string error');
  const bad = Object.keys(wire).filter(k => k !== 'error' && !FIELDS.has(k));
  if (bad.length) slip(`failure fields not in rules.failureFields: ${bad.join(', ')}`);
  const f = Object.fromEntries(Object.entries(wire).filter(([k]) => !bad.includes(k))
    .map(([k, v]) => [k, k === 'error' ? messageOf(v) : v]));
  if (!Object.hasOwn(f, 'error')) f.error = UNDESCRIBED;
  Object.defineProperty(f, BRAND, { value: true });
  return /** @type {Failure} */ (Object.freeze(f));
}

/**
 * @param {unknown} x
 * @returns {x is Failure}
 */
export const isFailure = x => !!x && typeof x === 'object' && /** @type {any} */ (x)[BRAND] === true;

/**
 * The same failure with more fields after its own (a field it has keeps its place and takes the new value).
 * @param {Failure} f
 * @param {Record<string, unknown>} fields
 */
export const withFields = (f, fields) => toFailure({ ...f, ...fields });

/**
 * What the native caller reads: a Failure as a plain object (key order kept; "No tab with id" rewritten to the gone
 * answer, in place, with gone: true after its fields), anything else as it is.
 * @param {unknown} x
 */
export function toWire(x) {
  if (!isFailure(x)) return x;
  const gone = goneFields(x.error);
  return gone ? { ...x, ...gone } : { ...x };
}

/**
 * Chrome's "No tab with id: N." means the tab closed, or the id is from before a browser restart (ids are renumbered
 * then): the answer that says so, and how to find the tab again, or null for any other message.
 * @param {string} message
 */
export function goneFields(message) {
  const m = /No tab with id: (\d+)/.exec(message || '');
  return m && {
    error: `tab ${m[1]} no longer exists (closed, or the browser restarted and renumbered its tabs). Find it: `
      + 'browser_get_tabs_ext url_contains=<part of its URL>, or name it so it survives restarts: '
      + 'browser_tab name=<name> url=<URL>',
    gone: true,
  };
}

/**
 * The answer of a call that needs the debugger, in a browser that has none (extra: more fields after unsupported).
 * @param {string} what
 * @param {Record<string, unknown>} [extra]
 */
export const noDebugger = (what, extra = {}) =>
  fail(`${what} needs the debugger, which this browser doesn't have`, { unsupported: true, ...extra });

/**
 * The same for a refusal e (isDebuggerUnavailable): no debugger here, or this tab blocks it. Every "needs the
 * debugger" answer comes from these two, so the wording and the unsupported flag are the same everywhere.
 * @param {string} what
 * @param {unknown} e
 */
export const debuggerRefusal = (what, e) => (isMissing(e) ? noDebugger(what)
  : fail(`${what} needs the debugger, which is blocked by another extension's frame in this tab`));

/**
 * Anything a handler threw, as the Failure dispatch answers with. Never throws: not for undefined, a string, an object
 * without a message, or one whose message getter or toString throws.
 * @param {unknown} err
 * @param {string} action
 * @returns {Failure}
 */
export function classify(err, action) {
  try {
    if (isFailure(err)) return err;
    // No debugger in this browser, or another extension's frame blocks it: one answer (unsupported where there is
    // none) for every action that needs it, also those without a debugger-free fallback of their own
    if (isDebuggerUnavailable(err)) return debuggerRefusal(action, err);
    const message = messageOf(err);
    return toFailure(goneFields(message) ?? { error: message });
  } catch {
    // swallow: classify is the last boundary before the reply; a value that can't even be described still gets one
    return toFailure({ error: UNDESCRIBED });
  }
}

/**
 * A thrown value's message: its message when it has one (not always an Error: a thrown string, undefined), else
 * the value as text (never "undefined" for a value that has one). Throws only from a hostile getter (classify guards).
 * @param {unknown} err
 * @returns {string}
 */
export function messageOf(err) {
  const m = err != null && typeof err === 'object' ? /** @type {any} */ (err).message : undefined;
  return asText(m ?? err);
}

/**
 * @param {unknown} v
 * @returns {string}
 */
function asText(v) {
  if (typeof v === 'string') return v;
  try {
    return String(v);
  } catch {
    // swallow: an object without a usable toString (Object.create(null)) still gets a name
    return Object.prototype.toString.call(v);
  }
}
