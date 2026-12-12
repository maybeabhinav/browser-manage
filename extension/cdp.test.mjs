// Run: node extension/cdp.test.mjs
// Debugger session manager: shared attach, no detach under a concurrent caller, keep=false, timeout drop, error passthrough.
// Then the pin owners on top of it (debug capture, viewport, visible mode, paint): pins stay balanced under
// concurrent calls and failures, an unpin only ends its own owner's pin, a timed-out run_script is stopped, and our
// own detach leaves no stale dialog behind. Last, a browser with no chrome.debugger at all falls back or says
// unsupported, and a worker start detaches attachments left from before.
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { useVirtualClock } from './virtual-clock.mjs';

// Timers and Date on a virtual clock: the 8s attach timeout, idle detaches and run_script timeouts below take
// virtual time (the subprocess checks at the end run on real time)
useVirtualClock();

const log = [];
const detachFns = [], eventFns = [];
const onDetach = ev => detachFns.forEach(fn => fn(ev));
const emit = (tabId, method, params = {}) => eventFns.forEach(fn => fn({ tabId }, method, params));
let attachError = null;
const slowAttach = new Map(); // tabId -> ms before its attach resolves
const notOurs = new Set(); // tabs where commands fail as if another debugger held them
const failing = new Set(); // CDP methods that fail
const failMessage = new Map(); // method -> the error text it fails with (default "<method> failed")
const sent = []; // [tabId, method, params]
const evalHooks = new Map(); // tabId -> params => the page's answer to a Runtime.evaluate (a promise), or undefined for the default
const answers = new Map(); // method -> params => its answer (a promise), for every tab
const listener = () => ({ addListener() {}, removeListener() {} });
globalThis.chrome = {
  debugger: {
    attach: async ({ tabId }) => {
      log.push(['attach', tabId]);
      if (slowAttach.has(tabId)) await new Promise(r => setTimeout(r, slowAttach.get(tabId)));
      if (attachError) throw attachError;
    },
    detach: async ({ tabId }) => { log.push(['detach', tabId]); },
    sendCommand: ({ tabId }, method, params) => {
      sent.push([tabId, method, params]);
      if (method === 'Hang') return new Promise(() => {});
      if (notOurs.has(tabId)) return Promise.reject(new Error(`Debugger is not attached to the tab with id: ${tabId}.`));
      if (failing.has(method)) return Promise.reject(new Error(failMessage.get(method) || `${method} failed`));
      const hooked = (method === 'Runtime.evaluate' && evalHooks.get(tabId)?.(params)) || answers.get(method)?.(params);
      if (hooked) return hooked;
      if (method === 'Runtime.evaluate') return Promise.resolve({ result: { value: params?.expression?.includes('__bmVisible.off') ? 'off' : 'on' } });
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return Promise.resolve({ identifier: 'spoof-1' });
      return Promise.resolve({ method });
    },
    onDetach: { addListener: fn => detachFns.push(fn) },
    onEvent: { addListener: fn => eventFns.push(fn), removeListener: fn => eventFns.splice(eventFns.indexOf(fn), 1) },
  },
  tabs: {
    get: async id => ({ id, windowId: 1, active: false, status: 'complete', url: 'https://example.com/' }), onRemoved: listener(),
    onCreated: listener(), onUpdated: listener(),
    // Tab 47: the user cancels the infobar just as visible mode exempts the tab from discarding
    update: async (id, props) => { if (id === 47 && props.autoDiscardable === false) onDetach({ tabId: 47 }); return {}; },
  },
  windows: { get: async id => ({ id, focused: true }) },
  storage: { local: { get: async () => ({}), set: async () => {} } },
};
const { withDebugger } = await import('./src/cdp.js');
const count = (what, tab) => log.filter(([w, t]) => w === what && t === tab).length;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Two concurrent callers on one tab share a single attach and neither detaches the other
let release1;
const slow = withDebugger(1, cmd => new Promise(r => { release1 = r; }).then(() => cmd('A')));
const fast = withDebugger(1, cmd => cmd('B'));
assert.deepStrictEqual(await fast, { method: 'B' });
await sleep(5);
assert.strictEqual(count('attach', 1), 1);
assert.strictEqual(count('detach', 1), 0, 'fast caller must not detach under the slow one');
release1();
assert.deepStrictEqual(await slow, { method: 'A' });
assert.strictEqual(count('detach', 1), 0, 'kept for reuse until idle');
await withDebugger(1, cmd => cmd('C'));
assert.strictEqual(count('attach', 1), 1, 'reused, not re-attached');
// ...for IDLE_DETACH_MS (30s) after its last use, then detached
await sleep(29_000);
assert.strictEqual(count('detach', 1), 0, 'still attached 29s after its last use');
await sleep(2_000);
assert.strictEqual(count('detach', 1), 1, 'detached once idle for 30s');
// ...also when the fast caller drops the session: keep=false (a memory scan) or a timed-out command. The drop waits
// for the slow caller: keep=false then leaves the session for the idle detach, a timeout ends it with the last caller
const slowly = tab => { let go; const run = withDebugger(tab, cmd => new Promise(r => { go = r; }).then(() => cmd('A'))); return { run, go: () => go() }; };
const s11 = slowly(11);
assert.deepStrictEqual(await withDebugger(11, cmd => cmd('B'), { keep: false }), { method: 'B' });
const s12 = slowly(12);
await assert.rejects(withDebugger(12, cmd => cmd('Hang', {}, 20)), /Hang timed out after 20ms/);
await sleep(5);
assert.deepStrictEqual([count('detach', 11), count('detach', 12)], [0, 0], 'a dropping caller must not detach under the slow one');
s11.go(); s12.go();
assert.deepStrictEqual([await s11.run, await s12.run], [{ method: 'A' }, { method: 'A' }]);
assert.deepStrictEqual([count('detach', 11), count('detach', 12)], [0, 1], 'keep=false left it for the idle detach; the timeout dropped it last');

