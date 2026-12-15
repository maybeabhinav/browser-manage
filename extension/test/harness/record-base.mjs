// Record the extension goldens on BASE (architecture.md §4.2b) into extension/test/golden/<action>.json, or check that BASE still
// replays them (--verify): the recorder's self-check.
// Usage: nice -n 15 node extension/test/harness/record-base.mjs [--verify] [--only <name part>]
// (--only re-records the matching cases into their files, by name; every other case stays as it is)
// Each case runs BASE's dispatch (extension/src/main.js) on FakeChrome in a child process of its own (golden.mjs --run),
// on the virtual clock. Scenario sets: browser_action's 83 scenarios from the v3.4 rewrite's differential harness (B's,
// tmp-rw/b/diff/diff.mjs, verbatim), the cross-reviewer's further cases (xreview-rewrite.md "Behaviour checks",
// rebuilt from its list) - both in the three debugger variants (present, none, foreign frame) - and at least three per
// action (happy, failure, odd input) plus every dispatch guard. Never touches a browser.
// BASE's modules left this tree at the 4.0.0 swap: run this on the last commit that has both them and the rewrite's
// harness, checked out beside this one, then copy extension/test/golden/ back:
//   git worktree add ../bm-base "$(git rev-list -n 1 HEAD -- extension/src/main.js)^"
import console from 'node:console';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { BASE_MAIN, GOLDEN_DIR, compare, loadGoldens, runInChild } from './golden.mjs';

const URL0 = 'https://example.com/';
const VARIANTS = ['present', 'none', 'foreign'];

