// --- Script execution (console-like), gated by a human-managed domain allowlist ---
// Default allowlist is ['*'] (all sites: SCRIPT_ALLOWLIST_DEFAULT in shared.js). To lock down, remove '*' in the popup
// and add domains; the list is only editable from the popup, so the MCP side cannot widen it again.
import { withDebugger, inPage, evalValue, sendDebuggerCommand, isDebuggerUnavailable, getDialog, NOT_SCRIPTABLE } from './cdp.js';
import { pageEval } from './page.js';
import { withTimeout, isTimeout, TimeoutError, sleep, clampNumber, serialQueue } from './util.js';
import { SCRIPT_ALLOWLIST_DEFAULT } from './shared.js';

const SCRIPT_TIMEOUT_MS = 20000;
const SCRIPT_TIMEOUT_MIN_MS = 1000;
const SCRIPT_TIMEOUT_MAX_MS = 60000;
const SCRIPT_RESULT_CAP = 20000;
// With full=true (run_script out_path) the result goes to a file instead of the chat: native messaging takes up to 4 GB
// towards the host; this cap only guards the worker's memory
const SCRIPT_FULL_CAP = 60 * 1024 * 1024; // room under the 64 MiB native message for escaping
const WAKE_PROBES = 4;
const PROBE_MS = 1000;
// After a script timeout: how long a trivial evaluate may take before the page counts as busy, and the stop's own budget
const BUSY_PROBE_MS = 500;
const STOP_MS = 3000;

// Task-queue probe: a MessageChannel message runs promptly in a merely throttled background tab (timer
// throttling doesn't touch it) but never in a frozen one. Edge "sleeping tabs" freeze the page: sync code
// still runs, but tasks, timers and network callbacks don't, so every awaited Promise hangs
const TASK_PROBE = 'new Promise(r => { const c = new MessageChannel(); c.port1.onmessage = () => r(true); c.port2.postMessage(0); })';

const WOKE = 'tab was frozen (sleeping); woke it before running';
const THROTTLE_HINT = ' Pass timeout_ms (up to 60000) for slow work such as fetching a big file. Background tabs throttle timers '
  + '(setTimeout fires at most once a second, about once a minute after ~5 min hidden), so avoid sleeps/timeouts in hidden-tab scripts.';

// Code with a top-level `return` is illegal as a script; run it as an async function body instead
const asFunctionBody = code => `(async () => {\n${code}\n})()`;
const isIllegalReturn = msg => /Illegal return statement/.test(msg || '');

// Same clamp as tools/script.py: keep the two in step
function clampScriptTimeout(ms) {
  const n = Number(ms);
  return n > 0 ? clampNumber(n, SCRIPT_TIMEOUT_MIN_MS, SCRIPT_TIMEOUT_MAX_MS, SCRIPT_TIMEOUT_MS) : SCRIPT_TIMEOUT_MS;
}

// '*' allows every site (the default); otherwise exact host or true subdomain only
// ('evil-github.com' must not match 'github.com'). A stored value that isn't a list (corrupted) allows nothing
export function hostAllowed(host, list) {
  if (!Array.isArray(list)) return false;
  return list.includes('*') || list.some(d => host === d || host.endsWith('.' + d));
}

// Serialized (concurrent runs' read-modify-writes would drop entries) and never rejects: by the time it runs the
// script has run, and a storage failure must not turn that result into an error
const logQueue = serialQueue();
function logScript(entry) {
  return logQueue(async () => {
    const { scriptLog = [] } = await chrome.storage.local.get('scriptLog');
    scriptLog.push({ ts: Date.now(), ...entry, code: entry.code.slice(0, 2000) });
    await chrome.storage.local.set({ scriptLog: scriptLog.slice(-100) });
  }).catch(e => console.error('script log failed', e));
}

export async function getScriptInfo() {
  const { scriptAllowlist = SCRIPT_ALLOWLIST_DEFAULT, scriptLog = [] } = await chrome.storage.local.get(['scriptAllowlist', 'scriptLog']);
  return { allowlist: scriptAllowlist, recent: scriptLog.slice(-20) };
}

