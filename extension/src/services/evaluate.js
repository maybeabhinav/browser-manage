// @ts-check
// Running caller code in a tab's page, the run_script way: the domain allowlist (checked before the run, again once
// attached, and after the frozen-tab wake: SC1; between that last check and the script, the tab is watched for a
// navigation to a host the allowlist refuses), the frozen-tab wake, the script log, a timeout that stops a script
// still running, and a result cap. Two features run code this way: run_script and download's page mode (added by WS2:
// features never import each other, so the path both share lives here). The allowlist is a human's: only the popup
// writes it (PU4, SE1).
// Debugger path: REPL-mode Runtime.evaluate; without a debugger (or blocked by another extension's frame): indirect
// eval in the page's main world (subject to the page's CSP), retried only on a parse error, never after a rejection
// (SC2, page-src pageEval).
import { SCRIPT_RESULT_CAP } from '../gen/contract.js';
import { sleep, withTimeout } from '../core/async.js';
import { SCRIPT_ALLOWLIST_DEFAULT, hostAllowed } from '../core/allowlist.js';
import {
  NOT_SCRIPTABLE, ScriptTimeoutError, fail, isDebuggerUnavailable, isFailure, isTimeout, messageOf,
} from '../core/errors.js';
import { STORAGE_KEYS } from '../core/storage-keys.js';
import { currentUrl } from '../core/urls.js';
import { evalValue, getDialog, sendDebuggerCommand, withDebugger } from '../platform/cdp.js';
import { runInPageMaybe } from '../platform/scripting.js';
import { key } from '../platform/store.js';
import { onTabEvent, requireTab } from '../platform/tabs.js';
import { pageEval } from '../gen/page.js';

/** @typedef {import('../platform/cdp.js').Cmd} Cmd */
/** @typedef {import('../platform/cdp.js').OnDrop} OnDrop */
/** @typedef {import('../core/errors.js').Failure} Failure */
/** @typedef {(host: string) => boolean} Allowed */
/** @typedef {{ timeoutMs: number, allowed: Allowed, cap: number, away: () => boolean, onDrop?: OnDrop }} Run */

// Wake: probes after the wake call, each bounded; a probe that never answers means frozen
const WAKE_PROBES = 4;
const PROBE_MS = 1000;
// After a script timeout: how long a trivial evaluate may take before the page counts as busy; the stop's own budget
const BUSY_PROBE_MS = 500;
const STOP_MS = 3000;
// A tab opened a moment ago has no committed url yet (only pendingUrl): waited for this often, this many times
const URL_POLL_MS = 150;
const URL_POLLS = 20;
// The script log keeps this many runs, each with this much of its code; the error text quotes this much of a url
const LOG_KEEP = 100;
const LOG_CODE_CHARS = 2000;
const URL_QUOTE = 60;
const OBJECT_GROUP = 'bm-script';

// Task-queue probe: a MessageChannel message runs promptly in a merely throttled background tab (timer throttling
// doesn't touch it) but never in a frozen one. Edge "sleeping tabs" freeze the page: sync code still runs, but tasks,
// timers and network callbacks don't, so every awaited Promise hangs
const TASK_PROBE = 'new Promise(r => { const c = new MessageChannel(); c.port1.onmessage = () => r(true); '
  + 'c.port2.postMessage(0); })';
// REPL mode hands back a promise-valued last expression unsettled: this settles it and reads it by value
const SETTLE_FN = 'function () { return this; }';

const WOKE = 'tab was frozen (sleeping); woke it before running';
const NAVIGATED = 'tab navigated to a non-allowlisted domain';
const THROTTLE_HINT = ' Pass timeout_ms (up to 60000) for slow work such as fetching a big file. Background tabs '
  + 'throttle timers (setTimeout fires at most once a second, about once a minute after ~5 min hidden), so avoid '
  + 'sleeps/timeouts in hidden-tab scripts.';

// Read without validate: a corrupt allowlist reaches hostAllowed and allows nothing (AL2); a missing one is the
// default.
// Fresh: a domain the user just removed in the popup is refused at once, as BASE read storage on every run
export const allowlist = key(STORAGE_KEYS.scriptAllowlist, { fallback: SCRIPT_ALLOWLIST_DEFAULT, fresh: true });
export const scriptLog = key('scriptLog', { fallback: [] });

// The runs' Failures that are their script's own timeout, known by identity (a Failure holds only its wire keys)
/** @type {WeakSet<object>} */
const ownTimeouts = new WeakSet();

