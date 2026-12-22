// Run: node extension/test/component/platform-cdp.test.mjs
// platform/cdp.js (architecture.md §2.1 L1, §3.3) on FakeChrome: the one owner of chrome.debugger. One attachment per tab shared by
// every caller (refcounted), kept for IDLE_DETACH_MS after its last use unless pinned; pins per owner; JS dialogs known
// from the Page events; timeouts. Invariants C1–C8 (C9 worker start: platform-cdp-start.test.mjs; C10 no debugger API:
// platform-cdp-missing.test.mjs). withDebugger(tabId, fn(cmd), { keep, allowDialog }); cmd(method, params, ms, label).
import assert from 'node:assert';
import {
  start, someTabs, check, finish, outcome, within, sleep, flush, calls, attachedNow, sameJson, wire,
} from './platform-kit.mjs';
import { FOREIGN_FRAME, expressionName, expressionArgs } from '../harness/fake-chrome.mjs';

const world = { tabs: someTabs(1, 60), cdp: {}, page: {} };
const { fake, clock } = start(world);
const cdp = await import('../../src/platform/cdp.js');
const { TimeoutError, DebuggerUnavailableError, classify } = await import('../../src/core/errors.js');
const { CDP_MS, IDLE_DETACH_MS } = await import('../../src/gen/contract.js');
// Worker start (the reconcile of leftover attachments) is done before the checks
await flush(40);

const attaches = t => calls(fake, 'debugger.attach', t).length;
const detaches = t => calls(fake, 'debugger.detach', t).length;
const attached = t => attachedNow(fake, t);
const onDetach = cdp.onDebuggerDetach ?? cdp.onDetach;
// Chrome detaching on its own (the user cancelled the infobar, the tab closed)
const chromeDetaches = (t, reason = 'canceled_by_user') => {
  fake.state.attached.delete(t);
  fake.events.debuggerDetach.fire({ tabId: t }, reason);
};
const DIALOG_TEXT = (type, message) => `the page is showing a ${type} dialog ("${message}"), which blocks it; `
  + 'close it with browser_action action=dialog accept=true|false';
world.cdp['Test.hang'] = { $hang: true };

await check('[C1] concurrent acquires on one tab attach once, and every caller runs on that attachment', async () => {
  fake.hold('debugger.attach');
  const runs = [0, 1, 2].map(i => cdp.withDebugger(1, cmd => cmd('Runtime.enable').then(() => i)));
  try {
    await flush();
    assert.strictEqual(attaches(1), 1, 'a second attach while the first is under way');
  } finally {
    fake.release('debugger.attach');
  }
  assert.deepStrictEqual(await Promise.all(runs), [0, 1, 2]);
  assert.strictEqual(attaches(1), 1);
  assert.ok(attached(1));
  assert.strictEqual(await cdp.withDebugger(1, async () => 'reused'), 'reused');
  assert.strictEqual(attaches(1), 1, 'a later call re-attached instead of reusing the session');
});

await check('[C1] a caller ending (even keep=false) never detaches under another caller still running', async () => {
  let go;
  const gate = new Promise(r => { go = r; });
  const slow = cdp.withDebugger(2, async cmd => { await gate; return cmd('Runtime.enable').then(() => 'slow done'); });
  await flush();
  assert.strictEqual(await cdp.withDebugger(2, async () => 'fast', { keep: false }), 'fast');
  await flush();
  assert.strictEqual(detaches(2), 0, 'detached under the slow caller');
  assert.ok(attached(2));
  go();
  assert.strictEqual(await slow, 'slow done');
});

await check('[C2] an attach that lands after its timeout is detached when no newer session owns the tab', async () => {
  fake.hold('debugger.attach');
  const t0 = Date.now();
  let ran = false;
  let r;
  try {
    r = await within(cdp.withDebugger(3, async () => { ran = true; }), CDP_MS * 2);
  } finally {
    fake.release('debugger.attach');
  }
  const took = Date.now() - t0;
  assert.ok(r.error instanceof TimeoutError, `not a TimeoutError: ${r.error}`);
  assert.ok(took >= CDP_MS && took < CDP_MS + 500, `the attach gave up after ${took}ms`);
  assert.strictEqual(ran, false);
  await flush(10);
  assert.ok(!attached(3), 'the late attach was left attached with no session to own it');
  assert.strictEqual(detaches(3), 1);
  assert.strictEqual(await cdp.withDebugger(3, async () => 'fresh'), 'fresh');
});

