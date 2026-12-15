// Run: node extension/test/component/features-review.test.mjs
// WS2 cross-review regressions on one worker (architecture.md §3.3, §3.6): the tab event that wakes the worker reaches a bound
// handle (the handle listeners wait for the startup read); two gets of a new handle name at once open one tab (one
// name's gets run one after another); a call whose ctx names no source gets the agent gates (fail closed); a closed tab
// on host `__proto__` gets its own domain stats and never touches Object.prototype.
import assert from 'node:assert';
import { start } from './platform-kit.mjs';
import { check, finish, flush, sleep, NATIVE } from './dispatch-kit.mjs';

const bank = { name: 'bank', url: 'https://bank.example.com/a', match: 'bank.example.com/a', tabId: 5, boot: 'B1',
  lastUrl: 'https://bank.example.com/a', updated: 1 };
const env = start({
  tabs: [{ id: 5, url: 'https://bank.example.com/a' }, { id: 6, url: 'http://__proto__/x' }],
  windows: [{ id: 1, focused: true }],
  storage: { local: { tabHandles: { bank } }, session: { bootId: 'B1' } },
});
const { dispatch } = await import('../../src/worker.js');
env.fake.navigate(5, 'https://bank.example.com/statements?id=9'); // the event that woke the worker
await flush(40);

await check('[HD1] a bound tab\'s navigation that wakes the worker moves its handle\'s last URL', async () => {
  assert.strictEqual(env.fake.state.storage.local.tabHandles.bank.lastUrl, 'https://bank.example.com/statements?id=9');
});

await check('[HD1] two gets of a new handle name at once open one tab, and both answer that tab', async () => {
  const since = env.fake.log.length;
  const p = { op: 'get', name: 'mail', url: 'https://mail.example.com/', waitUntil: 'none' };
  const [a, b] = await Promise.all([dispatch('tabHandle', p, NATIVE), dispatch('tabHandle', p, NATIVE)]);
  assert.strictEqual(env.fake.log.slice(since).filter(e => e.api === 'tabs.create').length, 1);
  assert.ok(a.tab_id != null && a.tab_id === b.tab_id, `${JSON.stringify(a)} ${JSON.stringify(b)}`);
});

await check('[FO1] a call whose ctx names no source, or another one, gets the agent focus gate', async () => {
  for (const ctx of [null, {}, { source: 'other' }]) {
    const r = await dispatch('openTabs', { urls: ['https://x.example.com/'], active: true }, ctx);
    assert.match(String(r?.error), /would take focus/, JSON.stringify(ctx));
  }
});

await check('[TK2] a closed tab on host __proto__ gets its own domain stats; Object.prototype stays clean', async () => {
  await dispatch('closeTabs', { tabIds: [6] }, NATIVE);
  await sleep(1000);
  const stats = await dispatch('getDomainStats', {}, NATIVE);
  assert.ok(Object.hasOwn(stats.data, '__proto__'), JSON.stringify(stats));
  assert.strictEqual(stats.data.__proto__.totalClosed, 1);
  assert.deepStrictEqual(Object.keys(Object.prototype), []);
  assert.strictEqual(/** @type {any} */ ({}).totalClosed, undefined);
});

finish('features-review.test');