/**
 * Whether a run's answer is its script running out of its own time, not another timeout on its way (an attach that
 * never answered, a host check): download's page mode then timed out as a whole, else it falls back.
 * @param {unknown} out
 */
export const isScriptTimeout = out => typeof out === 'object' && out !== null && ownTimeouts.has(out);

/**
 * What a run answers for an error it caught: its Failure, marked when it is the script's own timeout.
 * @param {unknown} e
 * @param {Record<string, unknown>} [fields]
 */
function failed(e, fields) {
  const f = fail(messageOf(e), fields);
  if (e instanceof ScriptTimeoutError) ownTimeouts.add(f);
  return f;
}

/**
 * Code with a top-level `return` is illegal as a script: run it as an async function body instead.
 * @param {string} code
 */
const asFunctionBody = code => `(async () => {\n${code}\n})()`;
/** @param {unknown} msg */
const isIllegalReturn = msg => /Illegal return statement/.test(String(msg || ''));

/**
 * Log a run. Serialized by the log's key (concurrent runs' read-modify-writes would drop entries: SC4) and never
 * rejects: by the time it runs the script has run, and a storage failure must not turn that result into an error
 * (SC3).
 * @param {{ tabId: number, url?: string, code: string, ok: boolean, error?: unknown }} entry
 */
function logScript(entry) {
  return scriptLog.update(log => {
    log.push({ ts: Date.now(), ...entry, code: entry.code.slice(0, LOG_CODE_CHARS) });
    return log.slice(-LOG_KEEP);
  }).catch(e => console.error('script log failed', messageOf(e)));
}

/**
 * The tab, once it has a committed url (a tab opened a moment ago has only pendingUrl: waited for briefly).
 * @param {number} tabId
 */
async function settledTab(tabId) {
  let tab = await requireTab(tabId);
  for (let i = 0; i < URL_POLLS && !tab.url && currentUrl(tab); i++) {
    await sleep(URL_POLL_MS);
    tab = await requireTab(tabId);
  }
  return tab;
}

/**
 * The tab's http(s) host, or ''.
 * @param {chrome.tabs.Tab} tab
 */
function hostOf(tab) {
  try {
    const u = new URL(currentUrl(tab));
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.hostname : '';
  } catch {
    // swallow: no url (or not one) has no host
    return '';
  }
}

/**
 * run_script's whole path (allowlist, frozen-tab wake, script log) with the caller's timeout and result cap (download's
 * page mode passes its own: its base64 answer can pass run_script's cap). The result, or a Failure.
 * @param {number} tabId
 * @param {unknown} code
 * @param {number} timeoutMs
 * @param {number} [cap]
 * @param {OnDrop} [onDrop] given: the run may remove other extensions' frames that block the debugger, and tells it
 */
export async function runScriptCapped(tabId, code, timeoutMs, cap = SCRIPT_RESULT_CAP, onDrop = undefined) {
  if (typeof tabId !== 'number' || typeof code !== 'string' || !code) {
    return fail('tabId (number) and code (non-empty string) required');
  }
  const tab = await settledTab(tabId);
  const host = hostOf(tab);
  const list = await allowlist.get();
  if (!host || !hostAllowed(host, list)) {
    await logScript({ tabId, url: tab.url, code, ok: false, error: 'domain not allowlisted' });
    return fail(`Domain '${host || currentUrl(tab).slice(0, URL_QUOTE)}' is not in the script allowlist. `
      + 'Add it from the extension popup (Script allowlist).', { allowlist: list });
  }
  /** @type {Allowed} */
  const allowed = h => hostAllowed(h, list);
  const watch = watchHost(tabId, allowed);
  let out;
  try {
    out = await evaluateIn(tabId, code, { timeoutMs, allowed, cap, away: watch.away, onDrop });
  } finally {
    watch.stop();
  }
  const error = isFailure(out) ? out.error : undefined;
  await logScript({ tabId, url: tab.url, code, ok: !error, error });
  return out;
}

/**
 * The tab watched for a navigation to a host the allowlist refuses. The host is checked in the page (location.hostname)
 * and the script runs in a second evaluation: a navigation that committed between the two would run the script on the
 * new host, so the script is sent only while away() is false.
 * @param {number} tabId
 * @param {Allowed} allowed
 */
function watchHost(tabId, allowed) {
  let away = false;
  const stop = onTabEvent('updated', (/** @type {number} */ id, /** @type {{ url?: string }} */ info) => {
    if (id === tabId && info?.url && !allowed(hostOf(/** @type {chrome.tabs.Tab} */ ({ url: info.url })))) away = true;
  });
  return { away: () => away, stop };
}

