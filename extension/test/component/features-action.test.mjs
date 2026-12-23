// Run: node extension/test/component/features-action.test.mjs
// features/action/ (architecture.md §2.1 L3: browser_action as one pipeline) through dispatch on FakeChrome. AC1: every BASE
// validation row (quality/rewrite-spec.md §2.3, rows 1-11, first match wins) answers BASE's text before any debugger,
// scripting or mutating chrome call, whatever the debugger variant. AC2: the channel table (CDP on a painting tab; the
// DOM path for mouse input on a hidden tab; real CDP mouse on a hidden tab with real=true or in visible mode; CDP keys
// and text on a hidden tab; the DOM path where the debugger is missing or blocked) with BASE's `mode` strings verbatim.
// AC3 (component half; WS3's Chrome parity sweep checks the page effect): on the DOM path every field the contract says
// the channel honours (sub_actions.json honors.dom) reaches the page's domAction. AC5: sub-actions the DOM path can't do
// (honors.dom null: paint, visible, dialog) stay refused without a debugger; reload goes through chrome.tabs there (D12
// not taken). AC4 is dispatch-focus.test.mjs's. Debugger variants are worlds of their own, so those cases each run in a
// child process (test/harness/golden.mjs runInChild, the module the golden replay uses).
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { MAX_COORD, MAX_WAIT_MS, SUB_ACTIONS, VISIBLE_MS } from '../../src/gen/contract.js';
import { runInChild } from '../harness/golden.mjs';
import { startWorker, check, finish, text } from './dispatch-kit.mjs';

const ENTRY = fileURLToPath(new URL('./dispatch-golden-entry.mjs', import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), 'bm-ws2-action-'));
const HOME = { id: 5, windowId: 1, url: 'https://example.com/', title: 'Home' };
// A world per debugger variant; the tab paints (active in the focused window) or not
const worldOf = (debuggerVariant, tab = {}, windows = [{ id: 1, focused: true }]) =>
  ({ debugger: debuggerVariant, windows, tabs: [{ ...HOME, active: false, ...tab }], page: {} });

let runs = 0;
// browser_action calls in order in one fresh worker (a child process): { results, calls } (calls: the mutating ones)
function steps(world, payloads) {
  const [first, ...rest] = payloads.map(p => ({ action: 'action', payload: { tabId: 5, wait: 0, ...p }, ctx: { source: 'native' } }));
  const got = runInChild({ name: 'features-action', world, ...first, then: rest },
    { modulePath: ENTRY, tmpFile: join(TMP, `case-${runs++}.json`) });
  if (got.crashed) throw new Error(`the worker crashed: ${got.crashed}`);
  return { results: [got.result, ...got.then], calls: got.calls };
}
const isPageOrDebugger = e => e.api.startsWith('debugger.') || e.api.startsWith('scripting.');

// [payload, BASE's error] in the table's order; the last rows check that the first problem found is the one named
const KEY_HELP = 'key needs key (e.g. Enter, Tab, Escape, ArrowDown, Shift+Tab, Meta+a)';
const ROWS = [
  [{ tabId: '5', action: 'click', x: 1, y: 2 }, 'tabId (number) required'],
  [{ tabId: undefined, action: 'click', x: 1, y: 2 }, 'tabId (number) required'],
  [{ action: 'hover' }, 'unknown action: hover'],
  [{ action: undefined }, 'unknown action: undefined'],
  [{ action: 'toString' }, 'unknown action: toString'],
  [{ action: 'click', x: -1, y: 2 }, `x must be a number of CSS px in 0..${MAX_COORD}`],
  [{ action: 'click', x: '5', y: 2 }, `x must be a number of CSS px in 0..${MAX_COORD}`],
  [{ action: 'click', x: NaN, y: 2 }, `x must be a number of CSS px in 0..${MAX_COORD}`],
  [{ action: 'click', x: 1, y: MAX_COORD + 1 }, `y must be a number of CSS px in 0..${MAX_COORD}`],
  [{ action: 'scroll', deltaX: Infinity }, `deltaX must be a number of px within ±${MAX_COORD}`],
  [{ action: 'scroll', deltaY: -MAX_COORD - 1 }, `deltaY must be a number of px within ±${MAX_COORD}`],
  [{ action: 'click', x: 1, y: 2, wait: MAX_WAIT_MS + 1 }, `wait must be 0..${MAX_WAIT_MS} ms`],
  [{ action: 'click', x: 1, y: 2, wait: -1 }, `wait must be 0..${MAX_WAIT_MS} ms`],
  [{ action: 'key' }, KEY_HELP],
  [{ action: 'key', key: '' }, KEY_HELP],
  [{ action: 'key', key: 'Escp' }, /^unknown key "Escp": /],
  [{ action: 'key', key: 'Ctl+a', selector: '#q' }, /^unknown modifier "Ctl" in key "Ctl\+a"/],
  [{ action: 'click', ref: 'abc' }, 'bad ref: abc'],
  [{ action: 'navigate', url: 'ftp://x' }, 'navigate needs an http(s) url'],
  [{ action: 'navigate' }, 'navigate needs an http(s) url'],
  [{ action: 'click' }, 'click needs a target: selector, ref, text or x/y'],
  [{ action: 'click', text: '  ' }, 'click needs a target: selector, ref, text or x/y'],
  [{ action: 'click', x: 5 }, 'click needs x,y, selector or ref'],
  [{ action: 'type', selector: '#a' }, 'type needs text'],
  [{ action: 'type', selector: '#a', text: 5 }, 'type needs text'],
  [{ action: 'key', x: -1, key: 'Escp' }, `x must be a number of CSS px in 0..${MAX_COORD}`],
  [{ action: 'navigate', wait: -5, ref: 'abc', url: 'ftp://x' }, `wait must be 0..${MAX_WAIT_MS} ms`],
  [{ action: 'click', ref: 'abc', x: 5 }, 'bad ref: abc'],
  [{ action: 'activate', ref: 'abc' }, 'bad ref: abc'],
];
const matchesRow = (r, want) => r && typeof r === 'object' && Object.keys(r).length === 1
  && (want instanceof RegExp ? want.test(r.error) : r.error === want);

