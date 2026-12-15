// Test helper (not a test) for the component tests of the extension's top layers (architecture.md §1.4 L3–L5): src/features/**,
// src/registry.js, src/dispatch.js and src/worker.js, driven as the extension drives them. startWorker(world) installs
// the virtual clock and FakeChrome (platform-kit), imports src/worker.js (it wires the native port, the popup's
// runtime.onMessage and the alarms at import) and src/dispatch.js, lets the worker start, clears the call log; then a
// check calls dispatch(action, payload, ctx) with ctx {source: 'native'} (an agent through the host) or {source:
// 'popup'} (a human in the popup). Checks are titled with the invariant they prove ("[DI1] ...", architecture.md §4.5).
// BM_DISPATCH_ENTRY=<path> runs the same checks against another module that exports dispatch and starts its worker at
// import: BASE's extension/src/main.js (the oracle, where BASE has the behaviour), or a stub answering nothing, against
// which every check must fail (architecture.md §4.5 step 5).
import assert from 'node:assert';
import process from 'node:process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { start, flush } from './platform-kit.mjs';
import { RULES, ACTIONS, SUB_ACTIONS } from '../../src/gen/contract.js';

export { check, finish, flush, sleep, calls, outcome, within, sameJson, someTabs, CLOCK_START } from './platform-kit.mjs';

export const NATIVE = Object.freeze({ source: 'native' });
// What runtime.onMessage hands dispatch for the popup (the sender is the extension itself)
export const POPUP = Object.freeze({ source: 'popup', sender: { id: 'fakeextensionid' } });
// Worker start (debugger reconcile, tracking load, identify) gets this many turns, as the goldens give it
const STARTUP_TURNS = 40;
const ENTRY = process.env.BM_DISPATCH_ENTRY;

// The module under test: dispatch.js after worker.js (or BM_DISPATCH_ENTRY's module)
async function importEntry() {
  if (ENTRY) return import(pathToFileURL(resolve(ENTRY)).href);
  await import('../../src/worker.js');
  return import('../../src/dispatch.js');
}

// FakeChrome + the worker, started: { fake, clock, world, dispatch, call, startup }. call(action, payload, ctx) answers
// what the host would get: the wire value, as JSON (key order kept); startup = the call log of the worker's start
export async function startWorker(world = {}) {
  const env = start(world);
  const mod = await importEntry();
  assert.strictEqual(typeof mod.dispatch, 'function', 'dispatch.js exports dispatch(action, payload, ctx)');
  await flush(STARTUP_TURNS);
  const startup = env.fake.log.slice();
  env.fake.clearLog();
  const call = async (action, payload = {}, ctx = NATIVE) => json(await mod.dispatch(action, payload, ctx));
  return { ...env, dispatch: mod.dispatch, call, startup };
}

// A wire value as the host receives it (undefined stays undefined: no JSON at all)
export const json = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
// The same JSON text, key order included
export const text = v => JSON.stringify(v);

const FAILURE_FIELDS = new Set(RULES.failureFields);
// A wire failure (architecture.md §3.1): an object with a string error, every other key a contract failure field
export function isWireFailure(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v) && typeof v.error === 'string'
    && Object.keys(v).every(k => k === 'error' || FAILURE_FIELDS.has(k));
}
export function assertFailure(v, message) {
  assert.ok(isWireFailure(v), `${message ?? 'a failure'}: ${text(v)}`);
}

// Calls that moved the user's focus: a tab made active (updated or created so), a window focused (architecture.md §3.6)
export function focusChanges(fake, since = 0) {
  return fake.log.slice(since).filter(e => (e.api === 'tabs.update' && e.args?.[1]?.active)
    || (e.api === 'windows.update' && e.args?.[1]?.focused) || (e.api === 'tabs.create' && e.args?.[0]?.active)
    || e.api === 'tabs.highlight');
}

// Whether a call works inside the tab's page, read from the contract's inPage forms by this test (not core/traits.js,
// so the check doesn't share the code it checks): true | false | {anyKey} (truthy) | {equals} | {subAction: notTabLevel}
export function inPageByContract(action, p) {
  const t = ACTIONS[action]?.inPage;
  if (t === undefined || typeof p?.tabId !== 'number') return false;
  if (typeof t === 'boolean') return t;
  if (t.anyKey) return t.anyKey.some(k => !!p[k]);
  if (t.equals) return Object.entries(t.equals).every(([k, v]) => p[k] === v);
  if (t.subAction === 'notTabLevel') return SUB_ACTIONS[p.action]?.tabLevel !== true;
  throw new Error(`inPage form this test doesn't know: ${text(t)}`);
}

