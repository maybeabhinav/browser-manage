// Run: node extension/test/component/services-wait.test.mjs
// services/wait.js (architecture.md §2.1 L2) on FakeChrome: waitFor(tabId, { selector | ref | text | urlContains, gone, timeoutMs,
// paint }) polls the page from the worker (hidden tabs throttle in-page timers) until the condition holds or the time is
// up. Whether text matches is the page's call (the waitProbe page function, through page-src lib/text.js: the one
// matcher click text= uses too); the worker passes the text as given. Invariants W1–W2.
import assert from 'node:assert';
import { start, someTabs, check, finish, flush, sleep, outcome, wire, pageCallsSince } from './platform-kit.mjs';
import { DEFAULT_PAGE } from '../harness/fake-chrome.mjs';

const world = { tabs: someTabs(1, 12, { active: true }), windows: [{ id: 1, focused: true }], page: {} };
const { fake } = start(world);
const { waitFor } = await import('../../src/services/wait.js');
await flush(40);

const forTab = (name, tabId, answer) => { world.page[name] = { $byTab: { [tabId]: answer } }; };
// waitProbe answers for one tab, in order, the last repeating, counted from this call (fake-chrome's $seq counts per page
// function across the whole file, so a second $seq would start part-way). Returns the restore
function probeSequence(tabId, answers) {
  const real = DEFAULT_PAGE.waitProbe;
  let n = 0;
  delete world.page.waitProbe;
  DEFAULT_PAGE.waitProbe = ctx => (ctx.tab.id === tabId ? answers[Math.min(n++, answers.length - 1)] : real(ctx));
  return () => { DEFAULT_PAGE.waitProbe = real; };
}
// waitFor's answer as the agent gets it, however the service signals a failure (thrown, Failure, {error})
async function waited(p) {
  const r = await outcome(p);
  return r.error ? { error: r.error?.message ?? String(r.error) } : wire(r.value);
}

await check('[W1] the page\'s matcher decides: the text goes to the page probe exactly as given', async () => {
  forTab('waitProbe', 1, { selector: false, text: true });
  const i = fake.log.length;
  const r = await waited(waitFor(1, { text: '  Save  draft ', timeoutMs: 1000, paint: false }));
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.matched, 'text "  Save  draft "');
  const [probe] = pageCallsSince(fake, i, 'waitProbe');
  assert.ok(probe, 'no page probe ran');
  assert.strictEqual(probe.args[0].text, '  Save  draft ', 'the worker changed the text before the page matched it');
});

await check('[W1] the worker never matches text itself: a probe that says no is waited out', async () => {
  forTab('waitProbe', 2, { selector: false, text: false });
  const t0 = Date.now();
  const r = await waited(waitFor(2, { text: 'Tab 2', timeoutMs: 600, paint: false }));
  assert.strictEqual(r.error, 'timed out after 600ms waiting for text "Tab 2"');
  assert.deepStrictEqual(r.last, { selector: false, text: false });
  const took = Date.now() - t0;
  assert.ok(took >= 600 && took < 1000, `waited ${took}ms`);
});

await check('[W1] gone inverts the page\'s answer for text and selector, never for the url', async () => {
  forTab('waitProbe', 3, { selector: false, text: false });
  const r = await waited(waitFor(3, { text: 'Saving…', selector: '#spinner', gone: true, timeoutMs: 1000, paint: false }));
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.matched, 'gone: selector #spinner and text "Saving…"');
  const url = await waited(waitFor(3, { urlContains: 'site3.example', gone: true, timeoutMs: 300, paint: false }));
  assert.strictEqual(url.ok, true, JSON.stringify(url));
});

await check('[W2] a probe that always fails: the timeout says the page could not be checked, and why', async () => {
  forTab('waitProbe', 4, { $throw: 'Frame with ID 0 was removed.' });
  const r = await waited(waitFor(4, { text: 'X', timeoutMs: 500, paint: false }));
  assert.strictEqual(r.error, 'timed out after 500ms waiting for text "X"; the page could not be checked: Frame with ID 0 was removed.');
  assert.strictEqual(r.lastError, 'Frame with ID 0 was removed.');
  assert.deepStrictEqual(r.last, {});
});