/**
 * The run: through the debugger, else (none, or blocked by another extension's frame) the in-page fallback.
 * @param {number} tabId
 * @param {string} code
 * @param {Run} run
 */
async function evaluateIn(tabId, code, run) {
  try {
    return await evalWithDebugger(tabId, code, run);
  } catch (e) {
    return isDebuggerUnavailable(e) ? evalInPage(tabId, code, run) : failed(e);
  }
}

/**
 * The fallback where the debugger is refused (or missing): indirect eval in the page's main world.
 * @param {number} tabId
 * @param {string} code
 * @param {Run} run
 */
async function evalInPage(tabId, code, { timeoutMs, allowed, cap, away }) {
  const mode = 'page-eval';
  try {
    // Same re-check as the debugger path: the tab may have navigated since the URL check. (Inline, not from page-src:
    // the extension goldens record this call as the unnamed function it is, and a page-src one has a name)
    if (!allowed((await runInPageMaybe(tabId, () => location.hostname)) || '') || away()) {
      return fail(NAVIGATED, { mode });
    }
    const r = await runInPageMaybe(tabId, pageEval, [code], { ms: timeoutMs }).catch(e => {
      throw isTimeout(e) ? new ScriptTimeoutError(messageOf(e)) : e;
    });
    if (!r) return fail(NOT_SCRIPTABLE, { mode });
    if (!r.ok) return fail(r.err, { mode });
    if (r.s.length > cap) return { result: r.s.slice(0, cap), truncated: true, length: r.s.length, type: r.t, mode };
    return { result: r.s === 'undefined' ? undefined : JSON.parse(r.s), type: r.t, mode };
  } catch (e) {
    return failed(e, { mode });
  }
}

/**
 * Whether the tab's page runs tasks (TASK_PROBE). Raced outside cmd(): a probe timeout is an answer, and must not drop
 * the session the way cmd timeouts do.
 * @param {number} tabId
 */
async function runsTasks(tabId) {
  const params = { expression: TASK_PROBE, awaitPromise: true, returnByValue: true };
  const p = sendDebuggerCommand(tabId, 'Runtime.evaluate', params);
  try {
    return (await withTimeout(p, PROBE_MS, 'probe')).result?.value === true;
  } catch (e) {
    // Only a probe that never answered means frozen; anything else (session gone, page navigating) is the answer
    if (!isTimeout(e)) throw e;
    return false;
  }
}

/**
 * Frozen-tab probe, and a wake when the tab is frozen: whether it had to be woken, or the Failure when waking failed.
 * @param {number} tabId
 * @param {Cmd} cmd
 * @returns {Promise<boolean | Failure>}
 */