// browser_action scenarios in the differential harness's own form: tab (active), page answers, mark, changes, probe,
// dialogOnInput/navOnInput/closeOnInput/hangInput (the nth input command), evalThrows, loadMs, historyOk, upload, then
// (a second call), tabId (a bad one), expectDiff (unused here)
const B_SCENARIOS = [
  ['click selector visible', { tab: { active: true }, p: { action: 'click', selector: '#b', wait: 0 } }],
  ['click ref visible changes', { tab: { active: true }, changes: true, p: { action: 'click', ref: 'ref_12', wait: 0 } }],
  ['click not on top', { tab: { active: true }, page: { center: { x: 1, y: 2, onTop: false, top: 'div "cover"' } }, p: { action: 'click', selector: '#b', wait: 0 } }],
  ['click ref not on top', { tab: { active: true }, page: { center: { x: 1, y: 2, onTop: false, top: 'div' } }, p: { action: 'click', ref: 7, wait: 0 } }],
  ['click selector missing', { tab: { active: true }, page: { center: null }, p: { action: 'click', selector: '#nope', wait: 0 } }],
  ['click xy visible', { tab: { active: true }, p: { action: 'click', x: 5, y: 6, wait: 0, double: true, button: 'right' } }],
  ['click x only', { tab: { active: true }, p: { action: 'click', x: 5, wait: 0 }, expectDiff: 'calls' }],
  ['click empty selector', { tab: { active: true }, p: { action: 'click', selector: '', wait: 0 } }],
  ['click empty selector hidden', { tab: { active: false }, page: { dom: 'nothing clickable there' }, p: { action: 'click', selector: '', wait: 0 } }],
  ['click text', { tab: { active: true }, p: { action: 'click', text: 'Save', wait: 0 } }],
  ['click text one match', { tab: { active: true }, mark: { selector: '[data-bm-text-x]', matches: 1 }, p: { action: 'click', text: 'Save', wait: 0 } }],
  ['click text not found', { tab: { active: true }, mark: { error: 'no element with text "Zed"' }, p: { action: 'click', text: 'Zed', wait: 0 } }],
  ['click text null', { tab: { active: true }, mark: null, p: { action: 'click', text: 'Zed', wait: 0 } }],
  ['click text not on top', { tab: { active: true }, page: { center: { x: 1, y: 2, onTop: false, top: 'div' } }, p: { action: 'click', text: 'Save', wait: 0 } }],
  ['click no target', { tab: { active: true }, p: { action: 'click', wait: 0 }, expectDiff: 'calls' }],
  ['click blank text', { tab: { active: true }, p: { action: 'click', text: '  ', wait: 0 }, expectDiff: 'calls' }],
  ['click hidden nothing changed', { tab: { active: false }, page: { dom: { ok: true, hit: 'button#b' } }, p: { action: 'click', selector: '#b', wait: 0 } }],
  ['click hidden changed', { tab: { active: false }, changes: true, p: { action: 'click', selector: '#b', wait: 0 } }],
  ['click hidden dom no element', { tab: { active: false }, page: { dom: 'no element' }, p: { action: 'click', selector: '#b', wait: 0 } }],
  ['click hidden dom no element ref', { tab: { active: false }, page: { dom: 'no element' }, p: { action: 'click', ref: 3, wait: 0 } }],
  ['click hidden real', { tab: { active: false }, p: { action: 'click', selector: '#b', real: true, wait: 0 } }],
  ['click hidden text', { tab: { active: false }, p: { action: 'click', text: 'Save', wait: 0 } }],
  ['click default wait', { tab: { active: true }, p: { action: 'click', selector: '#b' } }],
  ['click report false', { tab: { active: true }, p: { action: 'click', selector: '#b', wait: 0, report: false } }],
  ['click opens alert', { tab: { active: true }, dialogOnInput: 2, p: { action: 'click', selector: '#b', wait: 0 } }],
  ['click navigates', { tab: { active: true }, navOnInput: 3, p: { action: 'click', selector: '#b', wait: 0 } }],
  ['click navigates expect', { tab: { active: true }, navOnInput: 3, p: { action: 'click', selector: '#b', wait: 0, expectText: 'Done', timeoutMs: 3000 } }],
  ['click closes tab', { tab: { active: true }, closeOnInput: 3, p: { action: 'click', selector: '#b', wait: 0 } }],
  ['click expect met', { tab: { active: true }, changes: true, p: { action: 'click', selector: '#b', wait: 0, expectText: 'Saved' } }],
  ['click expect not met', { tab: { active: true }, probe: { text: false }, p: { action: 'click', selector: '#b', wait: 0, expectText: 'Never', timeoutMs: 1000 } }],
  ['click expect gone not met', { tab: { active: true }, probe: { selector: true }, p: { action: 'click', selector: '#b', wait: 0, expectSelector: '.x', expectGone: true, timeoutMs: 1000 } }],
  ['click alert expect', { tab: { active: true }, dialogOnInput: 2, p: { action: 'click', selector: '#b', wait: 0, expectText: 'Done' } }],
  ['dialog none', { tab: { active: true }, p: { action: 'dialog', accept: true } }],
  ['click alert then dialog', { tab: { active: true }, dialogOnInput: 2, p: { action: 'click', selector: '#b', wait: 0 }, then: { action: 'dialog', accept: false, text: 'hi' } }],
  ['click hang hidden real', { tab: { active: false }, hangInput: 2, p: { action: 'click', selector: '#b', real: true, wait: 0 } }],
  ['scroll visible default', { tab: { active: true }, p: { action: 'scroll', wait: 0 } }],
  ['scroll visible selector', { tab: { active: true }, p: { action: 'scroll', selector: '#list', deltaX: 5, deltaY: -100, wait: 0 } }],
  ['scroll visible missing', { tab: { active: true }, page: { center: null }, p: { action: 'scroll', selector: '#list', wait: 0 } }],
  ['scroll hidden', { tab: { active: false }, p: { action: 'scroll', deltaY: 100, wait: 0 } }],
  ['type visible selector', { tab: { active: true }, p: { action: 'type', selector: '#a', text: 'hi', wait: 0 } }],
  ['type visible clear', { tab: { active: true }, p: { action: 'type', selector: '#a', text: 'x', clear: true, wait: 0 } }],
  ['type hidden', { tab: { active: false }, p: { action: 'type', selector: '#a', text: 'h\ni', wait: 0 } }],
  ['type no focus', { tab: { active: true }, page: { activeEditable: false }, p: { action: 'type', text: 'e#', wait: 0 } }],
  ['type not editable', { tab: { active: true }, page: { focus: { found: true, focused: true, editable: false, active: 'div' } }, p: { action: 'type', selector: '#d', text: 'x', wait: 0 } }],
  ['type not focused', { tab: { active: false }, page: { focus: { found: true, focused: false, editable: true, active: 'body' } }, p: { action: 'type', selector: '#d', text: 'x', wait: 0 } }],
  ['type not found ref', { tab: { active: true }, page: { focus: { found: false } }, p: { action: 'type', ref: 9, text: 'x', wait: 0 } }],
  ['type focus lost', { tab: { active: true }, page: { inEditor: false }, p: { action: 'type', selector: '#a', text: 'a\nbc', wait: 0 } }],
  ['type no input', { tab: { active: true }, page: { inputCount: 0 }, p: { action: 'type', selector: '#a', text: 'zz', wait: 0 } }],
  ['type emoji newline only', { tab: { active: true }, page: { inputCount: 0 }, p: { action: 'type', text: '\n', wait: 0 } }],
  ['type emoji', { tab: { active: true }, p: { action: 'type', text: 'é😀', wait: 0 } }],
  ['type no text', { tab: { active: true }, p: { action: 'type', selector: '#a', wait: 0 }, expectDiff: 'calls' }],
  ['type hang hidden', { tab: { active: false }, hangInput: 2, p: { action: 'type', selector: '#a', text: 'abc', wait: 0 } }],
  ['type alert mid', { tab: { active: true }, dialogOnInput: 3, p: { action: 'type', selector: '#a', text: 'abc', wait: 0 } }],
  ['type eval throws', { tab: { active: true }, evalThrows: 'activeEditable', p: { action: 'type', text: 'abc', wait: 0 } }],
  ['key enter', { tab: { active: true }, p: { action: 'key', key: 'Enter', wait: 0 } }],
  ['key selector', { tab: { active: true }, p: { action: 'key', key: 'Shift+Tab', selector: '#q', wait: 0 } }],
  ['key focus fails', { tab: { active: true }, page: { keyFocus: 'no element' }, p: { action: 'key', key: 'a', selector: '#q', wait: 0 } }],
  ['key hidden', { tab: { active: false }, p: { action: 'key', key: 'Meta+a', wait: 0 } }],
  ['key bad', { tab: { active: true }, p: { action: 'key', key: 'Escp' } }],
  ['key none', { tab: { active: true }, p: { action: 'key' } }],
  ['bad x', { tab: { active: true }, p: { action: 'click', x: -1, y: 2 } }],
  ['bad deltaY', { tab: { active: true }, p: { action: 'scroll', deltaY: Infinity } }],
  ['bad wait', { tab: { active: true }, p: { action: 'click', x: 1, y: 2, wait: 1e9 } }],
  ['bad ref', { tab: { active: true }, p: { action: 'click', ref: 'abc' } }],
  ['bad tabId', { tabId: '5', tab: { active: true }, p: { action: 'click', x: 1, y: 2 } }],
  ['unknown action', { tab: { active: true }, p: { action: 'hover' }, expectDiff: 'calls' }],
  ['navigate', { tab: { active: true }, p: { action: 'navigate', url: 'https://example.com/a' } }],
  ['navigate hidden', { tab: { active: false }, p: { action: 'navigate', url: 'https://example.com/a', paint: false } }],
  ['navigate none', { tab: { active: true }, p: { action: 'navigate', url: 'https://example.com/a', waitUntil: 'none' } }],
  ['navigate slow', { tab: { active: true }, loadMs: 5000, p: { action: 'navigate', url: 'https://example.com/slow', timeoutMs: 1000 } }],
  ['navigate expect', { tab: { active: true }, p: { action: 'navigate', url: 'https://example.com/a', expectUrl: '/a' } }],
  ['navigate expect closed', { tab: { active: true }, probe: { error: 'x' }, p: { action: 'navigate', url: 'https://example.com/a', expectText: 'x', timeoutMs: 1000 } }],
  ['navigate bad url', { tab: { active: true }, p: { action: 'navigate', url: 'ftp://x' }, expectDiff: 'calls' }],
  ['back history', { tab: { active: true }, historyOk: true, p: { action: 'back' } }],
  ['forward none', { tab: { active: true }, p: { action: 'forward' } }],
  ['reload', { tab: { active: true }, p: { action: 'reload', hard: true } }],
  ['paint pump', { tab: { active: false }, p: { action: 'paint', method: 'pump', ms: 120 } }],
  ['paint screencast', { tab: { active: false }, p: { action: 'paint', ms: 1e9 } }],
  ['activate refused', { tab: { active: false }, p: { action: 'activate' } }],
  ['activate', { tab: { active: false }, p: { action: 'activate', allowFocus: true } }],
  ['visible on/off', { tab: { active: false }, p: { action: 'visible', ms: 1000 }, then: { action: 'visible', ms: 0 } }],
  ['upload', { tab: { active: true }, upload: { selector: '#f', paths: ['/x/a.txt'], files: [{ name: 'a.txt', b64: '' }], expectText: 'Uploaded' } }],
  ['upload bad', { tab: { active: true }, upload: { paths: ['/x/a.txt'] } }],
];

