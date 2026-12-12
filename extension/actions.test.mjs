// Run: node extension/actions.test.mjs
// browser_action as one pipeline (validateAction → normalizeAction → resolveTarget → runInput → reportAround), browserless,
// against a chrome stub with a fake page: every validation row (none of them touches chrome.*), the normalized payload,
// which input channel each tab state takes and the mode its result names, text-click marks and their release, the DOM
// fallback's texts, the result's key order (agents parse it), expectation errors, and the limits the clamps use.
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { useVirtualClock } from './virtual-clock.mjs';

// Timers and Date on a virtual clock: settle waits, the type focus wait, hidden-tab input timeouts and expect budgets take
// virtual time, measured exactly
const clock = useVirtualClock();

// --- The chrome stub: tabs with a fake page. Every chrome.* call is logged in order, with its virtual time ---
const calls = [];
const log = c => { calls.push({ t: Date.now(), ...c }); };
const tabs = new Map();
const created = new Set(), updated = new Set(), debuggerEvents = new Set(), detached = new Set();
const listeners = s => ({ addListener: fn => s.add(fn), removeListener: fn => s.delete(fn) });
const noListener = () => ({ addListener() {}, removeListener() {} });
const emit = (tabId, method, params = {}) => [...debuggerEvents].forEach(fn => fn({ tabId }, method, params));
const FOREIGN_FRAME = 'Cannot access a chrome-extension:// URL of different extension';
const hang = () => new Promise(() => {});
let nextTab = 100;
// A tab of its own per case. active: the active tab of the focused window (it paints, its page says visible); foreign:
// another extension's frame makes debugger.attach refuse it; page: answers of in-page functions by name (a value, or a
// function of the call's arguments) over pageAnswer's defaults; onCommand(method, params): a promise to answer a CDP
// command with instead of the default
function newTab(o = {}) {
  const id = nextTab++;
  tabs.set(id, {
    id, active: false, status: 'complete', url: `https://example.com/${id}`, title: `page ${id}`, elements: 10, typed: 0, loadMs: 200,
    page: {}, onCommand: null, foreign: false, closed: false, historyError: null, ...o,
  });
  return id;
}
const tab = id => tabs.get(id);
function live(id) {
  const t = tabs.get(id);
  if (!t || t.closed) throw new Error(`No tab with id: ${id}.`);
  return t;
}
const info = t => ({ id: t.id, windowId: 1, active: t.active, status: t.status, url: t.url, title: t.title });
// The tab starts loading url, and is done loadMs later
function load(t, url) {
  Object.assign(t, { url, status: 'loading', title: `title of ${url}` });
  for (const fn of [...updated]) fn(t.id, { status: 'loading', url });
  setTimeout(() => { t.status = 'complete'; }, t.loadMs);
}

// The page's answer to one of page.js's functions, however it was sent (chrome.scripting, or Runtime.evaluate of its source)
function pageAnswer(t, fn, args) {
  const own = t.page[fn];
  if (typeof own === 'function') return own(...args);
  if (own !== undefined) return own;
  switch (fn) {
    case 'pageState': return { url: t.url, title: t.title, dialogs: [], notes: [], target: null, focus: null, elements: t.elements, text: 100 };
    case 'domSize': return [t.elements, 100];
    case 'markByText': return { selector: `[${args[1]}]`, matches: 1 };
    case 'selectorCenter': return { x: 50, y: 60, onTop: true, top: 'button "Go"' };
    case 'describePoint': return 'button "Go"';
    case 'domAction': return args[0]?.action === 'click' ? { ok: true, hit: 'button#b' } : 'ok';
    case 'focusForTyping': return { found: true, focused: true, editable: true, active: 'input#q' };
    case 'activeEditable': case 'markEditor': case 'inEditor': case 'historyGo': return true;
    case 'resetInputCounter': return 0;
    case 'inputCount': return t.typed;
    case 'describeUploadTarget': return { target: 'input', matches: 1 };
    case 'waitProbe': return { ...(args[0]?.selector ? { selector: false } : {}), ...(args[0]?.text ? { text: false } : {}) };
    default: return null;
  }
}

// Which page.js function a Runtime.evaluate runs, with its arguments: the expression is `(<its source>)(<JSON args>)`
let pageSources = [];
function pageCallOf(expression = '') {
  for (const [prefix, fn] of pageSources) {
    if (!expression.startsWith(prefix)) continue;
    try {
      return { fn, args: JSON.parse(`[${expression.slice(prefix.length, -1).replace(/\bundefined\b/g, 'null')}]`) };
    } catch {
      return { fn, args: [] };
    }
  }
  return {};
}

globalThis.chrome = {
  tabs: {
    get: async id => { log({ api: 'tabs.get', tabId: id }); return info(live(id)); },
    update: async (id, props) => {
      log({ api: 'tabs.update', tabId: id, props });
      const t = live(id);
      if (props.url) load(t, props.url);
      return info(t);
    },
    goBack: async id => {
      log({ api: 'tabs.goBack', tabId: id });
      const t = live(id);
      if (t.historyError) throw new Error(t.historyError);
      load(t, `${t.url}/back`);
    },
    goForward: async id => {
      log({ api: 'tabs.goForward', tabId: id });
      const t = live(id);
      if (t.historyError) throw new Error(t.historyError);
      load(t, `${t.url}/forward`);
    },
    onCreated: listeners(created), onUpdated: listeners(updated), onRemoved: noListener(), onActivated: noListener(), onReplaced: noListener(),
  },
  windows: { get: async id => ({ id, focused: true }), update: async () => ({}) },
  storage: { local: { get: async () => ({}), set: async () => {} } },
  scripting: {
    executeScript: async ({ target, world, func, args = [] }) => {
      log({ api: 'script', tabId: target.tabId, fn: func.name, args, world });
      return [{ result: pageAnswer(live(target.tabId), func.name, args) }];
    },
  },
  debugger: {
    attach: async ({ tabId }) => {
      log({ api: 'attach', tabId });
      if (tabs.get(tabId)?.foreign) throw new Error(FOREIGN_FRAME);
    },
    detach: async ({ tabId }) => { log({ api: 'detach', tabId }); },
    sendCommand: async ({ tabId }, method, params = {}) => {
      const call = method === 'Runtime.evaluate' ? pageCallOf(params.expression) : {};
      log({ api: 'cdp', tabId, method, params, ...call });
      const t = live(tabId);
      if ((method === 'Input.dispatchKeyEvent' && params.type === 'keyDown') || method === 'Input.insertText') t.typed++;
      const hooked = t.onCommand?.(method, params);
      if (hooked) return hooked;
      if (method === 'Runtime.evaluate') {
        if (call.fn === 'uploadTarget') return { result: { type: 'object', objectId: 'file-input-1' } };
        if (call.fn) return { result: { value: pageAnswer(t, call.fn, call.args) } };
        // document.visibilityState (or anything reading it): what a tab that paints / doesn't says
        return { result: { value: params.expression?.includes('visibilityState') ? (t.active ? 'visible' : 'hidden') : undefined } };
      }
      if (method === 'Runtime.callFunctionOn') return { result: { value: pageAnswer(t, 'describeUploadTarget', []) } };
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'spoof-1' };
      return {};
    },
    onEvent: listeners(debuggerEvents), onDetach: listeners(detached),
  },
};

const { SUB_ACTIONS, SUB_ACTION_NAMES, doAction, uploadReported, validateAction, normalizeAction } = await import('./src/actions.js');
const limits = await import('./src/limits.js');
const { DRIVERS } = await import('./src/input.js');
const { resolveTarget } = await import('./src/target.js');
const { expectError } = await import('./src/report.js');
const { paintFor } = await import('./src/observe.js');
const page = await import('./src/page.js');
const { keyEvent } = await import('./src/keys.js');
const { setVisible } = await import('./src/visible.js');
const { CDP_TIMEOUT_MS } = await import('./src/util.js');
pageSources = Object.entries(page).filter(([, f]) => typeof f === 'function').map(([name, f]) => [`(${f})(`, name]);

const native = { source: 'native' };
const act = (tabId, p) => doAction(tabId, { wait: 0, ...p }, native);
// The result's keys in JSON order, what agents read (undefined values drop out there)
const keysOf = r => Object.keys(JSON.parse(JSON.stringify(r)));
const onTab = (id, i0 = 0) => calls.slice(i0).filter(c => c.tabId === id);
const cdpOf = (id, method) => onTab(id).filter(c => c.api === 'cdp' && c.method === method);
const pageCalls = (id, fn) => onTab(id).filter(c => c.fn === fn);
const mouse = id => cdpOf(id, 'Input.dispatchMouseEvent').map(c => c.params.type);
const indexOf = (id, pred) => calls.findIndex(c => c.tabId === id && pred(c));
const lastIndexOf = (id, pred) => calls.findLastIndex(c => c.tabId === id && pred(c));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const timed = async f => { const t0 = Date.now(); const r = await f(); return [r, Date.now() - t0]; };
const thrown = f => { try { f(); } catch (e) { return e.message; } return assert.fail('no throw'); };
const show = r => JSON.stringify(r);

