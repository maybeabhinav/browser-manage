// Run: node extension/test/component/dispatch.test.mjs
// src/dispatch.js (architecture.md §2.1 L4/L5) on FakeChrome, through the worker: dispatch(action, payload, ctx) → the wire value,
// guards in BASE's order: unknown action · source (a popup-only action refused from native) · browser-page refusal
// (inPage) · focus gate (focus trait) · ensureLoaded (inPage) · run · normalise (Failure → wire, gone rewrite, `loaded`
// note) / classify(throw). The traits come from the contract (architecture.md §1.2, §3.6, §3.7), so the sweeps here iterate the
// contract: an action added there is swept with no edit here. DI1: dispatch never rejects.
import assert from 'node:assert';
import { RULES, ACTIONS, ACTION_NAMES, LOAD_WAIT_MS } from '../../src/gen/contract.js';
import {
  startWorker, check, finish, json, text, NATIVE, POPUP, isWireFailure, assertFailure, focusChanges, inPageByContract,
  samplePayloads, browserPageError, goneError, focusError, within, someTabs,
} from './dispatch-kit.mjs';

const LONG = `chrome://settings/${'x'.repeat(100)}`;
const world = {
  tabs: [
    ...someTabs(5, 5), { id: 6, url: 'chrome://settings/', title: 'Settings' },
    { id: 9, url: '', pendingUrl: 'edge://newtab/', title: 'New tab' },
    { id: 11, url: 'https://chromewebstore.google.com/detail/x', title: 'Store' }, { id: 12, url: LONG, title: 'Long' },
    { id: 13, url: 'about:blank', title: 'Blank' },
  ],
  storage: { local: { scriptAllowlist: ['*'] } },
};
const { fake, dispatch, call } = await startWorker(world);
let nextId = 100;
// A fresh tab the browser discarded (a reload loads it, so each check needs its own)
const discardedTab = (over = {}) => fake.addTab({ id: nextId++, url: `https://d${nextId}.example/p`, title: 'D', discarded: true, ...over }).id;
const reloads = since => fake.log.slice(since).filter(e => e.api === 'tabs.reload');
const pageCalls = since => fake.log.slice(since).filter(e => e.api === 'scripting.executeScript' || e.api.startsWith('debugger.'));

await check('[guards 1] an unknown action, prototype names included, answers BASE\'s text and calls nothing', async () => {
  for (const action of ['noSuchAction', 'constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', '', 'PING']) {
    const i = fake.log.length;
    assert.strictEqual(text(await call(action, { tabId: 5 })), text({ error: `Unknown action: ${action}` }), action);
    assert.deepStrictEqual(fake.log.slice(i), [], `${action} called chrome`);
  }
});

await check('[guards 2] a popup-only action (contract source: popup) is refused from native: no write, no rename sent', async () => {
  const popupOnly = ACTION_NAMES.filter(a => ACTIONS[a].source === 'popup');
  assert.ok(popupOnly.includes('setProfileName'), 'setProfileName is popup-only in the contract (architecture.md §2.1 PF)');
  for (const action of popupOnly) {
    const i = fake.log.length, sent = fake.port.messages.length;
    const r = await call(action, { name: 'agent' }, NATIVE);
    assertFailure(r, `${action} from native`);
    assert.deepStrictEqual(fake.log.slice(i).filter(e => e.mutating), [], `${action} from native changed something`);
    assert.strictEqual(fake.port.messages.length, sent, `${action} from native posted to the host`);
  }
  assert.strictEqual(fake.state.storage.local.profileName, undefined, 'the profile name was written');
});

await check('[guards 2] the native refusal of setProfileName is a failure, not BASE\'s success (CHANGES.md row)', async () => {
  const r = await call('setProfileName', { name: 'work' }, NATIVE);
  assert.notStrictEqual(text(r), text({ ok: true, name: 'work' }));
  assert.strictEqual(typeof r.error, 'string');
  assert.ok(r.error.length > 0);
});

await check('[guards 2] ... and the popup still names the profile (the human\'s call)', async () => {
  const i = fake.log.length;
  assert.strictEqual(text(await call('setProfileName', { name: ' Work ' }, POPUP)), text({ ok: true, name: 'work' }));
  assert.deepStrictEqual(fake.log.slice(i).filter(e => e.mutating).map(e => [e.api, e.args]),
    [['storage.local.set', [['profileName']]]]);
  assert.strictEqual(fake.state.storage.local.profileName, 'work');
});

