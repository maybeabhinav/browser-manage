// Run: node extension/test/component/dispatch-worker.test.mjs
// src/worker.js (architecture.md §1.4 L5, §2.1 L4/L5): what it wires at import, seen from outside. The native port: a host
// message {id, action, payload} runs dispatch with source native and answers {id, result} (sizedReply); identify, sent
// on connect, carries browser (PF1: Edg/ → edge, else chrome), profile, name, version and protocol (N5). The popup:
// runtime.onMessage takes BASE's message shape {action, ...payload} (popup/api.js sends it), runs the same dispatch with
// source popup and answers through sendResponse, returning true; an unknown action gets no reply, and so does a sender
// that isn't one of the extension's own pages (a script in a web page's tab) [R7-J-md11]. Alarms: keepalive
// reconnects a dropped port (never a second one), checkpoint runs with its failure caught; a worker start keeps the
// checkpoint alarm a worker before it made (creating it again would restart its period) [R7-J-md3].
import assert from 'node:assert';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, URL } from 'node:url';
import { WIRE_PROTOCOL } from '../../src/gen/contract.js';
import {
  startWorker, check, finish, flush, sleep, text, json, POPUP, isWireFailure, focusError, goneError, someTabs,
} from './dispatch-kit.mjs';

const world = { tabs: [...someTabs(5, 8)], storage: { local: { scriptAllowlist: ['*'] } }, version: '4.0.0' };
const { fake, call, startup } = await startWorker(world);

const unhandled = [];
process.on('unhandledRejection', e => { unhandled.push(e?.message ?? String(e)); });

// The reply the worker posted to the host for request id (waits on the virtual clock)
async function reply(id, ms = 60_000) {
  for (let t = 0; t < ms; t += 10) {
    const m = fake.port.messages.find(x => x && x.id === id);
    if (m) return m;
    await sleep(10);
  }
  throw new Error(`no reply to request ${id}`);
}
// The popup page as runtime.onMessage names its sender
const POPUP_PAGE = { id: 'fakeextensionid', url: 'chrome-extension://fakeextensionid/popup/popup.html' };
// The popup's message through runtime.onMessage (or sender's): { returned, replies } once the reply came (or ms passed)
async function popupSend(message, ms = 60_000, sender = POPUP_PAGE) {
  const replies = [];
  const returned = fake.events.runtimeMessage.fire(message, sender, r => { replies.push(json(r)); });
  for (let t = 0; t < ms && !replies.length && returned.some(v => v === true); t += 10) await sleep(10);
  await flush(5);
  return { returned, replies };
}

await check('[worker] at start: one native port, identify sent first, the keepalive and checkpoint alarms created', async () => {
  assert.strictEqual(startup.filter(e => e.api === 'runtime.connectNative').length, 1);
  assert.strictEqual(fake.port.messages[0]?.action, 'identify', text(fake.port.messages[0]));
  const alarms = startup.filter(e => e.api === 'alarms.create').map(e => e.args[0]).sort();
  assert.deepStrictEqual(alarms, ['checkpoint', 'keepalive']);
  assert.strictEqual(fake.events.runtimeMessage.fns.length, 1, 'one runtime.onMessage listener');
});

await check('[PF1] [N5] identify carries browser, profile, name, version and protocol, in that order', async () => {
  const { payload } = fake.port.messages[0];
  assert.deepStrictEqual(Object.keys(payload), ['browser', 'profile', 'name', 'version', 'protocol']);
  assert.strictEqual(payload.browser, 'chrome', 'node\'s user agent has no Edg/ token');
  assert.match(payload.profile, /^[0-9a-f-]{8}$/);
  assert.strictEqual(fake.state.storage.local.profileId, payload.profile, 'the profile id is kept in storage');
  assert.strictEqual(payload.name, null);
  assert.strictEqual(payload.version, '4.0.0');
  assert.strictEqual(payload.protocol, WIRE_PROTOCOL);
});

const ALARMS_CHILD = fileURLToPath(new URL('./dispatch-alarms-child.mjs', import.meta.url));
await check('[R7-J-md3] a worker start keeps the checkpoint alarm an earlier worker made (its period goes on), and makes '
  + 'one when there is none or its period differs', async () => {
  const created = existing => {
    const out = spawnSync(process.execPath, [ALARMS_CHILD, JSON.stringify(existing)], { encoding: 'utf8', timeout: 60_000 });
    const last = (out.stdout || '').trim().split('\n').pop();
    try { return JSON.parse(last).created; } catch { throw new Error(`child failed: ${(out.stderr || '').trim().slice(-300)}`); }
  };
  const alarm = periodInMinutes => ({ name: 'checkpoint', periodInMinutes, scheduledTime: Date.now() + 60_000 });
  assert.deepStrictEqual(created(alarm(30)), ['keepalive'], 'the checkpoint alarm was made again: its period restarted');
  assert.deepStrictEqual(created(null), ['checkpoint', 'keepalive']);
  assert.deepStrictEqual(created(alarm(5)), ['checkpoint', 'keepalive']);
});

