// Service worker entry: native port, one action registry shared by the native host and the popup, alarms
import { focusBlocked, isBrowserPage } from './util.js';
import { isDebuggerUnavailable, debuggerRefusal } from './cdp.js';
import { doAction, isTabLevel, uploadReported } from './actions.js';
import { screenshotTab } from './capture.js';
import { runScript, getScriptInfo } from './script.js';
import {
  getTabs, getTabsWithMemory, closeTabs, openTabs, createGroup, addToGroup, ensureLoaded,
} from './tabs.js';
import {
  getTabTracking, getTabActivity, getStaleTabs, getDecisionLog, getDomainStats, recordCleanupResult, runCheckpoint,
} from './tracking.js';
import { debugCapture, readConsole, readNetwork } from './debug.js';
import { readPage, findInPage, getPageText, waitFor } from './read.js';
import { setViewport } from './viewport.js';
import { tabHandle, resolveTab, addHandles } from './handles.js';
import { download } from './download.js';
import { ACTION_CONTRACT } from './contract.js';

const NATIVE_HOST = 'com.tabmanager.host';
let port = null;
let reconnectTimer = null;
// A host that is missing or keeps exiting would be spawned every 2s: back off up to 30s, back to 2s once one answers
const RECONNECT_MIN_MS = 2000, RECONNECT_MAX_MS = 30000;
let reconnectDelay = RECONNECT_MIN_MS;

// One message to the native host carries at most 64 MiB (Chrome's limit; host.py refuses bigger frames too). A bigger
// reply was dropped and the caller waited out its whole timeout as if the tab hung: answer with what went wrong instead
export const NATIVE_REPLY_MAX = 64 * 1024 * 1024 - 64 * 1024;
export function sizedReply(id, result, max = NATIVE_REPLY_MAX) {
  let size;
  try {
    size = new Blob([JSON.stringify({ id, result })]).size;
  } catch (e) {
    // A BigInt or a cycle (TypeError) is not JSON at all, whatever its size; only a RangeError means too big to encode
    if (!(e instanceof RangeError)) return { id, result: { error: `the answer can't be encoded as JSON (${e?.message ?? e}): return plain data` } };
    size = Infinity;
  }
  if (size <= max) return { id, result };
  const what = size === Infinity ? 'too big to encode' : `${Math.round(size / 1048576)} MB`;
  const error = `the answer is ${what}, over the 64 MB one native message can carry: narrow it (a smaller selection or filter) or split it`;
  return { id, result: { error } };
}