const SYNTHETIC_WARNING = 'synthetic DOM events, not real input: plain forms take them, but editors like Google Sheets/Docs '
  + 'and canvas apps ignore them. Read the result back; for editors focus with type/key + selector (real input, works on hidden '
  + 'tabs too)';
const NOTHING_CHANGED_WARNING = 'no visible change detected: if the click should have changed the page, retry with real=true '
  + 'or action=visible first; if it toggles state, check before retrying';
const NO_INPUT_WARNING = 'no input event reached the page while typing: the text probably went nowhere '
  + '(focus lost, or the app still loading). Read the result back; retry after waiting for the page';
const SHORTCUT_RISK = 'typing would press keys on the page itself, and many sites map single keys to shortcuts '
  + '(Gmail: e archives, # deletes). Pass selector/ref for the field, or use key for a deliberate shortcut';
const DOM_HIDDEN = 'dom-fallback (tab hidden)', BLOCKED = "dom-fallback (debugger blocked by another extension's frame)";

// --- validateAction: every row of the table, first match wins, nothing touches chrome.* ---
const KEY_HINT = 'key needs key (e.g. Enter, Tab, Escape, ArrowDown, Shift+Tab, Meta+a)';
const XY = k => `${k} must be a number of CSS px in 0..100000`, DELTA = k => `${k} must be a number of px within ±100000`;
const WAIT = 'wait must be 0..30000 ms', NAV = 'navigate needs an http(s) url';
const NO_TARGET = 'click needs a target: selector, ref, text or x/y', NO_Y = 'click needs x,y, selector or ref';
const ROWS = [
  // [row, tabId, payload, error]
  [1, '5', { action: 'click', selector: '#b' }, 'tabId (number) required'],
  [1, undefined, { action: 'scroll' }, 'tabId (number) required'],
  [1, null, { action: 'nope', x: -1 }, 'tabId (number) required'],
  [2, 5, { action: 'nope' }, 'unknown action: nope'],
  [2, 5, {}, 'unknown action: undefined'],
  [2, 5, { action: 'constructor' }, 'unknown action: constructor'],
  [2, 5, { action: 'nope', x: -1, key: 'Escp', url: 'ftp://x' }, 'unknown action: nope'],
  [3, 5, { action: 'click', x: NaN, y: 5 }, XY('x')],
  [3, 5, { action: 'click', x: '5', y: 5 }, XY('x')],
  [3, 5, { action: 'click', x: -1, y: 5 }, XY('x')],
  [3, 5, { action: 'click', x: 1e9, y: 5 }, XY('x')],
  [3, 5, { action: 'click', x: 5, y: 100000.5 }, XY('y')],
  [3, 5, { action: 'scroll', x: -1, y: -1, deltaY: Infinity, wait: -1 }, XY('x')],
  [4, 5, { action: 'scroll', deltaX: Infinity }, DELTA('deltaX')],
  [4, 5, { action: 'scroll', deltaY: 1e7 }, DELTA('deltaY')],
  [4, 5, { action: 'scroll', deltaY: -100001 }, DELTA('deltaY')],
  [4, 5, { action: 'scroll', deltaX: '1', deltaY: 1e7, wait: -1 }, DELTA('deltaX')],
  [5, 5, { action: 'scroll', wait: 1e9 }, WAIT],
  [5, 5, { action: 'click', selector: '#b', wait: -1 }, WAIT],
  [5, 5, { action: 'scroll', wait: '100' }, WAIT],
  [5, 5, { action: 'key', wait: 30001, ref: 'abc' }, WAIT],
  [6, 5, { action: 'key' }, KEY_HINT],
  [6, 5, { action: 'key', key: '', ref: 'abc' }, KEY_HINT],
  [6, 5, { action: 'key', key: 'Escp', selector: '#q' }, thrown(() => keyEvent('Escp'))],
  [6, 5, { action: 'key', key: 'Ctl+a' }, thrown(() => keyEvent('Ctl+a'))],
  [7, 5, { action: 'click', ref: 'abc' }, 'bad ref: abc'],
  [7, 5, { action: 'scroll', ref: 'x' }, 'bad ref: x'],
  [7, 5, { action: 'navigate', ref: 'abc' }, 'bad ref: abc'],
  [7, 5, { action: 'type', ref: 'abc' }, 'bad ref: abc'],
  [8, 5, { action: 'navigate' }, NAV],
  [8, 5, { action: 'navigate', url: 'ftp://example.com/' }, NAV],
  [8, 5, { action: 'navigate', url: 'javascript:alert(1)' }, NAV],
  [9, 5, { action: 'click' }, NO_TARGET],
  [9, 5, { action: 'click', text: '  \n ' }, NO_TARGET],
  [9, 5, { action: 'click', text: 5 }, NO_TARGET],
  [9, 5, { action: 'click', y: 5 }, NO_TARGET],
  [10, 5, { action: 'click', x: 5 }, NO_Y],
  [10, 5, { action: 'click', x: 5, text: 'Go' }, NO_Y],
  [11, 5, { action: 'type' }, 'type needs text'],
  [11, 5, { action: 'type', selector: '#q', text: 5 }, 'type needs text'],
];
const VALID = [
  { action: 'click', selector: '#b' }, { action: 'click', ref: 'ref_12' }, { action: 'click', ref: 0 }, { action: 'click', x: 0, y: 100000 },
  { action: 'click', text: 'Go' }, { action: 'click', text: 'Go', y: 5 }, { action: 'click', selector: '#b', x: 5 },
  { action: 'click', selector: '#b', x: null, y: null, deltaX: null, deltaY: null, wait: null, ref: null },
  { action: 'scroll' }, { action: 'scroll', deltaX: -100000, deltaY: 100000, wait: 30000 }, { action: 'scroll', wait: 0, x: 0, y: 0 },
  { action: 'type', text: '' }, { action: 'type', selector: '#q', text: 'hi' }, { action: 'key', key: 'Enter' },
  { action: 'key', key: 'Shift+Tab', selector: '#q' }, { action: 'navigate', url: 'https://example.com/' }, { action: 'navigate', url: 'http://x' },
  ...['back', 'forward', 'reload', 'activate', 'paint', 'visible', 'dialog'].map(action => ({ action })),
];
for (const [row, tabId, p, error] of ROWS) {
  const before = structuredClone(p);
  assert.strictEqual(validateAction(tabId, p), error, `row ${row}: ${show(p)}`);
  assert.deepStrictEqual(p, before, 'validateAction must not change the payload');
}
for (const p of VALID) assert.strictEqual(validateAction(5, p), null, show(p));
// The same through doAction: refused before any chrome.* call (no snapshot, no attach, no page script)
for (const [row, tabId, p, error] of ROWS) {
  const n = calls.length;
  assert.deepStrictEqual(await doAction(tabId, p, native), { error }, `row ${row}: ${show(p)}`);
  assert.deepStrictEqual(calls.slice(n), [], `row ${row} ${show(p)} called chrome.*`);
}
let n0 = calls.length;
assert.deepStrictEqual(await uploadReported('5', { selector: '#f', paths: ['/x/a.txt'] }), { error: 'tabId (number) required' });
assert.deepStrictEqual(calls.slice(n0), []);
console.log(`PASS validateAction: ${ROWS.length} refusals over rows 1-11 (none touches chrome.*), ${VALID.length} valid payloads`);

// --- normalizeAction: ref wins over selector, defaults, the payload is never changed ---
{
  const p = { action: 'click', ref: 'ref_12', selector: '#ignored', text: 'Go', wait: 0, deltaX: null, deltaY: 0 };
  const before = structuredClone(p);
  const q = normalizeAction(p);
  assert.deepStrictEqual(p, before, 'normalizeAction must not change the payload');
  assert.notStrictEqual(q, p);
  assert.deepStrictEqual([q.action, q.ref, q.text, q.selector, q.wait, q.deltaX, q.deltaY], ['click', 'ref_12', 'Go', '[data-bm-ref="12"]', 0, 0, 0]);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(normalizeAction({ action: 'scroll' }))),
    { action: 'scroll', wait: limits.SETTLE_MS, deltaX: 0, deltaY: limits.SCROLL_DELTA_Y });
  assert.strictEqual(normalizeAction({ action: 'scroll' }).selector, undefined);
  const k = normalizeAction({ action: 'scroll', selector: '#list', ref: null, wait: 30000, deltaX: -5, deltaY: null });
  assert.deepStrictEqual([k.selector, k.wait, k.deltaX, k.deltaY], ['#list', 30000, -5, limits.SCROLL_DELTA_Y]);
  assert.strictEqual(normalizeAction({ action: 'click', ref: 7, selector: '#x' }).selector, '[data-bm-ref="7"]');
}
console.log('PASS normalizeAction: ref wins, wait/deltaX/deltaY defaults, payload untouched');

