// Ways to run things in a tab: a shared chrome.debugger session manager, and a chrome.scripting runner.
// This is the only module that touches chrome.debugger: everything else goes through the exports below, so a
// browser without it (Firefox-based) only needs this file to know: subscriptions are no-ops there and attaching
// fails with DebuggerMissingError, which callers treat like a foreign-frame refusal (debugger-free fallback, or
// an error with unsupported: true)
import { withTimeout, isTimeout, CDP_TIMEOUT_MS } from './util.js';

// --- The debugger API, or its absence ---
const api = globalThis.chrome?.debugger;
export const HAS_DEBUGGER = !!api;
export class DebuggerMissingError extends Error {}
const MISSING = 'the debugger isn\'t available in this browser (no chrome.debugger API)';

// debugger.attach refuses any tab holding another extension's frame (e.g. an injected overlay iframe),
// which kills every CDP tool on that tab
const isForeignFrameError = e => /URL of different extension/.test(e?.message || '');
export const isDebuggerMissing = e => e instanceof DebuggerMissingError;
// The debugger can't be had for this tab (foreign frame) or at all (missing): callers fall back to debugger-free APIs
export const isDebuggerUnavailable = e => isForeignFrameError(e) || isDebuggerMissing(e);
// Why, as a phrase for modes and messages
export const unavailableReason = e => (isDebuggerMissing(e) ? 'no debugger in this browser'
  : "debugger blocked by another extension's frame");
// The answer of a call that can't work without the debugger, in a browser that has none
export const noDebuggerResult = what => ({ error: `${what} needs the debugger, which this browser doesn't have`, unsupported: true });
// The same for a refusal error e (isDebuggerUnavailable): no debugger here, or this tab blocks it. Every module's
// "needs the debugger" answer comes from these two, so the wording and the unsupported flag are the same everywhere
export const debuggerRefusal = (what, e) => (isDebuggerMissing(e) ? noDebuggerResult(what)
  : { error: `${what} needs the debugger, which is blocked by another extension's frame in this tab` });

// Debugger events and detaches, for every tab (fn gets ({ tabId }, method, params) / ({ tabId })). onDebuggerEvent
// returns the unsubscribe
export function onDebuggerEvent(fn) {
  api?.onEvent.addListener(fn);
  return () => api?.onEvent.removeListener(fn);
}
export const onDebuggerDetach = fn => api?.onDetach.addListener(fn);
// A command on the tab's attachment outside withDebugger: no timeout, no session bookkeeping (event handlers,
// probes that race their own timeout)
export const sendDebuggerCommand = (tabId, method, params) =>
  (api ? api.sendCommand({ tabId }, method, params) : Promise.reject(new DebuggerMissingError(MISSING)));

// One debugger attachment per tab, shared by every caller. Sessions stay attached between calls (no
// infobar flicker, no re-attach cost) and detach after IDLE_DETACH_MS without use, unless pinned
// (e.g. by a console/network capture). Refcounting keeps one call from detaching under another.
// All of this is worker memory: after a worker restart a pinned tab's mode (viewport, capture, visible mode) is
// forgotten here while Chrome may keep the attachment; reconcile below detaches those at worker start.
const IDLE_DETACH_MS = 30000;
// A startup cleanup command on a leftover attachment: short, a tab blocked by a dialog must not hold up the first call
const LEFTOVER_CMD_MS = 2000;
const sessions = new Map(); // tabId -> session
// JS dialogs (alert/confirm/prompt/beforeunload) open in a tab we're attached to. A dialog blocks the page, so
// every command would just time out; with the Page domain on from attach, its opening is reported and known
const dialogs = new Map(); // tabId -> { type, message, url }
export const getDialog = tabId => dialogs.get(tabId) || null;
// Forget a tab's dialog that Chrome says is no longer showing (its close event was missed, e.g. a navigation tore it down)
export const clearDialog = tabId => { dialogs.delete(tabId); };
const dialogError = d => `the page is showing a ${d.type} dialog ("${(d.message || '').slice(0, 120)}"), which blocks it; `
  + 'close it with browser_action action=dialog accept=true|false';

onDebuggerEvent(({ tabId }, method, params) => {
  if (method === 'Page.javascriptDialogOpening') dialogs.set(tabId, { type: params.type, message: params.message, url: params.url });
  else if (method === 'Page.javascriptDialogClosed') dialogs.delete(tabId);
});

// Page-level leftovers of a mode that a detach doesn't undo (visible mode's spoof in the live page): expressions
// modules register at import, run on each leftover attachment before reconcile detaches it
const leftoverCleanups = [];
export const onLeftoverCleanup = expression => { leftoverCleanups.push(expression); };