// keep=false detaches right away
await withDebugger(2, cmd => cmd('X'), { keep: false });
assert.strictEqual(count('detach', 2), 1);

// A timed-out command drops the session
await assert.rejects(withDebugger(3, cmd => cmd('Hang', {}, 20)), /Hang timed out after 20ms/);
assert.strictEqual(count('detach', 3), 1);

// Attach errors (e.g. another extension's frame) propagate; a later call retries the attach
attachError = new Error('Cannot access a chrome-extension:// URL of different extension');
await assert.rejects(withDebugger(4, cmd => cmd('Y')), /different extension/);
attachError = null;
await withDebugger(4, cmd => cmd('Y'));
assert.strictEqual(count('attach', 4), 2);

// "Already attached" (worker restarted while Chrome kept our attachment) is adopted
attachError = new Error('Another debugger is already attached to the tab with id: 5.');
assert.deepStrictEqual(await withDebugger(5, cmd => cmd('Z')), { method: 'Z' });
attachError = null;

// ...but not when commands show the attachment isn't ours: the real cause is reported
notOurs.add(6);
attachError = new Error('Another debugger is already attached to the tab with id: 6.');
await assert.rejects(withDebugger(6, cmd => cmd('Z')), /Another debugger is already attached/);
attachError = null;
notOurs.delete(6);

// External detach (user cancelled the infobar) forgets the session; next call attaches fresh
onDetach({ tabId: 1 });
await withDebugger(1, cmd => cmd('D'));
assert.strictEqual(count('attach', 1), 2);

// Our own detach forgets the tab's dialog (Chrome sends no onDetach for it): one the user closes meanwhile
// must not fail every later call with "showing a dialog"
emit(20, 'Page.javascriptDialogOpening', { type: 'alert', message: 'hi' });
await assert.rejects(withDebugger(20, cmd => cmd('A')), /alert dialog/);
await withDebugger(20, cmd => cmd('A'), { allowDialog: true, keep: false });
assert.deepStrictEqual(await withDebugger(20, cmd => cmd('B')), { method: 'B' });