// --- The named limits, and the clamps that use them ---
const LIMITS = {
  ACTION_TIMEOUT_MS: 15000, ACTION_TIMEOUT_MIN_MS: 1000, ACTION_TIMEOUT_MAX_MS: 60000, MAX_COORD: 100000, MAX_WAIT_MS: 30000,
  SETTLE_MS: 400, SCROLL_DELTA_Y: 600, PAINT_MS: 3000, PAINT_MIN_MS: 100, PAINT_MAX_MS: 15000, UPLOAD_PAUSE_MS: 400,
};
assert.deepStrictEqual(Object.fromEntries(Object.keys(LIMITS).map(k => [k, limits[k]])), LIMITS);
for (const [timeoutMs, want] of [[undefined, limits.ACTION_TIMEOUT_MS], [5000, 5000], [1, limits.ACTION_TIMEOUT_MIN_MS],
  [-5, limits.ACTION_TIMEOUT_MIN_MS], [1e9, limits.ACTION_TIMEOUT_MAX_MS], [Infinity, limits.ACTION_TIMEOUT_MS], [NaN, limits.ACTION_TIMEOUT_MS],
  ['5000', limits.ACTION_TIMEOUT_MS], [null, limits.ACTION_TIMEOUT_MS]]) {
  assert.strictEqual(limits.actionTimeout({ timeoutMs }), want, String(timeoutMs));
}
// The DOM fallback's scroll (page.js) applies the same defaults as the CDP wheel
assert.ok(String(page.domAction).includes(`p.deltaY ?? ${limits.SCROLL_DELTA_Y}`), 'domAction scroll default');
assert.ok(String(page.domAction).includes('p.deltaX || 0'), 'domAction deltaX default');
// paint: ms clamped into PAINT_MIN_MS..PAINT_MAX_MS, PAINT_MS when missing or 0, and the tab really is painted that long
for (const [ms, want] of [[undefined, limits.PAINT_MS], [0, limits.PAINT_MS], [NaN, limits.PAINT_MS], [1, limits.PAINT_MIN_MS],
  [500, 500], [1e9, limits.PAINT_MAX_MS]]) {
  const [r, took] = await timed(() => paintFor(newTab(), { ms }));
  assert.deepStrictEqual([r.ok, r.ms], [true, want], `${ms}: ${show(r)}`);
  assert.ok(took >= want && took < want + 200, `paint ms=${ms} took ${took}ms`);
}
assert.deepStrictEqual(await act(newTab(), { action: 'paint', ms: 1 }), { ok: true, method: 'screencast', ms: limits.PAINT_MIN_MS, frames: 0 });
console.log('PASS limits: values, actionTimeout and paint clamps, domAction scroll defaults');

// --- Wiring: one driver per input sub-action, run only on the others ---
const INPUT = SUB_ACTION_NAMES.filter(a => SUB_ACTIONS[a].input);
assert.deepStrictEqual([...INPUT].sort(), ['click', 'key', 'scroll', 'type']);
assert.deepStrictEqual(Object.keys(DRIVERS).sort(), [...INPUT].sort());
// Which drivers go through the DOM on a hidden tab (not in visible mode): mouse input needs a frame to hit-test on
for (const [a, q, dom] of [['click', {}, true], ['click', { real: true }, false], ['scroll', {}, true], ['scroll', { real: true }, true],
  ['type', {}, false], ['type', { real: true }, false], ['key', {}, false]]) {
  assert.strictEqual(!!DRIVERS[a].domWhenHidden(normalizeAction({ action: a, ...q })), dom, `${a} ${show(q)}`);
}
assert.strictEqual(SUB_ACTIONS.paint.run, paintFor);
assert.strictEqual(SUB_ACTIONS.visible.run, setVisible);
assert.strictEqual(SUB_ACTIONS.back.run, SUB_ACTIONS.forward.run);
console.log('PASS DRIVERS: one per input sub-action, domWhenHidden per the channel table');

// --- expectError: every case, each ending with the don't-repeat tail ---
{
  const TAIL = "The click was sent; don't repeat it blindly.";
  const long = 'x'.repeat(200);
  const CASES = [
    [['click', { text: 'Saved' }, { last: null }, 5000, { type: 'confirm', message: 'Leave?' }],
      `click done, but it opened a confirm dialog ("Leave?") that blocks the page, so the expectation could not be checked; answer it with action=dialog. ${TAIL}`],
    [['click', { text: 'Saved' }, { last: null }, 5000, { type: 'alert', message: long }],
      `click done, but it opened a alert dialog ("${'x'.repeat(120)}") that blocks the page, so the expectation could not be checked; answer it with action=dialog. ${TAIL}`],
    [['click', { text: 'Saved' }, { error: 'No tab with id: 7.' }, 5000, null], `click done, but the expectation could not be checked: the tab closed. ${TAIL}`],
    [['click', { text: 'Saved' }, { error: 'boom' }, 5000, null], `click done, but the expectation could not be checked: boom. ${TAIL}`],
    [['click', { selector: '#ok' }, { last: {}, lastError: 'Frame with ID 0 is showing error page' }, 5000, null],
      `click done, but the expectation could not be checked: Frame with ID 0 is showing error page. ${TAIL}`],
    [['click', { text: 'Saved' }, { last: { text: false } }, 5000, null], `click done, but expect_text "Saved" did not appear within 5000ms. ${TAIL}`],
    [['click', { text: 'Loading', gone: true }, { last: { text: true } }, 5000, null],
      `click done, but expect_text "Loading" did not disappear within 5000ms. ${TAIL}`],
    [['click', { selector: '#ok' }, { last: { selector: false } }, 5000, null], `click done, but expect_selector "#ok" did not match within 5000ms. ${TAIL}`],
    [['click', { selector: '#spin', gone: true }, { last: { selector: true } }, 5000, null],
      `click done, but expect_selector "#spin" did not disappear within 5000ms. ${TAIL}`],
    [['click', { urlContains: '/done' }, { last: { url: false } }, 5000, null], `click done, but expect_url "/done" never matched the URL within 5000ms. ${TAIL}`],
    [['click', { text: 'Saved', selector: '#ok', urlContains: '/done' }, { last: { text: false, selector: false, url: false } }, 5000, null],
      `click done, but expect_text "Saved" did not appear and expect_selector "#ok" did not match and expect_url "/done" never matched the URL within 5000ms. ${TAIL}`],
    [['click', { text: 'Saved', selector: '#ok' }, { last: { text: true, selector: false } }, 5000, null],
      `click done, but expect_selector "#ok" did not match within 5000ms. ${TAIL}`],
    // A failed poll after one that went through: what was seen is compared, not the error
    [['click', { text: 'Saved' }, { last: { text: false }, lastError: 'frame detached' }, 5000, null],
      `click done, but expect_text "Saved" did not appear within 5000ms. ${TAIL}`],
    [['click', { text: 'Saved' }, { last: { text: true } }, 5000, null], `click done, but the expectation was not met within 5000ms. ${TAIL}`],
    [['navigate', { urlContains: '/x' }, { last: { url: false } }, 15000, null],
      "navigate done, but expect_url \"/x\" never matched the URL within 15000ms. The navigate was sent; don't repeat it blindly."],
  ];
  for (const [args, want] of CASES) assert.strictEqual(expectError(...args), want, show(args));
}
console.log('PASS expectError: dialog, closed tab, unchecked, each miss and gone variant, joined, none matched');

// --- resolveTarget: a text click marks its element with an attribute of its own, released after the click ---
{
  const id = newTab({ active: true });
  const q = normalizeAction({ action: 'click', text: 'Go', wait: 0 });
  const r = await resolveTarget(id, q);
  const [marked] = pageCalls(id, 'markByText');
  assert.strictEqual(marked.args[0], 'Go');
  const mark = marked.args[1];
  assert.match(mark, /^data-bm-text-[0-9a-f]{8}$/);
  assert.deepStrictEqual([r.q.selector, r.q.textMatches, r.q.byText, r.q.text, r.q.action], [`[${mark}]`, 1, true, 'Go', 'click']);
  assert.strictEqual(pageCalls(id, 'unmarkText').length, 0, 'released before the click');
  r.release();
  await sleep(1);
  assert.deepStrictEqual(pageCalls(id, 'unmarkText').map(c => c.args), [[mark]]);
  // Each call its own mark, so concurrent text clicks never touch each other's
  await resolveTarget(id, q);
  assert.notStrictEqual(pageCalls(id, 'markByText')[1].args[1], mark);
  // A release that fails in the page is swallowed (an unhandled rejection would end this test)
  tab(id).page.unmarkText = () => { throw new Error('the frame went away'); };
  (await resolveTarget(id, q)).release();
  await sleep(1);
  // The page refused, or found nothing: the error, and nothing to release
  for (const [answer, error] of [[() => { throw new Error('Cannot access contents of the page'); }, 'Cannot access contents of the page'],
    [null, 'no element with text "Go"'], [{ error: 'text is empty' }, 'text is empty']]) {
    const t = newTab({ active: true, page: { markByText: answer } });
    assert.deepStrictEqual(await resolveTarget(t, q), { error }, show(answer));
    assert.strictEqual(pageCalls(t, 'unmarkText').length, 0);
  }
  // Anything else is its own target: nothing marked, release does nothing
  for (const p of [{ action: 'click', selector: '#b' }, { action: 'click', ref: 3 }, { action: 'click', x: 1, y: 2 }, { action: 'type', text: 'Go' },
    { action: 'scroll' }, { action: 'key', key: 'Enter' }]) {
    const t = newTab({ active: true });
    const other = normalizeAction(p);
    const o = await resolveTarget(t, other);
    assert.deepStrictEqual(o.q, other, show(p));
    o.release();
    await sleep(1);
    assert.deepStrictEqual(onTab(t), [], `${show(p)} touched the page`);
  }
}
console.log('PASS resolveTarget: mark shape, one per call, release swallowed, errors, other targets untouched');

