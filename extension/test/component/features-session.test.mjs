// Run: node extension/test/component/features-session.test.mjs
// What features leave in a tab's debugger session, and in what order they send through it, through dispatch on
// FakeChrome (BASE's cdp.test.mjs and actions.test.mjs cases the other component tests don't hold). Pins stay
// balanced under concurrent calls: two capture starts at once pin once, a visible-mode off sent right after an on wins,
// a pin needs an owner. Visible mode stopped with a dialog open undoes the session side and leaves the blocked page
// alone (V2), and the session ending while it starts is a failure (V1). A timed-out run_script that is still running
// is stopped (Runtime.terminateExecution), then its objects freed, also on a pinned session; one that only awaits is
// not terminated (that would end the page's next unrelated task). An upload whose target lookup threw releases the
// thrown object. A hidden real click pumps a frame before the press, never between press and release.
import assert from 'node:assert';
import { expressionName } from '../harness/fake-chrome.mjs';
import { startWorker, check, finish, flush, sleep, calls, text, someTabs } from './dispatch-kit.mjs';

const world = { tabs: someTabs(30, 50), page: {}, cdp: {} };
const { fake, call } = await startWorker(world);
const { isVisibleMode } = await import('../../src/services/visible.js');
const { pin } = await import('../../src/platform/cdp.js');

// Every CDP command as the worker sent it, with its tab (FakeChrome's log keeps neither for most methods); answers:
// tabId -> (method, params) => a promise to answer with instead of the fake, or undefined for the fake's answer
const sent = [];
const answers = new Map();
const { sendCommand } = fake.chrome.debugger;
fake.chrome.debugger.sendCommand = (target, method, params) => {
  sent.push({ tabId: target.tabId, method, params });
  return answers.get(target.tabId)?.(method, params) ?? sendCommand(target, method, params);
};
const methods = tabId => sent.filter(c => c.tabId === tabId).map(c => c.method);
const attaches = tabId => calls(fake, 'debugger.attach', tabId).length;
const detaches = tabId => calls(fake, 'debugger.detach', tabId).length;
// Chrome detaching on its own (the user cancelled the debugging infobar)
const chromeDetaches = tabId => {
  fake.state.attached.delete(tabId);
  fake.events.debuggerDetach.fire({ tabId }, 'canceled_by_user');
};
async function untilHeld(name, ms = 5000) {
  for (let t = 0; t < ms; t += 1) {
    if (fake.held(name) > 0) return;
    await sleep(1);
  }
  throw new Error(`no call reached ${name}`);
}

await check('debug: two capture starts at once pin once between them, so one stop releases the session', async () => {
  const starts = await Promise.all([call('debugCapture', { tabId: 31, mode: 'start' }), call('debugCapture', { tabId: 31, mode: 'start' })]);
  assert.deepStrictEqual(starts.map(r => !!r.already).sort(), [false, true], text(starts));
  assert.strictEqual(attaches(31), 1);
  await call('debugCapture', { tabId: 31, mode: 'stop' });
  assert.strictEqual(detaches(31), 1, 'capture pin balanced');
  assert.strictEqual(fake.state.attached.has(31), false);
});

await check('visible: an off sent right after an on wins (they run in order), and the session is released', async () => {
  const [on, off] = await Promise.all([call('action', { tabId: 33, action: 'visible', ms: 5000 }),
    call('action', { tabId: 33, action: 'visible', ms: 0 })]);
  assert.ok(on.ok && on.visible && off.stopped, text([on, off]));
  assert.strictEqual(isVisibleMode(33), false);
  assert.strictEqual(detaches(33), 1, 'visible pin balanced');
});

await check('[V2] stopping with a dialog open undoes the session side, leaves the blocked page alone and says why', async () => {
  assert.ok((await call('action', { tabId: 45, action: 'visible', ms: 5000 })).ok);
  fake.openDialog(45, 'alert', 'hi');
  const i = sent.length, j = fake.log.length;
  const stopped = await call('action', { tabId: 45, action: 'visible', ms: 0 });
  assert.strictEqual(text(stopped), text({ ok: true, visible: false, stopped: true, frames: 0,
    warning: 'the page may still think it is visible (a dialog blocks the page, so it could not be told); reload it to be sure' }));
  assert.ok(sent.slice(i).some(c => c.tabId === 45 && c.method === 'Page.removeScriptToEvaluateOnNewDocument'), 'spoof script not removed');
  assert.deepStrictEqual(fake.log.slice(j).filter(e => e.fn === 'unspoof'), [], 'the blocked page was asked to unspoof');
  assert.strictEqual(isVisibleMode(45), false);
  fake.cdpEvent(45, 'Page.javascriptDialogClosed', {});
});

