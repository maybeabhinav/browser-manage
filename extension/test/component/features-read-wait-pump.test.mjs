// Run: node extension/test/component/features-read-wait-pump.test.mjs
// waitFor's frame pump (features/read.js → services/wait.js, architecture.md §2.1 L2–L3) through dispatch on FakeChrome. A hidden
// tab paints no frames of its own, so wait_for pumps one per poll (paint, default on); never into the active tab of the
// focused window (it paints already), nor with paint=false. Here the debugger refuses every attach, so nothing gets
// painted (`painted: false`), and the pumping stops after 3 failures in a row instead of asking on every poll. Ported
// from BASE's registry.test.mjs.
import assert from 'node:assert';
import { startWorker, check, finish, calls, text } from './dispatch-kit.mjs';

// Pumps in a row that failed before wait_for stops asking (services/wait.js PUMP_MAX_FAILURES)
const PUMP_MAX_FAILURES = 3;
const world = {
  windows: [{ id: 1, focused: true }],
  tabs: [
    { id: 5, url: 'https://site5.example/page', title: 'Hidden', windowId: 1, active: false },
    { id: 9, url: 'https://site9.example/page', title: 'In front', windowId: 1, active: true },
  ],
  errors: { 'debugger.attach': 'refused in test' },
};
const { fake, call } = await startWorker(world);

// A wait that never matches (timeoutMs 1000: five polls 200 ms apart), and the attaches it made to its tab
async function waitNever(tabId, extra = {}) {
  const i = fake.log.length;
  const r = await call('waitFor', { tabId, urlContains: 'never', timeoutMs: 1000, ...extra });
  assert.strictEqual(r.error, 'timed out after 1000ms waiting for url containing "never"', text(r));
  assert.strictEqual(r.painted, false, text(r));
  return calls(fake, 'debugger.attach', tabId).filter(e => fake.log.indexOf(e) >= i).length;
}

await check(`a hidden tab gets a frame pumped per poll; a refused debugger stops the pumps after ${PUMP_MAX_FAILURES} failures`, async () => {
  assert.strictEqual(await waitNever(5), PUMP_MAX_FAILURES);
});

await check('paint=false pumps no frames into a hidden tab', async () => {
  assert.strictEqual(await waitNever(5, { paint: false }), 0);
});

await check('the active tab of the focused window paints its own frames: no pump', async () => {
  assert.strictEqual(await waitNever(9), 0);
});

finish('features-read-wait-pump.test');