// An attach that lands after its timeout is detached once it does, not left without an owner
slowAttach.set(22, 8300);
const late = assert.rejects(withDebugger(22, cmd => cmd('A')), /debugger attach timed out/);

const { debugCapture } = await import('./src/debug.js');
const { setViewport } = await import('./src/viewport.js');
const { setVisible, isVisibleMode } = await import('./src/visible.js');
const { doAction } = await import('./src/actions.js');
const methods = tab => sent.filter(([t]) => t === tab).map(([, m]) => m);

// Two capture starts at once pin once between them, so one stop releases the session
const starts = await Promise.all([debugCapture(31, { mode: 'start' }), debugCapture(31, { mode: 'start' })]);
assert.deepStrictEqual(starts.map(r => !!r.already).sort(), [false, true], JSON.stringify(starts));
await debugCapture(31, { mode: 'stop' });
assert.strictEqual(count('detach', 31), 1, 'capture pin balanced');

// Same for two first-time viewport sets and one reset
const sets = await Promise.all([setViewport(32, { width: 400, height: 400 }), setViewport(32, { width: 500, height: 500 })]);
assert.ok(sets.every(r => r.ok), JSON.stringify(sets));
await setViewport(32, { reset: true });
assert.strictEqual(count('detach', 32), 1, 'viewport pin balanced');

// Visible mode: an off sent right after an on wins (they run in order), and the session is released
const [on, off] = await Promise.all([setVisible(33, { ms: 5000 }), setVisible(33, { ms: 0 })]);
assert.ok(on.ok && on.visible && off.stopped, JSON.stringify([on, off]));
assert.strictEqual(isVisibleMode(33), false);
assert.strictEqual(count('detach', 33), 1, 'visible pin balanced');

// A failed start undoes what it set up even while another pin (a capture) keeps the session alive
await debugCapture(34, { mode: 'start' });
failing.add('Page.startScreencast');
assert.match((await setVisible(34, { ms: 5000 })).error, /visible mode failed: Page.startScreencast failed/);
failing.delete('Page.startScreencast');
assert.ok(methods(34).includes('Page.removeScriptToEvaluateOnNewDocument'), 'spoof script removed');
assert.ok(sent.some(([t, m, p]) => t === 34 && m === 'Runtime.evaluate' && p.expression.includes('__bmVisible.off')), 'live page unspoofed');
assert.strictEqual(isVisibleMode(34), false);
await debugCapture(34, { mode: 'stop' });
assert.strictEqual(count('detach', 34), 1, 'the capture still held its own pin, now released');

// Stopping says so when the page may still be spoofed
assert.ok((await setVisible(35, { ms: 5000 })).ok);
failing.add('Runtime.evaluate');
const stopped = await setVisible(35, { ms: 0 });
failing.delete('Runtime.evaluate');
assert.ok(stopped.ok && stopped.visible === false && /may still think it is visible/.test(stopped.warning), JSON.stringify(stopped));

// Stopping with a dialog open still undoes the session side, leaves the blocked page alone and says why
assert.ok((await setVisible(45, { ms: 5000 })).ok);
emit(45, 'Page.javascriptDialogOpening', { type: 'alert', message: 'hi' });
const stopped45 = await setVisible(45, { ms: 0 });
assert.ok(stopped45.ok && /a dialog blocks the page/.test(stopped45.warning), JSON.stringify(stopped45));
assert.ok(methods(45).includes('Page.removeScriptToEvaluateOnNewDocument'));
emit(45, 'Page.javascriptDialogClosed');

// The session ending while the mode starts is a failure, not ok for a mode that is already gone
const gone47 = await setVisible(47, { ms: 5000 });
assert.match(gone47.error || '', /session ended while it was starting/, JSON.stringify(gone47));
assert.strictEqual(isVisibleMode(47), false);