// --- The input channel by tab state, and the mode the result names (none: real input on a tab that paints) ---
const CHANNELS = [
  // [what, tab, payload, mode, real CDP input sent]
  ['visible click', { active: true }, { action: 'click', selector: '#b' }, undefined, true],
  ['visible type', { active: true }, { action: 'type', selector: '#q', text: 'hi' }, undefined, true],
  ['visible key', { active: true }, { action: 'key', key: 'Enter' }, undefined, true],
  ['visible scroll', { active: true }, { action: 'scroll' }, undefined, true],
  ['hidden click', {}, { action: 'click', selector: '#b' }, DOM_HIDDEN, false],
  ['hidden click real=true', {}, { action: 'click', selector: '#b', real: true }, 'cdp mouse (tab hidden, real)', true],
  ['hidden scroll', {}, { action: 'scroll' }, DOM_HIDDEN, false],
  ['hidden scroll real=true', {}, { action: 'scroll', real: true }, DOM_HIDDEN, false],
  ['hidden type', {}, { action: 'type', selector: '#q', text: 'hi' }, 'cdp (tab hidden)', true],
  ['hidden key', {}, { action: 'key', key: 'Enter' }, 'cdp (tab hidden)', true],
  ['blocked click', { foreign: true }, { action: 'click', selector: '#b' }, BLOCKED, false],
  ['blocked type', { foreign: true }, { action: 'type', selector: '#q', text: 'hi' }, BLOCKED, false],
  ['blocked key', { foreign: true }, { action: 'key', key: 'Enter' }, BLOCKED, false],
  ['blocked scroll', { foreign: true }, { action: 'scroll' }, BLOCKED, false],
];
for (const [what, o, p, mode, real] of CHANNELS) {
  const id = newTab(o);
  const r = await act(id, p);
  assert.ok(r.ok, `${what}: ${show(r)}`);
  assert.strictEqual(r.mode, mode, `${what}: ${show(r)}`);
  const input = onTab(id).filter(c => c.api === 'cdp' && c.method.startsWith('Input.'));
  assert.strictEqual(input.length > 0, real, `${what}: CDP input ${input.map(c => c.method)}`);
  const dom = pageCalls(id, 'domAction').filter(c => c.args[0]?.action !== 'focus');
  assert.strictEqual(dom.length, real ? 0 : 1, `${what}: domAction calls`);
  const emulation = cdpOf(id, 'Emulation.setFocusEmulationEnabled');
  if (mode === DOM_HIDDEN) {
    // Through the debugger session, as a user gesture; no focus emulation for synthetic events
    assert.deepStrictEqual([dom[0].api, dom[0].params.userGesture], ['cdp', true], what);
    assert.strictEqual(emulation.length, 0, `${what}: focus emulation`);
  }
  if (mode === BLOCKED) assert.deepStrictEqual([dom[0].api, dom[0].world], ['script', 'MAIN'], what);
  if (real && !o.active) {
    // Hidden real input: focus emulation on before the first input event
    const on = indexOf(id, c => c.method === 'Emulation.setFocusEmulationEnabled' && c.params.enabled === true);
    assert.ok(on >= 0 && on < indexOf(id, c => c.method?.startsWith('Input.')), `${what}: focus emulation first`);
  }
  if (real && o.active) assert.strictEqual(emulation.length, 0, `${what}: a painting tab needs no focus emulation`);
}
// Visible mode streams frames for a hidden tab: its clicks and scrolls go in as real input
{
  const id = newTab();
  assert.ok((await setVisible(id, { ms: 5000 })).ok);
  const click = await act(id, { action: 'click', selector: '#b' });
  assert.deepStrictEqual([click.ok, click.mode], [true, 'cdp mouse (visible mode, real)'], show(click));
  const scroll = await act(id, { action: 'scroll' });
  assert.deepStrictEqual([scroll.ok, scroll.mode], [true, undefined], show(scroll));
  assert.deepStrictEqual(mouse(id), ['mouseMoved', 'mousePressed', 'mouseReleased', 'mouseWheel']);
  assert.strictEqual(pageCalls(id, 'domAction').length, 0);
  await setVisible(id, { ms: 0 });
}
// Focus emulation is best effort: input still goes in when it fails
{
  const id = newTab({ onCommand: m => (m === 'Emulation.setFocusEmulationEnabled' ? Promise.reject(new Error('not supported')) : undefined) });
  const r = await act(id, { action: 'key', key: 'Enter' });
  assert.deepStrictEqual([r.ok, r.mode], [true, 'cdp (tab hidden)'], show(r));
}
// Hidden real click: hit-tested in the tab's own layout, a frame pumped around it but never between press and release
{
  const id = newTab();
  const r = await act(id, { action: 'click', selector: '#b', real: true });
  assert.deepStrictEqual([r.at, r.hit], [{ x: 50, y: 60 }, 'button "Go"'], show(r));
  assert.deepStrictEqual(pageCalls(id, 'describePoint').map(c => c.args), [[50, 60]]);
  const press = indexOf(id, c => c.params?.type === 'mousePressed'), release = indexOf(id, c => c.params?.type === 'mouseReleased');
  assert.ok(press >= 0 && release > press);
  assert.ok(!calls.slice(press, release).some(c => c.method === 'Page.captureScreenshot'), 'no frame pump between press and release');
  assert.ok(calls.slice(0, press).some(c => c.tabId === id && c.method === 'Page.captureScreenshot'), 'a frame before the press');
}
console.log(`PASS channels: ${CHANNELS.length} tab states + visible mode, each with its mode; hidden real click order`);