// Every action's handler: run(payload, ctx). ctx.source is 'native' (an agent via the host) or 'popup' (a human, via an
// extension page); ctx.sender is the runtime sender for popup calls. An action's traits are in extension/contract.json
// (through the generated contract.js), the one place both sides read them: inPage (the action works inside the tab's
// page, through page scripts or the debugger, so dispatch first refuses a browser page, where it would only hit the
// browser's refusal or hang, and loads a never-loaded or discarded tab: ensureLoaded), readOnly (the server may resend
// it after a lost answer) and keys (every payload key it reads: registry.test checks the handlers against them, and
// mcp-server/tests/test_contract.py what the server sends, so a misspelt key fails a test instead of being dropped
// silently). A new action goes in both; registry.test fails until it is
export const HANDLERS = {
  // native + popup
  ping: () => 'pong',
  // rows carry the name of the tab's handle (browser_tab), or null
  getTabs: async () => addHandles(await getTabs()),
  // Attaches to tabs itself, skipping browser pages and never-loaded tabs
  getTabsWithMemory: () => getTabsWithMemory(),
  closeTabs: p => closeTabs(p.tabIds),
  // browser_action (inPage per IN_PAGE_WHEN)
  action: (p, ctx) => doAction(p.tabId, p, ctx),
  screenshot: p => screenshotTab(p.tabId, p),
  runScript: p => runScript(p.tabId, p.code, p.timeoutMs, !!p.full), // full: no result cap (out_path)
  getScriptInfo: () => getScriptInfo(),
  openTabs: (p, ctx) => (p.active && focusBlocked(p, ctx, 'open_tabs active=true'))
    || openTabs(p.urls, p.active, { waitUntil: p.waitUntil, timeoutMs: p.timeoutMs }),
  createGroup: p => createGroup(p.name, p.color, p.tabIds),
  addToGroup: p => addToGroup(p.groupId, p.tabIds),
  getTabActivity: async () => getTabActivity(await getTabs()),
  getStaleTabs: async p => getStaleTabs(await getTabs(), p.thresholdHours || 2),
  getDecisionLog: async () => ({ data: await getDecisionLog() }),
  getDomainStats: async () => ({ data: await getDomainStats() }),
  getTabTracking: () => ({ data: getTabTracking() }),
  recordCleanupResult: p => recordCleanupResult(p.kept || [], p.closed || []),
  // The reply is sent as soon as this resolves; the reload fires after, so the caller still gets an ack
  // (the port then dies with the worker and the host exits on EOF)
  reloadExtension: () => {
    setTimeout(() => chrome.runtime.reload(), 200);
    return { reloading: true };
  },
  // page reading, wait_for, upload
  readPage: p => readPage(p.tabId, p),
  findInPage: p => findInPage(p.tabId, p.query),
  getPageText: p => getPageText(p.tabId, p),
  waitFor: p => waitFor(p.tabId, p),
  // with browser_action's change report and expect_* (actions.js)
  uploadFiles: p => uploadReported(p.tabId, p),
  // console/network capture
  debugCapture: p => debugCapture(p.tabId, p),
  readConsole: p => readConsole(p.tabId, p),
  readNetwork: p => readNetwork(p.tabId, p),
  // viewport / device emulation
  setViewport: p => setViewport(p.tabId, p),
  // named tab handles (handles.js): browser_tab, and a name in another tool's tab_id
  tabHandle: p => tabHandle(p),
  resolveTab: p => resolveTab(p),
  // fetch with the page's session (download.js); the server writes the file
  download: p => download(p.tabId, p),

  // popup / extension pages
  // Popup: name this profile; the host puts it in the registry so --profile=<name> finds it
  setProfileName: async p => {
    const name = String(p.name || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24);
    await chrome.storage.local.set({ profileName: name || null });
    if (port) port.postMessage({ action: 'rename', payload: { name: name || null } });
    return { ok: true, name: name || null };
  },
};

// inPage for the actions whose contract says "payload": whether the call works inside the page depends on it
export const IN_PAGE_WHEN = {
  // browser_action: in the page, except its tab-level sub-actions (navigate, back, forward, activate)
  action: p => !isTabLevel(p.action),
  // url_contains alone reads only the tab's URL: a discarded tab isn't reloaded for it
  waitFor: p => !!(p.selector || p.ref || p.text),
  // Only start works in the page: status and stop read the extension's own state, so a discarded tab stays as it is
  debugCapture: p => p.mode === 'start',
};

// The registry dispatch runs: every contract action as { inPage (true, false or a function of the payload), keys, run }
export const ACTIONS = Object.fromEntries(Object.entries(ACTION_CONTRACT).map(([name, t]) => [name, {
  inPage: t.inPage === 'payload' ? IN_PAGE_WHEN[name] : t.inPage, keys: t.keys, run: HANDLERS[name],
}]));

// A call that works inside a tab's page, from its action's inPage trait
function inPageCall(action, p) {
  const inPage = ACTIONS[action]?.inPage;
  return typeof p.tabId === 'number' && (typeof inPage === 'function' ? !!inPage(p) : inPage === true);
}

async function browserPageError(action, payload) {
  if (!inPageCall(action, payload)) return null;
  const tab = await chrome.tabs.get(payload.tabId).catch(() => null);
  const url = tab && (tab.url || tab.pendingUrl);
  if (!isBrowserPage(url)) return null;
  return {
    error: `${url.slice(0, 80)} is a browser page: browsers let no extension read, screenshot or click their own pages `
      + '(settings, new tab, web store). Ask the user to do it there, set it by browser policy, or navigate the tab elsewhere.',
    browserPage: true,
  };
}

// Chrome's "No tab with id: N." means the tab closed, or the id is from before a browser restart (ids are renumbered
// then): say so, and how to find the tab again, instead of the bare message
function goneTab(message) {
  const m = /No tab with id: (\d+)/.exec(message || '');
  return m && {
    error: `tab ${m[1]} no longer exists (closed, or the browser restarted and renumbered its tabs). Find it: `
      + 'browser_get_tabs_ext url_contains=<part of its URL>, or name it so it survives restarts: browser_tab name=<name> url=<URL>',
    gone: true,
  };
}