const { fake, call } = await startWorker(worldOf('present', { active: true }));
fake.addTab({ id: 6, windowId: 1, url: 'https://example.com/h', title: 'Hidden' });

await check('[AC1] every validation row answers BASE\'s text before any debugger, scripting or mutating call', async () => {
  for (const tabId of [5, 6]) {
    for (const [p, want] of ROWS) {
      const i = fake.log.length;
      const r = await call('action', { tabId, ...p });
      assert.ok(matchesRow(r, want), `tab ${tabId} ${text(p)}: ${text(r)}, want ${String(want)}`);
      const touched = fake.log.slice(i).filter(e => isPageOrDebugger(e) || e.mutating);
      assert.deepStrictEqual(touched, [], `tab ${tabId} ${text(p)} reached chrome before its validation answer`);
    }
  }
});

await check('[AC1] the edges of the ranges pass validation (x/y at 0 and MAX_COORD, wait 0)', async () => {
  for (const p of [{ x: 0, y: 0 }, { x: MAX_COORD, y: MAX_COORD }]) {
    const r = await call('action', { tabId: 5, action: 'click', wait: 0, ...p });
    assert.strictEqual(r.ok, true, `${text(p)}: ${text(r)}`);
  }
  const r = await call('action', { tabId: 5, action: 'scroll', deltaX: -MAX_COORD, deltaY: MAX_COORD, wait: 0 });
  assert.strictEqual(r.ok, true, text(r));
});

// The rows a child can be sent: JSON has no NaN or Infinity
const JSON_ROWS = ROWS.filter(([p]) => Object.values(p).every(v => typeof v !== 'number' || Number.isFinite(v)));

await check('[AC1] ... without a debugger, and with a blocked one, too: the same texts, no chrome call at all', async () => {
  for (const variant of ['none', 'foreign']) {
    const { results, calls } = steps(worldOf(variant), JSON_ROWS.map(([p]) => p));
    results.forEach((r, i) => assert.ok(matchesRow(r, JSON_ROWS[i][1]), `${variant} ${text(JSON_ROWS[i][0])}: ${text(r)}`));
    assert.deepStrictEqual(calls, [], `${variant}: validation reached chrome`);
  }
});

// The channel table: [payload, mode BASE answers (undefined = none: real CDP input on a painting tab)]
const INPUTS = {
  click: { action: 'click', selector: '#b' }, real: { action: 'click', x: 30, y: 40, real: true },
  scroll: { action: 'scroll', deltaY: 100 }, type: { action: 'type', selector: '#a', text: 'hi' },
  key: { action: 'key', key: 'Enter' },
};
const DOM_NONE = 'dom-fallback (no debugger in this browser)';
const DOM_FOREIGN = "dom-fallback (debugger blocked by another extension's frame)";
const HIDDEN = { click: 'dom-fallback (tab hidden)', real: 'cdp mouse (tab hidden, real)', scroll: 'dom-fallback (tab hidden)',
  type: 'cdp (tab hidden)', key: 'cdp (tab hidden)' };
