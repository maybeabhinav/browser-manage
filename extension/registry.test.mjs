// Run: node extension/registry.test.mjs
// Imports the service worker modules against a minimal chrome stub; checks the action registry and the focus gate.
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { useVirtualClock } from './virtual-clock.mjs';

// Timers and Date on a virtual clock: the load, reconnect and wait_for waits below take virtual time, measured exactly
const clock = useVirtualClock();

const calls = [];
const reloaded = new Set();
const listener = () => ({ addListener() {}, removeListener() {} });
const storage = {};
let popupListener, alarmListener;
const ports = [];
let tabList = [];
const attaching = { now: 0, max: 0, tabs: [] };
const created = new Set();
let opensTabs = null, closed405 = false;
globalThis.chrome = {
  runtime: {
    connectNative: () => {
      const port = { disconnect: [], postMessage() {}, onMessage: listener() };
      port.onDisconnect = { addListener: fn => port.disconnect.push(fn) };
      ports.push(port);
      return port;
    },
    onMessage: { addListener: fn => { popupListener = fn; } },
    reload() {},
  },
  storage: { local: {
    get: (k, cb) => { const r = typeof k === 'string' && k in storage ? { [k]: storage[k] } : {}; cb?.(r); return Promise.resolve(r); },
    set: async () => {},
  }, session: { get: async () => ({ bootId: 'boot-1' }), set: async () => {} } },
  tabs: {
    onCreated: { addListener: fn => created.add(fn), removeListener: fn => created.delete(fn) },
    onActivated: listener(), onRemoved: listener(), onUpdated: listener(), onReplaced: listener(),
    query: (q, cb) => { cb?.(tabList); return Promise.resolve(tabList); },
    update: async (id, props) => {
      calls.push(['tabs.update', id, props]);
      if (id === 405) closed405 = true; // the page closes its own tab
      // A navigation that makes the page open tabs (one of them by another tab)
      if (props.url && opensTabs) for (const t of opensTabs) for (const fn of [...created]) fn(t);
      return { id, windowId: 1 };
    },
    create: async (props) => {
      calls.push(['tabs.create', props]);
      if (props.url === 'bad:url') throw new Error('Invalid url: bad:url');
      return { id: 99 };
    },
    get: async id => {
      if (id === 404 || (id === 405 && closed405)) throw new Error(`No tab with id: ${id}.`);
      // 10, 11, 12: discarded by the browser to save memory, until reloaded
      const discarded = (id === 10 || id === 11 || id === 12) && !reloaded.has(id);
      return { id, windowId: 1, active: id === 9, url: id === 6 ? 'edge://settings/system/managePerformance' : 'https://example.com/',
      // 8: a page that never finishes loading
      status: (id === 7 && !reloaded.has(7)) || discarded ? 'unloaded' : id === 8 ? 'loading' : 'complete', discarded };
    },
    reload: async id => { calls.push(['tabs.reload', id]); reloaded.add(id); },
  },
  windows: {
    get: async id => ({ id, focused: true }),
    getAll: async () => [{ id: 2, type: 'normal' }, { id: 1, focused: true, type: 'normal' }],
    update: async (id, props) => { calls.push(['windows.update', id, props]); },
  },
  alarms: { create() {}, onAlarm: { addListener: fn => { alarmListener = fn; } } },
  debugger: {
    onDetach: listener(), onEvent: listener(),
    // Memory scans: count attaches in flight, then refuse (the scan reports that tab as unmeasured)
    attach: async ({ tabId }) => {
      attaching.tabs.push(tabId);
      attaching.max = Math.max(attaching.max, ++attaching.now);
      await new Promise(r => setTimeout(r, 5));
      attaching.now--;
      throw new Error('refused in test');
    },
  },
  tabGroups: { query: async () => [] },
};