await check('[V1] the session ending while the mode starts is a failure, not ok for a mode that is already gone', async () => {
  // The user cancels the infobar just as visible mode exempts the tab from discarding
  fake.hold('tabs.update');
  let r;
  try {
    const p = call('action', { tabId: 47, action: 'visible', ms: 5000 });
    await untilHeld('tabs.update');
    chromeDetaches(47);
    fake.release('tabs.update');
    r = await p;
  } finally {
    fake.release('tabs.update');
  }
  assert.strictEqual(r.error, 'visible mode failed: the debugger session ended while it was starting (tab closed, or the '
    + 'debugging infobar was cancelled)', text(r));
  assert.strictEqual(isVisibleMode(47), false);
});

await check('[C5] a pin needs an owner: refused before anything attaches', async () => {
  await assert.rejects(pin(39), { message: 'pin needs an owner' });
  assert.strictEqual(attaches(39), 0);
});

await check('script: a timed-out run_script still running is stopped, then its objects freed, also on a pinned session; '
  + 'one that only awaits is not terminated', async () => {
  // The user's code never answers; tabs 40 and 41 stay busy (the busy probe "0" can't run), tab 42 is only awaiting
  world.page.scriptEval = { $hang: true };
  world.page.busyProbe = { $byTab: { 40: { $hang: true }, 41: { $hang: true }, default: 0 } };
  try {
    await call('debugCapture', { tabId: 41, mode: 'start' });
    const run = tabId => call('runScript', { tabId, code: 'while (true) {}', timeoutMs: 1000 });
    const [busyRun, pinnedRun, idleRun] = await Promise.all([run(40), run(41), run(42)]);
    for (const r of [busyRun, pinnedRun]) {
      assert.match(r.error, /^script timed out after 1000ms; it was still running and has been stopped\./, text(r));
    }
    assert.match(idleRun.error, /^script timed out after 1000ms; it was waiting/, text(idleRun));
    for (const tabId of [40, 41]) {
      const m = methods(tabId);
      assert.ok(m.includes('Runtime.terminateExecution')
        && m.lastIndexOf('Runtime.releaseObjectGroup') > m.indexOf('Runtime.terminateExecution'), `tab ${tabId}: ${m}`);
    }
    assert.ok(!methods(42).includes('Runtime.terminateExecution') && methods(42).includes('Runtime.releaseObjectGroup'), methods(42).join());
    assert.strictEqual(detaches(41), 0, 'the capture pin keeps the session through the timeout');
    await call('debugCapture', { tabId: 41, mode: 'stop' });
    assert.strictEqual(detaches(41), 1);
  } finally {
    delete world.page.scriptEval;
    delete world.page.busyProbe;
  }
});

await check('upload: a target lookup that threw answers with the page\'s error and releases the thrown object', async () => {
  // It would stay in the page's object table until the session ends
  answers.set(35, (method, params) => (method === 'Runtime.evaluate' && expressionName(params.expression) === 'uploadTarget'
    ? Promise.resolve({ result: { type: 'object', subtype: 'error', objectId: 'thrown-1' }, exceptionDetails: { text: 'Uncaught',
      exception: { type: 'object', subtype: 'error', objectId: 'thrown-1', description: 'TypeError: nope\n    at x' } } })
    : undefined));
  try {
    const r = await call('uploadFiles', { tabId: 35, selector: '#f', paths: ['/x/a.txt'], report: false });
    assert.strictEqual(text(r), text({ error: 'page script failed: TypeError: nope' }));
    await flush();
    assert.ok(sent.some(c => c.tabId === 35 && c.method === 'Runtime.releaseObject' && c.params?.objectId === 'thrown-1'),
      'the thrown object was not released');
    assert.ok(!methods(35).includes('DOM.setFileInputFiles'), 'files set on a page error');
  } finally {
    answers.delete(35);
  }
});

await check('action: a hidden real click is hit-tested in the tab\'s own layout, a frame pumped before the press and never '
  + 'between press and release', async () => {
  // A pump in between re-lays-out the page, and the release then hits another element
  Object.assign(world.page, { selectorCenter: { x: 50, y: 60, onTop: true, top: 'button "Go"' }, describePoint: 'button "Go"' });
  try {
    const j = fake.log.length;
    const r = await call('action', { tabId: 36, action: 'click', selector: '#b', real: true });
    assert.deepStrictEqual([r.mode, r.at, r.hit], ['cdp mouse (tab hidden, real)', { x: 50, y: 60 }, 'button "Go"'], text(r));
    assert.deepStrictEqual(fake.log.slice(j).filter(e => e.fn === 'describePoint').map(e => e.args), [[50, 60]]);
    const tab = sent.filter(c => c.tabId === 36);
    const press = tab.findIndex(c => c.params?.type === 'mousePressed'), release = tab.findIndex(c => c.params?.type === 'mouseReleased');
    assert.ok(press >= 0 && release > press, `press ${press}, release ${release}`);
    assert.deepStrictEqual(tab.slice(press, release).filter(c => c.method === 'Page.captureScreenshot'), [], 'a frame pump between press and release');
    assert.ok(tab.slice(0, press).some(c => c.method === 'Page.captureScreenshot'), 'no frame before the press');
  } finally {
    delete world.page.selectorCenter;
    delete world.page.describePoint;
  }
});

finish('features-session');