// Worker start: detach every attached tab, since no session can exist yet (acquire waits for this). Chrome may have
// kept attachments of ours across a worker restart, with their infobar, emulation and screencast, which nothing
// here owns any more. Detach only ever ends this extension's own attachment (one held by DevTools or another
// extension is refused, as is a tab we're not attached to), so trying every attached target is safe whether or not
// Chrome kept ours, and whoever else is attached
async function reconcile() {
  if (!api?.getTargets) return;
  const targets = await withTimeout(api.getTargets(), CDP_TIMEOUT_MS, 'debugger targets');
  await Promise.all(targets.filter(t => t.attached && t.tabId != null).map(async ({ tabId }) => {
    for (const expression of leftoverCleanups) {
      await withTimeout(api.sendCommand({ tabId }, 'Runtime.evaluate', { expression }), LEFTOVER_CMD_MS, 'leftover cleanup')
        .catch(() => {});
    }
    await api.detach({ tabId }).catch(() => {});
  }));
}
const reconciled = reconcile().catch(e => console.warn('debugger reconcile failed:', e?.message));

async function acquire(tabId) {
  if (!api) throw new DebuggerMissingError(MISSING);
  await reconciled;
  let s = sessions.get(tabId);
  if (!s) {
    s = { tabId, refs: 0, pinners: new Set(), attached: false, attaching: null, idleTimer: null, dropAfter: false };
    sessions.set(tabId, s);
  }
  clearTimeout(s.idleTimer);
  s.refs++; // counted before awaiting so a concurrent release can't detach mid-attach
  try {
    if (!s.attached) {
      s.attaching ||= attach(s);
      await s.attaching;
    }
    return s;
  } catch (e) {
    s.refs--;
    if (!s.refs && !s.pinners.size && sessions.get(tabId) === s) sessions.delete(tabId);
    throw e;
  }
}

function attach(s) {
  const { tabId } = s;
  const raw = api.attach({ tabId }, '1.3');
  // Bounded: an attach that never settles (tab mid-navigation, busy renderer) would hang the whole command
  return withTimeout(raw, CDP_TIMEOUT_MS, 'debugger attach')
    .catch(async e => {
      if (isTimeout(e)) {
        // The attach can still land later, with no session here to own it (infobar stuck, no idle detach):
        // detach it then, unless a newer session for the tab exists by then (it adopts the attachment)
        raw.then(() => { if (!sessions.has(tabId)) api.detach({ tabId }).catch(() => {}); }, () => {});
        throw e;
      }
      if (!/already attached/i.test(e?.message || '')) throw e;
      // Survives a service worker restart where Chrome kept our attachment but this map was lost. Chrome words
      // that "Another debugger is already attached"; a command only goes through an attachment that is ours, so
      // one refused as "not attached" means someone else holds the tab: report that instead of adopting it
      const ours = await withTimeout(api.sendCommand({ tabId }, 'Page.getNavigationHistory'), CDP_TIMEOUT_MS, 'debugger attach check')
        .then(() => true, err => !/not attached/i.test(err?.message || ''));
      if (!ours) throw e;
    })
    .then(() => {
      s.attached = true;
      // Not awaited: Page.enable waits behind a dialog that's already open, and attach must not
      api.sendCommand({ tabId }, 'Page.enable').catch(() => {});
    })
    .finally(() => { s.attaching = null; });
}

function release(s, { keep = true } = {}) {
  s.refs = Math.max(0, s.refs - 1);
  if (s.refs || s.pinners.size) return;
  if (!keep || s.dropAfter) { detachNow(s); return; }
  clearTimeout(s.idleTimer);
  s.idleTimer = setTimeout(() => { if (!s.refs && !s.pinners.size) detachNow(s); }, IDLE_DETACH_MS);
}

function detachNow(s) {
  clearTimeout(s.idleTimer);
  if (sessions.get(s.tabId) !== s) return; // already gone (onDetach or replaced)
  sessions.delete(s.tabId);
  // Chrome fires no onDetach for our own detach, so the dialog bookkeeping ends here too: a dialog the user closes
  // while we're detached would otherwise fail every later call on the tab with "showing a dialog"
  dialogs.delete(s.tabId);
  if (s.attached) { s.attached = false; api.detach({ tabId: s.tabId }).catch(() => {}); }
}

