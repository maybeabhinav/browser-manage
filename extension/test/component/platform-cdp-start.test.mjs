// Run: node extension/test/component/platform-cdp-start.test.mjs
// platform/cdp.js at worker start (architecture.md §2.1 C9): Chrome may have kept this extension's attachments across a worker
// restart, with their infobar, emulation and screencast, which nothing in the new worker owns. Before the first session
// is acquired, every attached target gets the leftover cleanups modules registered (onLeftoverCleanup: visible mode's
// unspoof), then a detach. The world (tabs 1 and 2 attached) is installed by the static import below, before cdp.js loads.
import assert from 'node:assert';
import { fake, order } from './platform-cdp-start-world.mjs';
import { onLeftoverCleanup, pageCall, withDebugger } from '../../src/platform/cdp.js';
import { check, finish, flush } from './platform-kit.mjs';

// Registered at import, as a module's own registration is (before the worker's first turn)
function leftoverUndo() { return 'undone'; }
onLeftoverCleanup(pageCall(leftoverUndo));

await check('[C9] worker start: each leftover attachment gets the cleanups, then a detach, before the first acquire', async () => {
  assert.strictEqual(await withDebugger(3, cmd => cmd('Runtime.enable').then(() => 'first call')), 'first call');
  const firstAttach = order.indexOf('attach 3');
  assert.ok(firstAttach >= 0, `no attach of tab 3: ${order}`);
  for (const t of [1, 2]) {
    const cleanup = order.indexOf(`cleanup ${t}`), detach = order.indexOf(`detach ${t}`);
    assert.ok(cleanup >= 0, `no leftover cleanup on tab ${t}: ${order}`);
    assert.ok(detach > cleanup, `tab ${t} detached before its cleanup: ${order}`);
    assert.ok(detach < firstAttach, `tab ${t} detached after the first acquire: ${order}`);
  }
  assert.ok(!fake.state.attached.has(1) && !fake.state.attached.has(2), 'a leftover attachment survived');
});

await check('[C9] tabs that were not attached get neither a cleanup nor a detach', async () => {
  await flush();
  assert.ok(order.includes('detach 1') && order.includes('attach 3'), String(order));
  assert.ok(!order.includes('cleanup 4') && !order.includes('detach 4'), String(order));
  assert.ok(!order.includes('cleanup 3'), String(order));
});

finish('platform-cdp-start');