await check('[guards 2] an action whose source isn\'t popup answers the popup as it answers native (read-only ones)', async () => {
  const reads = ACTION_NAMES.filter(a => ACTIONS[a].source !== 'popup' && ACTIONS[a].resend === 'safe' && !ACTIONS[a].focus);
  assert.ok(reads.length >= 8, reads.join());
  let answered = 0;
  for (const [action, payload] of samplePayloads(5).filter(([a]) => reads.includes(a))) {
    const n = await call(action, payload, NATIVE), p = await call(action, payload, POPUP);
    assert.strictEqual(text(p), text(n), `${action} ${text(payload)}`);
    if (n !== undefined && !isWireFailure(n)) answered += 1;
  }
  assert.ok(answered >= 8, `only ${answered} read-only samples answered data`);
});

await check('[guards 3] every in-page call on a browser page is refused with BASE\'s text before anything runs', async () => {
  let swept = 0;
  for (const [action, payload] of samplePayloads(6)) {
    if (!inPageByContract(action, payload)) continue;
    const i = fake.log.length;
    const r = await call(action, payload);
    assert.strictEqual(text(r), text({ error: browserPageError('chrome://settings/'), browserPage: true }), `${action} ${text(payload)}`);
    assert.deepStrictEqual(pageCalls(i), [], `${action} reached the page`);
    assert.deepStrictEqual(fake.log.slice(i).filter(e => e.mutating), [], `${action} changed something`);
    swept += 1;
  }
  assert.ok(swept >= 20, `only ${swept} in-page samples`);
});

await check('[guards 3] the refusal reads the pending URL when there is no URL yet, and cuts the URL at 80 characters', async () => {
  assert.strictEqual(text(await call('readPage', { tabId: 9 })),
    text({ error: browserPageError('edge://newtab/'), browserPage: true }));
  assert.strictEqual(text(await call('screenshot', { tabId: 12 })), text({ error: browserPageError(LONG), browserPage: true }));
  assert.ok(browserPageError(LONG).startsWith(`${LONG.slice(0, 80)} is a browser page`));
  assert.strictEqual(text(await call('getPageText', { tabId: 11, timeoutMs: 1000 })),
    text({ error: browserPageError('https://chromewebstore.google.com/detail/x'), browserPage: true }));
});

await check('[guards 3] about:blank is no browser page (U1): an in-page call runs there', async () => {
  const r = await call('readPage', { tabId: 13 });
  assert.ok(!('browserPage' in r), text(r));
  assert.strictEqual(r.url, 'about:blank');
});

await check('[guards 3] a call whose inPage evaluates false is never refused as a browser page', async () => {
  let swept = 0;
  for (const [action, payload] of samplePayloads(6)) {
    if (inPageByContract(action, payload) || ACTIONS[action].source === 'popup') continue;
    const r = await call(action, payload);
    assert.notStrictEqual(r, undefined, `${action} ${text(payload)}: no answer`);
    assert.ok(!(r && typeof r === 'object' && 'browserPage' in r), `${action} ${text(payload)}: ${text(r)}`);
    swept += 1;
  }
  assert.ok(swept >= 20, `only ${swept} samples`);
});

await check('[guards 4] the focus trait gates a native call before it runs; allowFocus must be exactly true', async () => {
  for (const allowFocus of [undefined, false, 'true', 1]) {
    const i = fake.log.length;
    const r = await call('openTabs', { urls: ['https://a.example.com/'], active: true, waitUntil: 'none', allowFocus });
    assert.strictEqual(text(r), text({ error: focusError('open_tabs active=true') }), `allowFocus ${allowFocus}`);
    assert.deepStrictEqual(fake.log.slice(i).filter(e => e.mutating), [], 'a tab was opened anyway');
  }
  const i = fake.log.length;
  const r = await call('openTabs', { urls: ['https://a.example.com/'], active: true, waitUntil: 'none', allowFocus: true });
  assert.strictEqual(r.opened, 1, text(r));
  assert.strictEqual(focusChanges(fake, i).length, 1, 'allowFocus=true focuses the opened tab');
});

