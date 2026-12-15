// Run: node extension/test/component/services-report.test.mjs
// services/report.js (architecture.md §2.1 L2; result shapes in quality/rewrite-spec.md §2.3) on FakeChrome: an action with its
// change report. reportAround(tabId, q, act, { nav, timeoutMs, target, actionKeys, pause }) watches the tab around act(),
// follows a navigation the input started, waits for expect_* within what is left of timeout_ms, and assembles the result
// in the key order agents read. Invariants RP1–RP3.
import assert from 'node:assert';
import { start, someTabs, check, finish, flush, sleep, wire, sameJson } from './platform-kit.mjs';
import { fail } from '../../src/core/errors.js';

const world = { tabs: someTabs(1, 12, { active: true }), windows: [{ id: 1, focused: true }], page: {}, loadMs: 500 };
const { fake } = start(world);
const report = await import('../../src/services/report.js');
await flush(40);

const TAIL = what => `The ${what} was sent; don't repeat it blindly.`;
const NOTHING_CHANGED = 'no visible change detected: if the click should have changed the page, retry with real=true '
  + 'or action=visible first; if it toggles state, check before retrying';
const forTab = (name, tabId, answer) => { world.page[name] = { $byTab: { [tabId]: answer } }; };
const keys = x => Object.keys(JSON.parse(JSON.stringify(x)));

await check('[RP1] assemble: ok, action, tab_id, url, title, ready, then the action\'s keys, painted in place, changed, expect', () => {
  const r = report.assemble({
    action: 'click', tabId: 5, tab: { id: 5, url: 'https://new.example/', title: 'New', status: 'complete' },
    out: { ok: true, url: 'https://old.example/', mode: 'cdp', painted: false, hit: 'button#b' },
    changed: { nothing: true }, painted: true, expect: { met: true, matched: 'text "x"', waited_ms: 3 },
  });
  sameJson(r, {
    ok: true, action: 'click', tab_id: 5, url: 'https://new.example/', title: 'New', ready: 'complete', mode: 'cdp', painted: true,
    hit: 'button#b', changed: { nothing: true }, expect: { met: true, matched: 'text "x"', waited_ms: 3 },
  });
});

await check('[RP1] assemble: a pending URL wins, the action\'s own ready is kept, a closed tab gives url null and tabClosed', () => {
  const moving = report.assemble({
    action: 'key', tabId: 6, tab: { id: 6, url: 'https://a.example/', pendingUrl: 'https://b.example/', title: 'A', status: 'loading' },
    out: { ok: true, ready: 'complete', settled_ms: 12 }, changed: { url: { from: 'x', to: 'y' } },
  });
  sameJson(moving, { ok: true, action: 'key', tab_id: 6, url: 'https://b.example/', title: 'A', ready: 'complete', settled_ms: 12,
    changed: { url: { from: 'x', to: 'y' } } });
  const closed = report.assemble({ action: 'click', tabId: 7, tab: null, out: { ok: true, url: 'https://a.example/', mode: 'cdp' },
    changed: { unknown: 'the tab closed during the action' } });
  sameJson(closed, { ok: true, action: 'click', tab_id: 7, url: null, mode: 'cdp', tabClosed: true,
    changed: { unknown: 'the tab closed during the action' } });
});

await check('[RP1] assemble without action keys (upload): ok, its own keys, then the tail', () => {
  const r = report.assemble({
    action: 'upload', tabId: 8, tab: { id: 8, url: 'https://u.example/', title: 'U', status: 'complete' }, actionKeys: false,
    out: { ok: true, url: 'https://u.example/', files: 2, target: 'input#f' }, changed: { nothing: true }, painted: false,
  });
  sameJson(r, { ok: true, files: 2, target: 'input#f', painted: false, changed: { nothing: true } });
});