await check('[C2] an attach that lands after its timeout is kept when a newer session owns the tab by then', async () => {
  fake.hold('debugger.attach');
  let second;
  try {
    const first = await within(cdp.withDebugger(4, async () => 'first'), CDP_MS * 2);
    assert.ok(first.error instanceof TimeoutError);
    second = cdp.withDebugger(4, cmd => cmd('Runtime.enable').then(() => 'second ran'));
    await flush();
  } finally {
    fake.release('debugger.attach');
  }
  assert.strictEqual(await second, 'second ran');
  await flush(10);
  assert.ok(attached(4));
  assert.strictEqual(detaches(4), 0, 'the newer session\'s attachment was detached');
});

await check('[C3] "already attached" is adopted when a command goes through the attachment (ours, kept by Chrome)', async () => {
  fake.state.attached.add(5);
  assert.strictEqual(await cdp.withDebugger(5, cmd => cmd('Runtime.enable').then(() => 'adopted')), 'adopted');
  assert.ok(attached(5));
  assert.strictEqual(detaches(5), 0);
});

await check('[C3] "already attached" with commands refused is someone else\'s: its error is reported and fn never runs', async () => {
  fake.state.otherDebugger.add(6);
  let ran = false;
  const r = await outcome(cdp.withDebugger(6, async cmd => { ran = true; return cmd('Runtime.enable'); }));
  assert.match(String(r.error?.message), /already attached/);
  assert.strictEqual(ran, false, 'fn ran on an attachment that is not ours');
  fake.state.otherDebugger.delete(6);
  assert.strictEqual(await cdp.withDebugger(6, async () => 'free now'), 'free now', 'the refusal was remembered');
});

// Every command on one tab answered by answer(method) instead of the fake (a probe that fails or never answers);
// returns the restore
function commandsOn(tabId, answer) {
  const real = fake.chrome.debugger.sendCommand;
  fake.chrome.debugger.sendCommand = (target, method, params) => (target.tabId === tabId ? answer(method) : real(target, method, params));
  return () => { fake.chrome.debugger.sendCommand = real; };
}

await check('[C3] "already attached" is not adopted when the probe fails any other way: the attach error, fn never runs', async () => {
  fake.state.attached.add(40);
  const restore = commandsOn(40, () => Promise.reject(new Error('Internal error')));
  let ran = false, r;
  try {
    r = await within(cdp.withDebugger(40, async () => { ran = true; }), CDP_MS * 3);
  } finally {
    restore();
  }
  assert.ok(!r.hung, 'the call never ended');
  assert.match(String(r.error?.message), /already attached/, `adopted: ${r.error ?? 'fn ran'}`);
  assert.strictEqual(ran, false, 'fn ran on an attachment no command went through');
});

await check('[C3] ... nor when the probe never answers: the attach error, within the command bound', async () => {
  fake.state.attached.add(41);
  const restore = commandsOn(41, () => new Promise(() => {}));
  const t0 = Date.now();
  let ran = false, r;
  try {
    r = await within(cdp.withDebugger(41, async () => { ran = true; }), CDP_MS * 3);
  } finally {
    restore();
  }
  assert.ok(!r.hung, 'a probe that never answers hung the call');
  assert.match(String(r.error?.message), /already attached/, `adopted: ${r.error ?? 'fn ran'}`);
  assert.strictEqual(ran, false);
  assert.ok(Date.now() - t0 <= CDP_MS + 500, `took ${Date.now() - t0}ms`);
});

await check('[C4] an idle session detaches after IDLE_DETACH_MS of no use, not before', async () => {
  clock.pause();
  try {
    const run = cdp.withDebugger(7, cmd => cmd('Runtime.enable'));
    // The attach and the command need no time: the session is released at this very ms
    const done = await Promise.race([run.then(() => true), flush(200).then(() => false)]);
    assert.ok(done, 'withDebugger needed time to pass with nothing to wait for');
    await clock.advance(IDLE_DETACH_MS - 1);
    assert.ok(attached(7), 'detached before IDLE_DETACH_MS');
    assert.strictEqual(detaches(7), 0);
    await clock.advance(1001);
    assert.ok(!attached(7), 'still attached a second after IDLE_DETACH_MS');
    assert.strictEqual(detaches(7), 1);
  } finally {
    clock.resume();
  }
});

