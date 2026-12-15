// Run: node extension/test/component/platform-cdp-missing.test.mjs
// platform/cdp.js in a browser without chrome.debugger (architecture.md §2.1 C10, Firefox-based ones): every entry that needs it
// rejects with DebuggerUnavailableError('missing'), which classify turns into BASE's refusal with unsupported: true;
// subscriptions are no-ops.
import assert from 'node:assert';
import { start, someTabs, check, finish, outcome, flush, sameJson, wire } from './platform-kit.mjs';

const { fake } = start({ debugger: 'none', tabs: someTabs(1, 3) });
const cdp = await import('../../src/platform/cdp.js');
const { DebuggerUnavailableError, classify } = await import('../../src/core/errors.js');
await flush(40);

const isMissing = e => e instanceof DebuggerUnavailableError && e.reason === 'missing';

await check('[C10] HAS_DEBUGGER is false without the API', () => {
  assert.strictEqual(fake.chrome.debugger, undefined);
  assert.strictEqual(cdp.HAS_DEBUGGER, false);
});

await check('[C10] withDebugger rejects with DebuggerUnavailableError(\'missing\') and never runs fn', async () => {
  let ran = false;
  const r = await outcome(cdp.withDebugger(1, async () => { ran = true; }));
  assert.ok(isMissing(r.error), `got ${r.error}`);
  assert.strictEqual(ran, false);
  const kept = await outcome(cdp.withDebugger(1, async () => { ran = true; }, { keep: false, allowDialog: true }));
  assert.ok(isMissing(kept.error));
  assert.strictEqual(ran, false);
});

await check('[C10] pin and sendDebuggerCommand reject the same way', async () => {
  assert.ok(isMissing((await outcome(cdp.pin(1, 'capture'))).error));
  assert.ok(isMissing((await outcome(cdp.sendDebuggerCommand(1, 'Runtime.enable', {}))).error));
});

await check('[C10] subscriptions and unpin are no-ops; no dialog is known', () => {
  const off = cdp.onDebuggerEvent(() => {});
  assert.strictEqual(typeof off, 'function');
  assert.doesNotThrow(off);
  assert.doesNotThrow(() => (cdp.onDebuggerDetach ?? cdp.onDetach)(() => {}));
  assert.doesNotThrow(() => cdp.unpin(1, 'capture'));
  assert.ok(!cdp.getDialog(1));
  assert.doesNotThrow(() => cdp.onLeftoverCleanup('0'));
});

await check('[C10] the refusal reaches the agent as BASE\'s text with unsupported: true', async () => {
  const r = await outcome(cdp.withDebugger(2, async () => {}));
  sameJson(wire(classify(r.error, 'reload')), { error: 'reload needs the debugger, which this browser doesn\'t have', unsupported: true });
});

finish('platform-cdp-missing');