// Fallback when the debugger is refused (or missing): indirect eval in the page's main world (subject to the page's CSP)
async function evalInPage(tabId, code, timeoutMs, allowed, cap = SCRIPT_RESULT_CAP) {
  try {
    // Same re-check as the debugger path: the tab may have navigated since the URL check in runScript
    if (!allowed((await inPage(tabId, () => location.hostname)) || '')) {
      return { error: 'tab navigated to a non-allowlisted domain', mode: 'page-eval' };
    }
    const r = await inPage(tabId, pageEval, [code], timeoutMs);
    if (!r) return { error: NOT_SCRIPTABLE, mode: 'page-eval' };
    if (!r.ok) return { error: r.err, mode: 'page-eval' };
    if (r.s.length > cap) return { result: r.s.slice(0, cap), truncated: true, length: r.s.length, type: r.t, mode: 'page-eval' };
    return { result: r.s === 'undefined' ? undefined : JSON.parse(r.s), type: r.t, mode: 'page-eval' };
  } catch (e) {
    return { error: e.message, mode: 'page-eval' };
  }
}

// Whether the tab's page runs tasks (TASK_PROBE). Raced outside cmd(): a probe timeout is an answer, and must not
// drop the session the way cmd timeouts do
async function runsTasks(tabId) {
  const p = sendDebuggerCommand(tabId, 'Runtime.evaluate', { expression: TASK_PROBE, awaitPromise: true, returnByValue: true });
  try {
    return (await withTimeout(p, PROBE_MS, 'probe')).result?.value === true;
  } catch (e) {
    // Only a probe that never answered means frozen; anything else (session gone, page navigating) is the answer
    if (!isTimeout(e)) throw e;
    return false;
  }
}

// Frozen-tab probe, and a wake when the tab is frozen: { woke } (true when it had to be woken), or the error result
// when waking failed
async function wakeIfFrozen(tabId, cmd) {
  if (await runsTasks(tabId)) return { woke: false };
  // Best effort: the probes right after decide whether the tab woke
  try { await cmd('Page.setWebLifecycleState', { state: 'active' }); } catch {}
  // A thawing page can take a few seconds to run tasks again: one probe right after waking said "frozen"
  // and the next call said "woke" on the same tab
  for (let i = 0; i < WAKE_PROBES; i++) if (await runsTasks(tabId)) return { woke: true };
  return {
    error: 'Tab is frozen (a sleeping background tab): sync code runs but timers, fetch and other async work never complete, '
      + 'and waking it failed. Navigate or reload it (browser_action navigate to its URL) and retry.',
    frozen: true,
  };
}

// Evaluate in a session: frozen-tab probe (and wake), then REPL-mode eval (top-level await, last expression
// is the result, a promise result is awaited), retried as an async function body when the code uses a top-level `return`
async function evalWithDebugger(tabId, code, timeoutMs, allowed, cap = SCRIPT_RESULT_CAP) {
  return withDebugger(tabId, async (cmd) => {
    // Re-check after attach: the tab may have navigated since the URL check in runScript
    if (!allowed((await evalValue(cmd, 'location.hostname')) || '')) throw new Error('tab navigated to a non-allowlisted domain');
    const wake = await wakeIfFrozen(tabId, cmd);
    if (wake.error) return wake;
    const { woke } = wake;

    const started = Date.now();
    const left = () => Math.max(1, timeoutMs - (Date.now() - started));
    // Re-worded, still a TimeoutError: that is what makes withDebugger drop the session. Dropping it only loses the
    // reply (and a pinned session isn't dropped at all), so a script that is still running is stopped first
    const timedOut = async e => {
      if (!isTimeout(e)) throw e;
      throw new TimeoutError(`script timed out after ${timeoutMs}ms; ${await stopScript(tabId, cmd)}.${THROTTLE_HINT}`);
    };
    const evaluate = expression => cmd('Runtime.evaluate', { expression, objectGroup: 'bm-script', awaitPromise: true, replMode: true },
      left(), 'script').catch(timedOut);
    const describe = r => r.exceptionDetails.exception?.description || r.exceptionDetails.text;
    let r = await evaluate(code);
    if (r.exceptionDetails && isIllegalReturn(describe(r))) r = await evaluate(asFunctionBody(code));
    // REPL mode awaits top-level `await` but hands back a promise-valued last expression unsettled (so the
    // async body above, or a bare fetch(), would read as {}): settle it, and read any object by value
    if (!r.exceptionDetails && r.result.objectId) {
      const settle = {
        objectId: r.result.objectId, functionDeclaration: 'function () { return this; }', awaitPromise: true, returnByValue: true,
      };
      r = await cmd('Runtime.callFunctionOn', settle, left(), 'script').catch(timedOut);
    }
    await cmd('Runtime.releaseObjectGroup', { objectGroup: 'bm-script' }).catch(() => {});
    if (r.exceptionDetails) return { error: describe(r) };
    // NaN, Infinity, -0 and BigInt have no JSON form: CDP sends them as text (unserializableValue)
    if (r.result.unserializableValue) {
      return { result: r.result.unserializableValue, type: r.result.type, unserializable: true, ...(woke ? { woke: WOKE } : {}) };
    }
    const s = JSON.stringify(r.result.value) ?? 'undefined';
    const out = s.length > cap
      ? { result: s.slice(0, cap), truncated: true, length: s.length, type: r.result.type }
      : { result: r.result.value, type: r.result.type };
    if (woke) out.woke = WOKE;
    return out;
  });
}