await check('[C4] each use restarts the idle time', async () => {
  await cdp.withDebugger(8, cmd => cmd('Runtime.enable'));
  await sleep(IDLE_DETACH_MS - 2000);
  await cdp.withDebugger(8, cmd => cmd('Runtime.enable'));
  await sleep(IDLE_DETACH_MS - 2000);
  assert.ok(attached(8), 'detached less than IDLE_DETACH_MS after its last use');
  await sleep(3000);
  assert.ok(!attached(8));
});

await check('[C4] never an idle detach while a caller holds the session', async () => {
  const long = cdp.withDebugger(9, async cmd => {
    await sleep(IDLE_DETACH_MS * 2);
    return cmd('Runtime.enable').then(() => 'still attached');
  });
  await flush();
  await cdp.withDebugger(9, cmd => cmd('Runtime.enable'));
  assert.strictEqual(await long, 'still attached');
  assert.strictEqual(detaches(9), 0);
});

await check('[C4] never an idle detach while the session is pinned; the pin\'s end detaches it', async () => {
  await cdp.pin(10, 'capture');
  assert.ok(attached(10));
  await sleep(IDLE_DETACH_MS * 2 + 1000);
  assert.ok(attached(10), 'a pinned session was detached for idleness');
  assert.strictEqual(detaches(10), 0);
  cdp.unpin(10, 'capture');
  await flush();
  assert.ok(!attached(10), 'the last pin ended and the session stayed');
});

await check('[C5] pins are per owner: one owner\'s unpin leaves another owner\'s pin', async () => {
  await cdp.pin(11, 'capture');
  await cdp.pin(11, 'viewport');
  cdp.unpin(11, 'capture');
  await flush();
  assert.ok(attached(11));
  await sleep(IDLE_DETACH_MS + 1000);
  assert.ok(attached(11), 'the viewport pin went with the capture\'s unpin');
  cdp.unpin(11, 'viewport');
  await flush();
  assert.ok(!attached(11));
});

await check('[C5] an owner holds one pin: pinned twice, one unpin ends it', async () => {
  await cdp.pin(12, 'visible');
  await cdp.pin(12, 'visible');
  assert.ok(attached(12));
  cdp.unpin(12, 'visible');
  await flush();
  assert.ok(!attached(12));
});

await check('[C5] a stale owner\'s unpin (its pin went with an earlier session) leaves the newer session\'s pin', async () => {
  await cdp.pin(13, 'capture');
  chromeDetaches(13);
  await flush();
  await cdp.pin(13, 'viewport');
  assert.ok(attached(13));
  const before = detaches(13);
  cdp.unpin(13, 'capture');
  await flush();
  assert.ok(attached(13), 'the stale capture unpin ended the viewport\'s session');
  assert.strictEqual(detaches(13), before);
  await sleep(IDLE_DETACH_MS + 1000);
  assert.ok(attached(13));
  cdp.unpin(13, 'viewport');
  await flush();
  assert.ok(!attached(13));
});

await check('[C5] unpinning an owner that never pinned is a no-op', async () => {
  await cdp.withDebugger(14, cmd => cmd('Runtime.enable'));
  cdp.unpin(14, 'capture');
  cdp.unpin(99, 'capture');
  await flush();
  assert.ok(attached(14));
  assert.strictEqual(detaches(14), 0);
});

await check('[C6] our own detach (keep=false) forgets the tab\'s dialog', async () => {
  await cdp.withDebugger(15, cmd => cmd('Page.enable'));
  fake.openDialog(15, 'alert', 'Hello');
  assert.ok(cdp.getDialog(15), 'the dialog event was not recorded');
  await cdp.withDebugger(15, cmd => cmd('Runtime.enable'), { allowDialog: true, keep: false });
  await flush();
  assert.ok(!attached(15));
  assert.ok(!cdp.getDialog(15), 'a dialog outlived our own detach');
  assert.strictEqual(await cdp.withDebugger(15, async () => 'usable'), 'usable');
});