// The cross-reviewer's further browser_action cases (xreview-rewrite.md, "Behaviour checks"; its files are gone, so
// rebuilt from that list), in the same form
const XR_SCENARIOS = [
  ['x-only click hidden', { tab: { active: false }, p: { action: 'click', x: 5, wait: 0 } }],
  ['real click at x/y visible', { tab: { active: true }, p: { action: 'click', x: 30, y: 40, real: true, wait: 0 } }],
  ['real click at x/y hidden', { tab: { active: false }, p: { action: 'click', x: 30, y: 40, real: true, wait: 0 } }],
  ['ref wins over selector', { tab: { active: true }, p: { action: 'click', ref: 'ref_4', selector: '#b', wait: 0 } }],
  ['empty selector key', { tab: { active: true }, p: { action: 'key', key: 'Enter', selector: '', wait: 0 } }],
  ['empty selector click hidden real', { tab: { active: false }, p: { action: 'click', selector: '', real: true, wait: 0 } }],
  ['scroll deltaY null', { tab: { active: true }, p: { action: 'scroll', deltaY: null, wait: 0 } }],
  ['type numeric text', { tab: { active: true }, p: { action: 'type', selector: '#a', text: 5, wait: 0 } }],
  ['type clear hidden', { tab: { active: false }, p: { action: 'type', selector: '#a', text: 'new', clear: true, wait: 0 } }],
  ['alert then reload', { tab: { active: true }, dialogOnInput: 2, p: { action: 'click', selector: '#b', wait: 0 }, then: { action: 'reload' } }],
  ['alert then click', { tab: { active: true }, dialogOnInput: 2, p: { action: 'click', selector: '#b', wait: 0 }, then: { action: 'click', selector: '#c', wait: 0 } }],
  ['alert then type', { tab: { active: true }, dialogOnInput: 2, p: { action: 'click', selector: '#b', wait: 0 }, then: { action: 'type', selector: '#a', text: 'x', wait: 0 } }],
  ['click navigates wait none', { tab: { active: true }, navOnInput: 3, p: { action: 'click', selector: '#b', wait: 0, waitUntil: 'none' } }],
  ['key navigates fast', { tab: { active: true }, navOnInput: 1, p: { action: 'key', key: 'Enter', wait: 0, expectUrl: '/next' } }],
  ['key navigates slow', { tab: { active: true }, navOnInput: 1, loadMs: 5000, p: { action: 'key', key: 'Enter', wait: 0, expectUrl: '/next', timeoutMs: 2000 } }],
  ['visible then hidden click', { tab: { active: false }, p: { action: 'visible', ms: 2000 }, then: { action: 'click', selector: '#b', wait: 0 } }],
  ['upload by ref', { tab: { active: true }, upload: { ref: 'ref_7', paths: ['/x/a.txt'] } }],
  ['upload 1ms timeout', { tab: { active: true }, upload: { selector: '#f', paths: ['/x/a.txt'], expectText: 'Done', timeoutMs: 1 } }],
  ['navigate all expects miss', { tab: { active: true }, probe: { text: false, selector: false }, p: { action: 'navigate', url: 'https://example.com/b', expectText: 'T', expectSelector: '.s', expectUrl: '/zzz', timeoutMs: 1000 } }],
  ['back nothing to go to', { tab: { active: true }, p: { action: 'back' } }],
  ['reload wait none', { tab: { active: true }, p: { action: 'reload', waitUntil: 'none' } }],
  ['paint ms 0', { tab: { active: false }, p: { action: 'paint', ms: 0 } }],
  ['default wait hidden', { tab: { active: false }, p: { action: 'click', selector: '#b' } }],
];

// The FakeChrome world for one differential scenario in one debugger variant
function bWorld(cfg, variant) {
  const page = {}, p = cfg.page || {};
  if ('center' in p) page.selectorCenter = p.center;
  if (p.focus) page.focusForTyping = p.focus;
  if (p.dom !== undefined) page.domAction = p.dom;
  if (p.keyFocus !== undefined) page['domAction:focus'] = p.keyFocus;
  for (const k of ['activeEditable', 'inEditor', 'inputCount']) if (k in p) page[k] = p[k];
  if ('mark' in cfg) page.markByText = cfg.mark;
  if (cfg.changes) page.pageState = { $seq: [{ $merge: {} }, { $merge: { notes: ['alert "Saved"'], elements: 11 } }] };
  if (cfg.probe) page.waitProbe = cfg.probe;
  if (cfg.evalThrows) page[cfg.evalThrows] = { $throw: 'TypeError: boom\n    at x' };
  if (cfg.historyOk) page.historyGo = true;
  const onInput = {};
  for (const [k, effect] of [['dialogOnInput', 'dialog'], ['navOnInput', 'navigate'], ['closeOnInput', 'close'], ['hangInput', 'hang']]) {
    if (cfg[k]) onInput[String(cfg[k])] = effect;
  }
  return {
    debugger: variant, windows: [{ id: 1, focused: true }], tabs: [{ id: 5, windowId: 1, url: URL0, title: 'Home', active: cfg.tab.active }],
    page, ...(Object.keys(onInput).length ? { onInput } : {}), ...(cfg.loadMs ? { loadMs: cfg.loadMs } : {}),
  };
}

