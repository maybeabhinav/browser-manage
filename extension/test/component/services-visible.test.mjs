// Run: node extension/test/component/services-visible.test.mjs
// services/visible.js and services/viewport.js (architecture.md §2.1 L2, §3.3) on FakeChrome: two modes that live in a pinned
// debugger session. setVisible(tabId, { ms }) turns fake visible mode on (ms > 0: spoofed visibility, focus emulation,
// a tiny screencast) or off (ms = 0); setViewport(tabId, { width, height, dpr, mobile } | { reset }) emulates a viewport.
// Each runs one change at a time per tab (serialByKey) and records its mode only after the step it depends on.
// Invariants V1–V2, VP1.
import assert from 'node:assert';
import { start, someTabs, check, finish, flush, sleep, wire, calls, methodsSince, pageCallsSince, attachedNow } from './platform-kit.mjs';

const world = { tabs: someTabs(1, 12), page: {}, cdp: {} };
const { fake } = start(world);
const visible = await import('../../src/services/visible.js');
const viewport = await import('../../src/services/viewport.js');
const { IDLE_DETACH_MS } = await import('../../src/gen/contract.js');
await flush(40);

const STILL_SPOOFED = 'the page may still think it is visible (undoing the spoof failed); reload it to be sure';
const attached = t => attachedNow(fake, t);
const attaches = t => calls(fake, 'debugger.attach', t).length;

await check('[V1] the mode is recorded only once its pin is in', async () => {
  fake.hold('debugger.attach');
  const on = visible.setVisible(1, { ms: 60000 });
  try {
    await flush(10);
    assert.strictEqual(visible.isVisibleMode(1), false, 'recorded before the pin\'s attach went through');
  } finally {
    fake.release('debugger.attach');
  }
  const r = wire(await on);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.visible, true);
  assert.strictEqual(visible.isVisibleMode(1), true);
  assert.strictEqual(fake.tab(1).autoDiscardable, false, 'the tab can still be discarded');
  await visible.setVisible(1, { ms: 0 });
  assert.strictEqual(visible.isVisibleMode(1), false);
  assert.strictEqual(fake.tab(1).autoDiscardable, true, 'autoDiscardable not restored');
});

await check('[V1] a pin that fails records nothing', async () => {
  world.errors = { 'debugger.attach': 'Cannot access a chrome-extension:// URL of different extension' };
  let r;
  try {
    r = wire(await visible.setVisible(2, { ms: 60000 }));
  } finally {
    delete world.errors;
  }
  assert.strictEqual(typeof r.error, 'string', JSON.stringify(r));
  assert.strictEqual(visible.isVisibleMode(2), false);
});

await check('[V1] a failure after the pin undoes the spoof and the screencast, and ends the pin', async () => {
  world.cdp['Page.startScreencast'] = { $byTab: { 3: { $error: 'screencast refused' } } };
  const i = fake.log.length;
  let r;
  try {
    r = wire(await visible.setVisible(3, { ms: 60000 }));
  } finally {
    delete world.cdp['Page.startScreencast'];
  }
  assert.match(String(r.error), /screencast refused/);
  assert.strictEqual(visible.isVisibleMode(3), false);
  const sent = methodsSince(fake, i);
  const added = sent.indexOf('Page.addScriptToEvaluateOnNewDocument');
  assert.ok(added >= 0, `the spoof script was never added: ${sent}`);
  assert.ok(sent.indexOf('Page.removeScriptToEvaluateOnNewDocument') > added, `the spoof script stayed: ${sent}`);
  assert.ok(sent.lastIndexOf('Page.stopScreencast') > sent.indexOf('Page.startScreencast'), `no screencast stop: ${sent}`);
  await flush();
  assert.ok(!attached(3), 'the pin outlived the failure');
  assert.strictEqual(fake.tab(3).autoDiscardable, true);
});