await check('[C6] our own detach at the end of a pin, and at idle, forgets the dialog too', async () => {
  await cdp.pin(16, 'viewport');
  fake.openDialog(16, 'confirm', 'Sure?');
  assert.ok(cdp.getDialog(16) && attached(16));
  cdp.unpin(16, 'viewport');
  await flush();
  assert.ok(!cdp.getDialog(16), 'kept after the unpin detached');
  await cdp.withDebugger(17, cmd => cmd('Page.enable'));
  fake.openDialog(17, 'alert', 'Idle');
  assert.ok(cdp.getDialog(17) && attached(17));
  await sleep(IDLE_DETACH_MS + 1000);
  assert.ok(!attached(17));
  assert.ok(!cdp.getDialog(17), 'kept after the idle detach');
});

await check('[C6] Chrome\'s own detach forgets the session and the dialog; the next call attaches fresh', async () => {
  await cdp.withDebugger(18, cmd => cmd('Page.enable'));
  fake.openDialog(18, 'alert', 'x');
  chromeDetaches(18, 'target_closed');
  await flush();
  assert.ok(!cdp.getDialog(18));
  const n = attaches(18);
  assert.strictEqual(await cdp.withDebugger(18, async () => 'again'), 'again');
  assert.strictEqual(attaches(18), n + 1);
});

await check('[C7] a known dialog refuses with BASE\'s text before fn runs; allowDialog runs fn', async () => {
  fake.openDialog(19, 'confirm', 'Delete the file?');
  let ran = false;
  const r = await outcome(cdp.withDebugger(19, async () => { ran = true; }));
  assert.strictEqual(r.error?.message, DIALOG_TEXT('confirm', 'Delete the file?'));
  assert.strictEqual(ran, false);
  assert.strictEqual(await cdp.withDebugger(19, async () => 'handled', { allowDialog: true }), 'handled');
});

await check('[C7] the dialog text quotes at most 120 chars of its message', async () => {
  fake.openDialog(20, 'prompt', 'y'.repeat(200));
  const r = await outcome(cdp.withDebugger(20, async () => 'x'));
  assert.strictEqual(r.error?.message, DIALOG_TEXT('prompt', 'y'.repeat(120)));
});

await check('[C7] a command timing out behind a dialog that opened meanwhile says so and keeps the session', async () => {
  const r = await within(cdp.withDebugger(21, async cmd => {
    const blocked = cmd('Test.hang', {}, 200);
    fake.openDialog(21, 'alert', 'Stop');
    return blocked;
  }), CDP_MS);
  assert.strictEqual(r.error?.message, DIALOG_TEXT('alert', 'Stop'));
  await sleep(100);
  assert.ok(attached(21), 'the session was dropped although the dialog explains the timeout');
  assert.strictEqual(detaches(21), 0);
  const n = attaches(21);
  await cdp.withDebugger(21, cmd => cmd('Page.handleJavaScriptDialog', { accept: true }), { allowDialog: true });
  assert.strictEqual(attaches(21), n, 'answering the dialog needed a new attach');
  assert.ok(!cdp.getDialog(21), 'the close event did not clear the dialog');
});

await check('[C8] any other timeout drops the session when its caller releases it', async () => {
  const r = await within(cdp.withDebugger(22, cmd => cmd('Test.hang', {}, 100)), CDP_MS);
  assert.ok(r.error instanceof TimeoutError, `not a TimeoutError: ${r.error}`);
  assert.match(r.error.message, /timed out after 100ms/);
  await flush();
  assert.ok(!attached(22), 'a timed-out session was kept for reuse');
  assert.strictEqual(detaches(22), 1);
});

await check('[C8] the drop waits for the last caller still on the session', async () => {
  let go;
  const gate = new Promise(r => { go = r; });
  const slow = cdp.withDebugger(23, async () => { await gate; return 'slow done'; });
  await flush();
  const r = await outcome(cdp.withDebugger(23, cmd => cmd('Test.hang', {}, 100)));
  assert.ok(r.error instanceof TimeoutError);
  await flush();
  assert.ok(attached(23), 'dropped under a caller still running');
  go();
  assert.strictEqual(await slow, 'slow done');
  await flush();
  assert.ok(!attached(23), 'the timed-out session outlived its last caller');
});

