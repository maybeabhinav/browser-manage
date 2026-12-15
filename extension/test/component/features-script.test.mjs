// Run: node extension/test/component/features-script.test.mjs
// features/script.js (architecture.md §2.1 L3: runScript, getScriptInfo) through dispatch on FakeChrome. A script runs only on a
// host the popup's allowlist allows, checked from the tab's URL before anything runs and again in the page right
// before the script (the tab may have navigated meanwhile, or while a frozen tab was being woken: SC1), and watched from
// that check until the script is sent (a navigation between the two evaluations: R6-JS-RACE); the page-eval
// fallback (no debugger) re-runs a script only for a parse error, never after its awaited value rejected (SC2, r5); the
// run log is written after the run and its failure never turns a finished run into an error (SC3, M15); the log's
// read-modify-write is serialized (SC4). SE1/PU4: no native-reachable action writes the allowlist.
import assert from 'node:assert';
import process from 'node:process';
import { FOREIGN_FRAME } from '../harness/fake-chrome.mjs';
import { startWorker, check, finish, sleep, text, someTabs, samplePayloads, NATIVE } from './dispatch-kit.mjs';

const world = { tabs: someTabs(5, 16) };
const { fake, call } = await startWorker(world);

const unhandled = [];
process.on('unhandledRejection', e => { unhandled.push(e?.message ?? String(e)); });

// What the popup does: write the allowlist (storage.onChanged tells the worker)
const allow = list => fake.chrome.storage.local.set({ scriptAllowlist: list });
const NOT_ALLOWED = h => `Domain '${h}' is not in the script allowlist. `
  + 'Add it from the extension popup (Script allowlist).';
const NAVIGATED = 'tab navigated to a non-allowlisted domain';
const host = id => `site${id}.example`;
// Calls of the user's code as it was given (the first try always sends it as is: the goldens pin that)
const scriptEvals = since => fake.log.slice(since).filter(e => e.fn === 'scriptEval');
const pageEvals = since => fake.log.slice(since).filter(e => e.fn === 'pageEval');
// Page-changing evaluates after the first try of the script: retries (read-only probes don't count)
const evaluatesAfterFirst = since => {
  const log = fake.log.slice(since);
  const first = log.findIndex(e => e.fn === 'scriptEval');
  return first < 0 ? [] : log.slice(first + 1).filter(e => e.method === 'Runtime.evaluate' && e.mutating);
};
const scriptLog = () => fake.state.storage.local.scriptLog ?? [];
async function untilHeld(names, ms = 5000) {
  for (let t = 0; t < ms; t += 1) {
    if (names.some(n => fake.held(n) > 0)) return;
    await sleep(1);
  }
  throw new Error(`no call reached ${names.join(' or ')}`);
}

await check('[SC1] a host off the allowlist is refused before anything runs; the refusal is logged', async () => {
  await allow(['other.example']);
  const i = fake.log.length;
  const r = await call('runScript', { tabId: 5, code: '6 * 7' });
  assert.strictEqual(text(r), text({ error: NOT_ALLOWED(host(5)), allowlist: ['other.example'] }));
  const reached = fake.log.slice(i).filter(e => e.api.startsWith('debugger.') || e.api === 'scripting.executeScript');
  assert.deepStrictEqual(reached, []);
  assert.deepStrictEqual({ ...scriptLog().at(-1), ts: 0 },
    { ts: 0, tabId: 5, url: `https://${host(5)}/page`, code: '6 * 7', ok: false, error: 'domain not allowlisted' });
});

await check('[SC1] re-checked in the page: a tab that left the allowlist after the URL check is refused', async () => {
  await allow([host(6)]);
  fake.hold('debugger.attach');
  const i = fake.log.length;
  const run = call('runScript', { tabId: 6, code: '6 * 7' });
  try {
    await untilHeld(['debugger.attach']);
    fake.navigate(6, 'https://evil.example/x');
  } finally {
    fake.release('debugger.attach');
  }
  assert.strictEqual(text(await run), text({ error: NAVIGATED }));
  assert.deepStrictEqual(scriptEvals(i), [], 'the script ran on the other host');
});