async function wakeIfFrozen(tabId, cmd) {
  if (await runsTasks(tabId)) return false;
  // swallow: best effort, the probes right after decide whether the tab woke
  await cmd('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
  // A thawing page can take a few seconds to run tasks again: one probe right after waking said "frozen" and the next
  // call said "woke" on the same tab
  for (let i = 0; i < WAKE_PROBES; i++) if (await runsTasks(tabId)) return true;
  return fail('Tab is frozen (a sleeping background tab): sync code runs but timers, fetch and other async work never '
    + 'complete, and waking it failed. Navigate or reload it (browser_action navigate to its URL) and retry.',
  { frozen: true });
}

/**
 * Refuse a tab whose host the allowlist doesn't allow (it may have navigated since the check before attaching).
 * @param {Cmd} cmd
 * @param {Run} run
 */
async function recheckHost(cmd, run) {
  if (!run.allowed((await evalValue(cmd, 'location.hostname')) || '')) throw new Error(NAVIGATED);
}

/**
 * Evaluate in a session: the allowlist again (the tab may have navigated since), the frozen-tab probe (and wake), the
 * allowlist once more (a tab can change host while it wakes: SC1), then the script (scriptOutcome).
 * @param {number} tabId
 * @param {string} code
 * @param {Run} run
 */
function evalWithDebugger(tabId, code, run) {
  return withDebugger(tabId, async cmd => {
    await recheckHost(cmd, run);
    const woke = await wakeIfFrozen(tabId, cmd);
    if (isFailure(woke)) return woke;
    if (woke) await recheckHost(cmd, run);
    if (run.away()) throw new Error(NAVIGATED);
    const out = await scriptOutcome(tabId, cmd, code, run);
    return woke && !isFailure(out) ? { ...out, woke: WOKE } : out;
  }, { onDrop: run.onDrop });
}

/**
 * The script itself: REPL-mode eval (top-level await, last expression is the result, a promise result is awaited),
 * retried as an async function body when the code uses a top-level `return`, its value read and capped.
 * @param {number} tabId
 * @param {Cmd} cmd
 * @param {string} code
 * @param {Run} run
 */
async function scriptOutcome(tabId, cmd, code, { timeoutMs, cap }) {
  const started = Date.now();
  const left = () => Math.max(1, timeoutMs - (Date.now() - started));
  // Re-worded, still a TimeoutError: that is what makes withDebugger drop the session. Dropping it only loses the reply
  // (and a pinned session isn't dropped at all), so a script that is still running is stopped first
  const timedOut = async (/** @type {unknown} */ e) => {
    if (!isTimeout(e)) throw e;
    const why = await stopScript(tabId, cmd);
    throw new ScriptTimeoutError(`script timed out after ${timeoutMs}ms; ${why}.${THROTTLE_HINT}`);
  };
  const evaluate = (/** @type {string} */ expression) => cmd('Runtime.evaluate',
    { expression, objectGroup: OBJECT_GROUP, awaitPromise: true, replMode: true }, left(), 'script').catch(timedOut);
  const describe = (/** @type {any} */ r) => r.exceptionDetails.exception?.description || r.exceptionDetails.text;
  let r = await evaluate(code);
  if (r.exceptionDetails && isIllegalReturn(describe(r))) r = await evaluate(asFunctionBody(code));
  // REPL mode awaits top-level `await` but hands back a promise-valued last expression unsettled (so the async body
  // above, or a bare fetch(), would read as {}): settle it, and read any object by value
  if (!r.exceptionDetails && r.result.objectId) {
    const settle = {
      objectId: r.result.objectId, functionDeclaration: SETTLE_FN, awaitPromise: true, returnByValue: true,
    };
    r = await cmd('Runtime.callFunctionOn', settle, left(), 'script').catch(timedOut);
  }
  // swallow: the group goes with the page anyway
  await cmd('Runtime.releaseObjectGroup', { objectGroup: OBJECT_GROUP }).catch(() => {});
  if (r.exceptionDetails) return fail(describe(r));
  return valueOf(r.result, cap);
}

/**
 * A script's result value as run_script answers it, capped at cap chars of JSON. NaN, Infinity, -0 and BigInt have no
 * JSON form: CDP sends them as text (unserializableValue).
 * @param {{ type: string, value?: unknown, unserializableValue?: string }} result
 * @param {number} cap
 */
function valueOf(result, cap) {
  if (result.unserializableValue) {
    return { result: result.unserializableValue, type: result.type, unserializable: true };
  }
  const s = JSON.stringify(result.value) ?? 'undefined';
  return s.length > cap ? { result: s.slice(0, cap), truncated: true, length: s.length, type: result.type }
    : { result: result.value, type: result.type };
}

/**
 * After a timeout: stop the script if it is still running (a while(true), a long sync loop) and free what it held;
 * says what happened. Runtime.terminateExecution ends the current JavaScript run, or the next one when none is
 * running, so it's only sent while the page is busy: on an idle page it would kill an unrelated page task instead.
 * @param {number} tabId
 * @param {Cmd} cmd
 */
async function stopScript(tabId, cmd) {
  // Blocked on a dialog: withDebugger reports the dialog, and the script stays paused until it's closed
  if (getDialog(tabId)) return 'a dialog it opened is blocking it';
  // A trivial evaluate that can't run in time means the page's thread is busy, i.e. still running the script
  const probe = await cmd('Runtime.evaluate', { expression: '0' }, BUSY_PROBE_MS, 'busy probe')
    .then(() => 'idle', e => (isTimeout(e) ? 'busy' : messageOf(e)));
  if (probe !== 'idle' && probe !== 'busy') return `it could not be checked or stopped (${probe})`;
  const stopped = probe === 'busy'
    && await cmd('Runtime.terminateExecution', {}, STOP_MS, 'terminate').then(() => true, () => false);
  // swallow: best effort
  await cmd('Runtime.releaseObjectGroup', { objectGroup: OBJECT_GROUP }, STOP_MS).catch(() => {});
  if (stopped) return 'it was still running and has been stopped';
  if (probe === 'busy') return 'it is still running and stopping it failed: reload the tab to end it';
  // An awaited promise that never settled: no code is running, but timers or loops it started go on until a reload
  return 'it was waiting (an await that never settled), not running; timers or loops it started keep going until the '
    + 'tab reloads';
}
