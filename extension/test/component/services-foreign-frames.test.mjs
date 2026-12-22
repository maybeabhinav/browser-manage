// Run: node extension/test/component/services-foreign-frames.test.mjs
// services/foreign-frames.js through dispatch on FakeChrome: which calls may remove another extension's frames when they
// block the debugger (platform/cdp.js C11), and that each of those says so (FF1). Swept over every contract action, so a
// new one that removes frames shows up here.
import assert from 'node:assert';
import { FOREIGN_FRAME } from '../harness/fake-chrome.mjs';
import { dropWarning } from '../../src/services/foreign-frames.js';
import { startWorker, check, finish, samplePayloads, someTabs } from './dispatch-kit.mjs';

const world = { tabs: someTabs(5, 40), page: {} };
const { fake, call } = await startWorker(world);
const WARNING = 'removed 3 frame(s) of other extensions (aaaa, bbbb) so the debugger could attach; '
  + 'that extension may add them back';
const MAY_DROP = ['action click', 'action key', 'action scroll', 'action type', 'runScript', 'screenshot', 'uploadFiles'];

const nameOf = (action, p) => (action === 'action' ? `action ${p.action}` : action);
const drops = since => fake.log.slice(since).filter(e => e.fn === 'dropForeignFrames').length;
// fn with the debugger refused over frames of two extensions; attaches: what each attach answers (the last repeating)
async function blocked(fn, attaches = [FOREIGN_FRAME]) {
  const left = [...attaches];
  world.errors = { get 'debugger.attach'() { return left.length > 1 ? left.shift() : left[0]; } };
  Object.assign(world.page, { countForeignFrames: 3, dropForeignFrames: ['aaaa', 'bbbb', 'aaaa'] });
  try {
    return await fn();
  } finally {
    delete world.errors;
    delete world.page.countForeignFrames;
    delete world.page.dropForeignFrames;
  }
}

await check('[FF1] only input, run_script, upload and screenshot remove frames; every other action leaves them', async () => {
  const dropped = new Set();
  for (const [action, p] of samplePayloads(6)) {
    const i = fake.log.length;
    await blocked(() => call(action, p));
    if (drops(i)) dropped.add(nameOf(action, p));
  }
  assert.deepStrictEqual([...dropped].sort(), MAY_DROP);
});

await check('[FF1] each of them says which frames went, on the debugger, on the fallback and in a failure', async () => {
  let tabId = 10; // one each: a session kept from the call before would need no attach
  for (const attaches of [[FOREIGN_FRAME, null], [FOREIGN_FRAME]]) {
    for (const [action, p] of samplePayloads(0).filter(([a, q]) => MAY_DROP.includes(nameOf(a, q)))) {
      const r = await blocked(() => call(action, { ...p, tabId: tabId++ }), attaches);
      assert.ok(r.warning?.endsWith(WARNING), `${nameOf(action, p)} (${attaches.length} attaches): ${JSON.stringify(r)}`);
    }
  }
});

await check('[FF1] a screenshot whose visible-window fallback throws still says which frames went', async () => {
  const r = await blocked(() => {
    world.errors['windows.get'] = 'No window with id: 1.';
    return call('screenshot', { tabId: 9 });
  });
  assert.deepStrictEqual(r, { error: 'No window with id: 1.', warning: WARNING });
});

await check('[FF1] the page can\'t make the warning long: 5 ids of at most 32 characters, then how many more', async () => {
  const id = k => String.fromCharCode(97 + k).repeat(32);
  const from = n => Array.from({ length: n }, (_, k) => id(k));
  const why = ' so the debugger could attach; that extension may add them back';
  assert.strictEqual(dropWarning(from(5)), `removed 5 frame(s) of other extensions (${from(5).join(', ')})${why}`);
  assert.strictEqual(dropWarning([...from(7), id(0)]), `removed 8 frame(s) of other extensions (${from(5).join(', ')} and 2 more)${why}`);
  assert.strictEqual(dropWarning([id(0) + 'x'.repeat(1e6)]), `removed 1 frame(s) of other extensions (${id(0)})${why}`);
});

await check('[FF1] a call\'s own warning stays, before it; a call that removed nothing has none', async () => {
  const click = { tabId: 8, action: 'click', selector: '#b', wait: 0 };
  const own = (await blocked(() => { world.page.dropForeignFrames = []; return call('action', click); })).warning;
  assert.ok(own && !own.includes('removed'), own);
  assert.strictEqual((await blocked(() => call('action', click))).warning, `${own}; ${WARNING}`);
  assert.strictEqual((await call('runScript', { tabId: 8, code: '1' })).warning, undefined);
});

finish('services-foreign-frames.test');