await check('[RP1] a DOM-fallback click that changed nothing carries BASE\'s warning in place of its own', () => {
  const r = report.assemble({
    action: 'click', tabId: 9, tab: { id: 9, url: 'https://a.example/', title: 'A', status: 'complete' },
    out: { ok: true, mode: 'dom-fallback (tab hidden)', warning: 'synthetic', hit: 'a' }, changed: { nothing: true },
  });
  assert.deepStrictEqual(keys(r), ['ok', 'action', 'tab_id', 'url', 'title', 'ready', 'mode', 'warning', 'hit', 'changed']);
  assert.strictEqual(r.warning, NOTHING_CHANGED);
  const changed = report.assemble({
    action: 'click', tabId: 9, tab: { id: 9, url: 'https://a.example/', title: 'A', status: 'complete' },
    out: { ok: true, mode: 'dom-fallback (tab hidden)', warning: 'synthetic' }, changed: { appeared: ['x'] },
  });
  assert.strictEqual(changed.warning, 'synthetic');
});

await check('[RP1] reportAround\'s success starts with the action keys and ends with changed', async () => {
  const r = wire(await report.reportAround(1, { action: 'click', selector: '#go', paint: false },
    async () => ({ ok: true, mode: 'cdp', hit: 'button "Go"' }), { nav: false, timeoutMs: 15000, target: '#go' }));
  const k = keys(r);
  assert.deepStrictEqual(k.slice(0, 6), ['ok', 'action', 'tab_id', 'url', 'title', 'ready'], String(k));
  assert.ok(k.indexOf('mode') > 5 && k.indexOf('hit') > k.indexOf('mode'), String(k));
  assert.strictEqual(k[k.length - 1], 'changed', String(k));
  assert.deepStrictEqual([r.action, r.tab_id, r.url], ['click', 1, 'https://site1.example/page']);
});

await check('[RP2] an expectation not met is an error that keeps changed and ends "don\'t repeat it blindly"', async () => {
  forTab('waitProbe', 2, { selector: false, text: false });
  const r = wire(await report.reportAround(2, { action: 'click', expectText: 'Done', paint: false },
    async () => ({ ok: true, mode: 'cdp' }), { nav: false, timeoutMs: 1000, target: null }));
  assert.strictEqual(r.error, `click done, but expect_text "Done" did not appear within 1000ms. ${TAIL('click')}`);
  assert.deepStrictEqual(keys(r), ['error', 'changed', 'expect', 'url', 'title']);
  assert.deepStrictEqual(r.expect, { met: false, last: { selector: false, text: false } });
  assert.ok(r.changed && typeof r.changed === 'object');
});

await check('[RP2] a met expectation is reported under expect', async () => {
  forTab('waitProbe', 3, { selector: true, text: true });
  const r = wire(await report.reportAround(3, { action: 'key', key: 'Enter', expectSelector: '#done', paint: false },
    async () => ({ ok: true, mode: 'cdp' }), { nav: false, timeoutMs: 1000, target: null }));
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.deepStrictEqual([r.expect.met, r.expect.matched], [true, 'selector #done']);
  assert.strictEqual(keys(r).at(-1), 'expect');
});

await check('[RP2] an action that failed is answered as it is, with no report keys', async () => {
  const r = wire(await report.reportAround(4, { action: 'click', selector: '#x', expectText: 'Done', paint: false },
    async () => fail('selector not found: #x'), { nav: false, timeoutMs: 1000, target: '#x' }));
  sameJson(r, { error: 'selector not found: #x' });
});

