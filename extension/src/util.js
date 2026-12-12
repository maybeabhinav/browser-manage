// Small shared helpers used across modules

export const sleep = ms => new Promise(r => setTimeout(r, ms));

// The browser refuses tab edits while the user drags a tab ("Tabs cannot be edited right now (user may be
// dragging a tab)"); the drag ends within seconds, so retry for up to ~5s instead of failing the call
export async function editTabs(fn, tries = 10) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries || !/cannot be edited right now/i.test(e?.message || '')) throw e;
      await sleep(500);
    }
  }
}

export const CDP_TIMEOUT_MS = 8000;

// A caller's number clamped into min..max; dflt when it's missing or not a finite number (NaN, Infinity, a string)
export function clampNumber(v, min, max, dflt) {
  const n = typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : dflt;
}

// What withTimeout rejects with. Checked by class, not message text: callers that re-word a timeout throw one too,
// so the debugger session still gets dropped (cdp.js)
export class TimeoutError extends Error {}
export const isTimeout = e => e instanceof TimeoutError;

// A stuck call must reject so the caller can recover (and the debugger session gets dropped);
// otherwise every later command on the tab queues behind it
export function withTimeout(p, ms, label) {
  p.catch(() => {});
  let timer;
  const expire = new Promise((_, rej) => { timer = setTimeout(() => rej(new TimeoutError(`${label} timed out after ${ms}ms`)), ms); });
  // Cleared once p settles: hot loops (frame pumps) would otherwise pile up one pending timer per call
  return Promise.race([p, expire]).finally(() => clearTimeout(timer));
}

// Calls for one key run one after another, each once the previous one settled: per-tab state that is checked,
// then awaited on (a pin), then recorded can't be changed by a second call in between
export function serialByKey() {
  const tails = new Map();
  return (key, fn) => {
    const run = (tails.get(key) || Promise.resolve()).then(fn);
    const tail = run.then(() => {}, () => {});
    tails.set(key, tail);
    tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    return run;
  };
}

// One such queue for everything (serialByKey with a single key): queue(fn) runs fn once every call queued before it
// has settled, and returns fn's promise; a call that fails doesn't stop the ones after it. For read-modify-writes of
// one storage key and other one-at-a-time work
export function serialQueue() {
  const serial = serialByKey();
  return fn => serial(0, fn);
}

// Poll until the tab's page has loaded: true, or false when ms ran out or the tab is gone (the caller's next
// chrome.tabs call reports a closed tab)
export async function waitForComplete(tabId, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if ((await chrome.tabs.get(tabId)).status === 'complete') return true; } catch { return false; }
    await sleep(150);
  }
  return false;
}

// Whether a tab (a chrome.tabs.Tab) paints frames of its own, i.e. the user can see it: only the active tab of the
// focused window surely does (an active tab in a window behind other apps is occluded, i.e. hidden). The one rule for
// input (real or synthetic) and for pumping frames; capture.js decides differently, and says why
export const isPainting = async tab => !!tab.active && (await chrome.windows.get(tab.windowId)).focused;

// The tab's url, or null once it's gone: an action that closed its own tab (a "close" button) still worked
export const tabUrl = tabId => chrome.tabs.get(tabId).then(t => t.url || t.pendingUrl || '', () => null);

// The fields a result gets when its page was still loading after waiting ms for it (the url may not be final yet)
export const stillLoading = ms => ({
  loading: true, warning: `the page was still loading after ${ms / 1000}s; read it again before relying on it`,
});

// Pages the browser keeps every extension out of (no debugger, no scripts): its own pages and the web stores
const BROWSER_PAGE_RE = new RegExp('^(chrome|edge|devtools|view-source|chrome-untrusted|about):'
  + '|^https://(chromewebstore\\.google\\.com|chrome\\.google\\.com/webstore|microsoftedge\\.microsoft\\.com/addons)');
export const isBrowserPage = url => !!url && url !== 'about:blank' && BROWSER_PAGE_RE.test(url);

// Hostname without a leading "www." (only there: "foowww.bar.com" keeps its letters)
export function getDomainFromUrl(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

// Agents (native callers) must opt in to anything that pulls the user's window or tab into focus;
// returns an error result to send back, or null when allowed. Popup calls are a human, always allowed
export function focusBlocked(payload, ctx, what) {
  if (ctx?.source !== 'native' || payload?.allowFocus === true) return null;
  return { error: `${what} would take focus of the user's browser window; pass allow_focus=true to do it anyway` };
}

// This browser session's id, made on first use and kept in chrome.storage.session. The browser clears that when it
// restarts (and renumbers its tabs), and when the extension is reloaded or updated; a worker restart keeps it
let makingBootId = null;
export async function sessionBootId() {
  const { bootId: id } = await chrome.storage.session.get('bootId');
  if (id) return id;
  makingBootId ||= (async () => {
    const fresh = crypto.randomUUID();
    await chrome.storage.session.set({ bootId: fresh });
    return fresh;
  })().finally(() => { makingBootId = null; });
  return makingBootId;
}
