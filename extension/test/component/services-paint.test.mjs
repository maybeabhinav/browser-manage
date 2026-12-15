// Run: node extension/test/component/services-paint.test.mjs
// services/paint.js (architecture.md §2.1 L2) on FakeChrome: frames for hidden tabs and the waits after a load. paintWhile(tabId,
// fn) keeps a hidden tab painting while fn runs (a tiny screencast of its own, or visible mode's stream when that is on);
// settle(tabId, { budgetMs }) waits for the DOM to stop changing, within the budget. Invariants PT1–PT2.
import assert from 'node:assert';
import { start, someTabs, check, finish, flush, methodsSince, pageCallsSince } from './platform-kit.mjs';

const world = {
  tabs: someTabs(1, 12),
  page: {},
  // Every screencast start makes the page send one frame
  emitOn: { 'Page.startScreencast': [['Page.screencastFrame', { sessionId: 7, data: '', metadata: {} }]] },
};
const { fake } = start(world);
const paint = await import('../../src/services/paint.js');
const visible = await import('../../src/services/visible.js');
const { SETTLE_MAX_MS, SETTLE_QUIET_MS } = await import('../../src/gen/contract.js');
await flush(40);

const forTab = (name, tabId, answer) => { world.page[name] = { $byTab: { [tabId]: answer } }; };

await check('[PT1] paintWhile streams its own screencast around fn, acknowledges its frames, and stops it after', async () => {
  const i = fake.log.length;
  const r = await paint.paintWhile(1, async () => 'value');
  assert.strictEqual(r.value, 'value');
  assert.strictEqual(r.method, 'screencast');
  assert.ok(r.frames >= 1, `frames ${r.frames}`);
  const sent = methodsSince(fake, i);
  const startAt = sent.indexOf('Page.startScreencast');
  assert.ok(startAt >= 0, String(sent));
  assert.ok(sent.indexOf('Page.stopScreencast') > startAt, String(sent));
  assert.ok(sent.includes('Page.screencastFrameAck'), 'a frame was never acknowledged');
});

await check('[PT1] with visible mode on, paintWhile uses its stream: no screencast started or stopped', async () => {
  const on = await visible.setVisible(2, { ms: 60000 });
  assert.ok(visible.isVisibleMode(2), JSON.stringify(on));
  const i = fake.log.length;
  const r = await paint.paintWhile(2, async () => 'v');
  assert.strictEqual(r.value, 'v');
  assert.strictEqual(r.method, 'visible-mode');
  const sent = methodsSince(fake, i);
  assert.ok(!sent.includes('Page.startScreencast') && !sent.includes('Page.stopScreencast'), String(sent));
  assert.ok(visible.isVisibleMode(2));
  await visible.setVisible(2, { ms: 0 });
});

await check('[PT1] visible mode turned on while fn runs keeps its screencast: paintWhile does not stop it', async () => {
  const i = fake.log.length;
  const r = await paint.paintWhile(3, async () => {
    const on = await visible.setVisible(3, { ms: 60000 });
    assert.ok(visible.isVisibleMode(3), JSON.stringify(on));
    return 'v';
  });
  assert.strictEqual(r.value, 'v');
  const sent = methodsSince(fake, i);
  const lastStart = sent.lastIndexOf('Page.startScreencast');
  assert.ok(!sent.slice(lastStart).includes('Page.stopScreencast'), `visible mode's screencast was stopped: ${sent}`);
  assert.ok(visible.isVisibleMode(3));
  await visible.setVisible(3, { ms: 0 });
});

await check('[PT1] a stream that cannot start (no debugger here) runs fn unpainted', async () => {
  world.errors = { 'debugger.attach': 'Cannot access a chrome-extension:// URL of different extension' };
  let r;
  try {
    r = await paint.paintWhile(4, async () => 'still ran');
  } finally {
    delete world.errors;
  }
  assert.strictEqual(r.value, 'still ran');
  assert.strictEqual(r.frames, 0);
});

await check('[PT2] settle ends within its budget while the page keeps changing', async () => {
  forTab('domSize', 5, { $seq: Array.from({ length: 5000 }, (_, n) => [n, n]) });
  const t0 = Date.now();
  const r = await paint.settle(5, { budgetMs: 700 });
  const took = Date.now() - t0;
  assert.ok(took <= 700 + 300, `settled after ${took}ms`);
  assert.ok(r.settled_ms <= 700 + 300, JSON.stringify(r));
});

await check('[PT2] a budget past SETTLE_MAX_MS is cut to it', async () => {
  forTab('domSize', 6, { $seq: Array.from({ length: 5000 }, (_, n) => [n, n]) });
  const t0 = Date.now();
  await paint.settle(6, { budgetMs: 60000 });
  const took = Date.now() - t0;
  assert.ok(took >= SETTLE_MAX_MS - 300 && took <= SETTLE_MAX_MS + 300, `settled after ${took}ms`);
});

await check('[PT2] three failed probes in a row stop it', async () => {
  forTab('domSize', 7, { $throw: 'Cannot access contents of the page' });
  const i = fake.log.length;
  const t0 = Date.now();
  await paint.settle(7, { budgetMs: SETTLE_MAX_MS });
  const took = Date.now() - t0;
  assert.strictEqual(pageCallsSince(fake, i, 'domSize').length, 3);
  assert.ok(took < SETTLE_MAX_MS / 2, `kept probing for ${took}ms`);
});

await check('[PT2] a quiet page settles once it stayed the same for SETTLE_QUIET_MS', async () => {
  const t0 = Date.now();
  const r = await paint.settle(8, { budgetMs: SETTLE_MAX_MS });
  const took = Date.now() - t0;
  assert.ok(took >= SETTLE_QUIET_MS && took < SETTLE_QUIET_MS + 300, `settled after ${took}ms`);
  assert.ok(r.settled_ms >= SETTLE_QUIET_MS && r.settled_ms < SETTLE_QUIET_MS + 300, JSON.stringify(r));
});

await check('[PT2] a closed tab or a browser page has nothing to settle', async () => {
  const t0 = Date.now();
  const gone = await paint.settle(99, { budgetMs: SETTLE_MAX_MS });
  assert.strictEqual(gone.settled_ms, 0);
  fake.navigate(9, 'chrome://settings/');
  await paint.settle(9, { budgetMs: SETTLE_MAX_MS });
  assert.ok(Date.now() - t0 < 100);
});

finish('services-paint');
