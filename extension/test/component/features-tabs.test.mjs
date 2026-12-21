// Run: node extension/test/component/features-tabs.test.mjs
// features/tabs.js (architecture.md §2.1 L3, §3.7) through dispatch on FakeChrome. TB1: the memory scan (getTabsWithMemory) never
// has more than MEMORY_SCAN_CONCURRENCY debugger attaches in flight (100+ at once stalled the owner's browser), leaves
// no tab attached when it answers (keep: false, not the idle window), and never attaches to a discarded or unloaded tab
// (attaching reloads it) or a browser/extension page, nor removes another extension's frame from a tab (C11). TB2: closeTabs lists ids already gone as alreadyClosed instead of
// failing; a drag-in-progress refusal is retried (≤ ~5 s), any other error is the answer.
import assert from 'node:assert';
import { MEMORY_SCAN_CONCURRENCY } from '../../src/gen/contract.js';
import { startWorker, check, finish, flush, sleep, calls, text, within, someTabs } from './dispatch-kit.mjs';

const MEASURED = someTabs(5, 14);
const SKIPPED = [
  { id: 20, url: 'https://site20.example/page', title: 'Discarded', discarded: true },
  { id: 21, url: 'https://site21.example/page', title: 'Never loaded', status: 'unloaded' },
  { id: 22, url: 'chrome://settings/', title: 'Settings' },
  { id: 23, url: 'edge://newtab/', title: 'New tab' },
  { id: 24, url: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/page.html', title: 'Other extension' },
];
const world = { tabs: [...MEASURED, ...SKIPPED], errors: {} };
const { fake, call } = await startWorker(world);
const DRAG = 'Tabs cannot be edited right now (user may be dragging a tab).';

await check(`[TB1] the memory scan has at most MEMORY_SCAN_CONCURRENCY (${MEMORY_SCAN_CONCURRENCY}) attaches in flight`, async () => {
  fake.hold('debugger.attach');
  const i = fake.log.length;
  let done = false, most = 0;
  const scan = call('getTabsWithMemory').finally(() => { done = true; });
  try {
    // Let one attach through at a time; count the ones waiting each time the scan has moved on
    for (let step = 0; step < 200 && !done; step++) {
      await flush(5);
      most = Math.max(most, fake.held('debugger.attach'));
      fake.release('debugger.attach', 1);
    }
  } finally {
    fake.release('debugger.attach');
  }
  const r = await scan;
  assert.strictEqual(most, MEMORY_SCAN_CONCURRENCY, `${most} attaches in flight at most`);
  assert.strictEqual(r.tabs.length, MEASURED.length + SKIPPED.length, text(r));
  const attached = calls(fake, 'debugger.attach').filter(e => fake.log.indexOf(e) >= i).map(e => e.args[0]);
  assert.deepStrictEqual([...attached].sort((a, b) => a - b), MEASURED.map(t => t.id), 'each loaded web tab attached once');
});

await check('[TB1] it leaves no tab attached when it answers (keep: false), every attach detached', async () => {
  const i = fake.log.length;
  const r = await call('getTabsWithMemory');
  await flush(10);
  assert.deepStrictEqual([...fake.state.attached], [], 'tabs still attached after the scan');
  const since = e => fake.log.indexOf(e) >= i;
  const attached = calls(fake, 'debugger.attach').filter(since).map(e => e.args[0]).sort((a, b) => a - b);
  const detached = calls(fake, 'debugger.detach').filter(since).map(e => e.args[0]).sort((a, b) => a - b);
  assert.deepStrictEqual(detached, attached);
  for (const t of MEASURED) assert.strictEqual(r.tabs.find(x => x.id === t.id).memory_mb, 50, `tab ${t.id} measured`);
});

await check('[TB1] discarded and unloaded tabs, browser pages and other extensions\' pages are never attached', async () => {
  const i = fake.log.length;
  const r = await call('getTabsWithMemory');
  const touched = fake.log.slice(i).filter(e => e.api.startsWith('debugger.') || e.api === 'tabs.reload')
    .map(e => e.args?.[0]).filter(id => SKIPPED.some(t => t.id === id));
  assert.deepStrictEqual(touched, []);
  for (const t of SKIPPED) {
    const row = r.tabs.find(x => x.id === t.id);
    assert.deepStrictEqual([row.memory_mb, row.hog], [0, false], `tab ${t.id}: ${text(row)}`);
  }
  assert.strictEqual(fake.tab(20).discarded, true, 'the discarded tab was woken');
  assert.strictEqual(fake.tab(21).status, 'unloaded', 'the unloaded tab was loaded');
});

await check('[TB1] a tab where another extension\'s frame refuses the debugger: the scan neither counts nor drops it', async () => {
  world.errors['debugger.attach'] = 'Cannot access a chrome-extension:// URL of different extension';
  world.page = { countForeignFrames: 1 };
  const i = fake.log.length;
  try {
    await call('getTabsWithMemory');
  } finally {
    delete world.errors['debugger.attach'];
    delete world.page;
  }
  assert.deepStrictEqual(fake.log.slice(i).filter(e => /ForeignFrames$/.test(e.fn ?? '')), []);
});

await check('[TB2] ids already gone are alreadyClosed, not an error; only the open ones are removed', async () => {
  const i = fake.log.length;
  assert.strictEqual(text(await call('closeTabs', { tabIds: [5, 99] })), text({ closed: 1, alreadyClosed: [99] }));
  assert.deepStrictEqual(calls(fake, 'tabs.remove').filter(e => fake.log.indexOf(e) >= i).map(e => e.args), [[[5]]]);
  assert.strictEqual(fake.tab(5), null);
});

await check('[TB2] all ids gone: nothing removed, nothing failed', async () => {
  const i = fake.log.length;
  assert.strictEqual(text(await call('closeTabs', { tabIds: [98, 99] })), text({ closed: 0, alreadyClosed: [98, 99] }));
  assert.deepStrictEqual(calls(fake, 'tabs.remove').filter(e => fake.log.indexOf(e) >= i), []);
});

await check('[TB2] a drag-in-progress refusal is retried until the close goes through', async () => {
  world.errors['tabs.remove'] = { $seq: [DRAG, DRAG, null] };
  try {
    const i = fake.log.length;
    assert.strictEqual(text(await call('closeTabs', { tabIds: [6] })), text({ closed: 1, alreadyClosed: [] }));
    assert.strictEqual(calls(fake, 'tabs.remove').filter(e => fake.log.indexOf(e) >= i).length, 3);
    assert.strictEqual(fake.tab(6), null);
  } finally {
    delete world.errors['tabs.remove'];
  }
});

await check('[TB2] a drag refusal that never ends gives up within about 5 s with its text', async () => {
  world.errors['tabs.remove'] = DRAG;
  try {
    const t0 = Date.now();
    const r = await within(call('closeTabs', { tabIds: [7] }), 30_000);
    assert.ok(!r.hung, 'still retrying after 30 s');
    assert.strictEqual(text(r.value), text({ error: DRAG }));
    const took = Date.now() - t0;
    assert.ok(took >= 2000 && took <= 6500, `gave up after ${took} ms`);
    assert.ok(fake.tab(7), 'the tab is still open');
  } finally {
    delete world.errors['tabs.remove'];
  }
});

await check('[TB2] any other error is the answer at once, not retried', async () => {
  world.errors['tabs.remove'] = 'Tab strip not editable';
  try {
    const i = fake.log.length;
    assert.strictEqual(text(await call('closeTabs', { tabIds: [8, 99] })), text({ error: 'Tab strip not editable' }));
    assert.strictEqual(calls(fake, 'tabs.remove').filter(e => fake.log.indexOf(e) >= i).length, 1);
  } finally {
    delete world.errors['tabs.remove'];
  }
  await sleep(1);
  assert.strictEqual(text(await call('closeTabs', { tabIds: [8] })), text({ closed: 1, alreadyClosed: [] }));
});

finish('features-tabs.test');