await check('[SC1] ... on the page-eval fallback too (the debugger blocked): refused, nothing evaluated', async () => {
  await allow([host(7)]);
  world.errors = { 'debugger.attach': FOREIGN_FRAME };
  world.page = { anonymous: 'evil.example' };
  fake.hold('scripting.executeScript');
  const i = fake.log.length;
  const run = call('runScript', { tabId: 7, code: '6 * 7' });
  try {
    await untilHeld(['scripting.executeScript']);
    fake.navigate(7, 'https://evil.example/x');
  } finally {
    fake.release('scripting.executeScript');
  }
  try {
    assert.strictEqual(text(await run), text({ error: NAVIGATED, mode: 'page-eval' }));
    assert.deepStrictEqual(pageEvals(i), [], 'the script ran on the other host');
  } finally {
    delete world.errors;
    delete world.page;
  }
});

await check('[SC1] ... and one that left it while the frozen tab was woken is refused after the wake', async () => {
  await allow([host(8)]);
  world.page = { taskProbe: { $seq: [false, false, true] } };
  fake.hold('Page.setWebLifecycleState');
  const i = fake.log.length;
  const run = call('runScript', { tabId: 8, code: '6 * 7' });
  try {
    await untilHeld(['Page.setWebLifecycleState']);
    fake.navigate(8, 'https://evil.example/x');
  } finally {
    fake.release('Page.setWebLifecycleState');
  }
  try {
    const r = await run;
    assert.strictEqual(r.error, NAVIGATED, text(r));
    assert.deepStrictEqual(scriptEvals(i), [], 'the script ran on the other host');
  } finally {
    delete world.page;
  }
});

await check('[SC1] [R6-JS-RACE] a navigation between the in-page host check and the script is refused; no script sent', async () => {
  await allow([host(14)]);
  fake.hold('Runtime.evaluate');
  const i = fake.log.length;
  const run = call('runScript', { tabId: 14, code: '6 * 7' });
  try {
    await untilHeld(['Runtime.evaluate']);
    assert.strictEqual(fake.log.at(-1).fn, 'hostname', 'the first evaluate is not the in-page host check');
    fake.release('Runtime.evaluate', 1);
    // The host was read (allowed); the frozen-tab probe is next, and the tab navigates away before the script
    await untilHeld(['Runtime.evaluate']);
    fake.navigate(14, 'https://evil.example/x');
  } finally {
    fake.release('Runtime.evaluate');
  }
  assert.strictEqual(text(await run), text({ error: NAVIGATED }));
  assert.deepStrictEqual(scriptEvals(i), [], 'the script ran on the other host');
});

await check('[SC1] [R6-JS-RACE] ... on the page-eval fallback too: a navigation right after its host check is refused', async () => {
  await allow([host(15)]);
  world.errors = { 'debugger.attach': FOREIGN_FRAME };
  // The in-page host check answers the allowed host (it ran before the navigation)
  world.page = { anonymous: host(15) };
  fake.hold('scripting.executeScript');
  const i = fake.log.length;
  const run = call('runScript', { tabId: 15, code: '6 * 7' });
  try {
    await untilHeld(['scripting.executeScript']);
    fake.release('scripting.executeScript', 1);
    fake.navigate(15, 'https://evil.example/x');
    await sleep(5);
  } finally {
    fake.release('scripting.executeScript');
  }
  try {
    assert.strictEqual(text(await run), text({ error: NAVIGATED, mode: 'page-eval' }));
    assert.deepStrictEqual(pageEvals(i), [], 'the script ran on the other host');
  } finally {
    delete world.errors;
    delete world.page;
  }
});

await check('[SC2] page-eval: a rejected awaited value (json()\'s SyntaxError) is reported, never re-run', async () => {
  await allow(['*']);
  const err = 'SyntaxError: Unexpected token \'<\', "<!doctype "... is not valid JSON';
  world.errors = { 'debugger.attach': FOREIGN_FRAME };
  world.page = { pageEval: { ok: false, err } };
  const i = fake.log.length;
  try {
    const r = await call('runScript', { tabId: 9, code: 'await fetch("/api").then(r => r.json())' });
    assert.strictEqual(text(r), text({ error: err, mode: 'page-eval' }));
    assert.strictEqual(pageEvals(i).length, 1, 'the script was run twice');
  } finally {
    delete world.errors;
    delete world.page;
  }
});