await check('[W2] once something was compared, a later probe error is not given as the reason', async () => {
  const restore = probeSequence(5, [{ selector: false, text: false }, { $throw: 'Frame with ID 0 was removed.' }]);
  let r;
  try {
    r = await waited(waitFor(5, { text: 'X', timeoutMs: 500, paint: false }));
  } finally {
    restore();
  }
  assert.strictEqual(r.error, 'timed out after 500ms waiting for text "X"');
  assert.deepStrictEqual(r.last, { selector: false, text: false });
});

await check('[W2] lastError is cleared by a later successful check: a timeout after one names no lastError', async () => {
  const restore = probeSequence(10, [{ $throw: 'Frame with ID 0 was removed.' }, { selector: false, text: false }]);
  const i = fake.log.length;
  let r;
  try {
    r = await waited(waitFor(10, { text: 'X', timeoutMs: 500, paint: false }));
  } finally {
    restore();
  }
  assert.ok(pageCallsSince(fake, i, 'waitProbe').length >= 3, 'the error and a check after it never ran');
  assert.strictEqual(r.error, 'timed out after 500ms waiting for text "X"');
  assert.ok(!('lastError' in r), `lastError kept after a check went through: ${r.lastError}`);
  assert.deepStrictEqual(r.last, { selector: false, text: false });
});

await check('[W2] errors in between are polled through: a page that answers in the end is matched', async () => {
  const restore = probeSequence(6, [{ $throw: 'Frame with ID 0 was removed.' }, { $throw: 'Cannot access contents' }, { text: true }]);
  const i = fake.log.length;
  let r;
  try {
    r = await waited(waitFor(6, { text: 'X', timeoutMs: 2000, paint: false }));
  } finally {
    restore();
  }
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(pageCallsSince(fake, i, 'waitProbe').length, 3, 'not polled through the two errors');
});

await check('[W2] a tab that closes ends the wait at once with Chrome\'s gone-tab error', async () => {
  forTab('waitProbe', 7, { text: false });
  const t0 = Date.now();
  const pending = waited(waitFor(7, { text: 'X', timeoutMs: 20000, paint: false }));
  await sleep(300);
  fake.removeTab(7);
  const r = await pending;
  assert.match(String(r.error), /No tab with id: 7|tab 7 no longer exists/);
  assert.ok(Date.now() - t0 < 2000, 'waited on a closed tab');
});

await check('[W2] the url condition is read from the tab, no probe needed', async () => {
  const i = fake.log.length;
  const r = await waited(waitFor(8, { urlContains: 'site8.example', timeoutMs: 1000, paint: false }));
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.matched, 'url containing "site8.example"');
  assert.deepStrictEqual(pageCallsSince(fake, i, 'waitProbe'), []);
});

await check('[R6-JS-7] [TG2] a bad ref is refused as `bad ref: <ref>`, also beside text or url_contains; nothing probed', async () => {
  for (const p of [{ ref: 'abc' }, { ref: 'abc', text: 'Saved' }, { ref: 'x', urlContains: 'site' }]) {
    const i = fake.log.length;
    const r = await waited(waitFor(10, { ...p, timeoutMs: 1000 }));
    assert.strictEqual(r.error, `bad ref: ${p.ref}`, JSON.stringify(p));
    assert.deepStrictEqual(pageCallsSince(fake, i, 'waitProbe'), [], 'the wait ran without its ref');
  }
});

await check('wait: a call with nothing to wait for is refused', async () => {
  const r = await waited(waitFor(9, { timeoutMs: 1000 }));
  assert.strictEqual(r.error, 'wait_for needs selector, ref, text or url_contains');
});

finish('services-wait');