await check('[V1] while another pin keeps the session, the failed mode still undoes its spoof and screencast', async () => {
  const { pin, unpin } = await import('../../src/platform/cdp.js');
  await pin(4, 'capture');
  world.cdp['Page.startScreencast'] = { $byTab: { 4: { $error: 'screencast refused' } } };
  const i = fake.log.length;
  try {
    await visible.setVisible(4, { ms: 60000 });
  } finally {
    delete world.cdp['Page.startScreencast'];
  }
  const sent = methodsSince(fake, i);
  assert.ok(sent.includes('Page.removeScriptToEvaluateOnNewDocument'), String(sent));
  assert.ok(pageCallsSince(fake, i, 'unspoof').length >= 1, 'the live page was not unspoofed');
  assert.ok(attached(4), 'the capture\'s pin went with the failed mode');
  unpin(4, 'capture');
});

await check('[V2] stop says so when the live page could not be unspoofed', async () => {
  await visible.setVisible(5, { ms: 60000 });
  world.page.unspoof = { $byTab: { 5: { $throw: 'Execution context was destroyed.' } } };
  let r;
  try {
    r = wire(await visible.setVisible(5, { ms: 0 }));
  } finally {
    delete world.page.unspoof;
  }
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.visible, false);
  assert.strictEqual(r.warning, STILL_SPOOFED);
});

await check('[V2] stop says so when the spoof script could not be removed', async () => {
  await visible.setVisible(6, { ms: 60000 });
  world.cdp['Page.removeScriptToEvaluateOnNewDocument'] = { $byTab: { 6: { $error: 'No script with given id' } } };
  let r;
  try {
    r = wire(await visible.setVisible(6, { ms: 0 }));
  } finally {
    delete world.cdp['Page.removeScriptToEvaluateOnNewDocument'];
  }
  assert.strictEqual(r.warning, STILL_SPOOFED);
});

await check('[V2] a clean stop reports no warning, and stopping twice says it was not on', async () => {
  await visible.setVisible(7, { ms: 60000 });
  const r = wire(await visible.setVisible(7, { ms: 0 }));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.visible, false);
  assert.strictEqual(r.stopped, true);
  assert.ok(!('warning' in r), r.warning);
  await flush();
  assert.ok(!attached(7), 'the mode\'s pin outlived its stop');
  const again = wire(await visible.setVisible(7, { ms: 0 }));
  assert.deepStrictEqual([again.ok, again.visible, again.note], [true, false, 'visible mode was not on']);
});

await check('[VP1] two first sets at once pin once: one reset ends the emulation and the session', async () => {
  const [a, b] = await Promise.all([viewport.setViewport(8, { width: 800, height: 600 }), viewport.setViewport(8, { width: 1024, height: 768 })]);
  assert.strictEqual(wire(a).ok, true, JSON.stringify(wire(a)));
  assert.strictEqual(wire(b).ok, true, JSON.stringify(wire(b)));
  assert.strictEqual(attaches(8), 1);
  assert.deepStrictEqual(viewport.getViewportOverride(8), { width: 1024, height: 768, dpr: 1, mobile: false });
  await sleep(IDLE_DETACH_MS + 1000);
  assert.ok(attached(8), 'the emulation\'s session was dropped for idleness');
  const reset = wire(await viewport.setViewport(8, { reset: true }));
  assert.strictEqual(reset.ok, true);
  await flush();
  assert.ok(!attached(8), 'one reset left a second pin behind');
  assert.strictEqual(viewport.getViewportOverride(8), null);
});

await check('[VP1] a second first set that fails does not take the first one\'s pin with it', async () => {
  world.cdp['Emulation.setDeviceMetricsOverride'] = { $byTab: { 9: { $seq: [{}, { $error: 'emulation refused' }] } } };
  let a, b;
  try {
    [a, b] = await Promise.all([viewport.setViewport(9, { width: 800, height: 600 }), viewport.setViewport(9, { width: 1024, height: 768 })]);
  } finally {
    delete world.cdp['Emulation.setDeviceMetricsOverride'];
  }
  assert.strictEqual(wire(a).ok, true, JSON.stringify(wire(a)));
  assert.match(String(wire(b).error), /emulation refused/);
  assert.deepStrictEqual(viewport.getViewportOverride(9), { width: 800, height: 600, dpr: 1, mobile: false });
  await sleep(IDLE_DETACH_MS + 1000);
  assert.ok(attached(9), 'the first set\'s emulation lost its pin');
  await viewport.setViewport(9, { reset: true });
  await flush();
  assert.ok(!attached(9));
});