export async function dispatch(action, payload = {}, ctx = { source: 'native' }) {
  const entry = ACTIONS[action];
  if (!entry) return { error: `Unknown action: ${action}` };
  try {
    const blocked = await browserPageError(action, payload);
    if (blocked) return blocked;
    const loaded = inPageCall(action, payload) ? await ensureLoaded(payload.tabId) : null;
    const out = await entry.run(payload, ctx);
    const isObject = out && typeof out === 'object' && !Array.isArray(out);
    // Handlers that catch and answer { error: e.message } get the same gone-tab answer as ones that throw
    const gone = isObject && typeof out.error === 'string' && goneTab(out.error);
    if (gone) return { ...out, ...gone };
    return loaded && isObject ? { ...out, loaded } : out;
  } catch (err) {
    // No debugger in this browser, or another extension's frame blocks it: one answer (with unsupported: true where
    // there is none) for every action that needs it, also those without a debugger-free fallback of their own
    if (isDebuggerUnavailable(err)) return debuggerRefusal(action, err);
    // Not always an Error (a thrown string, undefined): reading .message off it must not make dispatch reject, or
    // the native caller never gets its reply
    const message = err?.message ?? String(err);
    return goneTab(message) || { error: message };
  }
}

// Detect browser type and generate unique profile ID per browser profile
async function getBrowserInfo() {
  const ua = navigator.userAgent;
  let browser = 'chrome';
  if (ua.includes('Edg/')) browser = 'edge';
  // chrome.runtime.id is same across profiles for unpacked extensions, so use a persistent UUID
  const data = await chrome.storage.local.get(['profileId', 'profileName']);
  let profileId = data.profileId;
  if (!profileId) {
    profileId = crypto.randomUUID().slice(0, 8);
    await chrome.storage.local.set({ profileId });
  }
  // name: what the user called this profile in the popup ("work"); MCP callers can pass it as --profile
  return { browser, profile: profileId, name: data.profileName || null };
}

function scheduleReconnect(ms) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connectNative, ms);
}

// Connect to native host on startup
function connectNative() {
  // One port per worker: the keepalive alarm and a pending reconnect can both get here, and a second port
  // would register a second host for this profile
  if (port) return;
  clearTimeout(reconnectTimer);
  let p;
  try {
    p = chrome.runtime.connectNative(NATIVE_HOST);
  } catch (err) {
    console.error('Failed to connect to native host:', err);
    scheduleReconnect(5000);
    return;
  }
  port = p;
  console.log('Connected to native host');
  // The listeners below use this connection's own port: the global one may already be null or a newer one

  // Identify browser+profile on connect
  getBrowserInfo().then(info => p.postMessage({ action: 'identify', payload: info }))
    .catch(e => console.error('identify failed:', e?.message));

  p.onMessage.addListener(async (message) => {
    reconnectDelay = RECONNECT_MIN_MS;
    const { action, id, payload } = message;
    // The action only: payloads carry whole scripts and base64 files
    console.log('Received from native:', action);
    const result = await dispatch(action, payload || {}, { source: 'native' });
    // Back to the host that asked; it may have gone meanwhile
    try { p.postMessage(sizedReply(id, result)); } catch (e) { console.warn(`reply to ${action} dropped:`, e?.message); }
  });

  p.onDisconnect.addListener(() => {
    console.log('Native host disconnected:', chrome.runtime.lastError?.message);
    if (port === p) port = null;
    scheduleReconnect(reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
  });
}

// Messages from the popup and other extension pages, through the same dispatch as native calls (same guards, a
// failing handler replies { error }, so the popup can tell a failure from an empty result). Unknown actions get no reply
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!ACTIONS[message?.action]) return;
  const { action, ...payload } = message;
  dispatch(action, payload, { source: 'popup', sender }).then(sendResponse);
  return true;
});

// MV3 keepalive: a 20s alarm wakes the worker before its 30s idle suspend (Chrome may round alarm periods up to
// 30s; the open native port keeps the worker alive on its own as well)
chrome.alarms.create('keepalive', { periodInMinutes: 20/60 });
// Periodic checkpoint: tabs still alive = survived signal
chrome.alarms.create('checkpoint', { periodInMinutes: 30 });
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'keepalive') {
    // Reconnect the native port if it dropped (the alarm itself is what keeps the worker awake)
    connectNative();
    return;
  }
  // Logged like the decision flushes: a failed tab query must not be an unhandled rejection
  if (alarm.name === 'checkpoint') await runCheckpoint().catch(e => console.error('checkpoint failed', e));
});

// Connect on startup
connectNative();
console.log('Tab Manager extension loaded');
