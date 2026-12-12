// --- What an action changed, and the waits around it: page snapshots before and after (diffed), the DOM settling,
// frames for a hidden tab ---
// Snapshots run in the isolated world (chrome.scripting): no debugger, so they work on hidden tabs, where another
// extension's frame blocks the debugger, and never flash the infobar. A snapshot that fails (a frozen tab, a page
// mid-navigation) never fails the action: the report says unknown instead
import { withDebugger, inPage, getDialog, onDebuggerEvent, SCREENCAST_TINY, ackFrame, HAS_DEBUGGER } from './cdp.js';
import { pageState, domSize } from './page.js';
import { sleep, isTimeout, isBrowserPage, waitForComplete, isPainting, clampNumber } from './util.js';
import { isVisibleMode, visibleFrames } from './visible.js';
import { PAINT_MS, PAINT_MIN_MS, PAINT_MAX_MS } from './limits.js';

// One snapshot or settle probe: a page that takes longer is frozen or busy, and the action doesn't wait on it
const SNAPSHOT_MS = 1500;
// Report lists: at most 5 items of at most 80 chars; a text change is mentioned past 20 chars
const LIST_MAX = 5;
const ITEM_MAX = 80;
const TEXT_MIN = 20;
// Settled: no change in element count or text length for 500ms, polled every 100ms, waited for at most 2s
const SETTLE_QUIET_MS = 500;
const SETTLE_MAX_MS = 2000;
const SETTLE_POLL_MS = 100;
// A frame pump is a nudge, never a step that must work
const PUMP_MS = 3000;
const PUMP_SHOT = { format: 'jpeg', quality: 1, clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 }, captureBeyondViewport: true };
// action=paint method=pump: a tiny capture this often
const PAINT_PUMP_MS = 50;

const cut = s => (s.length > ITEM_MAX ? s.slice(0, ITEM_MAX - 1) + '…' : s);
const list = xs => xs.slice(0, LIST_MAX).map(cut);

// Items of a not in b, counted: a heading shown twice and once gone is one gone
function minus(a = [], b = []) {
  const left = new Map();
  for (const x of b) left.set(x, (left.get(x) || 0) + 1);
  return a.filter(x => {
    const n = left.get(x);
    if (!n) return true;
    left.set(x, n - 1);
    return false;
  });
}

// The target element's state change as one phrase ("aria-expanded false→true, value 0→6 chars"), or null
function targetChange(b, a) {
  if (!b) return null;
  if (!a) return 'removed from the page';
  const parts = [];
  for (const k of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if (b[k] === a[k]) continue;
    parts.push(k === 'value_length' ? `value ${b[k] ?? 0}→${a[k] ?? 0} chars` : `${k} ${b[k] ?? 'unset'}→${a[k] ?? 'unset'}`);
  }
  return parts.length ? parts.join(', ') : null;
}