await check('[R8-F4] [VP1] a first set that fails while a capture holds the session leaves no emulation behind', async () => {
  const cdp = await import('../../src/platform/cdp.js');
  await cdp.pin(11, 'capture');
  const sent = [];
  const { sendCommand } = fake.chrome.debugger;
  fake.chrome.debugger.sendCommand = (t, method, params) => {
    if (method.startsWith('Emulation.')) sent.push([method, params?.enabled]);
    return sendCommand(t, method, params);
  };
  let r;
  world.page.measure = { $throw: 'Error: Execution context was destroyed.' };
  try {
    r = wire(await viewport.setViewport(11, { width: 390, height: 844, mobile: true }));
  } finally {
    delete world.page.measure;
    fake.chrome.debugger.sendCommand = sendCommand;
  }
  assert.match(String(r.error), /Execution context was destroyed/, 'the set\'s own error is the answer');
  assert.deepStrictEqual(sent, [['Emulation.setDeviceMetricsOverride', undefined], ['Emulation.setTouchEmulationEnabled', true],
    ['Emulation.clearDeviceMetricsOverride', undefined], ['Emulation.setTouchEmulationEnabled', false]]);
  assert.strictEqual(viewport.getViewportOverride(11), null);
  assert.ok(attached(11), 'the capture\'s session went with the failed set');
  cdp.unpin(11, 'capture');
});

await check('[R8-B3] [VP1] a first set the user cancels (the debugger bar) does not leave the debugger attached', async () => {
  fake.hold('Emulation.setDeviceMetricsOverride');
  const set = viewport.setViewport(12, { width: 390, height: 844 });
  await flush(10);
  fake.state.attached.delete(12);
  fake.events.debuggerDetach.fire({ tabId: 12 }, 'canceled_by_user');
  fake.release('Emulation.setDeviceMetricsOverride');
  assert.strictEqual(typeof wire(await set).error, 'string');
  await flush();
  assert.ok(!attached(12), 'the cleanup\'s own session stayed');
});

await check('[R9-J4] [VP1] ending the emulation turns touch off even when clearing the size fails (a failed set\'s cleanup, and reset)', async () => {
  const cdp = await import('../../src/platform/cdp.js');
  await cdp.pin(4, 'capture');
  const touch = [];
  const { sendCommand } = fake.chrome.debugger;
  fake.chrome.debugger.sendCommand = (t, method, params) => {
    if (method === 'Emulation.setTouchEmulationEnabled') touch.push(params.enabled);
    return sendCommand(t, method, params);
  };
  world.cdp['Emulation.clearDeviceMetricsOverride'] = { $error: 'clear refused' };
  world.page.measure = { $throw: 'Error: Execution context was destroyed.' };
  try {
    assert.match(String(wire(await viewport.setViewport(4, { width: 390, height: 844, mobile: true })).error), /destroyed/);
    assert.deepStrictEqual(touch, [true, false], 'touch emulation stayed on after the failed set');
    delete world.page.measure;
    assert.strictEqual(wire(await viewport.setViewport(4, { width: 390, height: 844, mobile: true })).ok, true);
    assert.match(String(wire(await viewport.setViewport(4, { reset: true })).error), /clear refused/, 'reset still says what failed');
    assert.strictEqual(touch.at(-1), false);
  } finally {
    fake.chrome.debugger.sendCommand = sendCommand;
    delete world.page.measure;
    delete world.cdp['Emulation.clearDeviceMetricsOverride'];
    await viewport.setViewport(4, { reset: true });
    cdp.unpin(4, 'capture');
  }
});

await check('viewport: a viewport out of bounds is refused before any CDP call', async () => {
  const i = fake.log.length;
  const r = wire(await viewport.setViewport(10, { width: 40000, height: 600 }));
  assert.strictEqual(typeof r.error, 'string');
  assert.deepStrictEqual(methodsSince(fake, i), []);
  assert.strictEqual(attaches(10), 0);
});

finish('services-visible');