// --- Real input details: where clicks and wheels land, what is refused ---
{
  let id = newTab({ active: true });
  let r = await act(id, { action: 'click', selector: '#b' });
  assert.deepStrictEqual(cdpOf(id, 'Input.dispatchMouseEvent').map(c => c.params),
    [{ type: 'mouseMoved', x: 50, y: 60 }, { type: 'mousePressed', x: 50, y: 60, button: 'left', clickCount: 1 },
      { type: 'mouseReleased', x: 50, y: 60, button: 'left', clickCount: 1 }]);
  assert.deepStrictEqual([r.at, pageCalls(id, 'selectorCenter').map(c => c.args)], [{ x: 50, y: 60 }, [['#b']]]);
  id = newTab({ active: true });
  r = await act(id, { action: 'click', x: 10.4, y: 20.6, button: 'right', double: true });
  assert.deepStrictEqual(cdpOf(id, 'Input.dispatchMouseEvent')[1].params, { type: 'mousePressed', x: 10.4, y: 20.6, button: 'right', clickCount: 2 });
  assert.deepStrictEqual([r.at, pageCalls(id, 'selectorCenter').length], [{ x: 10, y: 21 }, 0]);
  // A ref clicks its element's selector
  id = newTab({ active: true });
  await act(id, { action: 'click', ref: 'ref_12' });
  assert.deepStrictEqual(pageCalls(id, 'selectorCenter').map(c => c.args), [['[data-bm-ref="12"]']]);
  // Wheels: at the default point by the default deltas, at x,y, or at the element's centre (whatever is on top there)
  const covered = { selectorCenter: { x: 7, y: 8, onTop: false, top: 'div.overlay' } };
  for (const [p, o, want] of [[{}, {}, { x: 400, y: 300, deltaX: 0, deltaY: limits.SCROLL_DELTA_Y }],
    [{ x: 10, y: 20, deltaX: 5, deltaY: 0 }, {}, { x: 10, y: 20, deltaX: 5, deltaY: 0 }],
    [{ selector: '#list', deltaY: -50 }, covered, { x: 7, y: 8, deltaX: 0, deltaY: -50 }]]) {
    id = newTab({ active: true, page: o });
    r = await act(id, { action: 'scroll', ...p });
    assert.ok(r.ok, show(r));
    assert.deepStrictEqual(cdpOf(id, 'Input.dispatchMouseEvent').map(c => c.params), [{ type: 'mouseWheel', ...want }], show(p));
  }
  // A click whose target isn't on top at its centre is refused, naming the target the caller gave
  for (const [p, label] of [[{ selector: '#b' }, '#b'], [{ ref: 12 }, 'ref 12'], [{ text: 'Go' }, 'the element with text "Go"']]) {
    id = newTab({ active: true, page: covered });
    assert.deepStrictEqual(await act(id, { action: 'click', ...p }), {
      error: `click refused: ${label} is not what's on top at its centre (div.overlay is); nothing was clicked. Read the page again for the right element`,
    }, show(p));
    assert.deepStrictEqual(mouse(id), []);
  }
  // A target that's gone: notFound's words for selector, ref and text
  for (const [p, error] of [[{ selector: '#b' }, 'selector not found: #b'], [{ ref: 12 }, 'ref 12 not found (page changed? read the page again)'],
    [{ text: 'Go' }, 'the element with text "Go" disappeared before the click (the page changed); try again']]) {
    id = newTab({ active: true, page: { selectorCenter: null } });
    assert.deepStrictEqual(await act(id, { action: 'click', ...p }), { error }, show(p));
  }
  // key with a selector focuses it first (domAction focus); not there: notFound, and no key is pressed
  id = newTab({ active: true, page: { domAction: q => (q.action === 'focus' ? 'no element' : 'ok') } });
  assert.deepStrictEqual(await act(id, { action: 'key', key: 'Enter', selector: '#q' }), { error: 'selector not found: #q' });
  assert.deepStrictEqual(pageCalls(id, 'domAction').map(c => [c.args[0].action, c.args[0].selector]), [['focus', '#q']]);
  assert.strictEqual(cdpOf(id, 'Input.dispatchKeyEvent').length, 0);
  // A CDP failure that isn't a refusal is the action's error
  id = newTab({ active: true, onCommand: m => (m === 'Input.dispatchMouseEvent' ? Promise.reject(new Error('Input.dispatchMouseEvent failed')) : undefined) });
  assert.deepStrictEqual(await act(id, { action: 'click', selector: '#b' }), { error: 'Input.dispatchMouseEvent failed' });
}
console.log('PASS real input: click points and buttons, ref selector, wheel defaults, refused and missing targets, key focus, CDP errors');

// --- Text clicks through doAction: marked, clicked by that selector, released on every path; the report targets null ---
{
  let id = newTab({ active: true, page: { markByText: (text, mark) => ({ selector: `[${mark}]`, matches: 3 }) } });
  const r = await act(id, { action: 'click', text: 'Go' });
  const mark = pageCalls(id, 'markByText')[0].args[1];
  assert.deepStrictEqual(pageCalls(id, 'selectorCenter').map(c => c.args), [[`[${mark}]`]]);
  assert.strictEqual(r.textMatches, 3, show(r));
  assert.deepStrictEqual(pageCalls(id, 'unmarkText').map(c => c.args), [[mark]]);
  // Released inside the action: after the click, before the second snapshot
  const unmarked = indexOf(id, c => c.fn === 'unmarkText');
  assert.ok(unmarked > indexOf(id, c => c.params?.type === 'mouseReleased') && unmarked < lastIndexOf(id, c => c.fn === 'pageState'));
  assert.deepStrictEqual(pageCalls(id, 'pageState').map(c => c.args), [[null], [null]], 'the change report targets no element');
  // One match: nothing to say about it
  const one = await act(newTab({ active: true }), { action: 'click', text: 'Go' });
  assert.ok(one.ok && !('textMatches' in one), show(one));
  // Released after a failed click too: refused, not found, DOM fallback error
  for (const o of [{ page: { selectorCenter: { x: 1, y: 1, onTop: false, top: 'div' } } }, { page: { selectorCenter: null } },
    { foreign: true, page: { domAction: 'no element' } }]) {
    id = newTab({ active: true, ...o });
    assert.ok((await act(id, { action: 'click', text: 'Go' })).error);
    assert.strictEqual(pageCalls(id, 'unmarkText').length, 1, show(o));
  }
  // Nothing marked: the page's own error, nothing clicked, nothing released
  id = newTab({ active: true, page: { markByText: { error: 'no element with text "Nope"' } } });
  assert.deepStrictEqual(await act(id, { action: 'click', text: 'Nope' }), { error: 'no element with text "Nope"' });
  assert.deepStrictEqual([mouse(id), pageCalls(id, 'unmarkText').length], [[], 0]);
  // A selector or ref click's report targets that element
  id = newTab({ active: true });
  await act(id, { action: 'click', ref: 4 });
  assert.deepStrictEqual(pageCalls(id, 'pageState').map(c => c.args), [['[data-bm-ref="4"]'], ['[data-bm-ref="4"]']]);
}
console.log('PASS text clicks: marked selector clicked, textMatches, released on success and failure, report target null');

// --- DOM fallback (domResult): its texts, warnings and keys ---
{
  for (const [p, answer, error] of [
    [{ action: 'click', selector: '#b' }, 'no element', 'selector not found: #b'],
    [{ action: 'click', ref: 12 }, 'no element', 'ref 12 not found (page changed? read the page again)'],
    [{ action: 'click', text: 'Go' }, 'no element', 'the element with text "Go" disappeared before the click (the page changed); try again'],
    [{ action: 'key', key: 'Enter' }, 'no element', `key (${BLOCKED}): no element`],
    [{ action: 'type', text: 'hi' }, 'insertText failed', `type (${BLOCKED}): insertText failed`],
    [{ action: 'click', x: 5, y: 5 }, 'nothing clickable there: the click would land on <body>', `click (${BLOCKED}): nothing clickable there: the click would land on <body>`],
  ]) {
    const id = newTab({ foreign: true, page: { domAction: answer } });
    assert.deepStrictEqual(await act(id, p), { error }, show(p));
  }
  let id = newTab({ page: { domAction: 'nothing clickable there' } });
  assert.deepStrictEqual(await act(id, { action: 'click', x: 5, y: 5 }), { error: `click (${DOM_HIDDEN}): nothing clickable there` });
  id = newTab({ foreign: true, page: { domAction: () => { throw new Error('Frame was removed'); } } });
  assert.deepStrictEqual(await act(id, { action: 'click', selector: '#b' }), { error: 'Frame was removed' });
  // A DOM-fallback click that changed something keeps the synthetic warning; one that changed nothing says so instead;
  // other actions keep the synthetic one either way
  id = newTab({ foreign: true });
  tab(id).page.domAction = () => { tab(id).elements++; return { ok: true, hit: 'button#b' }; };
  let r = await act(id, { action: 'click', selector: '#b' });
  assert.deepStrictEqual([r.mode, r.hit, r.warning, r.changed], [BLOCKED, 'button#b', SYNTHETIC_WARNING, { elements: 1 }], show(r));
  r = await act(newTab({ foreign: true }), { action: 'click', selector: '#b' });
  assert.deepStrictEqual([r.warning, r.changed], [NOTHING_CHANGED_WARNING, { nothing: true }], show(r));
  r = await act(newTab({ foreign: true }), { action: 'click', selector: '#b', report: false });
  assert.deepStrictEqual([r.warning, 'changed' in r], [SYNTHETIC_WARNING, false], show(r));
  r = await act(newTab(), { action: 'scroll' });
  assert.deepStrictEqual([r.mode, r.warning, 'hit' in r, r.changed], [DOM_HIDDEN, SYNTHETIC_WARNING, false, { nothing: true }], show(r));
}
console.log('PASS domResult: notFound by target, <action> (<mode>): <answer>, page errors, synthetic vs nothing-changed warning');

// --- The real domAction (page.js) on a fake document: type clear=true replaces the field's text, as the CDP path does ---
{
  const { domAction } = await import('./src/page.js');
  const doc = globalThis.document = {
    activeElement: null,
    querySelectorAll: () => [],
    // insertText replaces the selection, else adds at the end; selectAll selects the focused editor's content
    execCommand(cmd, _, text) {
      const a = doc.activeElement;
      if (!a) return false;
      if (cmd === 'selectAll') { a.selected = true; return true; }
      if (cmd !== 'insertText') return false;
      a.value = a.selected ? text : a.value + text;
      a.selected = false;
      return true;
    },
  };
  const field = o => ({ tagName: 'INPUT', value: '', selected: false, focus() { doc.activeElement = this; }, select() { this.selected = true; }, ...o });
  for (const [what, el] of [['input', field()], ['textarea', field({ tagName: 'TEXTAREA' })],
    ['contenteditable', field({ tagName: 'DIV', isContentEditable: true, select: undefined })]]) {
    doc.querySelectorAll = q => (q === '#q' ? [el] : []);
    for (const [clear, want] of [[true, 'new'], [false, 'oldnew']]) {
      el.value = 'old';
      assert.strictEqual(domAction({ action: 'type', selector: '#q', text: 'new', clear }), 'ok', `${what} clear=${clear}`);
      assert.strictEqual(el.value, want, `${what} clear=${clear}`);
    }
  }
  delete globalThis.document;
}
console.log('PASS domAction type: clear=true replaces the text (input, textarea, contenteditable), clear=false adds to it');