const allOf = mode => Object.fromEntries(Object.keys(INPUTS).map(k => [k, mode]));
const isInput = e => /^Input\./.test(e.method ?? '');
const isDom = e => e.fn === 'domAction';
const TABLE = [
  ['cdp: the tab paints (active, window focused)', worldOf('present', { active: true }), allOf(undefined)],
  ['cdp hidden: a background tab', worldOf('present'), HIDDEN],
  ['cdp hidden: the active tab of an unfocused window paints no frames', worldOf('present', { active: true },
    [{ id: 1, focused: false }]), HIDDEN],
  ['dom unavailable: no debugger', worldOf('none', { active: true }), allOf(DOM_NONE)],
  ['dom unavailable: no debugger, hidden tab', worldOf('none'), allOf(DOM_NONE)],
  ['dom unavailable: another extension\'s frame blocks the debugger', worldOf('foreign', { active: true }), allOf(DOM_FOREIGN)],
];

for (const [name, world, modes] of TABLE) {
  await check(`[AC2] ${name}`, async () => {
    const keys = Object.keys(INPUTS);
    for (const k of keys) {
      const { results: [r], calls } = steps(world, [INPUTS[k]]);
      assert.strictEqual(r?.ok, true, `${k}: ${text(r)}`);
      assert.strictEqual(r.mode, modes[k], `${k}: mode ${text(r.mode)}`);
      if (modes[k] === undefined) assert.ok(!('mode' in r), `${k}: ${text(r)}`);
      // The mode names the channel the input took: CDP Input.* events, or the page's domAction
      const dom = modes[k]?.startsWith('dom-fallback') ?? false;
      assert.strictEqual(calls.some(isDom), dom, `${k}: domAction ${dom ? 'not ' : ''}called`);
      assert.strictEqual(calls.some(isInput), !dom, `${k}: CDP input ${dom ? '' : 'not '}sent`);
      if (dom) assert.strictEqual(typeof r.warning, 'string', `${k}: a DOM result warns its events are synthetic`);
    }
  });
}

await check('[AC2] visible mode: hidden-tab clicks go in as real CDP mouse input (cdp mouse (visible mode, real))', async () => {
  const { results: [on, click, scroll, type] } = steps(worldOf('present'), [{ action: 'visible', ms: VISIBLE_MS }, INPUTS.click,
    INPUTS.scroll, INPUTS.type]);
  assert.strictEqual(on.ok, true, text(on));
  assert.strictEqual(click.mode, 'cdp mouse (visible mode, real)', text(click));
  assert.strictEqual(scroll.ok, true, text(scroll));
  assert.ok(!('mode' in scroll), `scroll in visible mode is plain CDP input: ${text(scroll)}`);
  assert.strictEqual(type.mode, 'cdp (tab hidden)', text(type));
});

// Per input sub-action and field the contract's DOM channel honours: a payload that sets the field
const DOM_FIELD_SAMPLES = {
  click: { selector: { selector: '#c' }, ref: { ref: 'ref_7' }, text: { text: 'Save' }, x: { x: 5, y: 6 },
    y: { x: 5, y: 6 }, double: { selector: '#b', double: true }, wait: { selector: '#b', wait: 7 } },
  type: { selector: { selector: '#a', text: 'hi' }, ref: { ref: 'ref_3', text: 'hi' }, text: { selector: '#a', text: 'yo' },
    clear: { selector: '#a', text: 'hi', clear: true }, wait: { selector: '#a', text: 'hi', wait: 7 } },
  key: { key: { key: 'Escape' }, selector: { key: 'Tab', selector: '#q' }, ref: { key: 'Tab', ref: 'ref_2' },
    wait: { key: 'Enter', wait: 7 } },
  scroll: { selector: { selector: '#list' }, ref: { ref: 'ref_4' }, deltaX: { deltaX: 5 }, deltaY: { deltaY: -100 },
    wait: { wait: 7 } },
};
// [sub-action, field, payload] for every honors.dom field of the input sub-actions (mouse ones only, for hidden tabs)
const domFieldRuns = subs => subs.flatMap(sub => SUB_ACTIONS[sub].honors.dom.map(field => {
  const sample = DOM_FIELD_SAMPLES[sub]?.[field];
  assert.ok(sample, `no sample payload for ${sub}'s DOM field ${field}: add one to DOM_FIELD_SAMPLES`);
  return [sub, field, { action: sub, ...sample }];
}));