// What changed between two snapshots (pageState results, or { url, title, failed } where one failed), plus what was
// heard during the action: extras.jsDialog { type, message }, extras.newTabs [{ tab_id, url }], extras.closed (the
// tab is gone). Pure. After a navigation the old page's items went as a matter of course, so only what the new page
// shows counts (and an old snapshot that failed doesn't matter). A change of the #fragment alone (an in-page anchor)
// is the same document: its url change is reported, and the page is diffed as usual
export function diffState(before, after, extras = {}) {
  const b = before || {}, a = after || {};
  const ch = {};
  const moved = !!(b.url && a.url && b.url !== a.url);
  const doc = url => url.split('#')[0];
  // A page a JS dialog blocked before the action (answering it: action=dialog) is unknown: what the page shows after it
  // is reported as a new document's would be, rather than nothing at all
  const newDoc = (moved && doc(b.url) !== doc(a.url)) || !!b.dialogBlocked;
  const failed = extras.closed ? 'the tab closed during the action' : a.failed || (!newDoc && b.failed) || null;
  const page = !failed;
  if (moved) ch.url = { from: b.url, to: a.url };
  if (b.title != null && a.title != null && b.title !== a.title) ch.title = { from: b.title, to: a.title };
  const bd = newDoc ? [] : b.dialogs, bn = newDoc ? [] : b.notes;
  if (page) {
    const opened = minus(a.dialogs, bd), closed = minus(bd, a.dialogs);
    if (opened.length) ch.dialog_opened = list(opened);
    if (closed.length) ch.dialog_closed = list(closed);
  }
  if (extras.jsDialog) ch.js_dialog = { type: extras.jsDialog.type, message: cut(String(extras.jsDialog.message || '')) };
  if (page) {
    const appeared = minus(a.notes, bn), disappeared = minus(bn, a.notes);
    if (appeared.length) ch.appeared = list(appeared);
    if (disappeared.length) ch.disappeared = list(disappeared);
    const t = !newDoc && targetChange(b.target, a.target);
    if (t) ch.target = cut(t);
  }
  if (extras.newTabs?.length) ch.new_tabs = extras.newTabs.slice(0, LIST_MAX).map(t => ({ tab_id: t.tab_id, url: cut(t.url || '') }));
  if (page && !newDoc) {
    if (a.focus && a.focus !== b.focus) ch.focus = cut(a.focus);
    const de = (a.elements ?? 0) - (b.elements ?? 0), dt = (a.text ?? 0) - (b.text ?? 0);
    if (de) ch.elements = de;
    if (Math.abs(dt) > TEXT_MIN) ch.text = dt;
  }
  if (failed) ch.unknown = failed;
  else if (!Object.keys(ch).length) ch.nothing = true;
  return ch;
}

// A page that takes no scripts (a browser page): reported as empty, so what the next page shows counts as appeared
const EMPTY = { dialogs: [], notes: [], target: null, focus: null, elements: 0, text: 0 };

// tabId -> { dialog, before }: the page as it was before a reported action that raised the JS dialog still open (its
// own report could take no second look). Answering that same dialog diffs against it
const beforeDialog = new Map();

async function snapshot(tabId, tab, target) {
  const base = { url: tab.url || tab.pendingUrl || '', title: tab.title || '' };
  if (isBrowserPage(base.url)) return { ...base, ...EMPTY };
  // An open JS dialog blocks the page: a script would only time out behind it. The page before the action that raised
  // it stands in, when known
  const dialog = getDialog(tabId), kept = beforeDialog.get(tabId);
  if (kept?.dialog !== dialog) beforeDialog.delete(tabId);
  if (dialog) return kept?.dialog === dialog ? kept.before : { ...base, failed: 'a JS dialog blocked the page', dialogBlocked: true };
  try {
    const s = await inPage(tabId, pageState, [target ?? null], SNAPSHOT_MS, 'ISOLATED');
    if (s && typeof s === 'object' && !s.error) return s;
    return { ...base, failed: s?.error || 'the page could not be scripted' };
  } catch (e) {
    return { ...base, failed: isTimeout(e) ? `the page did not answer within ${SNAPSHOT_MS}ms (a frozen or busy tab)` : e.message };
  }
}