await check('[C8] a pinned session that timed out stays until its last unpin, then goes', async () => {
  await cdp.pin(24, 'capture');
  const r = await outcome(cdp.withDebugger(24, cmd => cmd('Test.hang', {}, 100)));
  assert.ok(r.error instanceof TimeoutError);
  await sleep(IDLE_DETACH_MS + 1000);
  assert.ok(attached(24), 'the pin owner\'s session was dropped');
  cdp.unpin(24, 'capture');
  await flush();
  assert.ok(!attached(24));
});

await check('[E3] an attach refused by another extension\'s frame rejects with DebuggerUnavailableError(\'foreign-frame\')', async () => {
  world.errors = { 'debugger.attach': FOREIGN_FRAME };
  let r;
  try {
    r = await outcome(cdp.withDebugger(25, async () => 'never'));
  } finally {
    delete world.errors;
  }
  assert.ok(r.error instanceof DebuggerUnavailableError, `not a DebuggerUnavailableError: ${r.error}`);
  assert.strictEqual(r.error.reason, 'foreign-frame');
  sameJson(wire(classify(r.error, 'paint')),
    { error: 'paint needs the debugger, which is blocked by another extension\'s frame in this tab' });
  assert.strictEqual(await cdp.withDebugger(25, async () => 'retried'), 'retried', 'a later call does not try the attach again');
});

// A caller that may drop other extensions' frames (what it's told is checked on its own below)
const MAY = { onDrop: () => {} };

await check('[C11] an attach refused by another extension\'s frame drops such frames and attaches once more', async () => {
  world.errors = { 'debugger.attach': { $seq: [FOREIGN_FRAME, null] } };
  world.page.countForeignFrames = 1;
  const i = fake.log.length;
  try {
    assert.strictEqual(await cdp.withDebugger(27, cmd => cmd('Runtime.enable').then(() => 'ran'), MAY), 'ran');
  } finally {
    delete world.errors;
    delete world.page.countForeignFrames;
  }
  const drops = fake.log.slice(i).filter(e => e.fn === 'dropForeignFrames');
  assert.deepStrictEqual(drops.map(e => [e.world, e.allFrames, e.args.length]), [['ISOLATED', true, 1]]);
  assert.match(drops[0].args[0], /\/$/, 'not an origin');
  assert.strictEqual(attaches(27), 2);
  assert.ok(attached(27));
});

await check('[C11] ... no foreign frame found: nothing dropped, no second attach', async () => {
  world.errors = { 'debugger.attach': FOREIGN_FRAME };
  const i = fake.log.length;
  try {
    assert.strictEqual((await outcome(cdp.withDebugger(31, async () => 'never', MAY))).error?.reason, 'foreign-frame');
  } finally {
    delete world.errors;
  }
  assert.deepStrictEqual(fake.log.slice(i).filter(e => e.fn === 'dropForeignFrames'), []);
  assert.strictEqual(attaches(31), 1);
});

await check('[C11] ... a drop that fails: DebuggerUnavailableError (callers fall back), no second attach', async () => {
  world.errors = { 'debugger.attach': FOREIGN_FRAME };
  world.page.countForeignFrames = 1;
  world.page.dropForeignFrames = { $throw: 'Frame with ID 0 was removed.' };
  try {
    assert.strictEqual((await outcome(cdp.withDebugger(32, async () => 'never', MAY))).error?.reason, 'foreign-frame');
  } finally {
    delete world.errors;
    delete world.page.countForeignFrames;
    delete world.page.dropForeignFrames;
  }
  assert.strictEqual(attaches(32), 1);
});

await check('[C11] ... a caller without onDrop (one that only reads, a pin, a scan): the frames are not even counted', async () => {
  world.errors = { 'debugger.attach': FOREIGN_FRAME };
  world.page.countForeignFrames = 1;
  const i = fake.log.length;
  try {
    const r = await outcome(cdp.withDebugger(33, async () => 'never'));
    assert.strictEqual(r.error?.reason, 'foreign-frame');
  } finally {
    delete world.errors;
    delete world.page.countForeignFrames;
  }
  assert.deepStrictEqual(fake.log.slice(i).filter(e => /ForeignFrames$/.test(e.fn ?? '')), []);
});