// --- Result key order (JSON order is what agents read) ---
{
  // Visible click
  let id = newTab({ active: true });
  let r = await act(id, { action: 'click', selector: '#b' });
  assert.deepStrictEqual(keysOf(r), ['ok', 'action', 'tab_id', 'url', 'title', 'ready', 'at', 'changed'], show(r));
  assert.deepStrictEqual([r.ok, r.action, r.tab_id, r.url, r.title, r.ready, r.changed], [true, 'click', id, tab(id).url, tab(id).title, 'complete', { nothing: true }]);
  // ...with report=false: no change report, no snapshots
  id = newTab({ active: true });
  r = await act(id, { action: 'click', selector: '#b', report: false });
  assert.deepStrictEqual(keysOf(r), ['ok', 'action', 'tab_id', 'url', 'title', 'ready', 'at'], show(r));
  assert.strictEqual(pageCalls(id, 'pageState').length, 0);
  // Hidden DOM click that changed nothing
  r = await act(newTab(), { action: 'click', selector: '#b' });
  assert.deepStrictEqual(keysOf(r), ['ok', 'action', 'tab_id', 'url', 'title', 'ready', 'mode', 'hit', 'warning', 'changed'], show(r));
  assert.deepStrictEqual([r.mode, r.warning], [DOM_HIDDEN, NOTHING_CHANGED_WARNING]);
  // Hidden real click
  r = await act(newTab(), { action: 'click', selector: '#b', real: true });
  assert.deepStrictEqual(keysOf(r), ['ok', 'action', 'tab_id', 'url', 'title', 'ready', 'mode', 'at', 'hit', 'changed'], show(r));
  // A text click on one of several matches
  r = await act(newTab({ active: true, page: { markByText: (text, mark) => ({ selector: `[${mark}]`, matches: 2 }) } }), { action: 'click', text: 'Go' });
  assert.deepStrictEqual(keysOf(r), ['ok', 'action', 'tab_id', 'url', 'title', 'ready', 'at', 'textMatches', 'changed'], show(r));
  // Navigate: its load's keys after ready
  id = newTab({ active: true });
  r = await act(id, { action: 'navigate', url: 'https://example.com/next' });
  assert.deepStrictEqual(keysOf(r), ['ok', 'action', 'tab_id', 'url', 'title', 'ready', 'settled_ms', 'painted', 'changed'], show(r));
  assert.deepStrictEqual([r.url, r.title, r.ready, r.painted, r.changed.url], ['https://example.com/next', tab(id).title, 'complete', false,
    { from: `https://example.com/${id}`, to: 'https://example.com/next' }]);
  // A click that started a navigation: waited for like navigate's, its keys merged after the click's own
  id = newTab({ active: true, loadMs: 500 });
  tab(id).onCommand = (m, p) => {
    if (m === 'Input.dispatchMouseEvent' && p.type === 'mouseReleased') load(tab(id), 'https://example.com/after');
  };
  r = await act(id, { action: 'click', selector: '#b' });
  assert.deepStrictEqual(keysOf(r), ['ok', 'action', 'tab_id', 'url', 'title', 'ready', 'at', 'settled_ms', 'painted', 'changed'], show(r));
  assert.deepStrictEqual([r.url, r.ready], ['https://example.com/after', 'complete']);
  // Upload: no action keys, its own first
  id = newTab({ active: true });
  r = await uploadReported(id, { selector: '#f', paths: ['/x/a.txt'] });
  assert.deepStrictEqual(keysOf(r), ['ok', 'uploaded', 'mode', 'target', 'matches', 'changed'], show(r));
  assert.deepStrictEqual([r.uploaded, r.mode], [1, 'debugger']);
  assert.deepStrictEqual(pageCalls(id, 'pageState').map(c => c.args), [['#f'], ['#f']]);
  // ...and the page gets UPLOAD_PAUSE_MS to react before the second snapshot
  const setAt = cdpOf(id, 'DOM.setFileInputFiles')[0].t, afterAt = pageCalls(id, 'pageState')[1].t;
  assert.ok(afterAt - setAt >= limits.UPLOAD_PAUSE_MS && afterAt - setAt < limits.UPLOAD_PAUSE_MS + 100, `upload pause ${afterAt - setAt}ms`);
  // A click that closed its own tab
  id = newTab({ active: true });
  tab(id).onCommand = (m, p) => {
    if (m === 'Input.dispatchMouseEvent' && p.type === 'mouseReleased') { tab(id).closed = true; return Promise.resolve({}); }
  };
  r = await act(id, { action: 'click', selector: '#b' });
  assert.deepStrictEqual(keysOf(r), ['ok', 'action', 'tab_id', 'url', 'at', 'tabClosed', 'changed'], show(r));
  assert.deepStrictEqual([r.url, r.tabClosed, r.changed], [null, true, { unknown: 'the tab closed during the action' }]);
  // An expectation met: expect last, and painted (frames pumped into the hidden tab while waiting) before changed
  let polls = 0;
  r = await act(newTab({ page: { waitProbe: () => ({ text: ++polls > 1 }) } }), { action: 'click', selector: '#b', expectText: 'Saved' });
  assert.deepStrictEqual(keysOf(r), ['ok', 'action', 'tab_id', 'url', 'title', 'ready', 'mode', 'hit', 'warning', 'painted', 'changed', 'expect'], show(r));
  assert.deepStrictEqual([r.painted, r.expect.met, r.expect.matched, typeof r.expect.waited_ms], [true, true, 'text "Saved"', 'number']);
}
console.log('PASS key order: visible click, report=false, hidden DOM click, real click, text click, navigate, followed navigation, upload, tab closed, expect');

// --- The settle wait: q.wait after the input, SETTLE_MS by default ---
for (const [wait, want] of [[undefined, limits.SETTLE_MS], [0, 0], [1000, 1000]]) {
  const id = newTab({ active: true });
  await doAction(id, { action: 'click', selector: '#b', ...(wait === undefined ? {} : { wait }) }, native);
  const waited = pageCalls(id, 'pageState')[1].t - cdpOf(id, 'Input.dispatchMouseEvent').pop().t;
  assert.ok(waited >= want && waited < want + 100, `wait=${wait}: ${waited}ms`);
}
console.log('PASS settle wait: SETTLE_MS by default, the caller\'s wait otherwise');

// --- The settle after a load: 500ms without a DOM change on a still page, cut at 2s on one that keeps changing (on the
// virtual clock, so page.test's real-Chrome navigation needs no tight bound) ---
{
  let n = 0;
  let r = await act(newTab({ active: true, page: { domSize: () => [++n, 100] } }), { action: 'navigate', url: 'https://example.com/busy' });
  assert.ok(r.ok && r.settled_ms >= 2000 && r.settled_ms < 2100, show(r));
  r = await act(newTab({ active: true }), { action: 'navigate', url: 'https://example.com/still' });
  assert.ok(r.ok && r.settled_ms >= 500 && r.settled_ms < 700, show(r));
}
console.log('PASS load settle: 500ms quiet, at most 2s');

// --- Expectations through doAction: failure shape, budgets, behind a dialog ---
{
  // Not met: an error that keeps changed, expect and where the tab is; the budget starts after the action (wait included)
  let id = newTab({ active: true });
  let [r, took] = await timed(() => act(id, { action: 'click', selector: '#b', wait: 1000, expectText: 'Saved', timeoutMs: 1000 }));
  assert.deepStrictEqual(keysOf(r), ['error', 'changed', 'expect', 'url', 'title'], show(r));
  assert.deepStrictEqual(r, {
    error: "click done, but expect_text \"Saved\" did not appear within 1000ms. The click was sent; don't repeat it blindly.",
    changed: { nothing: true }, expect: { met: false, last: { text: false } }, url: tab(id).url, title: tab(id).title,
  });
  assert.ok(took >= 2000 && took < 2500, `click + wait + expect took ${took}ms`);
  // A navigation's load counts in the same budget
  id = newTab({ active: true, loadMs: 600 });
  [r, took] = await timed(() => act(id, { action: 'navigate', url: 'https://example.com/slow', expectText: 'never', timeoutMs: 3000 }));
  assert.strictEqual(r.error, "navigate done, but expect_text \"never\" did not appear within 3000ms. The navigate was sent; don't repeat it blindly.", show(r));
  assert.ok(took >= 3000 && took < 3600, `navigate + expect took ${took}ms of a 3000ms budget`);
}
console.log('PASS expect: failure shape and key order, budget after the action, navigation load inside the budget');