await check('[SC2] CDP: a rejected awaited value is not retried, a top-level return (parse error) is', async () => {
  const err = 'SyntaxError: Unexpected token \'<\', "<!doctype "... is not valid JSON';
  world.page = { scriptEval: { $throw: err } };
  let i = fake.log.length;
  try {
    const rejected = await call('runScript', { tabId: 10, code: 'await fetch("/a").then(r => r.json())' });
    assert.strictEqual(text(rejected), text({ error: err }));
    assert.strictEqual(scriptEvals(i).length, 1);
    assert.deepStrictEqual(evaluatesAfterFirst(i), [], 'the script was run again');
    world.page = { scriptEval: { $seq: [{ $throw: 'SyntaxError: Illegal return statement' }, 42] } };
    i = fake.log.length;
    const r = await call('runScript', { tabId: 10, code: 'return 42' });
    assert.notStrictEqual(r.error, 'SyntaxError: Illegal return statement', text(r));
    assert.strictEqual(evaluatesAfterFirst(i).length, 1, 'a parse error is retried once, as a function body');
  } finally {
    delete world.page;
  }
});

await check('[SC3] a failed run-log write never turns a finished run into an error (debugger, page-eval)', async () => {
  world.errors = { 'storage.local.set': 'QUOTA_BYTES quota exceeded' };
  try {
    const viaDebugger = await call('runScript', { tabId: 11, code: '1 + 1' });
    assert.strictEqual(text(viaDebugger), text({ result: 2, type: 'number' }));
    world.errors['debugger.attach'] = FOREIGN_FRAME;
    const inPage = await call('runScript', { tabId: 12, code: '1' });
    assert.strictEqual(text(inPage), text({ result: 1, type: 'number', mode: 'page-eval' }));
  } finally {
    delete world.errors;
  }
  await sleep(100);
  assert.deepStrictEqual(unhandled, []);
});

await check('[SC3] ... nor a refusal into the storage error: the refusal still names the allowlist', async () => {
  await allow(['other.example']);
  world.errors = { 'storage.local.set': 'QUOTA_BYTES quota exceeded' };
  try {
    assert.strictEqual(text(await call('runScript', { tabId: 13, code: '1' })),
      text({ error: NOT_ALLOWED(host(13)), allowlist: ['other.example'] }));
  } finally {
    delete world.errors;
  }
  await allow(['*']);
  await sleep(100);
  assert.deepStrictEqual(unhandled, []);
});

await check('[SC4] two runs at once both land in the run log (its read-modify-write is serialized)', async () => {
  const before = scriptLog().length;
  fake.hold('storage.local.set');
  let runs;
  try {
    runs = Promise.all([['first', 14], ['second', 15]].map(([code, tabId]) => call('runScript', { tabId, code })));
    await untilHeld(['storage.local.set']);
    await sleep(500);
  } finally {
    fake.release('storage.local.set');
  }
  assert.deepStrictEqual((await runs).map(r => r.type), ['number', 'number']);
  await sleep(100);
  const codes = scriptLog().slice(before).map(e => e.code).sort();
  assert.deepStrictEqual(codes, ['first', 'second'], 'a run\'s log entry was lost');
  assert.deepStrictEqual((await call('getScriptInfo')).recent.slice(-2).map(e => e.code).sort(), ['first', 'second']);
});

await check('[SE1] [PU4] no native-reachable action writes the allowlist, even one given scriptAllowlist', async () => {
  const list = [host(5), host(16)];
  await allow(list);
  const i = fake.log.length;
  for (const [action, p] of samplePayloads(16)) await call(action, { ...p, scriptAllowlist: ['*'] }, NATIVE);
  const writes = fake.log.slice(i).filter(e => (e.api === 'storage.local.set' || e.api === 'storage.local.remove')
    && e.args?.[0]?.includes('scriptAllowlist'));
  assert.deepStrictEqual(writes, []);
  assert.deepStrictEqual(fake.state.storage.local.scriptAllowlist, list);
  assert.deepStrictEqual((await call('getScriptInfo')).allowlist, list);
});

finish('features-script.test');