await check('[C11] ... a caller that may drop, joining an attach started by one that may not, still gets the drop', async () => {
  world.errors = { 'debugger.attach': FOREIGN_FRAME };
  world.page.countForeignFrames = 1;
  const i = fake.log.length;
  fake.hold('debugger.attach');
  try {
    const scan = outcome(cdp.withDebugger(34, async () => 'never'));
    const named = outcome(cdp.withDebugger(34, async () => 'never', MAY));
    await flush();
    fake.release('debugger.attach');
    await Promise.all([scan, named]);
  } finally {
    delete world.errors;
    delete world.page.countForeignFrames;
  }
  assert.strictEqual(fake.log.slice(i).filter(e => e.fn === 'dropForeignFrames').length, 1, 'the joined caller lost its drop');
});

await check('[C11] ... a caller that may drop and joins right after a no-drop refusal still gets the drop (any microtask)', async () => {
  world.errors = { 'debugger.attach': FOREIGN_FRAME };
  world.page.countForeignFrames = 1;
  const lost = [];
  try {
    for (let k = 0; k < 8; k++) {
      const tab = 45 + k;
      const i = fake.log.length;
      fake.hold('debugger.attach');
      const scan = outcome(cdp.withDebugger(tab, async () => 'never'));
      await flush();
      fake.release('debugger.attach');
      for (let m = 0; m < k; m++) await Promise.resolve();
      await outcome(cdp.withDebugger(tab, async () => 'never', MAY));
      await scan;
      if (!fake.log.slice(i).some(e => e.fn === 'dropForeignFrames')) lost.push(k);
    }
  } finally {
    delete world.errors;
    delete world.page.countForeignFrames;
  }
  assert.deepStrictEqual(lost, [], 'the joined caller lost its drop at these microtask offsets');
});

await check('[C11] ... count, drop and the second attach share one CDP_MS: a slow count leaves the drop only the rest', async () => {
  world.errors = { 'debugger.attach': FOREIGN_FRAME };
  world.page.countForeignFrames = 1;
  world.page.dropForeignFrames = { $hang: true };
  let done = false;
  clock.pause();
  fake.hold('scripting.executeScript');
  try {
    const run = outcome(cdp.withDebugger(53, async () => 'never', MAY)).finally(() => { done = true; });
    await flush();
    await clock.advance(CDP_MS * 3 / 4);
    fake.release('scripting.executeScript');
    await flush();
    await clock.advance(CDP_MS / 4 + 10);
    await flush();
    assert.ok(done, 'the drop got a CDP_MS of its own');
    assert.strictEqual((await run).error?.reason, 'foreign-frame');
  } finally {
    clock.resume();
    delete world.errors;
    delete world.page.countForeignFrames;
    delete world.page.dropForeignFrames;
  }
});

await check('[C11] ... a count that fails or never answers: DebuggerUnavailableError within CDP_MS, nothing dropped', async () => {
  world.errors = { 'debugger.attach': FOREIGN_FRAME };
  const i = fake.log.length;
  try {
    world.page.countForeignFrames = { $throw: 'Cannot access contents of the page.' };
    assert.strictEqual((await outcome(cdp.withDebugger(54, async () => 'never', MAY))).error?.reason, 'foreign-frame');
    world.page.countForeignFrames = { $hang: true };
    const r = await within(cdp.withDebugger(55, async () => 'never', MAY), CDP_MS * 3 / 2);
    assert.ok(!r.hung, 'a count that never answers held the call past CDP_MS');
    assert.strictEqual(r.error?.reason, 'foreign-frame');
  } finally {
    delete world.errors;
    delete world.page.countForeignFrames;
  }
  assert.deepStrictEqual(fake.log.slice(i).filter(e => e.fn === 'dropForeignFrames'), []);
  assert.strictEqual(attaches(54) + attaches(55), 2);
});

await check('[C11] ... refused again after the drop: DebuggerUnavailableError, no third attach', async () => {
  world.errors = { 'debugger.attach': FOREIGN_FRAME };
  world.page.countForeignFrames = 1;
  let r;
  try {
    r = await outcome(cdp.withDebugger(30, async () => 'never', MAY));
  } finally {
    delete world.errors;
    delete world.page.countForeignFrames;
  }
  assert.strictEqual(r.error?.reason, 'foreign-frame', String(r.error));
  assert.strictEqual(attaches(30), 2);
});

// Each attach's error in turn, the last repeating (a $seq counts on from the checks before)
const attachErrors = (...errors) => ({ get 'debugger.attach'() { return errors.length > 1 ? errors.shift() : errors[0]; } });