await check('[RP2] expectError: every way an expectation can fail, ending with the tail', () => {
  const e = { text: 'Done', selector: '#ok', urlContains: '/next', gone: false };
  assert.strictEqual(report.expectError('click', e, { last: { text: false, selector: false, url: false } }, 900),
    `click done, but expect_text "Done" did not appear and expect_selector "#ok" did not match and expect_url "/next" never matched the URL within 900ms. ${TAIL('click')}`);
  assert.strictEqual(report.expectError('click', { text: 'Busy', gone: true }, { last: { text: true } }, 500),
    `click done, but expect_text "Busy" did not disappear within 500ms. ${TAIL('click')}`);
  assert.strictEqual(report.expectError('key', { text: 'x' }, { last: null, error: 'No tab with id: 12.' }, 500),
    `key done, but the expectation could not be checked: the tab closed. ${TAIL('key')}`);
  assert.strictEqual(report.expectError('key', { text: 'x' }, { last: {}, lastError: 'Frame was removed' }, 500),
    `key done, but the expectation could not be checked: Frame was removed. ${TAIL('key')}`);
  assert.strictEqual(report.expectError('click', { text: 'x' }, { last: null }, 500, { type: 'alert', message: 'Hi' }),
    'click done, but it opened a alert dialog ("Hi") that blocks the page, so the expectation could not be checked; '
    + `answer it with action=dialog. ${TAIL('click')}`);
});

await check('[RP3] a navigation the input started is followed, and the expectation gets only what is left of timeout_ms', async () => {
  forTab('waitProbe', 5, { selector: false, text: false });
  const t0 = Date.now();
  const r = wire(await report.reportAround(5, { action: 'click', expectText: 'Welcome', paint: false }, async () => {
    world.loadMs = 60000;
    try { fake.navigate(5, 'https://site5.example/next'); } finally { world.loadMs = 500; }
    return { ok: true, mode: 'cdp' };
  }, { nav: false, timeoutMs: 2000, target: null }));
  const took = Date.now() - t0;
  assert.ok(took <= 2000 + 800, `took ${took}ms of a 2000ms timeout_ms (the expectation got a fresh one?)`);
  assert.match(r.error, /^click done, but expect_text "Welcome" did not appear within 2000ms\./);
  assert.strictEqual(r.url, 'https://site5.example/next');
});

await check('[RP3] the follow says the page was still loading, within timeout_ms', async () => {
  const t0 = Date.now();
  const r = wire(await report.reportAround(6, { action: 'click', paint: false }, async () => {
    world.loadMs = 60000;
    try { fake.navigate(6, 'https://site6.example/next'); } finally { world.loadMs = 500; }
    return { ok: true, mode: 'cdp' };
  }, { nav: false, timeoutMs: 2000, target: null }));
  const took = Date.now() - t0;
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.ready, 'loading');
  assert.match(String(r.warning), /the page was still loading after [\d.]+s/);
  assert.ok(took >= 1000 && took <= 2000 + 800, `took ${took}ms`);
});

await check('[RP3] a navigation behind a dialog the input raised is not followed', async () => {
  const t0 = Date.now();
  const r = wire(await report.reportAround(7, { action: 'click', paint: false }, async () => {
    world.loadMs = 60000;
    try { fake.navigate(7, 'https://site7.example/next'); } finally { world.loadMs = 500; }
    fake.openDialog(7, 'beforeunload', '');
    return { ok: true, mode: 'cdp' };
  }, { nav: false, timeoutMs: 10000, target: null }));
  const took = Date.now() - t0;
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.ok(took < 1000, `waited ${took}ms on a load a dialog blocks`);
  assert.ok(!/still loading/.test(String(r.warning)), r.warning);
});

await check('[RP3] a navigation sub-action counts its load in timeout_ms: the expectation gets the rest', async () => {
  forTab('waitProbe', 8, { selector: false, text: false });
  const t0 = Date.now();
  const r = wire(await report.reportAround(8, { action: 'navigate', url: 'https://site8.example/x', expectText: 'Hi', paint: false },
    async () => { await sleep(1500); return { ok: true, url: 'https://site8.example/x', ready: 'complete' }; },
    { nav: true, timeoutMs: 2000, target: null }));
  const took = Date.now() - t0;
  assert.match(String(r.error), /did not appear within 2000ms/);
  assert.ok(took <= 2000 + 800, `took ${took}ms: the expectation got a fresh timeout_ms after the load`);
});

finish('services-report');