// After a timeout: stop the script if it is still running (a while(true), a long sync loop) and free what it held;
// says what happened. Runtime.terminateExecution ends the current JavaScript run, or the next one when none is
// running, so it's only sent while the page is busy: on an idle page it would kill an unrelated page task instead
async function stopScript(tabId, cmd) {
  // Blocked on a dialog: withDebugger reports the dialog, and the script stays paused until it's closed
  if (getDialog(tabId)) return 'a dialog it opened is blocking it';
  // A trivial evaluate that can't run in time means the page's thread is busy, i.e. still running the script
  const probe = await cmd('Runtime.evaluate', { expression: '0' }, BUSY_PROBE_MS, 'busy probe')
    .then(() => 'idle', e => (isTimeout(e) ? 'busy' : e.message));
  if (probe !== 'idle' && probe !== 'busy') return `it could not be checked or stopped (${probe})`;
  const stopped = probe === 'busy' && await cmd('Runtime.terminateExecution', {}, STOP_MS, 'terminate').then(() => true, () => false);
  await cmd('Runtime.releaseObjectGroup', { objectGroup: 'bm-script' }, STOP_MS).catch(() => {});
  if (stopped) return 'it was still running and has been stopped';
  if (probe === 'busy') return 'it is still running and stopping it failed: reload the tab to end it';
  // An awaited promise that never settled: no code is running, but timers or loops it started go on until a reload
  return 'it was waiting (an await that never settled), not running; timers or loops it started keep going until the tab reloads';
}

export async function runScript(tabId, code, timeoutMs, full = false) {
  return runScriptCapped(tabId, code, clampScriptTimeout(timeoutMs), full ? SCRIPT_FULL_CAP : SCRIPT_RESULT_CAP);
}

// run_script's whole path (allowlist, frozen-tab wake, script log) with the caller's own timeout and result cap:
// download's page mode, whose base64 answer can pass run_script's 64 MB and which may take up to 90s
export async function runScriptCapped(tabId, code, timeoutMs, cap) {
  if (typeof tabId !== 'number' || typeof code !== 'string' || !code) {
    return { error: 'tabId (number) and code (non-empty string) required' };
  }
  let tab = await chrome.tabs.get(tabId);
  // A tab opened a moment ago has no committed url yet (only pendingUrl): wait briefly instead of calling it domain ''
  for (let i = 0; i < 20 && !tab.url && tab.pendingUrl; i++) {
    await sleep(150);
    tab = await chrome.tabs.get(tabId);
  }
  let host = '';
  try {
    const u = new URL(tab.url || tab.pendingUrl);
    if (u.protocol === 'http:' || u.protocol === 'https:') host = u.hostname;
  } catch {}
  const { scriptAllowlist = SCRIPT_ALLOWLIST_DEFAULT } = await chrome.storage.local.get('scriptAllowlist');
  if (!host || !hostAllowed(host, scriptAllowlist)) {
    await logScript({ tabId, url: tab.url, code, ok: false, error: 'domain not allowlisted' });
    return {
      error: `Domain '${host || (tab.url || tab.pendingUrl || '').slice(0, 60)}' is not in the script allowlist. `
        + 'Add it from the extension popup (Script allowlist).',
      allowlist: scriptAllowlist,
    };
  }

  let out;
  try {
    out = await evalWithDebugger(tabId, code, timeoutMs, h => hostAllowed(h, scriptAllowlist), cap);
  } catch (e) {
    out = isDebuggerUnavailable(e) ? await evalInPage(tabId, code, timeoutMs, h => hostAllowed(h, scriptAllowlist), cap)
      : { error: e.message };
  }
  await logScript({ tabId, url: tab.url, code, ok: !out.error, error: out.error });
  return out;
}