const CHILD = fileURLToPath(new URL('./dispatch-identify-child.mjs', import.meta.url));
function identifyUnder(ua, w = {}, says = {}) {
  const out = spawnSync(process.execPath, [CHILD, ua, JSON.stringify(w), JSON.stringify(says)], { encoding: 'utf8', timeout: 60_000 });
  const last = (out.stdout || '').trim().split('\n').pop();
  try { return JSON.parse(last); } catch { throw new Error(`child failed: ${(out.stderr || '').trim().split('\n').slice(-3).join(' | ')}`); }
}
const EDGE = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 '
  + 'Safari/537.36 Edg/131.0.0.0';
const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 '
  + 'Safari/537.36';

await check('[PF1] the browser name comes from the user agent: an Edg/ token is edge, anything else chrome', async () => {
  for (const [ua, browser] of [[EDGE, 'edge'], [CHROME, 'chrome'], ['', 'chrome'], ['Edge/18 EdgA/1', 'chrome']]) {
    const { messages } = identifyUnder(ua);
    assert.strictEqual(messages[0]?.action, 'identify', ua);
    assert.strictEqual(messages[0].payload.browser, browser, ua);
  }
});

await check('[PF1] Brave and the Firefox family are told by what the browser says of itself; a check that fails leaves the others',
  async () => {
    const says = [[{ brands: ['Chromium', 'Brave'] }, 'brave'], [{ brave: true }, 'brave'], [{ brave: false }, 'chrome'],
      [{ brave: 'throws', brands: ['Chromium', 'Google Chrome'] }, 'chrome'], [{ gecko: 'Firefox' }, 'firefox'],
      [{ gecko: 'Mullvad Browser' }, 'mullvad']];
    for (const [s, browser] of says) assert.strictEqual(identifyUnder(CHROME, {}, s).messages[0].payload.browser, browser, text(s));
  });

await check('[PF1] a stored profile id and name are what identify sends; the id is not rewritten', async () => {
  const { messages, storage } = identifyUnder(EDGE, { storage: { local: { profileId: 'abcd1234', profileName: 'work' } } });
  assert.deepStrictEqual({ ...messages[0].payload, version: 'v', protocol: 'p' },
    { browser: 'edge', profile: 'abcd1234', name: 'work', version: 'v', protocol: 'p' });
  assert.strictEqual(storage.profileId, 'abcd1234');
});

await check('[worker] a host message {id, action, payload} is dispatched as native and answered {id, result}', async () => {
  fake.port.onMessage.fire({ id: 41, action: 'ping', payload: {} });
  assert.strictEqual(text(await reply(41)), text({ id: 41, result: 'pong' }));
  fake.port.onMessage.fire({ id: 42, action: 'getTabs' });
  const rows = (await reply(42)).result;
  assert.ok(Array.isArray(rows) && rows.length === 4, text(rows));
  fake.port.onMessage.fire({ id: 43, action: 'nope', payload: {} });
  assert.strictEqual(text(await reply(43)), text({ id: 43, result: { error: 'Unknown action: nope' } }));
});

await check('[worker] the host\'s calls are native: focus gated, popup-only refused', async () => {
  fake.port.onMessage.fire({ id: 44, action: 'openTabs', payload: { urls: ['https://a.example.com/'], active: true } });
  assert.strictEqual(text((await reply(44)).result), text({ error: focusError('open_tabs active=true') }));
  fake.port.onMessage.fire({ id: 45, action: 'setProfileName', payload: { name: 'agent' } });
  assert.ok(isWireFailure((await reply(45)).result), text((await reply(45)).result));
  assert.strictEqual(fake.state.storage.local.profileName, undefined);
});

await check('[popup] {action, ...payload} runs as the popup; the listener returns true and sendResponse gets the wire value', async () => {
  const { returned, replies } = await popupSend({ action: 'getTabs' });
  assert.deepStrictEqual(returned, [true], 'the listener keeps the channel open for an async reply');
  assert.strictEqual(replies.length, 1);
  assert.strictEqual(text(replies[0]), text(await call('getTabs', {}, POPUP)));
});