await check('[guards 4] a call without ctx counts as native (BASE\'s default): the focus gate holds', async () => {
  const i = fake.log.length;
  const r = json(await dispatch('openTabs', { urls: ['https://a.example.com/'], active: true, waitUntil: 'none' }));
  assert.strictEqual(text(r), text({ error: focusError('open_tabs active=true') }));
  assert.deepStrictEqual(focusChanges(fake, i), []);
});

await check('[guards 4] the popup is a human: its focus-taking call runs', async () => {
  const i = fake.log.length;
  const r = await call('openTabs', { urls: ['https://a.example.com/'], active: true, waitUntil: 'none' }, POPUP);
  assert.strictEqual(r.opened, 1, text(r));
  assert.strictEqual(focusChanges(fake, i).length, 1);
});

await check('[LD3] the sweep: a discarded tab is reloaded first exactly when the call\'s inPage trait holds', async () => {
  const wrong = [];
  for (const [action, sample] of samplePayloads(0)) {
    if (ACTIONS[action].source === 'popup') continue;
    const id = discardedTab(), payload = { ...sample, tabId: id };
    const i = fake.log.length;
    await call(action, payload);
    const want = inPageByContract(action, payload) ? 1 : 0;
    const got = reloads(i).filter(e => e.args[0] === id).length;
    if (got !== want) wrong.push(`${action} ${text(sample)}: ${got} reloads, want ${want}`);
  }
  assert.deepStrictEqual(wrong, []);
});

await check('[LD3] ... a reload happens before the handler touches the page, and the result ends with the loaded note', async () => {
  const id = discardedTab();
  const i = fake.log.length;
  const r = await call('readPage', { tabId: id });
  const at = fake.log.slice(i).findIndex(e => e.api === 'tabs.reload');
  const first = fake.log.slice(i).findIndex(e => e.fn === 'snapshotPage');
  assert.ok(at >= 0 && first > at, `reload at ${at}, page read at ${first}`);
  assert.deepStrictEqual(Object.keys(r).slice(-1), ['loaded']);
  assert.strictEqual(r.loaded, 'the tab was discarded (the browser unloaded it to save memory), so it was reloaded first');
});

await check('[R6-JS-3] [LD1] a call whose load turn came too late answers the retryable refusal; its handler never runs', async () => {
  world.loadMs = LOAD_WAIT_MS * 0.6;
  const ids = [discardedTab(), discardedTab(), discardedTab()];
  const i = fake.log.length;
  try {
    const got = await Promise.all(ids.map(tabId => call('readPage', { tabId })));
    assert.ok(got.slice(0, 2).every(r => !isWireFailure(r) && r.loaded), text(got.slice(0, 2)));
    assertFailure(got[2]);
    assert.strictEqual(got[2].retryable, true, text(got[2]));
  } finally {
    world.loadMs = 500;
  }
  assert.strictEqual(fake.log.slice(i).filter(e => e.fn === 'snapshotPage').length, 2, 'the refused call read the page');
  assert.deepStrictEqual(reloads(i).map(e => e.args[0]), ids.slice(0, 2));
});

await check('[guards 3+5] a discarded browser page is refused, not loaded (the refusal comes first)', async () => {
  const id = discardedTab({ url: 'chrome://settings/' });
  const i = fake.log.length;
  assert.strictEqual(text(await call('readPage', { tabId: id })),
    text({ error: browserPageError('chrome://settings/'), browserPage: true }));
  assert.deepStrictEqual(reloads(i), []);
});

await check('[guards 6] a gone tab, thrown from a chrome call in the handler, gets BASE\'s gone answer', async () => {
  for (const action of ['readPage', 'getPageText', 'findInPage']) {
    const r = await call(action, { tabId: 98, timeoutMs: 1000, query: 'go' });
    assert.strictEqual(text(r), text({ error: goneError(98), gone: true }), action);
  }
});

await check('[guards 6] a gone tab answered as a failure (addToGroup) gets the same gone answer', async () => {
  fake.state.groups.set(7, { id: 7, title: 'g', color: 'blue', collapsed: false, windowId: 1 });
  assert.strictEqual(text(await call('addToGroup', { groupId: 7, tabIds: [97] })), text({ error: goneError(97), gone: true }));
});