// Tab closed, navigated to a non-debuggable page, or the user hit Cancel on the infobar
onDebuggerDetach(({ tabId }) => {
  const s = sessions.get(tabId);
  if (!s) return;
  clearTimeout(s.idleTimer);
  s.attached = false;
  sessions.delete(tabId);
  dialogs.delete(tabId);
});

// Run fn(cmd) with the tab's debugger session. cmd(method, params, ms, label) is a timed sendCommand.
// Attach errors (incl. the foreign-extension-frame refusal) propagate so callers can fall back.
// keep=false detaches right after (bulk scans); any timeout drops the session so a hung command dies with it.
// A pinned session (capture, viewport, visible mode) is only dropped when its last pin ends: detaching would
// take the pin owner's state (emulation, injected script, event stream) with it.
export async function withDebugger(tabId, fn, { keep = true, allowDialog = false } = {}) {
  const s = await acquire(tabId);
  const cmd = (method, params, ms = CDP_TIMEOUT_MS, label = method) =>
    withTimeout(api.sendCommand({ tabId }, method, params), ms, label);
  try {
    // A known open dialog: say so now instead of timing out behind it (allowDialog: the call that handles it)
    if (!allowDialog && dialogs.has(tabId)) throw new Error(dialogError(dialogs.get(tabId)));
    return await fn(cmd);
  } catch (e) {
    if (isTimeout(e)) {
      // A dialog that opened during the call is why it hung; keep the session so the dialog can be handled
      if (dialogs.has(tabId)) throw new Error(dialogError(dialogs.get(tabId)), { cause: e });
      s.dropAfter = true;
    }
    throw e;
  } finally {
    release(s, { keep });
  }
}

// The value of an expression evaluated in the page (by value). Rejects with the page's own error when it threw
// (first line, no stack), so callers report that instead of failing on an undefined value
export const evalValue = (cmd, expression, extra = {}) =>
  cmd('Runtime.evaluate', { expression, returnByValue: true, ...extra }).then(r => {
    const x = r.exceptionDetails;
    if (x) throw new Error(`page script failed: ${(x.exception?.description || x.text || 'unknown error').split('\n')[0]}`);
    return r.result?.value;
  });

// A call of an in-page function (page.js) as an expression for Runtime.evaluate: its source applied to the arguments
// as JSON; undefined stays a positional undefined (JSON has none)
export const pageCall = (fn, ...args) => `(${fn})(${args.map(a => (a === undefined ? 'undefined' : JSON.stringify(a))).join(', ')})`;

// The smallest screencast that still makes the renderer produce frames for a hidden tab (paint, visible mode)
export const SCREENCAST_TINY = { format: 'jpeg', quality: 1, maxWidth: 32, maxHeight: 32, everyNthFrame: 1 };
// Screencast frames must be acknowledged or the browser stops sending them
export const ackFrame = (tabId, params) => sendDebuggerCommand(tabId, 'Page.screencastFrameAck', { sessionId: params.sessionId })
  .catch(() => {});

// Hold a tab's session open regardless of idle time, for owner (the mode that needs it: 'capture', 'viewport',
// 'visible'). An owner holds at most one pin on a session and only its own unpin ends it, so an unpin from an owner
// whose pin went with an earlier session (detached meanwhile) can't drop another owner's pin on the new one
export async function pin(tabId, owner) {
  if (!owner) throw new Error('pin needs an owner');
  const s = await acquire(tabId);
  s.pinners.add(owner);
  release(s);
}

export function unpin(tabId, owner) {
  const s = sessions.get(tabId);
  if (!s || !s.pinners.delete(owner)) return;
  s.refs++;
  // A pin ending (viewport reset, capture stopped) means the caller is done: drop the infobar now, not after idle
  release(s, { keep: false });
}

// What a caller answers when inPage got no answer at all: the page couldn't be scripted
export const NOT_SCRIPTABLE = 'page returned nothing (not scriptable: browser/extension page?)';

// Run a function in the page without the debugger: its main world, or world='ISOLATED' (the extension's own)
export async function inPage(tabId, func, args, ms = CDP_TIMEOUT_MS, world = 'MAIN') {
  const [r] = await withTimeout(chrome.scripting.executeScript({ target: { tabId }, world, func, args }), ms, 'executeScript');
  return r?.result;
}

// The same in the main world of every frame of the tab that takes scripts (iframes included): one result per frame
export async function inEveryFrame(tabId, func, args = [], ms = CDP_TIMEOUT_MS) {
  const injected = chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: 'MAIN', func, args });
  const rs = await withTimeout(injected, ms, 'executeScript');
  return rs.map(r => r?.result);
}