// paint on a tab in visible mode leaves visible mode's screencast running
assert.ok((await setVisible(36, { ms: 5000 })).ok);
const painted = await doAction(36, { action: 'paint', ms: 100, wait: 0 }, { source: 'native' });
assert.deepStrictEqual([painted.ok, painted.method], [true, 'visible-mode'], JSON.stringify(painted));
assert.ok(!methods(36).includes('Page.stopScreencast'), 'visible mode screencast not stopped');
assert.ok(isVisibleMode(36));
await setVisible(36, { ms: 0 });

// A dialog whose close event was missed: answering it hears "No dialog is showing" and forgets it, so the tab is
// usable again instead of failing every call with "showing a dialog" until the session detaches
emit(23, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'leave?' });
await assert.rejects(withDebugger(23, cmd => cmd('A')), /confirm dialog/);
failing.add('Page.handleJavaScriptDialog'); failMessage.set('Page.handleJavaScriptDialog', 'No dialog is showing');
const answered = await doAction(23, { action: 'dialog', accept: true }, { source: 'native' });
failing.delete('Page.handleJavaScriptDialog');
assert.deepStrictEqual([answered.ok, answered.alreadyClosed, answered.dialog?.type], [true, true, 'confirm'], JSON.stringify(answered));
assert.deepStrictEqual(await withDebugger(23, cmd => cmd('B')), { method: 'B' });

// evalValue hands back the page's own error (first line, no stack) instead of an undefined value callers trip over
const { evalValue } = await import('./src/cdp.js');
evalHooks.set(24, ({ expression }) => expression === 'boom()' && Promise.resolve({ result: { type: 'object', subtype: 'error' },
  exceptionDetails: { text: 'Uncaught', exception: { description: 'ReferenceError: boom is not defined\n    at <anonymous>:1:1' } } }));
await assert.rejects(withDebugger(24, cmd => evalValue(cmd, 'boom()')), e => e.message === 'page script failed: ReferenceError: boom is not defined');
assert.strictEqual(await withDebugger(24, cmd => evalValue(cmd, 'fine')), 'on');
// upload: a target lookup that threw in the page answers with the page's error and releases the thrown object (it
// would stay in the page's object table until the session ends)
const { uploadFiles } = await import('./src/upload.js');
evalHooks.set(25, () => Promise.resolve({ result: { type: 'object', subtype: 'error', objectId: 'thrown-1' },
  exceptionDetails: { text: 'Uncaught', exception: { type: 'object', subtype: 'error', objectId: 'thrown-1', description: 'TypeError: nope\n    at x' } } }));
assert.deepStrictEqual(await uploadFiles(25, { selector: '#f', paths: ['/x/a.txt'] }), { error: 'page script failed: TypeError: nope' });
assert.ok(sent.some(([t, m, p]) => t === 25 && m === 'Runtime.releaseObject' && p.objectId === 'thrown-1'), 'the thrown object was not released');