function fromDiff(set, source) {
  return set.flatMap(([name, cfg]) => VARIANTS.map(variant => {
    const upload = !!cfg.upload;
    return {
      name: `${name} [${variant}]`, source, group: upload ? 'uploadFiles' : 'action',
      action: upload ? 'uploadFiles' : 'action',
      payload: upload ? { tabId: 5, ...cfg.upload } : { tabId: cfg.tabId ?? 5, ...cfg.p },
      ctx: { source: 'native' }, world: bWorld(cfg, variant),
      ...(cfg.then ? { then: [{ action: 'action', payload: { tabId: 5, ...cfg.then }, ctx: { source: 'native' } }] } : {}),
      timing: 'exact',
    };
  }));
}

// ---------- every other action, and the dispatch guards ----------
const T = (id, over = {}) => ({ id, windowId: 1, url: `https://site${id}.example.com/page`, title: `Tab ${id}`, active: false, ...over });
const world = (over = {}) => ({ windows: [{ id: 1, focused: true }], tabs: [T(5)], ...over });
const native = { source: 'native' }, popup = { source: 'popup', sender: { id: 'fakeextensionid' } };
const BOOT = '00000001-0000-4000-8000-000000000001';
const HOUR = 3600000, START = Date.UTC(2026, 0, 1);
const handles = all => ({ local: { tabHandles: all }, session: { bootId: BOOT } });
const handle = (name, over = {}) => ({ name, tabId: 5, boot: BOOT, lastUrl: 'https://site5.example.com/page', url: 'https://site5.example.com/page',
  match: 'site5.example.com/page', group: null, color: 'blue', updated: START - HOUR, ...over });
const tracked = { local: { tabTracking: { 5: { createdAt: START - 10 * HOUR, lastVisitedAt: START - 5 * HOUR, totalFocusMs: 60000, focusStartedAt: null,
  activationCount: 3, activationTimestamps: [START - 9 * HOUR, START - 7 * HOUR, START - 5 * HOUR], sessionCount: 2, openerTabId: null,
  openerDomain: '', domain: 'site5.example.com', redirectCount: 0, redirectedFrom: '' } }, trackingBoot: BOOT }, session: { bootId: BOOT } };
const decisions = { local: { decisionLog: [{ features: { ageMinutes: 30 }, outcome: 'closed', source: 'manual', domain: 'a.com', timestamp: START - HOUR }],
  domainStats: { 'a.com': { totalClosed: 1, totalKept: 0, totalOpened: 2, avgLifespanMinutes: 30, avgActivations: 1, avgFocusMs: 0, decisionCount: 1 } } } };
const capture = [['Runtime.consoleAPICalled', { type: 'error', timestamp: START, args: [{ type: 'string', value: 'boom' }],
  stackTrace: { callFrames: [{ url: 'https://site5.example.com/app.js', lineNumber: 9 }, { url: 'https://site5.example.com/b.js', lineNumber: 1 }] } }],
['Network.requestWillBeSent', { requestId: 'r1', request: { method: 'GET', url: 'https://site5.example.com/api' }, type: 'Fetch', timestamp: 1, wallTime: START / 1000 }],
['Network.responseReceived', { requestId: 'r1', type: 'Fetch', response: { status: 500, statusText: 'Server Error', mimeType: 'application/json', url: 'https://site5.example.com/api' } }],
['Network.loadingFinished', { requestId: 'r1', timestamp: 1.25, encodedDataLength: 42 }]];

const ws0 = (group, name, action, payload, w = world(), extra = {}) => ({ name, source: 'ws0', group, action, payload, ctx: native, world: w, ...extra });
const each = (group, action, rows) => rows.map(([name, payload, w, extra]) => ws0(group, name, action, payload, w, extra));