// Per action, the payloads a sweep sends besides tabId (docs/rewrite-notes.md, Design history, bug class 7: sweeps
// iterate the contract, never a hand list, so an action missing here still gets {tabId}): one per inPage branch where
// inPage depends on the payload, small waits
const SUB_SAMPLES = {
  click: { selector: '#b' }, type: { selector: '#a', text: 'x' }, key: { key: 'Enter' }, scroll: {}, activate: {},
  navigate: { url: 'https://example.com/next' }, back: {}, forward: {}, reload: {}, paint: { ms: 100 }, visible: { ms: 100 },
  dialog: { accept: true },
};
const SAMPLES = {
  action: Object.keys(SUB_ACTIONS).map(a => ({ action: a, wait: 0, timeoutMs: 1000, ...SUB_SAMPLES[a] })),
  closeTabs: [{ tabIds: [] }], runScript: [{ code: '1' }], openTabs: [{ urls: ['https://a.example.com/'], waitUntil: 'none' }],
  createGroup: [{ name: 'g', tabIds: [] }],
  addToGroup: [{ groupId: 7, tabIds: [] }], findInPage: [{ query: 'go' }],
  waitFor: [{ selector: '#a', timeoutMs: 100 }, { text: 'x', timeoutMs: 100 }, { ref: 'ref_1', timeoutMs: 100 },
    { urlContains: 'zz', timeoutMs: 100 }, { ref: 0, text: '', urlContains: 'zz', timeoutMs: 100 }],
  uploadFiles: [{ selector: '#f', paths: ['/x/a.txt'], files: [{ name: 'a.txt', b64: '' }] }],
  debugCapture: [{ mode: 'start' }, { mode: 'status' }, { mode: 'stop' }, {}],
  getPageText: [{ timeoutMs: 1000 }], tabHandle: [{ op: 'list' }], resolveTab: [{ name: 'nope' }],
  download: [{ url: '/f.txt', timeoutMs: 1000 }], setProfileName: [{ name: 'x' }],
};
for (const name of Object.keys(SAMPLES)) assert.ok(Object.hasOwn(ACTIONS, name), `sample for ${name}, not a contract action`);
// [action, payload] for every contract action (and every browser_action sub-action), each payload with tabId
export const samplePayloads = tabId => Object.keys(ACTIONS)
  .flatMap(action => (SAMPLES[action] ?? [{}]).map(p => [action, { tabId, ...p }]));

// The payloads that would take focus, from the contract's focus traits: an action's {whenKey} set, a sub-action's
// focus: true (architecture.md §3.6)
export const focusPayloads = tabId => [
  ...Object.entries(ACTIONS).filter(([, a]) => a.focus?.whenKey)
    .map(([action, a]) => [action, { tabId, ...(SAMPLES[action]?.[0] ?? {}), [a.focus.whenKey]: true }]),
  ...Object.entries(SUB_ACTIONS).filter(([, s]) => s.focus === true).map(([sub]) => ['action', { tabId, action: sub }]),
];

// BASE's browser-page refusal (dispatch), for a tab whose URL is url
export const browserPageError = url => `${url.slice(0, 80)} is a browser page: browsers let no extension read, screenshot `
  + 'or click their own pages (settings, new tab, web store). Ask the user to do it there, set it by browser policy, or '
  + 'navigate the tab elsewhere.';
// BASE's answer for a tab id that no longer exists
export const goneError = id => `tab ${id} no longer exists (closed, or the browser restarted and renumbered its tabs). `
  + 'Find it: browser_get_tabs_ext url_contains=<part of its URL>, or name it so it survives restarts: '
  + 'browser_tab name=<name> url=<URL>';
// BASE's focus refusal; what = the caller's label ("activate", "open_tabs active=true")
export const focusError = what => `${what} would take focus of the user's browser window; pass allow_focus=true to do `
  + 'it anyway';