// Values a payload can't be trusted to be: dispatch answers every one (DI1), a failure in the wire shape
const hostile = thrown => new Proxy({}, { get() { throw thrown; }, has() { throw thrown; }, ownKeys() { throw thrown; } });
const ODD_PAYLOADS = [
  undefined, null, 5, 'x', [], { tabId: NaN }, { tabId: -1 }, { tabId: 2 ** 53 }, { tabId: '5' }, { tabId: {} },
  JSON.parse('{"__proto__": {"tabId": 5}, "tabId": 5}'), hostile(undefined), hostile('a string'), hostile({ no: 'message' }),
  hostile(new Error('boom')), hostile(Symbol('s')), hostile({ get message() { throw new Error('nested'); } }),
];
const ODD_CTX = [undefined, null, {}, NATIVE, POPUP, { source: 'popup' }, hostile(undefined)];

await check('[DI1] dispatch never rejects: every contract action with odd payloads answers JSON (a failure in the wire shape)', async () => {
  const bad = [];
  for (const action of ACTION_NAMES) {
    for (const [k, payload] of ODD_PAYLOADS.entries()) {
      const r = await within(dispatch(action, payload, NATIVE), 120_000);
      if (r.hung) { bad.push(`${action} odd #${k}: never answered`); continue; }
      if (r.error) { bad.push(`${action} odd #${k}: rejected ${r.error?.message ?? String(r.error)}`); continue; }
      let wire;
      try { wire = JSON.stringify(r.value); } catch (e) { bad.push(`${action} odd #${k}: not JSON (${e.message})`); continue; }
      if (wire === undefined) bad.push(`${action} odd #${k}: answered undefined`);
      else if (r.value && typeof r.value === 'object' && 'error' in r.value && !isWireFailure(json(r.value))) {
        bad.push(`${action} odd #${k}: malformed failure ${wire}`);
      }
    }
  }
  assert.deepStrictEqual(bad, []);
});

await check('[DI1] dispatch never rejects for any ctx, unknown actions and odd action names included', async () => {
  const bad = [];
  for (const action of ['readPage', 'ping', 'openTabs', 'setProfileName', 'nope', undefined, null, 5, {}]) {
    for (const [k, ctx] of ODD_CTX.entries()) {
      const r = await within(dispatch(action, { tabId: 5, urls: [], name: 'x' }, ctx), 120_000);
      if (r.hung || r.error) bad.push(`${String(action)} ctx #${k}: ${r.hung ? 'never answered' : `rejected ${r.error?.message}`}`);
      else if (JSON.stringify(r.value) === undefined) bad.push(`${String(action)} ctx #${k}: answered undefined`);
    }
  }
  assert.deepStrictEqual(bad, []);
});

await check('[DI1] a chrome call throwing synchronously, with a non-Error, still gets an answer (classify)', async () => {
  const { get } = fake.chrome.tabs;
  for (const thrown of [undefined, 'str', { no: 'message' }, null]) {
    fake.chrome.tabs.get = () => { throw thrown; };
    try {
      const r = await within(dispatch('readPage', { tabId: 5 }, NATIVE), 60_000);
      assert.ok(!r.hung && !r.error, `thrown ${String(thrown)}: ${r.hung ? 'hung' : r.error?.message}`);
      assertFailure(json(r.value), `thrown ${String(thrown)}`);
    } finally {
      fake.chrome.tabs.get = get;
    }
  }
});

await check('[DI1] every failure any sweep sample answers has the wire shape: string error, contract fields only', async () => {
  const bad = [];
  let failures = 0;
  for (const tabId of [5, 6, 98]) {
    for (const [action, payload] of samplePayloads(tabId)) {
      const r = await call(action, payload);
      if (r === undefined) bad.push(`${action}: no answer`);
      else if (r && typeof r === 'object' && !Array.isArray(r) && 'error' in r) {
        if (isWireFailure(r)) failures += 1;
        else bad.push(`${action}: ${text(r)}`);
      }
    }
  }
  assert.deepStrictEqual(bad, [], `failure fields allowed: ${RULES.failureFields.join(', ')}`);
  assert.ok(failures >= 20, `only ${failures} failures swept`);
});

finish('dispatch.test');