// --- JS dialogs during input: the action ends when one opens, the rest of the input stops ---
{
  // The press raises an alert and the page blocks: answered at once, not after the CDP timeout
  let id = newTab({ active: true });
  tab(id).onCommand = (m, p) => {
    if (m !== 'Input.dispatchMouseEvent' || p.type !== 'mousePressed') return undefined;
    emit(id, 'Page.javascriptDialogOpening', { type: 'alert', message: 'x'.repeat(200) });
    return hang();
  };
  let [r, took] = await timed(() => act(id, { action: 'click', selector: '#b' }));
  assert.ok(took < CDP_TIMEOUT_MS, `the dialog answered after ${took}ms`);
  assert.deepStrictEqual(keysOf(r), ['ok', 'action', 'tab_id', 'url', 'title', 'ready', 'warning', 'changed'], show(r));
  assert.strictEqual(r.warning, `the click opened a alert dialog ("${'x'.repeat(120)}"), which blocks the page; answer it with action=dialog accept=true|false`);
  assert.deepStrictEqual(r.changed.js_dialog, { type: 'alert', message: `${'x'.repeat(79)}…` });
  emit(id, 'Page.javascriptDialogClosed');
  // Once that dialog is answered (the press returns), the rest of the click isn't sent after it
  id = newTab({ active: true });
  let pressed;
  tab(id).onCommand = (m, p) => {
    if (m !== 'Input.dispatchMouseEvent' || p.type !== 'mousePressed') return undefined;
    emit(id, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Go?' });
    return new Promise(res => { pressed = () => res({}); });
  };
  r = await act(id, { action: 'click', selector: '#b' });
  assert.match(r.warning, /^the click opened a confirm dialog/, show(r));
  emit(id, 'Page.javascriptDialogClosed');
  pressed();
  await sleep(50);
  assert.deepStrictEqual(mouse(id), ['mouseMoved', 'mousePressed'], 'the release went out after the dialog');
  // Typing stops at the key that raised it
  id = newTab({ active: true });
  tab(id).onCommand = (m, p) => {
    if (m === 'Input.dispatchKeyEvent' && p.type === 'keyDown') emit(id, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Sure?' });
  };
  r = await act(id, { action: 'type', text: 'abc' });
  await sleep(50);
  assert.strictEqual(r.warning, 'the type opened a confirm dialog ("Sure?"), which blocks the page; answer it with action=dialog accept=true|false', show(r));
  assert.strictEqual(cdpOf(id, 'Input.dispatchKeyEvent').filter(c => c.params.type === 'keyDown').length, 1, 'typing went on behind the dialog');
  emit(id, 'Page.javascriptDialogClosed');
  // An expectation behind a dialog isn't waited for: the error says why
  id = newTab({ active: true });
  tab(id).onCommand = (m, p) => {
    if (m !== 'Input.dispatchMouseEvent' || p.type !== 'mousePressed') return undefined;
    emit(id, 'Page.javascriptDialogOpening', { type: 'alert', message: 'hi' });
    return hang();
  };
  [r, took] = await timed(() => act(id, { action: 'click', selector: '#b', expectText: 'Saved', timeoutMs: 5000 }));
  assert.deepStrictEqual(keysOf(r), ['error', 'changed', 'expect', 'url', 'title'], show(r));
  assert.strictEqual(r.error, 'click done, but it opened a alert dialog ("hi") that blocks the page, so the expectation could not be checked; '
    + "answer it with action=dialog. The click was sent; don't repeat it blindly.");
  assert.deepStrictEqual(r.expect, { met: false, last: null });
  assert.ok(took < 1000, `waited ${took}ms behind the dialog`);
  emit(id, 'Page.javascriptDialogClosed');
  // Answering it (action=dialog) reports what the answer changed: against the page before the click that raised it, or,
  // for a dialog no reported action raised, what the page shows after it. Never just unknown
  const rowsPage = rows => ({ url: tab(id).url, title: tab(id).title, dialogs: [], notes: rows, target: null, focus: null, elements: 10 + rows.length, text: 100 });
  let rows = ['Row A', 'Row B'];
  id = newTab({ active: true, page: { pageState: () => rowsPage(rows) } });
  tab(id).onCommand = (m, p) => {
    if (m === 'Input.dispatchMouseEvent' && p.type === 'mousePressed') {
      emit(id, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete Row B?' });
      return hang();
    }
    if (m !== 'Page.handleJavaScriptDialog') return undefined;
    if (p.accept) rows = ['Row A'];
    emit(id, 'Page.javascriptDialogClosed');
    return {};
  };
  r = await act(id, { action: 'click', selector: '#delete' });
  assert.deepStrictEqual(r.changed, { js_dialog: { type: 'confirm', message: 'Delete Row B?' } }, show(r));
  r = await act(id, { action: 'dialog', accept: true });
  assert.deepStrictEqual([r.ok, r.accepted, r.changed], [true, true, { disappeared: ['Row B'], elements: -1 }], show(r));
  rows = ['Row A', 'Row B'];
  emit(id, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete Row B?' });
  r = await act(id, { action: 'dialog', accept: true });
  assert.deepStrictEqual([r.ok, r.changed], [true, { appeared: ['Row A'] }], show(r));
}
console.log('PASS dialogs: the race wins over a hung input, typing stops, expect behind a dialog, answering it reports its change');

// --- A navigation the action started: not waited for behind a dialog; its warning joins the action's own ---
{
  // The click starts leaving the page and raises a "Leave site?" prompt: no wait for the load behind it (no settle
  // probes), and the expectation says why it couldn't be checked
  let id = newTab({ active: true, loadMs: 500 });
  tab(id).onCommand = (m, p) => {
    if (m !== 'Input.dispatchMouseEvent' || p.type !== 'mouseReleased') return undefined;
    load(tab(id), 'https://example.com/leaving');
    emit(id, 'Page.javascriptDialogOpening', { type: 'beforeunload', message: 'Leave site?' });
    return hang();
  };
  const [r, took] = await timed(() => act(id, { action: 'click', selector: '#b', expectText: 'Saved', timeoutMs: 5000 }));
  assert.strictEqual(r.error, 'click done, but it opened a beforeunload dialog ("Leave site?") that blocks the page, so the expectation could not be '
    + "checked; answer it with action=dialog. The click was sent; don't repeat it blindly.", show(r));
  assert.deepStrictEqual(r.expect, { met: false, last: null });
  assert.strictEqual(pageCalls(id, 'domSize').length, 0, 'the load was waited for behind the dialog');
  assert.ok(took < 300, `waited ${took}ms behind the dialog`);
  emit(id, 'Page.javascriptDialogClosed');
  // A DOM-fallback click whose load doesn't finish within timeout_ms: the still-loading warning after the click's own
  const STILL = 'the page was still loading after 1s; read it again before relying on it';
  id = newTab({ loadMs: 1e9 });
  tab(id).page.domAction = () => { load(tab(id), 'https://example.com/slow'); return { ok: true, hit: 'button#b' }; };
  let s = await act(id, { action: 'click', selector: '#b', timeoutMs: 1000 });
  assert.deepStrictEqual(keysOf(s), ['ok', 'action', 'tab_id', 'url', 'title', 'ready', 'mode', 'hit', 'warning', 'loading', 'changed'], show(s));
  assert.deepStrictEqual([s.url, s.ready, s.loading, s.warning], ['https://example.com/slow', 'loading', true, `${SYNTHETIC_WARNING}; ${STILL}`]);
  // ...and on its own when the action had none
  id = newTab({ active: true, loadMs: 1e9 });
  tab(id).onCommand = (m, p) => {
    if (m === 'Input.dispatchMouseEvent' && p.type === 'mouseReleased') load(tab(id), 'https://example.com/slow');
  };
  s = await act(id, { action: 'click', selector: '#b', timeoutMs: 1000 });
  assert.deepStrictEqual([s.ready, s.loading, s.warning], ['loading', true, STILL], show(s));
}
console.log('PASS started navigations: not followed behind a dialog, still-loading warning joined to the action\'s');

// --- Hidden-tab input that hangs: guarded, never retried, says how far typing got ---
{
  let id = newTab({ onCommand: m => (m === 'Input.dispatchKeyEvent' ? hang() : undefined) });
  let [r, took] = await timed(() => act(id, { action: 'key', key: 'Enter' }));
  assert.deepStrictEqual(r, { error: 'key Enter timed out on a hidden tab; not retried (it may still arrive when the tab wakes)' });
  assert.ok(took >= 3000 && took < CDP_TIMEOUT_MS, `hidden key timed out after ${took}ms`);
  assert.strictEqual(cdpOf(id, 'Input.dispatchKeyEvent').length, 1, 'not retried');
  let keyDowns = 0;
  id = newTab({ onCommand: (m, p) => (m === 'Input.dispatchKeyEvent' && p.type === 'keyDown' && ++keyDowns === 3 ? hang() : undefined) });
  [r, took] = await timed(() => act(id, { action: 'type', text: 'abcde' }));
  assert.deepStrictEqual(r, {
    error: 'type timed out on a hidden tab; not retried (it may still arrive when the tab wakes); 2 of 5 characters were typed before it',
  });
  assert.ok(took >= 3000 && took < CDP_TIMEOUT_MS, `hidden type timed out after ${took}ms`);
  // The editor mark is cleared on the way out
  assert.strictEqual(pageCalls(id, 'clearEditorMark').length, 1);
}
console.log('PASS guarded input: hidden key and type time out unretried, with how far typing got');

// --- Typing: the order of its page calls and keystrokes, and its texts ---
{
  const typing = id => onTab(id).filter(c => (c.fn && !['pageState', 'domSize', 'waitProbe'].includes(c.fn)) || c.method === 'Input.dispatchKeyEvent')
    .map(c => c.fn || `${c.params.type}:${c.params.key}`);
  let id = newTab({ active: true });
  let r = await act(id, { action: 'type', selector: '#q', text: 'hi' });
  assert.deepStrictEqual(keysOf(r), ['ok', 'action', 'tab_id', 'url', 'title', 'ready', 'changed'], show(r));
  assert.deepStrictEqual(typing(id), ['focusForTyping', 'activeEditable', 'markEditor', 'resetInputCounter', 'keyDown:h', 'keyUp:h',
    'keyDown:i', 'keyUp:i', 'inputCount', 'clearEditorMark']);
  assert.deepStrictEqual(pageCalls(id, 'focusForTyping').map(c => c.args), [['#q']]);
  // clear=true: select all first (with the editing command), then the counter, then the text
  id = newTab({ active: true });
  await act(id, { action: 'type', text: 'x', clear: true });
  assert.deepStrictEqual(typing(id), ['activeEditable', 'markEditor', 'rawKeyDown:a', 'keyUp:a', 'resetInputCounter', 'keyDown:x', 'keyUp:x',
    'inputCount', 'clearEditorMark']);
  assert.deepStrictEqual(cdpOf(id, 'Input.dispatchKeyEvent')[0].params.commands, ['selectAll']);
  // After an Enter mid-text, typing goes on only while focus is back in the field
  id = newTab({ active: true });
  await act(id, { action: 'type', text: 'a\nb' });
  assert.deepStrictEqual(typing(id), ['activeEditable', 'markEditor', 'resetInputCounter', 'keyDown:a', 'keyUp:a', 'keyDown:Enter', 'keyUp:Enter',
    'inEditor', 'keyDown:b', 'keyUp:b', 'inputCount', 'clearEditorMark']);
  id = newTab({ active: true, page: { inEditor: false } });
  r = await act(id, { action: 'type', text: 'a\nb' });
  assert.deepStrictEqual(r, { error: `type: focus left the field after typing "a\\n" (Enter may have submitted a form); stopped, since ${SHORTCUT_RISK}` });
  assert.strictEqual(pageCalls(id, 'inEditor').length, 6, 'refocus polls');
  assert.deepStrictEqual([cdpOf(id, 'Input.dispatchKeyEvent').some(c => c.params.key === 'b'), pageCalls(id, 'clearEditorMark').length], [false, 1]);
  // No input event reached the page: ok, with a warning
  r = await act(newTab({ active: true, page: { inputCount: 0 } }), { action: 'type', text: 'hi' });
  assert.deepStrictEqual([r.ok, r.warning], [true, NO_INPUT_WARNING], show(r));
  assert.deepStrictEqual(keysOf(r), ['ok', 'action', 'tab_id', 'url', 'title', 'ready', 'warning', 'changed']);
  // Nothing editable has focus: nothing typed
  id = newTab({ active: true, page: { activeEditable: false } });
  assert.deepStrictEqual(await act(id, { action: 'type', text: 'hi' }), { error: `type: no editable field has focus; ${SHORTCUT_RISK}. Nothing was typed` });
  assert.strictEqual(cdpOf(id, 'Input.dispatchKeyEvent').length, 0);
  // The target never became ready within the focus wait
  for (const [focus, error] of [[{ found: false }, 'selector not found: #q'],
    [{ found: true, focused: true, editable: false }, "type: #q isn't an editable field after 5s; the page may still be loading. Nothing was typed"],
    [{ found: true, focused: false, editable: true, active: 'body' },
      'type: #q didn\'t take focus (focus is on body) after 5s; the page may still be loading. Nothing was typed']]) {
    id = newTab({ active: true, page: { focusForTyping: focus } });
    const [res, took] = await timed(() => act(id, { action: 'type', selector: '#q', text: 'hi' }));
    assert.deepStrictEqual(res, { error }, show(focus));
    assert.ok(took >= 5000 && took < 5600, `focus wait took ${took}ms`);
    assert.strictEqual(cdpOf(id, 'Input.dispatchKeyEvent').length, 0);
  }
}
console.log('PASS typing: page-call and keystroke order (plain, clear, Enter), focus lost, no input, not editable, focus wait');

// --- Sub-actions with their own run: back/forward fallback, refusals and errors ---
{
  // chrome.tabs.goBack refuses a tab only an agent has used: the page's own history.go(-1) instead
  let id = newTab({ active: true, historyError: 'Cannot find a previous page in history.' });
  let r = await act(id, { action: 'back' });
  assert.ok(r.ok, show(r));
  assert.deepStrictEqual(pageCalls(id, 'historyGo').map(c => c.args), [[-1]]);
  id = newTab({ active: true, historyError: 'Cannot find a next page in history.', page: { historyGo: false } });
  assert.deepStrictEqual(await act(id, { action: 'forward' }), { error: 'Cannot find a next page in history.' });
  assert.deepStrictEqual(pageCalls(id, 'historyGo').map(c => c.args), [[1]]);
  id = newTab({ active: true, historyError: 'boom' });
  assert.deepStrictEqual(await act(id, { action: 'back' }), { error: 'boom' });
  assert.strictEqual(pageCalls(id, 'historyGo').length, 0);
  // A debugger refusal is the shared refusal text
  assert.deepStrictEqual(await act(newTab({ foreign: true }), { action: 'reload' }),
    { error: "reload needs the debugger, which is blocked by another extension's frame in this tab" });
}
console.log('PASS sub-action runs: history fallback, refusal and plain errors');

// --- A browser without chrome.debugger: input takes the DOM path, and type without text is still refused. Own process:
// modules are cached per process, and the ones above saw a debugger ---
const NO_DEBUGGER = `
  const listener = () => ({ addListener() {}, removeListener() {} });
  const scripted = [];
  const state = { url: 'https://example.com/', title: 'x', dialogs: [], notes: [], target: null, focus: null, elements: 1, text: 1 };
  globalThis.chrome = {
    tabs: { onCreated: listener(), onUpdated: listener(),
      get: async id => ({ id, windowId: 1, active: false, status: 'complete', url: 'https://example.com/', title: 'x' }) },
    windows: { get: async id => ({ id, focused: true }) },
    storage: { local: { get: async () => ({}), set: async () => {} } },
    scripting: { executeScript: async ({ func, args }) => {
      scripted.push(func.name);
      return [{ result: func.name === 'pageState' ? state : func.name === 'domAction' ? (args[0].action === 'click' ? { ok: true, hit: 'a' } : 'ok') : null }];
    } },
  };
  const { doAction } = await import(${JSON.stringify(new URL('./src/actions.js', import.meta.url).href)});
  const out = {};
  for (const p of [{ action: 'click', selector: '#b' }, { action: 'type', selector: '#q', text: 'hi' }, { action: 'key', key: 'Enter' }, { action: 'scroll' }]) {
    out[p.action] = await doAction(5, { wait: 0, ...p }, { source: 'native' });
  }
  const n = scripted.length;
  out.typeNoText = await doAction(5, { action: 'type', selector: '#q', wait: 0 }, { source: 'native' });
  out.typeNoTextScripts = scripted.length - n;
  console.log(JSON.stringify(out));
  process.exit(0);
`;
const nd = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', NO_DEBUGGER], { encoding: 'utf8' }).trim().split('\n').pop());
for (const a of ['click', 'type', 'key', 'scroll']) {
  assert.deepStrictEqual([nd[a].ok, nd[a].mode], [true, 'dom-fallback (no debugger in this browser)'], show(nd[a]));
}
assert.deepStrictEqual([nd.typeNoText, nd.typeNoTextScripts], [{ error: 'type needs text' }, 0]);
console.log('PASS no debugger: every input action through the DOM, type without text refused up front');

console.log('actions OK');
clock.stop();
process.exit(0); // idle-detach timers and hung test commands would otherwise keep node alive