// Watch a tab around an action: the snapshot before (report=true), then the tabs it opens (openerTabId), whether it
// starts a navigation, and a JS dialog it raises. changes() takes the second snapshot and diffs the two (the tab
// may be gone by then: the click closed it); stop() ends the watching
export async function watchTab(tabId, { report = true, target = null } = {}) {
  const tab = await chrome.tabs.get(tabId);
  const before = report ? await snapshot(tabId, tab, target) : null;
  const seen = { newTabs: [], navigated: false, jsDialog: null };
  const onCreated = t => { if (t.openerTabId === tabId) seen.newTabs.push(t.id); };
  const onUpdated = (id, info) => { if (id === tabId && (info.status === 'loading' || info.url)) seen.navigated = true; };
  const offDialog = onDebuggerEvent(({ tabId: t }, method, params) => {
    if (t === tabId && method === 'Page.javascriptDialogOpening') seen.jsDialog = { type: params.type, message: params.message };
  });
  chrome.tabs.onCreated.addListener(onCreated);
  chrome.tabs.onUpdated.addListener(onUpdated);
  return {
    seen,
    stop() {
      chrome.tabs.onCreated.removeListener(onCreated);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      offDialog();
    },
    // { tab (null once it's gone), changed (when report) }. loading: the navigation it waited for hasn't finished, so
    // there is no new page to snapshot yet (the old one may not answer either)
    async changes({ loading = false } = {}) {
      const now = await chrome.tabs.get(tabId).catch(() => null);
      if (!report) return { tab: now };
      const newTabs = await Promise.all(seen.newTabs.map(id => chrome.tabs.get(id)
        .then(t => ({ tab_id: id, url: t.url || t.pendingUrl || '' }), () => ({ tab_id: id, url: '' }))));
      const extras = { jsDialog: seen.jsDialog, newTabs, closed: !now };
      if (!now) return { tab: null, changed: diffState(before, null, extras) };
      // A dialog still open blocks the page: no second snapshot, the page as it was under the tab's url and title
      // (kept for the action that answers the dialog, without this action's target element)
      const dialog = getDialog(tabId);
      if (dialog && !before.failed) beforeDialog.set(tabId, { dialog, before: { ...before, target: null } });
      const after = loading ? { url: now.pendingUrl || now.url, title: now.title, failed: 'the page is still loading' }
        : dialog ? { ...before, url: now.url, title: now.title } : await snapshot(tabId, now, target);
      return { tab: now, changed: diffState(before, after, extras) };
    },
  };
}

// run(watch) with the tab watched (watchTab); the watching ends with it, however it ends
export async function observeAround(tabId, opts, run) {
  const watch = await watchTab(tabId, opts);
  try {
    return await run(watch);
  } finally {
    watch.stop();
  }
}

// A hidden tab renders no frames, so requestAnimationFrame never runs and apps that apply input on the next
// frame (Google Sheets) never do. An offscreen capture makes the renderer produce a few frames
export async function pumpFrames(cmd, n = 2) {
  for (let i = 0; i < n; i++) {
    // A nudge, not a step that must work: the input that follows has its own timeout guard
    await cmd('Page.captureScreenshot', PUMP_SHOT, PUMP_MS).catch(() => {});
  }
}

// One frame for a hidden tab, from outside an action's own session (wait_for polls): true when it was produced
export const pumpOnce = tabId => withDebugger(tabId, cmd => cmd('Page.captureScreenshot', PUMP_SHOT, PUMP_MS))
  .then(() => true, () => false);

// Whether frames have to be made for a tab: it paints none of its own unless it's the active tab of the focused
// window (util.js isPainting). Visible mode streams them already; browser pages and a browser without the debugger
// can't get any
export async function needsFrames(tabId) {
  if (!HAS_DEBUGGER || isVisibleMode(tabId)) return false;
  const t = await chrome.tabs.get(tabId);
  if (isBrowserPage(t.url)) return false;
  return !(await isPainting(t));
}

// Keep a hidden tab painting while fn runs (pulled out of action=paint): its page gets frames all along, so work that
// runs across frames and timers can finish. The browser streams tiny screencast frames (each acknowledged), or
// visible mode's own stream is used (starting or stopping a screencast would end that one). Resolves
// { value, frames, method }. When the stream can't start (no debugger, a dialog, a page still loading) fn runs
// unpainted (frames 0, unpainted: why), unless strict, which throws instead
export async function paintWhile(tabId, fn, { strict = false } = {}) {
  if (isVisibleMode(tabId)) {
    const before = visibleFrames(tabId);
    const value = await fn();
    return { value, frames: Math.max(0, visibleFrames(tabId) - before), method: 'visible-mode' };
  }
  let frames = 0, entered = false;
  const off = onDebuggerEvent(({ tabId: t }, method, params) => {
    if (t !== tabId || method !== 'Page.screencastFrame') return;
    frames++;
    ackFrame(tabId, params);
  });
  try {
    return await withDebugger(tabId, async cmd => {
      await cmd('Page.enable');
      await cmd('Page.startScreencast', SCREENCAST_TINY);
      entered = true;
      try {
        const value = await fn();
        return { value, frames, method: 'screencast' };
      } finally {
        // Visible mode may have started meanwhile, on this same screencast: leave it running then
        if (!isVisibleMode(tabId)) await cmd('Page.stopScreencast').catch(() => {});
      }
    });
  } catch (e) {
    if (entered || strict) throw e;
    return { value: await fn(), frames: 0, method: 'none', unpainted: e.message };
  } finally {
    off();
  }
}