// Oversized sizes never reach the browser (a 40000px viewport plus a screenshot crashed Edge): set_viewport, a
// screenshot clip and input numbers are refused before any CDP call, a crop or viewport too big for one image is
// refused before the capture, and a very wide page's full-page tile is cut to what one image holds
const { screenshotTab } = await import('./src/capture.js');
const untouched = tab => assert.deepStrictEqual([count('attach', tab), methods(tab)], [0, []], `tab ${tab} got CDP calls`);
for (const v of [{ width: 40000, height: 40000 }, { width: 400.5, height: 400 }, { width: 7680, height: 7680, dpr: 4 }, { width: 400, height: 400, dpr: 9 }, { width: 400, height: '400' }]) {
  assert.match((await setViewport(60, v)).error, /must be|must stay within/, JSON.stringify(v));
}
assert.ok((await setViewport(60, { width: 7680, height: 4320 })).ok, '8K at dpr 1 is fine');
await setViewport(60, { reset: true });
untouched(61);
for (const [p, re] of [[{ clip: { x: 0, y: 0, width: 40000, height: 100 } }, /too large for one image/], [{ clip: { x: 0, y: 0, width: 16000, height: 16000 } }, /too large/],
  [{ clip: { width: 0, height: 10 } }, /width and height > 0/], [{ clip: { x: NaN, width: 10, height: 10 } }, /x and y must be numbers/],
  [{ clip: { x: 0, y: 1e9, width: 10, height: 10 } }, /x and y/], [{ format: 'bmp' }, /format must be/]]) {
  assert.match((await screenshotTab(61, p)).error, re, JSON.stringify(p));
}
for (const p of [{ action: 'click', x: 1e9, y: 5 }, { action: 'click', x: -1, y: 5 }, { action: 'scroll', deltaY: Infinity }, { action: 'scroll', deltaY: 1e7 },
  { action: 'click', x: 5, y: 5, wait: 1e9 }, { action: 'click', x: '5', y: 5 }]) {
  assert.match((await doAction(61, p, { source: 'native' })).error, /must be/, JSON.stringify(p));
}
untouched(61);
// key: an unknown key name, a misspelled modifier or no key at all is refused before the selector's element is focused
for (const [p, re] of [[{ key: 'Escp' }, /unknown key "Escp"/], [{ key: 'Ctl+a' }, /unknown modifier "Ctl"/], [{}, /key needs key/]]) {
  assert.match((await doAction(63, { action: 'key', selector: '#q', ...p }, { source: 'native' })).error, re, JSON.stringify(p));
}
untouched(63);
// In the page: a 2x screen, a 40000x100000 CSS px page, an element as big as the page
evalHooks.set(62, ({ expression }) => (expression.includes('devicePixelRatio, iw') ? Promise.resolve({ result: { value: { vis: 'hidden', dpr: 2, iw: 1200, ih: 800 } } })
  : expression.includes('cropBox') || expression.includes('function cropBox') ? Promise.resolve({ result: { value: { x: 0, y: 0, width: 40000, height: 100000, sx: 0, sy: 0, inView: false } } })
    : undefined));
answers.set('Page.getLayoutMetrics', () => Promise.resolve({ cssContentSize: { width: 40000, height: 100000 }, cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1200, clientHeight: 800 } }));
answers.set('Page.captureScreenshot', () => Promise.resolve({ data: 'AAAA' }));
assert.match((await screenshotTab(62, { selector: '#everything' })).error, /capture area 40000x100000 CSS px at dpr 2 is too large/);
assert.ok(!methods(62).includes('Page.captureScreenshot'), 'refused before the capture');
const tile = await screenshotTab(62, { fullPage: true });
const shotClip = sent.filter(([t, m]) => t === 62 && m === 'Page.captureScreenshot').pop()[2].clip;
assert.deepStrictEqual([shotClip.width, shotClip.height], [8192, 2048], JSON.stringify(shotClip)); // 16384 device px wide, 64M px in all
assert.deepStrictEqual([tile.tileHeight, tile.truncated, tile.truncatedWidth, /40000 CSS px wide/.test(tile.warning)], [2048, true, true, true], JSON.stringify(tile));
evalHooks.set(62, ({ expression }) => (expression.includes('devicePixelRatio, iw') ? Promise.resolve({ result: { value: { vis: 'hidden', dpr: 1, iw: 40000, ih: 40000 } } }) : undefined));
const captures62 = methods(62).filter(m => m === 'Page.captureScreenshot').length;
assert.match((await screenshotTab(62, {})).error, /capture area 40000x40000 CSS px at dpr 1 is too large/, 'an emulated 40000px viewport is not captured');
assert.strictEqual(methods(62).filter(m => m === 'Page.captureScreenshot').length, captures62);
answers.clear();