await check('[C11] ... the count and the drop run at once: a frame still loading does not hold them', async () => {
  world.errors = attachErrors(FOREIGN_FRAME, null);
  world.page.countForeignFrames = 1;
  const i = fake.log.length;
  try {
    await cdp.withDebugger(56, async () => 'ran', MAY);
  } finally {
    delete world.errors;
    delete world.page.countForeignFrames;
  }
  assert.deepStrictEqual(fake.log.slice(i).filter(e => /ForeignFrames$/.test(e.fn ?? '')).map(e => [e.fn, e.injectImmediately]),
    [['countForeignFrames', true], ['dropForeignFrames', true]]);
});

await check('[C11] ... the second attach fails for another reason: DebuggerUnavailableError, never the raw error', async () => {
  world.page.countForeignFrames = 1;
  const cmds = world.cdp;
  world.cdp = { ...cmds, 'Page.getNavigationHistory': { $error: 'Debugger is not attached to the tab with id: 57.' } };
  try {
    for (const second of ['Another debugger is already attached to the tab with id: 57.', 'No tab with given id 57.']) {
      world.errors = attachErrors(FOREIGN_FRAME, second);
      const r = await outcome(cdp.withDebugger(57, async () => 'never', MAY));
      assert.strictEqual(r.error?.reason, 'foreign-frame', `${second} -> ${r.error}`);
    }
  } finally {
    world.cdp = cmds;
    delete world.errors;
    delete world.page.countForeignFrames;
  }
});

await check('[C11] [C2] ... the second attach gets only the rest of the CDP_MS, and one landing later is detached', async () => {
  world.errors = attachErrors(FOREIGN_FRAME, null);
  world.page.countForeignFrames = 1;
  let done = false;
  clock.pause();
  fake.hold('scripting.executeScript');
  try {
    const run = outcome(cdp.withDebugger(58, async () => 'never', MAY)).finally(() => { done = true; });
    await flush();
    await clock.advance(CDP_MS * 3 / 4);
    fake.hold('debugger.attach');
    fake.release('scripting.executeScript');
    await flush();
    assert.strictEqual(attaches(58), 2);
    await clock.advance(CDP_MS / 4 + 10);
    await flush();
    assert.ok(done, 'the second attach got a CDP_MS of its own');
    assert.strictEqual((await run).error?.reason, 'foreign-frame');
    fake.release('debugger.attach');
    await flush();
    assert.ok(!attached(58), 'the late attachment was left behind');
  } finally {
    clock.resume();
    delete world.errors;
    delete world.page.countForeignFrames;
  }
});

await check('[C11] ... a scan coming right after a refused caller that may drop does not drop for itself (any microtask)', async () => {
  world.errors = { 'debugger.attach': FOREIGN_FRAME };
  const counted = [];
  try {
    for (let k = 0; k < 24; k++) {
      const i = fake.log.length;
      const named = outcome(cdp.withDebugger(59, async () => 'never', MAY));
      for (let m = 0; m < k * 2; m++) await Promise.resolve();
      await Promise.all([named, outcome(cdp.withDebugger(59, async () => 'never'))]);
      if (fake.log.slice(i).filter(e => e.fn === 'countForeignFrames').length > 1) counted.push(k);
    }
  } finally {
    delete world.errors;
  }
  assert.deepStrictEqual(counted, [], 'the scan counted frames at these offsets');
});

await check('[C11] [BU1] ... a refusal that comes late leaves the drop only the rest of the first attach\'s CDP_MS', async () => {
  world.errors = { 'debugger.attach': FOREIGN_FRAME };
  world.page.countForeignFrames = { $hang: true };
  let done = false;
  clock.pause();
  fake.hold('debugger.attach');
  try {
    const run = outcome(cdp.withDebugger(60, async () => 'never', MAY)).finally(() => { done = true; });
    await flush();
    await clock.advance(CDP_MS * 3 / 4);
    fake.release('debugger.attach');
    await flush();
    await clock.advance(CDP_MS / 4 + 10);
    await flush();
    assert.ok(done, 'the drop got a CDP_MS of its own');
    assert.strictEqual((await run).error?.reason, 'foreign-frame');
  } finally {
    clock.resume();
    delete world.errors;
    delete world.page.countForeignFrames;
  }
});