const EXTRA = [
  // dispatch's guards, in BASE's order
  ...each('dispatch', 'noSuchAction', [['unknown action', { tabId: 5 }]]),
  ...each('dispatch', 'readPage', [
    ['browser page refused', { tabId: 5 }, world({ tabs: [T(5, { url: 'chrome://settings/' })] })],
    ['web store refused', { tabId: 5 }, world({ tabs: [T(5, { url: 'https://chromewebstore.google.com/detail/x' })] })],
    ['about:blank allowed', { tabId: 5 }, world({ tabs: [T(5, { url: 'about:blank' })] })],
    ['pending url refused', { tabId: 5 }, world({ tabs: [T(5, { url: '', pendingUrl: 'edge://newtab/' })] })],
    ['discarded tab loaded first', { tabId: 5 }, world({ tabs: [T(5, { discarded: true })] })],
    ['unloaded tab loaded first', { tabId: 5 }, world({ tabs: [T(5, { status: 'unloaded' })] })],
    ['unloaded tab still loading', { tabId: 5 }, world({ tabs: [T(5, { status: 'unloaded' })], loadMs: 60000 })],
    ['gone tab', { tabId: 99 }],
    ['tabId not a number', { tabId: '5' }],
  ]),
  ...each('dispatch', 'action', [
    ['tab-level navigate on a browser page', { tabId: 5, action: 'navigate', url: 'https://example.com/x' }, world({ tabs: [T(5, { url: 'chrome://settings/' })] })],
    ['tab-level on a discarded tab: no load', { tabId: 5, action: 'back' }, world({ tabs: [T(5, { discarded: true })] })],
  ]),
  ...each('dispatch', 'waitFor', [
    ['url_contains alone on a discarded tab: no load', { tabId: 5, urlContains: 'site5', timeoutMs: 100 }, world({ tabs: [T(5, { discarded: true })] })],
    ['selector on a discarded tab: loaded', { tabId: 5, selector: '#a', timeoutMs: 100 }, world({ tabs: [T(5, { discarded: true })] })],
  ]),
  ...each('dispatch', 'debugCapture', [['status on a discarded tab: no load', { tabId: 5, mode: 'status' }, world({ tabs: [T(5, { discarded: true })] })]]),
  ...each('dispatch', 'getTabs', [['from the popup', {}, world(), { ctx: popup }]]),
  // ping, listing, memory, close
  ...each('ping', 'ping', [['pong', {}], ['pong with junk', { x: 1 }], ['from the popup', {}, world(), { ctx: popup }]]),
  ...each('getTabs', 'getTabs', [
    ['two tabs, one grouped, one handle', {}, world({ tabs: [T(5), T(6, { groupId: 7 })], groups: [{ id: 7, title: 'agent', color: 'red', windowId: 1 }],
      storage: handles({ docs: handle('docs') }) })],
    ['no tabs', {}, world({ tabs: [] })],
    ['popup window left out', {}, world({ windows: [{ id: 1, focused: true }, { id: 2, type: 'popup' }], tabs: [T(5), T(6, { windowId: 2 })] })],
    ['pending url', {}, world({ tabs: [T(5, { url: '', pendingUrl: 'https://p.example.com/', status: 'loading' })] })],
  ]),
  ...each('getTabsWithMemory', 'getTabsWithMemory', [
    ['measured, browser page and discarded skipped', {}, world({ tabs: [T(5), T(6, { url: 'chrome://settings/' }), T(7, { discarded: true }),
      T(8, { url: 'https://vscode.dev/x' })] })],
    ['no debugger', {}, world({ debugger: 'none', tabs: [T(5), T(8, { url: 'https://vscode.dev/x' })] })],
    ['foreign frame', {}, world({ debugger: 'foreign', tabs: [T(5)] })],
    ['high memory', {}, world({ cdp: { 'Performance.getMetrics': { metrics: [{ name: 'JSHeapUsedSize', value: 209715200 }] } } })],
  ]),
  ...each('closeTabs', 'closeTabs', [
    ['close two', { tabIds: [5, 6] }, world({ tabs: [T(5), T(6), T(7)] })],
    ['one already gone', { tabIds: [5, 99] }],
    ['none open', { tabIds: [98, 99] }],
    ['retried while dragging', { tabIds: [5] }, world({ errors: { 'tabs.remove': { $seq: ['Tabs cannot be edited right now (user may be dragging a tab).', null] } } })],
    ['other error', { tabIds: [5] }, world({ errors: { 'tabs.remove': 'Tab strip not editable' } })],
  ]),
  // screenshot
  ...each('screenshot', 'screenshot', [
    ['visible tab on screen', { tabId: 5 }, world({ tabs: [T(5, { active: true })] })],
    ['hidden tab offscreen', { tabId: 5 }],
    ['full page tile', { tabId: 5, fullPage: true }, world({ cdp: { 'Page.getLayoutMetrics': { cssContentSize: { width: 1280, height: 20000 },
      cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 } } } })],
    ['second tile', { tabId: 5, fullPage: true, tileY: 8000 }, world({ cdp: { 'Page.getLayoutMetrics': { cssContentSize: { width: 1280, height: 20000 },
      cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 } } } })],
    ['crop selector', { tabId: 5, selector: '#hero', format: 'png' }],
    ['crop not found', { tabId: 5, selector: '#nope' }, world({ page: { cropBox: { error: 'not found' } } })],
    ['bad format', { tabId: 5, format: 'gif' }],
    ['clip malformed', { tabId: 5, clip: { x: 0, y: 0, width: 0, height: 10 } }],
    ['clip too large', { tabId: 5, clip: { width: 20000, height: 20000 } }],
    ['bad ref', { tabId: 5, ref: 'abc' }],
    ['no debugger, hidden', { tabId: 5 }, world({ debugger: 'none' })],
    ['foreign frame, active tab', { tabId: 5 }, world({ debugger: 'foreign', tabs: [T(5, { active: true })] })],
  ]),
  // run_script
  ...each('runScript', 'runScript', [
    ['runs', { tabId: 5, code: '1 + 1' }],
    ['not allowlisted', { tabId: 5, code: '1' }, world({ storage: { local: { scriptAllowlist: ['github.com'] } } })],
    ['allowlisted subdomain', { tabId: 5, code: '1' }, world({ storage: { local: { scriptAllowlist: ['example.com'] } } })],
    ['corrupt allowlist', { tabId: 5, code: '1' }, world({ storage: { local: { scriptAllowlist: 'oops' } } })],
    ['page throws', { tabId: 5, code: 'x.y' }, world({ page: { scriptEval: { $throw: 'ReferenceError: x is not defined' } } })],
    ['frozen tab woken', { tabId: 5, code: '1' }, world({ page: { taskProbe: { $seq: [false, false, true] } } })],
    ['no code', { tabId: 5, code: '' }],
    ['no debugger: page eval', { tabId: 5, code: '1' }, world({ debugger: 'none' })],
    ['foreign frame: page eval error', { tabId: 5, code: '1' }, world({ debugger: 'foreign', page: { pageEval: { ok: false, err: 'EvalError: CSP' } } })],
    ['long result cut', { tabId: 5, code: 'big' }, world({ page: { scriptEval: 'x'.repeat(20010) } })],
  ]),
  ...each('getScriptInfo', 'getScriptInfo', [
    ['default', {}],
    ['with a log', {}, world({ storage: { local: { scriptAllowlist: ['a.com'], scriptLog: [{ ts: START, tabId: 5, url: URL0, code: '1', ok: true }] } } })],
    ['from the popup', {}, world(), { ctx: popup }],
  ]),
  // tabs: open, group
  ...each('openTabs', 'openTabs', [
    ['wait none', { urls: ['https://a.example.com/', 'https://b.example.com/'], waitUntil: 'none' }],
    ['wait load', { urls: ['https://a.example.com/'], timeoutMs: 5000 }],
    ['active refused', { urls: ['https://a.example.com/'], active: true, waitUntil: 'none' }],
    ['active allowed', { urls: ['https://a.example.com/'], active: true, allowFocus: true, waitUntil: 'none' }],
    ['one refused', { urls: ['bogus://x', 'https://a.example.com/'], waitUntil: 'none' }, world({ errors: { 'tabs.create': { $seq: ['Invalid url', null] } } })],
    ['none opened', { urls: ['bogus://x'], waitUntil: 'none' }, world({ errors: { 'tabs.create': 'Invalid url' } })],
    ['no urls', { urls: [] }],
  ]),
  ...each('createGroup', 'createGroup', [
    ['new group', { name: 'Research', color: 'red', tabIds: [5] }],
    ['no tab ids', { name: 'Research', tabIds: [] }],
    ['gone tab', { name: 'Research', tabIds: [99] }],
  ]),
  ...each('addToGroup', 'addToGroup', [
    ['joins', { groupId: 7, tabIds: [5] }, world({ groups: [{ id: 7, title: 'G', color: 'blue', windowId: 1 }] })],
    ['unknown group', { groupId: 70, tabIds: [5] }],
    ['gone tab', { groupId: 7, tabIds: [99] }, world({ groups: [{ id: 7, title: 'G', color: 'blue', windowId: 1 }] })],
  ]),
  // tracking and learning
  ...each('getTabActivity', 'getTabActivity', [['fresh', {}], ['stored history', {}, world({ storage: tracked })], ['no tabs', {}, world({ tabs: [] })]]),
  ...each('getStaleTabs', 'getStaleTabs', [
    ['default 2h', {}, world({ storage: tracked })], ['threshold 6h', { thresholdHours: 6 }, world({ storage: tracked })], ['none stale', { thresholdHours: 1 }],
  ]),
  ...each('getDecisionLog', 'getDecisionLog', [['empty', {}], ['stored', {}, world({ storage: decisions })], ['corrupt', {}, world({ storage: { local: { decisionLog: 'x' } } })]]),
  ...each('getDomainStats', 'getDomainStats', [['empty', {}], ['stored', {}, world({ storage: decisions })], ['corrupt', {}, world({ storage: { local: { domainStats: 5 } } })]]),
  ...each('getTabTracking', 'getTabTracking', [['fresh', {}], ['stored', {}, world({ storage: tracked })], ['no tabs', {}, world({ tabs: [] })]]),
  ...each('recordCleanupResult', 'recordCleanupResult', [
    ['kept and closed', { kept: [{ tabId: 5, domain: 'site5.example.com' }], closed: [{ tabId: 9, domain: 'x.com' }] }, world({ storage: tracked })],
    ['nothing', {}],
    ['unknown tab kept', { kept: [{ tabId: 99 }] }],
  ]),
  ...each('reloadExtension', 'reloadExtension', [['reloads', {}], ['from the popup', {}, world(), { ctx: popup }], ['junk payload', { x: 1 }]]),
  // reading
  ...each('readPage', 'readPage', [
    ['interactive', { tabId: 5 }], ['all, subtree', { tabId: 5, filter: 'all', ref: 'ref_3', maxChars: 500 }],
    ['not scriptable', { tabId: 5 }, world({ page: { snapshotPage: null } })],
    ['script refused', { tabId: 5 }, world({ page: { snapshotPage: { $throw: 'Cannot access contents of the page' } } })],
  ]),
  ...each('findInPage', 'findInPage', [['finds', { tabId: 5, query: 'go' }], ['no query', { tabId: 5 }], ['not scriptable', { tabId: 5, query: 'go' }, world({ page: { snapshotPage: null } })]]),
  ...each('getPageText', 'getPageText', [
    ['main', { tabId: 5 }], ['paged', { tabId: 5, selector: '#r', offset: 100, maxChars: 50, timeoutMs: 999999 }],
    ['bad ref', { tabId: 5, ref: 'x' }], ['selector not found', { tabId: 5, selector: '#nope' }, world({ page: { pageText: { notFound: true, pageChars: 1234 } } })],
    ['ref not found', { tabId: 5, ref: 'ref_9' }, world({ page: { pageText: { notFound: true, pageChars: 1234 } } })],
    ['times out', { tabId: 5, timeoutMs: 1000 }, world({ page: { pageText: { $hang: true } } })],
  ]),
  ...each('waitFor', 'waitFor', [
    ['selector met', { tabId: 5, selector: '#a' }],
    ['text times out', { tabId: 5, text: 'Done', timeoutMs: 1000 }, world({ page: { waitProbe: { text: false } } })],
    ['gone met', { tabId: 5, selector: '#spinner', gone: true }, world({ page: { waitProbe: { selector: false } } })],
    ['url contains', { tabId: 5, urlContains: 'site5' }],
    ['url never', { tabId: 5, urlContains: 'zzz', timeoutMs: 500 }],
    ['nothing to wait for', { tabId: 5 }],
    ['probe error', { tabId: 5, selector: 'a[', timeoutMs: 500 }, world({ page: { waitProbe: { error: 'bad selector: a[' } } })],
    ['page never scriptable', { tabId: 5, text: 'x', timeoutMs: 500 }, world({ page: { waitProbe: { $throw: 'Frame was removed' } } })],
    ['hidden tab painted', { tabId: 5, text: 'x', paint: true }, world({ page: { waitProbe: { $seq: [{ text: false }, { text: true }] } } })],
    ['gone tab', { tabId: 99, text: 'x' }],
  ]),
  ...each('uploadFiles', 'uploadFiles', [
    ['debugger path', { tabId: 5, selector: '#f', paths: ['/x/a.txt'], report: false }],
    ['foreign frame: in-page files', { tabId: 5, selector: '#f', paths: ['/x/a.txt'], files: [{ name: 'a.txt', type: 'text/plain', b64: 'aGk=' }] },
      world({ debugger: 'foreign' })],
    ['foreign frame: too big for the fallback', { tabId: 5, selector: '#f', paths: ['/x/a.txt'] }, world({ debugger: 'foreign' })],
    ['no target', { tabId: 5, paths: ['/x/a.txt'] }],
    ['not a file input', { tabId: 5, selector: '#d', paths: ['/x/a.txt'] }, world({ page: { uploadTarget: 'the element is a <div>, not <input type=file>' } })],
  ]),
  // console/network capture
  ...each('debugCapture', 'debugCapture', [
    ['status off', { tabId: 5 }],
    ['start', { tabId: 5, mode: 'start' }],
    ['start then status then stop', { tabId: 5, mode: 'start' }, world(), { then: [{ action: 'debugCapture', payload: { tabId: 5, mode: 'status' }, ctx: native },
      { action: 'debugCapture', payload: { tabId: 5, mode: 'stop' }, ctx: native }] }],
    ['one-shot', { tabId: 5, mode: 'start', durationMs: 1500 }],
    ['start with reload', { tabId: 5, mode: 'start', reload: true }],
    ['stop when off', { tabId: 5, mode: 'stop' }],
    ['foreign frame', { tabId: 5, mode: 'start' }, world({ debugger: 'foreign' })],
    ['no debugger', { tabId: 5, mode: 'start' }, world({ debugger: 'none' })],
  ]),
  ...each('readConsole', 'readConsole', [
    ['first read starts capture', { tabId: 5 }],
    ['reads events', { tabId: 5 }, world({ emitOn: { 'Network.enable': capture } }), { then: [{ action: 'readConsole', payload: { tabId: 5, onlyErrors: true }, ctx: native }] }],
    ['limit 0 and clear', { tabId: 5 }, world({ emitOn: { 'Network.enable': capture } }), { then: [{ action: 'readConsole', payload: { tabId: 5, limit: 0, clear: true }, ctx: native },
      { action: 'readConsole', payload: { tabId: 5 }, ctx: native }] }],
    ['no debugger', { tabId: 5 }, world({ debugger: 'none' })],
  ]),
  ...each('readNetwork', 'readNetwork', [
    ['first read starts capture', { tabId: 5 }],
    ['lists then body', { tabId: 5 }, world({ emitOn: { 'Network.enable': capture } }), { then: [{ action: 'readNetwork', payload: { tabId: 5, onlyFailed: true }, ctx: native },
      { action: 'readNetwork', payload: { tabId: 5, requestId: 'r1' }, ctx: native }] }],
    ['body when stopped', { tabId: 5, mode: 'start' }, world(), { action: 'debugCapture', then: [{ action: 'debugCapture', payload: { tabId: 5, mode: 'stop' }, ctx: native },
      { action: 'readNetwork', payload: { tabId: 5, requestId: 'r1' }, ctx: native }] }],
    ['foreign frame', { tabId: 5 }, world({ debugger: 'foreign' })],
  ]),
  // viewport
  ...each('setViewport', 'setViewport', [
    ['report', { tabId: 5 }], ['set', { tabId: 5, width: 390, height: 844, dpr: 3, mobile: true }],
    ['set then reset', { tabId: 5, width: 390, height: 844 }, world(), { then: [{ action: 'setViewport', payload: { tabId: 5, reset: true }, ctx: native }] }],
    ['reset when none', { tabId: 5, reset: true }], ['too big', { tabId: 5, width: 40000, height: 800 }], ['bad dpr', { tabId: 5, width: 400, height: 800, dpr: 9 }],
    ['no debugger', { tabId: 5, width: 400, height: 800 }, world({ debugger: 'none' })],
  ]),
  // handles
  ...each('tabHandle', 'tabHandle', [
    ['list', { op: 'list' }, world({ storage: handles({ docs: handle('docs'), old: handle('old', { tabId: 77, boot: 'other', lastUrl: 'https://gone.example.com/' }) }) })],
    ['get bound', { op: 'get', name: 'docs' }, world({ storage: handles({ docs: handle('docs') }) })],
    ['get opens', { op: 'get', name: 'mail', url: 'https://mail.example.com/inbox', waitUntil: 'none' }],
    ['get opens and waits', { op: 'get', name: 'mail', url: 'https://mail.example.com/inbox', group: 'agent' }],
    ['found after restart', { op: 'get', name: 'docs' }, world({ storage: handles({ docs: handle('docs', { tabId: 77, boot: 'old-boot' }) }) })],
    ['name a tab', { op: 'get', name: 'mine', tabId: 5 }],
    ['forget', { op: 'forget', name: 'docs' }, world({ storage: handles({ docs: handle('docs') }) })],
    ['bad name', { op: 'get', name: '9x' }],
    ['no handle, no url', { op: 'get', name: 'nope' }],
    ['open false', { op: 'get', name: 'mail', url: 'https://mail.example.com/', open: false }],
    ['bad url', { op: 'get', name: 'mail', url: 'not a url' }],
  ]),
  ...each('resolveTab', 'resolveTab', [
    ['bound', { name: 'docs' }, world({ storage: handles({ docs: handle('docs') }) })],
    ['unknown', { name: 'nope' }, world({ storage: { local: { profileName: 'work', tabHandles: { docs: handle('docs') } }, session: { bootId: BOOT } } })],
    ['no open tab', { name: 'docs' }, world({ tabs: [], storage: handles({ docs: handle('docs') }) })],
    ['bad name', { name: 'A B' }],
  ]),
  // download
  ...each('download', 'download', [
    ['url, page mode', { tabId: 5, url: '/file.txt' }],
    ['selector', { tabId: 5, selector: 'a.dl' }],
    ['text', { tabId: 5, text: 'Download' }],
    ['no target', { tabId: 5 }],
    ['two targets', { tabId: 5, url: '/a', selector: 'a' }],
    ['http error', { tabId: 5, url: '/missing' }, world({ page: { pageDownload: { status: 404, url: 'https://site5.example.com/missing', bodyStart: 'Not Found' } } })],
    ['page fails, extension fetches', { tabId: 5, url: 'https://files.example.com/a.txt' }, world({ page: { pageDownload: { fetchError: 'TypeError: Failed to fetch' } },
      fetch: { 'https://files.example.com/a.txt': { status: 200, headers: { 'content-type': 'text/plain' }, b64: 'aGVsbG8=' } } })],
    ['both fail', { tabId: 5, url: 'https://files.example.com/a.txt' }, world({ page: { pageDownload: { fetchError: 'TypeError: Failed to fetch' } } })],
    ['not allowlisted', { tabId: 5, url: '/a.txt' }, world({ storage: { local: { scriptAllowlist: ['github.com'] } } })],
    ['element without a url', { tabId: 5, selector: '#d' }, world({ page: { linkTarget: { error: 'no url', tag: 'div' } } })],
  ]),
  // the popup's own action
  ...each('setProfileName', 'setProfileName', [
    ['named', { name: '  Work Profile!! ' }, world(), { ctx: popup }],
    ['cleared', { name: '' }, world(), { ctx: popup }],
    ['long', { name: 'abcdefghijklmnopqrstuvwxyz0123' }, world(), { ctx: popup }],
    ['storage write fails', { name: 'work' }, world({ errors: { 'storage.local.set': 'QUOTA_BYTES quota exceeded' } }), { ctx: popup }],
    // BASE ran it from native too; the rewrite refuses it there (architecture.md §2.1 PF): tests/golden/CHANGES.md lists this case
    ['from native (BASE accepted it)', { name: 'work' }],
  ]),
  // The popup's other actions (source both), and a chrome API rejection reaching dispatch's catch for every action
  // that has one (ping, getTabTracking and reloadExtension make no call that can fail there)
  ...each('closeTabs', 'closeTabs', [['from the popup', { tabIds: [5] }, world(), { ctx: popup }]]),
  ...each('getTabsWithMemory', 'getTabsWithMemory', [['from the popup', {}, world(), { ctx: popup }]]),
  ...each('getTabs', 'getTabs', [['window listing fails', {}, world({ errors: { 'windows.getAll': 'Browser is shutting down' } })]]),
  ...each('getScriptInfo', 'getScriptInfo', [['storage read fails', {}, world({ errors: { 'storage.local.get': 'storage unavailable' } })]]),
  ...each('getTabActivity', 'getTabActivity', [['window listing fails', {}, world({ errors: { 'windows.getAll': 'Browser is shutting down' } })]]),
  ...each('getStaleTabs', 'getStaleTabs', [['window listing fails', {}, world({ errors: { 'windows.getAll': 'Browser is shutting down' } })]]),
  ...each('getDecisionLog', 'getDecisionLog', [['storage read fails', {}, world({ errors: { 'storage.local.get': 'storage unavailable' } })]]),
  ...each('getDomainStats', 'getDomainStats', [['storage read fails', {}, world({ errors: { 'storage.local.get': 'storage unavailable' } })]]),
  ...each('recordCleanupResult', 'recordCleanupResult', [['kept not a list', { kept: { tabId: 5 } }]]),
];