// Owned pins: an unpin only ends its own owner's pin. Viewport and capture on one tab: resetting the viewport keeps
// the capture's session; an owner that holds no pin (or whose pin went with an earlier, detached session) unpinning
// is a no-op instead of dropping the other owner's pin
const { pin, unpin } = await import('./src/cdp.js');
await debugCapture(37, { mode: 'start' });
assert.ok((await setViewport(37, { width: 400, height: 400 })).ok);
await setViewport(37, { reset: true });
unpin(37, 'visible');
assert.strictEqual(count('detach', 37), 0, 'capture still pinned');
await debugCapture(37, { mode: 'stop' });
assert.strictEqual(count('detach', 37), 1);
await pin(38, 'visible');
onDetach({ tabId: 38 }); // the user cancelled the infobar: that session and its pin are gone
await debugCapture(38, { mode: 'start' }); // a new session, pinned by the capture
unpin(38, 'visible'); // late unpin from the old owner
assert.strictEqual(count('detach', 38), 0, 'the stale unpin left the capture pin alone');
assert.strictEqual((await debugCapture(38, { mode: 'status' })).capturing, true);
await debugCapture(38, { mode: 'stop' });
assert.strictEqual(count('detach', 38), 1);
await assert.rejects(pin(39), /pin needs an owner/);

// A timed-out run_script that is still running is stopped (Runtime.terminateExecution), then its objects freed, also
// on a pinned session (which a timeout doesn't detach); one that only awaits is not terminated, since that would
// end the page's next unrelated task instead
const { runScript } = await import('./src/script.js');
const hang = () => new Promise(() => {});
const scriptPage = busy => ({ expression }) => {
  if (expression.includes('MessageChannel')) return Promise.resolve({ result: { value: true } }); // not frozen
  if (expression === 'location.hostname') return Promise.resolve({ result: { value: 'example.com' } });
  if (expression === '0') return busy ? hang() : Promise.resolve({ result: { value: 0 } });
  if (expression.includes('while')) return hang();
};
evalHooks.set(40, scriptPage(true)).set(41, scriptPage(true)).set(42, scriptPage(false));
await debugCapture(41, { mode: 'start' });
const [busyRun, pinnedRun, idleRun] = await Promise.all([runScript(40, 'while (true) {}', 1000), runScript(41, 'while (true) {}', 1000), runScript(42, 'while (true) {}', 1000)]);
for (const r of [busyRun, pinnedRun]) assert.match(r.error, /timed out after 1000ms; it was still running and has been stopped/, JSON.stringify(r));
assert.match(idleRun.error, /timed out after 1000ms; it was waiting/, JSON.stringify(idleRun));
for (const tab of [40, 41]) {
  const m = methods(tab);
  assert.ok(m.includes('Runtime.terminateExecution') && m.lastIndexOf('Runtime.releaseObjectGroup') > m.indexOf('Runtime.terminateExecution'), `tab ${tab}: ${m}`);
}
assert.ok(!methods(42).includes('Runtime.terminateExecution') && methods(42).includes('Runtime.releaseObjectGroup'), methods(42).join());
assert.strictEqual(count('detach', 41), 0, 'the capture pin keeps the session through the timeout');
await debugCapture(41, { mode: 'stop' });
assert.strictEqual(count('detach', 41), 1);

await late;
await new Promise(r => setTimeout(r, 600));
assert.strictEqual(count('detach', 22), 1, 'late attach detached');