await check('[popup] the message\'s other keys are the payload: closeTabs closes what it names', async () => {
  const { replies } = await popupSend({ action: 'closeTabs', tabIds: [8] });
  assert.strictEqual(text(replies[0]), text({ closed: 1, alreadyClosed: [] }));
  assert.strictEqual(fake.tab(8), null);
});

await check('[popup] [R7-J-md11] only the extension\'s own pages are the popup: a script in a web page\'s tab, or a '
  + 'sender with no page, gets no reply and runs nothing', async () => {
  const strangers = [{ id: 'fakeextensionid', url: 'https://site7.example/', tab: { id: 7 } }, { id: 'fakeextensionid' },
    { id: 'otherextension', url: 'chrome-extension://otherextension/page.html' }];
  for (const sender of strangers) {
    const { returned, replies } = await popupSend({ action: 'closeTabs', tabIds: [7] }, 1000, sender);
    assert.ok(!returned.includes(true), `${text(sender)}: the listener kept the channel open`);
    assert.deepStrictEqual(replies, [], `${text(sender)}: replied`);
    assert.ok(fake.tab(7), `${text(sender)}: the tab was closed`);
  }
  // The popup page opened in a tab of its own is still the extension's page
  const { replies } = await popupSend({ action: 'getTabs' }, 60_000, { ...POPUP_PAGE, tab: { id: 5 } });
  assert.ok(Array.isArray(replies[0]), text(replies[0]));
});

await check('[popup] source popup: a popup-only action runs, and its rename reaches the host', async () => {
  const { replies } = await popupSend({ action: 'setProfileName', name: ' Home ' });
  assert.strictEqual(text(replies[0]), text({ ok: true, name: 'home' }));
  assert.strictEqual(fake.state.storage.local.profileName, 'home');
  assert.deepStrictEqual(fake.port.messages.at(-1), { action: 'rename', payload: { name: 'home' } });
});

await check('[popup] source popup: a focus-taking call is the human\'s and runs', async () => {
  const before = fake.log.length;
  const { replies } = await popupSend({ action: 'openTabs', urls: ['https://a.example.com/'], active: true, waitUntil: 'none' });
  assert.strictEqual(replies[0]?.opened, 1, text(replies[0]));
  assert.ok(fake.log.slice(before).some(e => e.api === 'tabs.update' && e.args[1]?.active));
});

await check('[popup] a failing call replies its failure (the popup throws on it)', async () => {
  const { replies } = await popupSend({ action: 'readPage', tabId: 99 });
  assert.strictEqual(text(replies[0]), text({ error: goneError(99), gone: true }));
});

await check('[popup] an unknown action, or no action at all, gets no reply and doesn\'t throw', async () => {
  assert.strictEqual(fake.events.runtimeMessage.fns.length, 1, 'the worker listens for the popup');
  for (const message of [{ action: 'nope' }, { action: 'constructor' }, { action: '__proto__' }, {}, null, 'getTabs', 5]) {
    let r;
    assert.doesNotThrow(() => { r = popupSend(message, 1000); }, text(message));
    const { returned, replies } = await r;
    assert.ok(!returned.includes(true), `${text(message)}: the listener kept the channel open`);
    assert.deepStrictEqual(replies, [], `${text(message)}: replied`);
  }
});

await check('[worker] keepalive while the port is open opens no second port (N1); after a disconnect it reconnects', async () => {
  const connects = () => fake.log.filter(e => e.api === 'runtime.connectNative').length;
  const n = connects();
  await Promise.all(fake.events.alarms.fire({ name: 'keepalive' }));
  await flush(10);
  assert.strictEqual(connects(), n, 'a second port');
  fake.port.onDisconnect.fire();
  await sleep(100);
  await Promise.all(fake.events.alarms.fire({ name: 'keepalive' }));
  await flush(10);
  assert.strictEqual(connects(), n + 1, 'no reconnect after the port dropped');
});

await check('[worker] a failing checkpoint alarm is caught: no unhandled rejection', async () => {
  let queried = 0;
  fake.chrome.tabs.query = async () => { queried += 1; throw new Error('Browser is shutting down'); };
  fake.chrome.storage.local.set = async () => { throw new Error('QUOTA_BYTES quota exceeded'); };
  assert.strictEqual(fake.events.alarms.fns.length, 1, 'the worker listens for its alarms');
  // As Chrome does: the listener's returned promise is not awaited or handled by the event
  fake.events.alarms.fire({ name: 'checkpoint' });
  await sleep(100);
  assert.ok(queried >= 1, 'the checkpoint alarm ran no checkpoint (it lists the open tabs)');
  assert.deepStrictEqual(unhandled, []);
});

finish('dispatch-worker.test');