function scenarios() {
  return [...fromDiff(B_SCENARIOS, 'B:tmp-rw/b/diff/diff.mjs'), ...fromDiff(XR_SCENARIOS, 'xreview-rewrite.md'), ...EXTRA];
}

function runAll(list, tmp) {
  return list.map((c, i) => {
    const got = runInChild(c, { modulePath: BASE_MAIN, tmpFile: join(tmp, 'case.json') });
    if ((i + 1) % 50 === 0) console.error(`  ${i + 1}/${list.length}`);
    return got;
  });
}

function record(only) {
  const tmp = mkdtempSync(join(tmpdir(), 'golden-ext-'));
  const list = scenarios().filter(c => !only || c.name.includes(only));
  const results = runAll(list, tmp);
  const byGroup = new Map();
  const crashed = [];
  list.forEach((c, i) => {
    const got = results[i];
    if (got.crashed) { crashed.push(`${c.group}: ${c.name}: ${got.crashed}`); return; }
    const { group, ...rest } = c;
    const expect = { result: got.result, ...(got.then.length ? { then: got.then } : {}), calls: got.calls, elapsedMs: got.elapsedMs };
    if (!byGroup.has(group)) byGroup.set(group, []);
    byGroup.get(group).push({ ...rest, expect });
  });
  // A full recording replaces every file; --only re-records just its cases, merged into the files by name (the others stay)
  if (!only) rmSync(GOLDEN_DIR, { recursive: true, force: true });
  mkdirSync(GOLDEN_DIR, { recursive: true });
  for (const [group, fresh] of byGroup) {
    const path = join(GOLDEN_DIR, `${group}.json`);
    const kept = only && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).cases : [];
    const byName = new Map(fresh.map(c => [c.name, c]));
    const cases = [...kept.map(c => byName.get(c.name) ?? c), ...fresh.filter(c => !kept.some(k => k.name === c.name))];
    writeFileSync(path, `${JSON.stringify({ action: group, cases }, null, 1)}\n`);
  }
  rmSync(tmp, { recursive: true, force: true });
  console.log(`wrote ${list.length - crashed.length} cases in ${byGroup.size} files (${crashed.length} crashed)`);
  for (const line of crashed) console.log(`  CRASHED ${line}`);
  return crashed.length ? 1 : 0;
}

function verify(only) {
  const tmp = mkdtempSync(join(tmpdir(), 'golden-ext-'));
  const list = loadGoldens().filter(c => !only || c.name.includes(only));
  const results = runAll(list, tmp);
  let bad = 0;
  list.forEach((c, i) => {
    const diffs = compare(c, results[i]);
    if (!diffs.length) return;
    bad += 1;
    console.log(`DIFF ${c.action}: ${c.name}\n  ${diffs.join('\n  ')}`);
  });
  rmSync(tmp, { recursive: true, force: true });
  console.log(`${list.length - bad} of ${list.length} extension goldens replay identically on BASE`);
  return bad ? 1 : 0;
}

if (!existsSync(BASE_MAIN)) {
  console.error(`record-base: ${BASE_MAIN} is gone (since 4.0.0): run this on a BASE tree, see the header`);
  process.exit(2);
}
const argv = process.argv.slice(2);
const only = argv.includes('--only') ? argv[argv.indexOf('--only') + 1] : null;
process.exitCode = argv.includes('--verify') ? verify(only) : record(only);