// Keep a hidden tab painting for ms (max 15s): its page thinks it's focused and gets frames all along, so a
// multi-step flow that runs across frames and timers (an image editor, an upload pipeline) can finish.
// method: 'screencast' (the browser streams frames; each is acknowledged; visible mode's own stream when that is
// on) or 'pump' (a tiny capture every ~50ms). browser_action action=paint
export async function paintFor(tabId, p) {
  const ms = clampNumber(Number(p.ms) || PAINT_MS, PAINT_MIN_MS, PAINT_MAX_MS, PAINT_MS);
  return withDebugger(tabId, async cmd => {
    await cmd('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    if (p.method === 'pump') {
      const end = Date.now() + ms;
      let frames = 0;
      while (Date.now() < end) {
        await pumpFrames(cmd, 1);
        frames++;
        await sleep(PAINT_PUMP_MS);
      }
      return { ok: true, method: 'pump', ms, frames };
    }
    const r = await paintWhile(tabId, () => sleep(ms), { strict: true });
    return { ok: true, method: r.method, ms, frames: r.frames };
  });
}

// Wait for the DOM to settle after a load: no change in element count or text length for 500ms, at most 2s (or what
// is left of the caller's budgetMs). paint: screencast frames meanwhile, so a hidden tab renders what it would only
// render with frames (lazy lists, requestAnimationFrame work). Resolves { settled_ms, painted }
export async function settle(tabId, { budgetMs = SETTLE_MAX_MS, paint = false } = {}) {
  const maxMs = Math.max(0, Math.min(SETTLE_MAX_MS, budgetMs));
  // A browser page takes no scripts, so there is nothing to poll (and a closed tab nothing to wait for)
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || isBrowserPage(tab.url)) return { settled_ms: 0, painted: false };
  const quiet = async () => {
    const t0 = Date.now();
    let last = null, since = t0, failures = 0;
    while (Date.now() - t0 < maxMs) {
      // A failed probe (still navigating) counts as a change; three in a row: the page takes no scripts, stop
      const size = await inPage(tabId, domSize, [], SNAPSHOT_MS, 'ISOLATED').then(s => (Array.isArray(s) ? s.join(',') : null), () => null);
      failures = size === null ? failures + 1 : 0;
      if (failures >= 3) break;
      if (size === null || size !== last) {
        last = size;
        since = Date.now();
      } else if (Date.now() - since >= SETTLE_QUIET_MS) break;
      await sleep(SETTLE_POLL_MS);
    }
    return Date.now() - t0;
  };
  if (!paint) return { settled_ms: await quiet(), painted: false };
  const r = await paintWhile(tabId, quiet);
  return { settled_ms: r.value, painted: r.frames > 0 };
}

// Wait for a tab's page to load within timeoutMs, then for its DOM to settle in what is left of it (a hidden tab gets
// screencast frames while it settles, unless paint=false). Resolves { loaded, settled_ms, painted } (the last two
// once loaded)
export async function waitLoaded(tabId, { timeoutMs, paint }) {
  const end = Date.now() + timeoutMs;
  const loaded = await waitForComplete(tabId, timeoutMs);
  if (!loaded) return { loaded };
  const frames = paint !== false && await needsFrames(tabId).catch(() => false);
  return { loaded, ...(await settle(tabId, { budgetMs: end - Date.now(), paint: frames })) };
}