await check('[C11] ... every caller that may drop is told which extensions\' frames went, also when the attach fails again', async () => {
  world.page.countForeignFrames = 2;
  world.page.dropForeignFrames = ['aaaa', 'bbbb'];
  const told = [];
  const may = who => ({ onDrop: ids => told.push([who, ids]) });
  try {
    world.errors = attachErrors(FOREIGN_FRAME, null);
    await Promise.all([cdp.withDebugger(28, async () => 'ran', may('a')), cdp.withDebugger(28, async () => 'ran', may('b'))]);
    world.errors = attachErrors(FOREIGN_FRAME);
    await outcome(cdp.withDebugger(29, async () => 'never', may('c')));
  } finally {
    delete world.errors;
    delete world.page.countForeignFrames;
    delete world.page.dropForeignFrames;
  }
  assert.deepStrictEqual(told, ['a', 'b', 'c'].map(who => [who, ['aaaa', 'bbbb']]));
});

await check('[C11] ... a pin never drops: refused, nothing counted', async () => {
  world.errors = { 'debugger.attach': FOREIGN_FRAME };
  world.page.countForeignFrames = 1;
  const i = fake.log.length;
  try {
    assert.strictEqual((await outcome(cdp.pin(26, 'capture'))).error?.reason, 'foreign-frame');
  } finally {
    delete world.errors;
    delete world.page.countForeignFrames;
  }
  assert.deepStrictEqual(fake.log.slice(i).filter(e => /ForeignFrames$/.test(e.fn ?? '')), []);
});

await check('cdp: HAS_DEBUGGER is true with the API present', () => {
  assert.strictEqual(cdp.HAS_DEBUGGER, true);
});

await check('cdp: pageCall is a call of the function on JSON arguments, undefined kept in its place', () => {
  function probeArgs(a, b, c) { return [a, b, c]; }
  const expr = cdp.pageCall(probeArgs, { x: [1, 'two'] }, undefined, 'q"uote');
  assert.strictEqual(expressionName(expr), 'probeArgs');
  assert.deepStrictEqual(expressionArgs(expr), [{ x: [1, 'two'] }, null, 'q"uote']);
  assert.deepStrictEqual(new Function(`return ${expr};`)(), [{ x: [1, 'two'] }, undefined, 'q"uote']);
});

await check('cdp: evalValue answers the value, or rejects with the page\'s own error (first line)', async () => {
  function answerSeven() { return 7; }
  function throwsInPage() { return 0; }
  world.page.answerSeven = 7;
  world.page.throwsInPage = { $throw: 'TypeError: x is undefined\n    at throwsInPage (<anonymous>:1:1)' };
  assert.strictEqual(await cdp.withDebugger(26, cmd => cdp.evalValue(cmd, cdp.pageCall(answerSeven))), 7);
  const r = await outcome(cdp.withDebugger(26, cmd => cdp.evalValue(cmd, cdp.pageCall(throwsInPage))));
  assert.strictEqual(r.error?.message, 'page script failed: TypeError: x is undefined');
});

await check('cdp: onDebuggerEvent hears events for every tab until unsubscribed; onDetach hears Chrome\'s detaches', async () => {
  const heard = [];
  const off = cdp.onDebuggerEvent(({ tabId }, method) => heard.push([tabId, method]));
  fake.cdpEvent(27, 'Page.loadEventFired', {});
  off();
  fake.cdpEvent(27, 'Page.frameNavigated', {});
  assert.deepStrictEqual(heard, [[27, 'Page.loadEventFired']]);
  const detached = [];
  onDetach(({ tabId }) => detached.push(tabId));
  await cdp.withDebugger(28, async () => {});
  chromeDetaches(28);
  assert.deepStrictEqual(detached, [28]);
});

await check('cdp: sendDebuggerCommand goes through the tab\'s attachment with no session of its own', async () => {
  await cdp.withDebugger(29, async () => {});
  const n = attaches(29);
  assert.deepStrictEqual(await cdp.sendDebuggerCommand(29, 'Page.getNavigationHistory', {}), { currentIndex: 0, entries: [] });
  assert.strictEqual(attaches(29), n);
  const r = await outcome(cdp.sendDebuggerCommand(30, 'Runtime.enable', {}));
  assert.match(String(r.error?.message), /not attached/);
});

finish('platform-cdp');