for (const [name, world, subs] of [
  ['no debugger (chrome.scripting)', worldOf('none'), Object.keys(SUB_ACTIONS).filter(s => SUB_ACTIONS[s].input)],
  ['a hidden tab\'s mouse input (the debugger evaluates domAction)', worldOf('present'), ['click', 'scroll']],
]) {
  await check(`[AC3] DOM path, ${name}: every honors.dom field reaches domAction`, async () => {
    const runs = domFieldRuns(subs);
    const { results, calls } = steps(world, runs.map(([, , p]) => p));
    const dom = calls.filter(isDom);
    assert.strictEqual(dom.length, runs.length, `${dom.length} domAction calls for ${runs.length} actions`);
    runs.forEach(([sub, field, p], i) => {
      assert.strictEqual(results[i]?.ok, true, `${sub} ${field}: ${text(results[i])}`);
      assert.strictEqual(text(dom[i].args?.[0]?.[field]), text(p[field]), `${sub} ${field} didn't reach domAction: ${text(dom[i].args)}`);
      assert.strictEqual(dom[i].args[0].action, sub);
    });
  });
}

await check('[R6-JS-12] [AC2] a DOM fallback that gets no answer from the page fails as not scriptable, never ": undefined"',
  async () => {
    const world = { ...worldOf('none'), page: { domAction: null } };
    const { results } = steps(world, [{ action: 'click', selector: '#a' }, { action: 'type', selector: '#a', text: 'x' }]);
    for (const r of results) {
      assert.strictEqual(text(r), text({ error: 'page returned nothing (not scriptable: browser/extension page?)' }));
    }
  });

await check('[R6-ST-E1] every contract sub-action has its run (input: a driver, else a RUNS entry); a gap or a stray throws', async () => {
  const { checkRuns, RUNS } = await import('../../src/features/action/index.js');
  const { DRIVERS } = await import('../../src/features/action/input.js');
  checkRuns(SUB_ACTIONS, RUNS, DRIVERS); // the real tables (the import itself ran this)
  const { click, ...noClick } = DRIVERS;
  assert.ok(click);
  assert.throws(() => checkRuns(SUB_ACTIONS, RUNS, noClick), /click has no DRIVERS entry/);
  assert.throws(() => checkRuns(SUB_ACTIONS, { ...RUNS, hover: () => {} }, DRIVERS), /RUNS\.hover is not a sub-action/);
  assert.throws(() => checkRuns(SUB_ACTIONS, { ...RUNS, click: () => {} }, DRIVERS), /RUNS\.click is not a sub-action other/);
  const { reload, ...noReload } = RUNS;
  assert.ok(reload);
  assert.throws(() => checkRuns(SUB_ACTIONS, noReload, DRIVERS), /reload has no RUNS entry/);
});

const debuggerOnly = Object.keys(SUB_ACTIONS).filter(s => SUB_ACTIONS[s].honors.dom === null && s !== 'reload');
const ONLY_SAMPLES = { paint: { ms: 120 }, visible: { ms: 1000 }, dialog: { accept: true } };

await check('[AC5] reload in a browser without a debugger reloads the tab (hard: past the cache) and answers as the '
  + 'debugger path does; a blocked debugger still refuses it', async () => {
  const both = ['none', 'present'].map(d => steps(worldOf(d, { active: true }), [{ action: 'reload', hard: true }, { action: 'reload' }]));
  const [none, present] = both;
  assert.deepStrictEqual(none.calls.map(e => [e.api, ...e.args]),
    [['tabs.reload', 5, { bypassCache: true }], ['tabs.reload', 5, { bypassCache: false }]]);
  none.results.forEach((r, i) => {
    assert.ok(r.ok === true && r.ready === 'complete', text(r));
    assert.deepStrictEqual(Object.keys(r), Object.keys(present.results[i]), 'another shape than the debugger path');
  });
  const foreign = steps(worldOf('foreign', { active: true }), [{ action: 'reload' }]);
  assert.strictEqual(text(foreign.results[0]),
    text({ error: "reload needs the debugger, which is blocked by another extension's frame in this tab" }));
  assert.deepStrictEqual(foreign.calls.map(e => e.api), ['debugger.attach']);
});

await check(`[AC5] every sub-action the DOM path can't do (${debuggerOnly.join(', ')}) is refused unsupported without a debugger`,
  async () => {
    assert.ok(debuggerOnly.includes('dialog'), 'dialog has honors.dom null in the contract');
    const { results, calls } = steps(worldOf('none', { active: true }),
      debuggerOnly.map(sub => ({ action: sub, ...(ONLY_SAMPLES[sub] ?? {}) })));
    results.forEach((r, i) => {
      assert.strictEqual(r?.unsupported, true, `${debuggerOnly[i]}: ${text(r)}`);
      assert.match(r.error, /needs the debugger, which this browser doesn't have$/, debuggerOnly[i]);
    });
    assert.deepStrictEqual(calls, [], 'something ran without the debugger');
  });

rmSync(TMP, { recursive: true, force: true });
finish('features-action.test');
