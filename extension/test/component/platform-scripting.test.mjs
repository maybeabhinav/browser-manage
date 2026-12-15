// Run: node extension/test/component/platform-scripting.test.mjs
// platform/scripting.js (architecture.md §2.1 L1) on FakeChrome: the one owner of chrome.scripting. runInPage(tabId, fn, args,
// { ms, world }) runs a page function in the tab's main frame and answers its value; runInFrames does it in every frame.
// Both are bounded. Invariants S1–S2.
import assert from 'node:assert';
import { start, someTabs, check, finish, outcome, within, flush, calls } from './platform-kit.mjs';
import { DEFAULT_PAGE } from '../harness/fake-chrome.mjs';

const world = { tabs: someTabs(1, 5), page: {} };
const { fake } = start(world);
const { runInPage, runInFrames } = await import('../../src/platform/scripting.js');
const { TimeoutError, PageScriptError } = await import('../../src/core/errors.js');
const { CDP_MS } = await import('../../src/gen/contract.js');
await flush(40);

// Page functions, answered by name (fake-chrome's DEFAULT_PAGE, or world.page)
function pageText() { return null; }
function stuckInPage() { return null; }
function framesAnswer() { return null; }
function answersNull() { return null; }
const NOT_SCRIPTABLE = 'page returned nothing (not scriptable: browser/extension page?)';

await check('[S1] an empty injection result rejects with PageScriptError and BASE\'s text', async () => {
  const real = fake.chrome.scripting.executeScript;
  fake.chrome.scripting.executeScript = async () => [];
  let r;
  try {
    r = await outcome(runInPage(1, pageText, []));
  } finally {
    fake.chrome.scripting.executeScript = real;
  }
  assert.ok(r.error instanceof PageScriptError, `not a PageScriptError: ${r.error ?? JSON.stringify(r.value)}`);
  assert.strictEqual(r.error.message, NOT_SCRIPTABLE);
});

await check('[S1] a null answer, or a frame result without one, is no answer: PageScriptError with BASE\'s text', async () => {
  world.page.answersNull = null;
  const nulled = await outcome(runInPage(1, answersNull, []));
  assert.ok(nulled.error instanceof PageScriptError, `null passed as an answer: ${nulled.error ?? JSON.stringify(nulled.value)}`);
  assert.strictEqual(nulled.error.message, NOT_SCRIPTABLE);
  const real = fake.chrome.scripting.executeScript;
  fake.chrome.scripting.executeScript = async () => [{ frameId: 0 }];
  let bare;
  try {
    bare = await outcome(runInPage(1, pageText, []));
  } finally {
    fake.chrome.scripting.executeScript = real;
  }
  assert.ok(bare.error instanceof PageScriptError, `not a PageScriptError: ${bare.error ?? JSON.stringify(bare.value)}`);
  assert.strictEqual(bare.error.message, NOT_SCRIPTABLE);
});

await check('[S1] a page that answers comes back as answered, in the world asked for', async () => {
  const tab = fake.tab(2);
  const v = await runInPage(2, pageText, [{ selector: '#a' }], { world: 'ISOLATED' });
  assert.deepStrictEqual(v, DEFAULT_PAGE.pageText({ tab }));
  const [entry] = calls(fake, 'scripting.executeScript').slice(-1);
  assert.deepStrictEqual([entry.fn, entry.world, entry.args, entry.allFrames], ['pageText', 'ISOLATED', [{ selector: '#a' }], false]);
  world.page.framesAnswer = { $byTab: { 2: 0, 3: '' } };
  assert.strictEqual(await runInPage(2, framesAnswer, []), 0, 'a falsy answer is an answer');
  assert.strictEqual(await runInPage(3, framesAnswer, []), '');
});

await check('[S2] a page function that never answers rejects with TimeoutError at its ms', async () => {
  world.page.stuckInPage = { $hang: true };
  const t0 = Date.now();
  const r = await within(runInPage(1, stuckInPage, [], { ms: 300 }), 3000);
  const took = Date.now() - t0;
  assert.ok(r.error instanceof TimeoutError, `not a TimeoutError: ${r.error}`);
  assert.ok(took >= 300 && took < 400, `gave up after ${took}ms`);
});

await check('[S2] without ms the bound is CDP_MS', async () => {
  const t0 = Date.now();
  const r = await within(runInPage(4, stuckInPage, []), CDP_MS * 2);
  const took = Date.now() - t0;
  assert.ok(r.error instanceof TimeoutError);
  assert.ok(took >= CDP_MS && took < CDP_MS + 200, `gave up after ${took}ms`);
});

await check('[S2] runInFrames is bounded too; it answers one result per frame', async () => {
  const t0 = Date.now();
  const r = await within(runInFrames(1, stuckInPage, [], { ms: 300 }), 3000);
  assert.ok(r.error instanceof TimeoutError, `not a TimeoutError: ${r.error}`);
  assert.ok(Date.now() - t0 < 400);
  world.page.framesAnswer = 'frame says hi';
  assert.deepStrictEqual(await runInFrames(5, framesAnswer, []), ['frame says hi']);
  const [entry] = calls(fake, 'scripting.executeScript').slice(-1);
  assert.strictEqual(entry.allFrames, true);
});

await check('scripting: a page that refuses scripts rejects with Chrome\'s reason', async () => {
  world.scriptingError = 'Cannot access contents of url "chrome://settings/".';
  let r;
  try {
    r = await outcome(runInPage(1, pageText, []));
  } finally {
    delete world.scriptingError;
  }
  assert.match(String(r.error?.message), /Cannot access contents of url/);
});

finish('platform-scripting');