const { ACTIONS, HANDLERS, IN_PAGE_WHEN, dispatch, sizedReply } = await import('./src/main.js');
// A reply too big for one native message comes back as an error naming the limit, instead of being dropped
assert.deepStrictEqual(sizedReply('a', { ok: 1 }), { id: 'a', result: { ok: 1 } });
const big = sizedReply('b', { result: 'x'.repeat(2000) }, 1000);
assert.strictEqual(big.id, 'b');
assert.match(big.result.error, /over the 64 MB one native message can carry/);
// One that isn't JSON at all (a BigInt, a cycle) says that, not "too big"
const cyclic = {};
cyclic.self = cyclic;
for (const odd of [{ n: 1n }, cyclic]) {
  const e = sizedReply('c', odd).result.error;
  assert.ok(/^the answer can't be encoded as JSON \(/.test(e) && !/64 MB/.test(e), e);
}

// Every action the old background.js handled (native switch + popup listener), minus the pending-changes preview
// (previewChanges, applyChanges, getPendingChanges, updatePendingChanges): nothing could fill it, so it was removed;
// and getTabMetrics, which neither the MCP server nor the popup called any more
const OLD_NATIVE = ['ping', 'getTabs', 'getTabsWithMemory', 'closeTabs', 'action', 'reloadExtension',
  'screenshot', 'runScript', 'getScriptInfo', 'openTabs', 'createGroup', 'addToGroup',
  'getTabActivity', 'getStaleTabs', 'getDecisionLog', 'getDomainStats', 'getTabTracking', 'recordCleanupResult'];
const OLD_POPUP = ['getTabs', 'getTabsWithMemory', 'getDecisionLog', 'getDomainStats', 'getTabTracking'];
for (const a of ['previewChanges', 'applyChanges', 'getPendingChanges', 'updatePendingChanges', 'getTabMetrics']) assert(!(a in ACTIONS), `${a} is gone`);
for (const a of new Set([...OLD_NATIVE, ...OLD_POPUP])) assert(typeof ACTIONS[a]?.run === 'function', `missing action ${a}`);
// The action contract: extension/contract.json holds every action's traits, read by the MCP server as JSON and by the
// worker through src/contract.js, which must be its current rendering
const { renderContract } = await import('../scripts/gen-contract.mjs');
assert.strictEqual(readFileSync(new URL('./src/contract.js', import.meta.url), 'utf8'),
  renderContract(readFileSync(new URL('./contract.json', import.meta.url), 'utf8')), 'extension/src/contract.js is stale: run node scripts/gen-contract.mjs');
const { ACTION_CONTRACT } = await import('./src/contract.js');
// Every contract action has a handler and no handler is outside the contract; "payload" actions have their inPage function
assert.deepStrictEqual(Object.keys(HANDLERS).sort(), Object.keys(ACTION_CONTRACT).sort(), 'HANDLERS (main.js) vs contract.json actions');
assert.deepStrictEqual(Object.keys(IN_PAGE_WHEN).sort(), Object.keys(ACTION_CONTRACT).filter(n => ACTION_CONTRACT[n].inPage === 'payload').sort(),
  'IN_PAGE_WHEN (main.js) vs contract.json inPage "payload"');
// Each entry is { inPage, keys, run } from the contract (dispatch derives the browser-page and unloaded-tab guards from
// inPage). keys is every payload key the action reads: its handler's and inPage function's p.<key> reads are all in it,
// and, for a handler that doesn't hand the payload on whole, nothing else is (test_contract.py checks Python's payloads
// against keys)
for (const [name, a] of Object.entries(ACTIONS)) {
  const t = ACTION_CONTRACT[name];
  assert.deepStrictEqual(Object.keys(a).sort(), ['inPage', 'keys', 'run'], `${name}: { inPage, keys, run }`);
  assert.strictEqual(typeof a.run, 'function', `${name}: no handler`);
  assert.strictEqual(a.inPage, t.inPage === 'payload' ? IN_PAGE_WHEN[name] : t.inPage, `${name}: inPage`);
  assert.strictEqual(typeof a.inPage === 'function' || typeof a.inPage === 'boolean', true, `${name}: inPage`);
  assert.deepStrictEqual(a.keys, t.keys, `${name}: keys`);
  const reads = new Set([a.run, a.inPage].filter(f => typeof f === 'function').flatMap(f => [...String(f).matchAll(/\bp\.(\w+)/g)].map(m => m[1])));
  const unlisted = [...reads].filter(k => !a.keys.includes(k));
  assert.deepStrictEqual(unlisted, [], `${name} reads payload keys contract.json doesn't list`);
  const whole = /\bp\b(?!\.)/.test(String(a.run).split('=>').slice(1).join('=>'));
  if (!whole) assert.deepStrictEqual([...a.keys].sort(), [...reads].sort(), `${name}: contract.json lists keys its handler doesn't read`);
  else assert.ok(a.keys.length, `${name} hands the payload on whole: contract.json must list the keys it reads`);
}
// browser_action's sub-actions: each declares every trait, and the MCP schema offers exactly the ones the extension handles
const { SUB_ACTIONS, SUB_ACTION_NAMES } = await import('./src/actions.js');
for (const [name, a] of Object.entries(SUB_ACTIONS)) {
  for (const t of ['input', 'tabLevel', 'navigation', 'reported']) assert.strictEqual(typeof a[t], 'boolean', `${name}: ${t} (true or false)`);
  assert.strictEqual(typeof a.run === 'function', !a.input, `${name}: input sub-actions go through inputAction, every other has its run`);
  assert(!(a.input && a.tabLevel), `${name}: input works in the page, so it can't be tab-level`);
}
const pyEnum = JSON.parse(readFileSync(new URL('../mcp-server/tools/actions.py', import.meta.url), 'utf8').match(/"action": \{"type": "string", "enum": (\[[^\]]*\])/)[1]);
assert.deepStrictEqual([...pyEnum].sort(), [...SUB_ACTION_NAMES].sort(), 'tools/actions.py enum vs actions.js sub-actions');
assert.deepStrictEqual(await dispatch('ping'), 'pong');
assert.match((await dispatch('nope')).error, /Unknown action: nope/);

const native = { source: 'native' }, popup = { source: 'popup' };
const focusCalls = () => calls.filter(([what, , props]) => (what === 'tabs.update' && props?.active) || (what === 'windows.update' && props?.focused));

// activate: refused for agents unless allowFocus, allowed for agents that opt in and for the popup
calls.length = 0;
let r = await dispatch('action', { tabId: 5, action: 'activate' }, native);
assert.match(r.error, /allow_focus=true/);
assert.strictEqual(focusCalls().length, 0, 'refused activate must not touch focus');
r = await dispatch('action', { tabId: 5, action: 'activate', allowFocus: true }, native);
assert.deepStrictEqual(r, { ok: true });
calls.length = 0;
r = await dispatch('action', { tabId: 5, action: 'activate' }, popup);
assert.deepStrictEqual(r, { ok: true });
assert.strictEqual(focusCalls().length, 2);

// openTabs active=true: refused for agents, background open still fine
calls.length = 0;
r = await dispatch('openTabs', { urls: ['https://example.com/'], active: true }, native);
assert.match(r.error, /allow_focus=true/);
assert.strictEqual(calls.length, 0);
r = await dispatch('openTabs', { urls: ['https://example.com/'] }, native);
assert.deepStrictEqual({ opened: r.opened, tabIds: r.tabIds }, { opened: 1, tabIds: [99] });
assert.strictEqual(r.tabs[0].tabId, 99);
assert.strictEqual(focusCalls().length, 0);
// Opens in the focused normal window, not just the first one listed
assert.strictEqual(calls.find(([w]) => w === 'tabs.create')[1].windowId, 1);
// A refused URL doesn't hide the tabs already opened: they're reported with the failure listed; none opened is an error
r = await dispatch('openTabs', { urls: ['https://example.com/', 'bad:url'] }, native);
assert.deepStrictEqual([r.opened, r.tabIds, r.failed, r.error], [1, [99], [{ url: 'bad:url', error: 'Invalid url: bad:url' }], undefined], JSON.stringify(r));
r = await dispatch('openTabs', { urls: ['bad:url'] }, native);
assert.deepStrictEqual([r.opened, /no tab opened: bad:url: Invalid url/.test(r.error)], [0, true], JSON.stringify(r));

// Browser pages: openTabs passes any scheme through; in-page actions get a clear refusal, tab-level ones still run
r = await dispatch('openTabs', { urls: ['edge://settings/system/managePerformance'] }, native);
assert.strictEqual(r.opened, 1);
// Sub-actions that attach the debugger (reload, paint, dialog, visible) are in-page too
for (const [a, p] of [['screenshot', {}], ['readPage', {}], ['runScript', { code: '1' }], ['action', { action: 'click', ref: 1 }],
  ...['reload', 'paint', 'dialog', 'visible'].map(sub => ['action', { action: sub }])]) {
  r = await dispatch(a, { tabId: 6, ...p }, native);
  assert.ok(r.browserPage && /browser page/.test(r.error), `${a} ${p.action || ''} on edge:// should be refused clearly`);
}
calls.length = 0;
r = await dispatch('action', { tabId: 6, action: 'navigate', url: 'https://example.com/' }, native);
assert.ok(!r.browserPage, 'navigating away from a browser page is allowed');
const { isBrowserPage } = await import('./src/util.js');
assert.deepStrictEqual(['edge://newtab/', 'chrome://settings', 'about:blank', 'https://chromewebstore.google.com/detail/x', 'https://github.com/'].map(isBrowserPage),
  [true, true, false, true, false]);

// P1 page actions
for (const a of ['readPage', 'findInPage', 'getPageText', 'waitFor', 'uploadFiles']) assert(typeof ACTIONS[a]?.run === 'function', `missing action ${a}`);

// A tab restored at browser start but never loaded is loaded (once) before an in-page action touches it
ACTIONS.getPageText.run = async () => ({ text: 'hi' });
let u = await dispatch('getPageText', { tabId: 7 });
assert.deepStrictEqual([u.text, /had not loaded/.test(u.loaded)], ['hi', true], JSON.stringify(u));
assert.strictEqual(calls.filter(c => c[0] === 'tabs.reload').length, 1);
u = await dispatch('getPageText', { tabId: 7 });
assert.strictEqual(u.loaded, undefined, 'a loaded tab is not reloaded again');
assert.strictEqual(calls.filter(c => c[0] === 'tabs.reload').length, 1);
// A tab the browser discarded is reloaded the same way, for every in-page action (run_script too), and the result
// says so
u = await dispatch('getPageText', { tabId: 10 });
assert.deepStrictEqual([u.text, u.loaded], ['hi', 'the tab was discarded (the browser unloaded it to save memory), so it was reloaded first'], JSON.stringify(u));
u = await dispatch('runScript', { tabId: 11, code: '1' });
assert.ok(!u.discarded && /was discarded .* reloaded first/.test(u.loaded), JSON.stringify(u));
assert.deepStrictEqual(calls.filter(c => c[0] === 'tabs.reload').map(c => c[1]), [7, 10, 11]);
// Calls that only read the extension's state or the tab's URL leave a discarded tab as it is: capture status and stop
// (status is the default mode), wait_for on url_contains alone. One that reads the page loads it first
for (const [a, p] of [['debugCapture', { mode: 'status' }], ['debugCapture', { mode: 'stop' }], ['debugCapture', {}],
  ['waitFor', { urlContains: 'example', timeoutMs: 0, paint: false }]]) {
  u = await dispatch(a, { tabId: 12, ...p });
  assert.ok(!u.loaded && !reloaded.has(12), `${a} ${JSON.stringify(p)} reloaded the discarded tab: ${JSON.stringify(u)}`);
}
u = await dispatch('waitFor', { tabId: 12, text: 'hi', timeoutMs: 0, paint: false });
assert.ok(/was discarded .* reloaded first/.test(u.loaded) && reloaded.has(12), JSON.stringify(u));
// Popup messages: a failing handler replies { error }, not nothing (the popup took that for success)
const fromPopup = (message) => new Promise(res => { assert.strictEqual(popupListener(message, {}, res), true); });
ACTIONS.failing = { inPage: false, run: () => { throw new Error('boom'); } };
assert.deepStrictEqual(await fromPopup({ action: 'failing' }), { error: 'boom' });
assert.strictEqual(await fromPopup({ action: 'ping' }), 'pong');

// Navigation waits: wait_until=none returns at once, before the load; load waits up to timeout_ms, and a page still
// loading then is a warning, not an error
let t0 = Date.now();
u = await dispatch('action', { tabId: 8, action: 'navigate', url: 'https://example.com/slow', waitUntil: 'none' }, native);
assert.deepStrictEqual([u.ok, u.ready, u.action, u.tab_id, 'changed' in u, u.loading], [true, 'loading', 'navigate', 8, false, undefined], JSON.stringify(u));
assert.ok(Date.now() - t0 < 500, `wait_until=none took ${Date.now() - t0}ms`);
t0 = Date.now();
u = await dispatch('action', { tabId: 8, action: 'navigate', url: 'https://example.com/slow', timeoutMs: 1000, report: false }, native);
assert.deepStrictEqual([u.ok, u.ready, u.loading, /still loading after 1s/.test(u.warning), 'changed' in u], [true, 'loading', true, true, false], JSON.stringify(u));
assert.ok(Date.now() - t0 >= 1000 && Date.now() - t0 < 2000, `load wait took ${Date.now() - t0}ms`);

// Tabs the action opened (openerTabId = its tab) are in changed.new_tabs; one opened by another tab isn't
opensTabs = [{ id: 77, openerTabId: 5, windowId: 1, url: '' }, { id: 78, openerTabId: 6, windowId: 1, url: '' }];
u = await dispatch('action', { tabId: 5, action: 'navigate', url: 'https://example.com/next', timeoutMs: 1000 }, native);
opensTabs = null;
assert.deepStrictEqual(u.changed.new_tabs, [{ tab_id: 77, url: 'https://example.com/' }], JSON.stringify(u));
assert.ok(/executeScript/.test(u.changed.unknown), 'no chrome.scripting here: the page snapshots failed, which never fails the action');
assert.strictEqual(created.size, 1, 'the action stopped listening (only tracking.js is left)');

// An action that closed its own tab still worked: ok with tabClosed, and the report says so (not "No tab with id")
u = await dispatch('action', { tabId: 405, action: 'navigate', url: 'https://example.com/bye', timeoutMs: 1000 }, native);
assert.deepStrictEqual([u.ok, u.tabClosed, u.url, u.changed?.unknown, u.gone], [true, true, null, 'the tab closed during the action', undefined], JSON.stringify(u));

// wait_for pumps a frame per poll into a hidden tab (paint, default on); never into the active tab of the focused
// window, nor with paint=false. Here the debugger refuses, so nothing gets painted, and pumping stops after 3 failures
for (const [tabId, extra, attaches] of [[5, {}, n => n >= 1 && n <= 3], [5, { paint: false }, n => n === 0], [9, {}, n => n === 0]]) {
  attaching.tabs.length = 0;
  u = await dispatch('waitFor', { tabId, urlContains: 'never', timeoutMs: 1000, ...extra });
  assert.ok(/timed out after 1000ms/.test(u.error) && u.painted === false, JSON.stringify(u));
  assert.ok(attaches(attaching.tabs.length), `tab ${tabId} ${JSON.stringify(extra)}: ${attaching.tabs.length} attaches`);
}

// A tab that no longer exists: Chrome's bare "No tab with id" becomes what happened and how to find the tab again,
// whether the handler threw it or caught it and answered { error }
ACTIONS.throwsGone = { inPage: false, run: () => { throw new Error('No tab with id: 404.'); } };
for (const [a, p] of [['throwsGone', {}], ['waitFor', { urlContains: 'x', timeoutMs: 0 }]]) {
  u = await dispatch(a, { tabId: 404, ...p });
  assert.strictEqual(u.gone, true, JSON.stringify(u));
  assert.match(u.error, /^tab 404 no longer exists \(closed, or the browser restarted and renumbered its tabs\)\. Find it: browser_get_tabs_ext url_contains=.*browser_tab name=<name> url=<URL>$/, u.error);
}
delete ACTIONS.throwsGone;
// A handler that throws something other than an Error still gets an answer (the native reply must always be sent)
for (const [thrown, error] of [['plain string', 'plain string'], [undefined, 'undefined'], [null, 'null']]) {
  ACTIONS.throwsOdd = { inPage: false, run: () => { throw thrown; } };
  assert.deepStrictEqual(await dispatch('throwsOdd', {}), { error }, String(thrown));
}
delete ACTIONS.throwsOdd;

// One native port at a time: the keepalive alarm reconnecting inside the reconnect delay doesn't add a second one
assert.strictEqual(ports.length, 1);
ports[0].disconnect.forEach(fn => fn());
await alarmListener({ name: 'keepalive' });
await alarmListener({ name: 'keepalive' });
await new Promise(r => setTimeout(r, 2200)); // past the 2s reconnect delay
assert.strictEqual(ports.length, 2, 'reconnected once');
// The checkpoint alarm: a failing tab query is logged, never an unhandled rejection
const query = chrome.tabs.query, logError = console.error, logged = [];
chrome.tabs.query = async () => { throw new Error('tabs unavailable'); };
console.error = (...args) => { logged.push(args.map(String).join(' ')); };
await alarmListener({ name: 'checkpoint' });
Object.assign(console, { error: logError });
chrome.tabs.query = query;
assert.deepStrictEqual(logged, ['checkpoint failed Error: tabs unavailable']);

// Memory scan: never-loaded, discarded and browser-page tabs aren't attached to, and at most a few attach at once
attaching.tabs.length = 0; // earlier actions tried to paint hidden tabs
tabList = [
  { id: 40, windowId: 1, url: 'https://a.example/', status: 'unloaded', discarded: false },
  { id: 41, windowId: 1, url: 'https://b.example/', status: 'unloaded', discarded: true },
  { id: 42, windowId: 1, url: 'edge://settings/', status: 'complete', discarded: false },
  ...Array.from({ length: 10 }, (_, i) => ({ id: 50 + i, windowId: 1, url: `https://c${i}.example/`, status: 'complete', discarded: false })),
];
const mem = await dispatch('getTabsWithMemory');
assert.strictEqual(mem.tabs.length, 13);
assert.deepStrictEqual(attaching.tabs.sort(), Array.from({ length: 10 }, (_, i) => 50 + i));
assert.ok(attaching.max <= 4, `attach concurrency ${attaching.max}`);
// Skipped tabs hold 0 MB; a refused one is null with the reason, never a plausible 0 MB, and sorts last
const skipped = mem.tabs.filter(t => t.id < 50), refused = mem.tabs.filter(t => t.id >= 50);
assert.ok(skipped.every(t => t.memory_mb === 0 && t.hog === false && t.hog_reason === null && !t.memory_error), JSON.stringify(skipped));
assert.ok(refused.every(t => t.memory_mb === null && t.memory_error === 'refused in test' && t.hog === false), JSON.stringify(refused));
assert.deepStrictEqual(mem.tabs.slice(-10).map(t => t.memory_mb), Array(10).fill(null));
assert.deepStrictEqual([mem.total_memory_mb, mem.unmeasured_count], [0, 10]);
tabList = [];

console.log(`registry OK (${Object.keys(ACTIONS).length} actions, focus gate enforced, unloaded tabs loaded first, popup errors, gone-tab hint, one native port, bounded memory scan)`);
clock.stop();