// A browser without chrome.debugger (Firefox-based): every module still loads, input and run_script take their
// debugger-free fallbacks, and debugger-only calls say unsupported instead of throwing. Own process: modules are
// cached per process, and the ones above already saw a debugger
const NO_DEBUGGER = `
  const listener = () => ({ addListener() {}, removeListener() {} });
  const scripted = [];
  globalThis.chrome = {
    runtime: { connectNative: () => ({ postMessage() {}, onMessage: listener(), onDisconnect: listener() }), onMessage: listener(), reload() {} },
    storage: { local: { get: async () => ({}), set: async () => {} }, session: { get: async () => ({}), set: async () => {} } },
    tabs: { onCreated: listener(), onActivated: listener(), onRemoved: listener(), onUpdated: listener(), onReplaced: listener(), query: async () => [],
      get: async id => ({ id, windowId: 1, active: false, status: 'complete', url: 'https://example.com/' }), update: async () => ({}) },
    windows: { get: async id => ({ id, focused: true, state: 'normal' }), getAll: async () => [] },
    tabGroups: { query: async () => [] },
    alarms: { create() {}, onAlarm: listener() },
    scripting: { executeScript: async ({ func }) => { scripted.push(func.name); return [{ result:
      func.name === 'pageEval' ? { ok: true, s: '2', t: 'number' } : ['domAction', 'setInputFiles'].includes(func.name) ? 'ok' : 'example.com' }]; } },
  };
  const { ACTIONS, dispatch } = await import(${JSON.stringify(new URL('./src/main.js', import.meta.url).href)});
  const { SUB_ACTION_NAMES, isTabLevel } = await import(${JSON.stringify(new URL('./src/actions.js', import.meta.url).href)});
  // Every in-page action (each browser_action sub-action that works in the page), with a payload it accepts
  const SUB = { click: { selector: '#b' }, type: { selector: '#b', text: 'x' }, key: { key: 'Enter' }, paint: { ms: 100 }, visible: { ms: 1000 } };
  const PAYLOADS = {
    action: SUB_ACTION_NAMES.filter(a => !isTabLevel(a)).map(a => ({ action: a, wait: 0, ...SUB[a] })),
    runScript: [{ code: '1 + 1' }], findInPage: [{ query: 'x' }], waitFor: [{ urlContains: 'example', timeoutMs: 0 }],
    uploadFiles: [{ selector: '#f', paths: ['/x/a.txt'], files: [{ name: 'a.txt', b64: '' }] }], debugCapture: [{ mode: 'start' }],
    setViewport: [{ width: 400, height: 400 }], download: [{ url: 'data:text/plain;base64,aGk=' }],
  };
  const out = {};
  for (const [name, a] of Object.entries(ACTIONS)) {
    if (a.inPage === false) continue;
    for (const p of PAYLOADS[name] || [{}]) out[name + (p.action ? ':' + p.action : '')] = await dispatch(name, { tabId: 5, ...p });
  }
  out.getTabsWithMemory = await dispatch('getTabsWithMemory', {});
  console.log(JSON.stringify({ out, scripted }));
  process.exit(0);
`;
const { out: nd, scripted } = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', NO_DEBUGGER], { encoding: 'utf8' }).trim().split('\n').pop());
assert.ok(Object.keys(nd).length >= 18, Object.keys(nd).join(' '));
// Every in-page action either works through its debugger-free fallback or says unsupported: none fails another way
for (const [k, r] of Object.entries(nd)) assert.ok(!r?.error || r.unsupported, `${k}: ${JSON.stringify(r)}`);
for (const a of ['click', 'type', 'key', 'scroll']) {
  assert.deepStrictEqual([nd[`action:${a}`].ok, nd[`action:${a}`].mode], [true, 'dom-fallback (no debugger in this browser)'], JSON.stringify(nd[`action:${a}`]));
}
for (const k of ['action:paint', 'action:visible', 'action:reload', 'action:dialog', 'debugCapture', 'readConsole', 'setViewport', 'getTabsWithMemory']) {
  assert.ok(nd[k].unsupported && /needs the debugger, which this browser doesn't have/.test(nd[k].error), `${k}: ${JSON.stringify(nd[k])}`);
}
assert.deepStrictEqual(nd.runScript, { result: 2, type: 'number', mode: 'page-eval' });
// download: the page gave no usable answer here, so the extension fetched it itself
assert.deepStrictEqual([nd.download.mode, nd.download.b64, nd.download.bytes], ['extension', 'aGk=', 2], JSON.stringify(nd.download));
assert.ok(nd.uploadFiles.ok && /in-page \(no debugger in this browser\)/.test(nd.uploadFiles.mode), JSON.stringify(nd.uploadFiles));
assert.ok(nd.screenshot.unsupported && /no debugger in this browser, so the only capture path is the visible window/.test(nd.screenshot.error), JSON.stringify(nd.screenshot));
assert.ok(scripted.includes('domAction') && scripted.includes('pageEval'));

// Worker start: every attached tab is detached before the first call attaches (Chrome may have kept attachments
// of ours across a worker restart, which nothing owns now), after the registered cleanups (visible mode's spoof)
// ran in its page. Own process, importing main.js like the extension does, so every module registers first
const RECONCILE = `
  const listener = () => ({ addListener() {}, removeListener() {} });
  const log = [];
  globalThis.chrome = {
    runtime: { id: 'self', connectNative: () => ({ postMessage() {}, onMessage: listener(), onDisconnect: listener() }), onMessage: listener(), reload() {} },
    storage: { local: { get: async () => ({}), set: async () => {} }, session: { get: async () => ({}), set: async () => {} } },
    tabs: { onCreated: listener(), onActivated: listener(), onRemoved: listener(), onUpdated: listener(), onReplaced: listener(), query: async () => [],
      get: async id => ({ id, windowId: 1, active: false, status: 'complete', url: 'https://example.com/' }), update: async () => ({}) },
    windows: { get: async id => ({ id, focused: true, state: 'normal' }), getAll: async () => [] },
    tabGroups: { query: async () => [] },
    alarms: { create() {}, onAlarm: listener() },
    debugger: {
      onEvent: listener(), onDetach: listener(),
      // 70: ours from before the restart; 71: not attached; 72: held by DevTools (refuses us); no tabId: a worker target
      getTargets: () => new Promise(r => setTimeout(() => r([{ type: 'page', tabId: 70, attached: true }, { type: 'page', tabId: 71, attached: false },
        { type: 'page', tabId: 72, attached: true }, { type: 'background_page', extensionId: 'other', attached: true }]), 50)),
      attach: async ({ tabId }) => { log.push(['attach', tabId]); },
      detach: async ({ tabId }) => { log.push(['detach', tabId]); if (tabId !== 70) throw new Error('Debugger is not attached to the tab with id: ' + tabId); },
      sendCommand: async ({ tabId }, method, params) => {
        log.push([method, tabId, params?.expression?.includes('__bmVisible') ? 'unspoof' : '']);
        if (tabId === 72) throw new Error('Debugger is not attached to the tab with id: 72');
        return {};
      },
    },
  };
  const { dispatch } = await import(${JSON.stringify(new URL('./src/main.js', import.meta.url).href)});
  await dispatch('action', { tabId: 70, action: 'paint', method: 'pump', ms: 100 });
  console.log(JSON.stringify(log));
  process.exit(0);
`;
const rl = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', RECONCILE], { encoding: 'utf8' }).trim().split('\n').pop());
const at = (...e) => rl.findIndex(x => JSON.stringify(x.slice(0, e.length)) === JSON.stringify(e));
assert.deepStrictEqual(rl.filter(([w]) => w === 'detach').map(([, t]) => t).sort(), [70, 72], JSON.stringify(rl));
assert.ok(at('Runtime.evaluate', 70, 'unspoof') >= 0 && at('Runtime.evaluate', 70, 'unspoof') < at('detach', 70), JSON.stringify(rl));
assert.ok(at('detach', 70) < at('attach', 70), `the first call waited for the reconcile: ${JSON.stringify(rl)}`);
assert.ok(!rl.some(([, t]) => t === 71), JSON.stringify(rl));

console.log('cdp session manager + owned pins + startup reconcile + run_script stop + no-debugger fallbacks OK');
process.exit(0); // idle-detach timers would otherwise keep node alive for 30s
