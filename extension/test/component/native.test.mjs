// Run: node extension/test/component/native.test.mjs
// platform/native.js (architecture.md §2.1 L1, WS4): the native port to the host. On FakeChrome with the virtual clock, every
// chrome.runtime.connectNative giving a fresh port the test drives (messages in, disconnects) and inspects (what was
// posted, whether it was still open). Invariants N1-N5. Each check imports its own copy of the module (a query string),
// so one check's port and backoff never leak into the next.
import assert from 'node:assert';
import console from 'node:console';
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { useVirtualClock } from '../harness/virtual-clock.mjs';
import { createFakeChrome, flush } from '../harness/fake-chrome.mjs';
import { NATIVE_REPLY_MAX, RECONNECT_MAX_MS, RECONNECT_MIN_MS } from '../../src/gen/contract.js';

useVirtualClock();

const failures = [];
let passed = 0;
async function check(title, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${title}`);
  } catch (e) {
    failures.push(title);
    console.log(`FAIL ${title}\n${e?.stack || e}\n`);
  }
}

// Escapes of the code under test: a reply to a dead port must not become one of these (N4)
const escaped = [];
process.on('unhandledRejection', e => escaped.push(`unhandledRejection: ${e?.message ?? e}`));
process.on('uncaughtException', e => escaped.push(`uncaughtException: ${e?.message ?? e}`));

// The virtual clock mocks the global setTimeout: read it at call time
const sleep = ms => new Promise(r => globalThis.setTimeout(r, ms));
async function until(what, cond, ms = 5 * RECONNECT_MAX_MS) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out (virtual ${ms}ms) waiting for ${what}`);
    await sleep(1);
  }
}

function listeners() {
  const fns = [];
  return { fns, addListener: fn => fns.push(fn), removeListener: fn => { const i = fns.indexOf(fn); if (i >= 0) fns.splice(i, 1); },
    hasListener: fn => fns.includes(fn), fire: (...args) => fns.slice().map(fn => fn(...args)) };
}

// A port like Chrome's: postMessage on a disconnected one throws; drop() is the host going away
function makePort(name) {
  const port = {
    name, sent: [], open: true, onMessage: listeners(), onDisconnect: listeners(),
    postMessage(msg) {
      if (!port.open) throw new Error('Attempting to use a disconnected port object');
      port.sent.push(JSON.parse(JSON.stringify(msg)));
    },
    disconnect() { port.open = false; },
    drop() { port.open = false; port.onDisconnect.fire(port); },
    deliver(msg) { port.onMessage.fire(msg, port); },
  };
  return port;
}

let copies = 0;
async function setup(world = {}) {
  const fake = createFakeChrome({ version: '4.0.0', ...world }).install();
  const ports = [], connects = [];
  fake.chrome.runtime.connectNative = name => {
    const port = makePort(name);
    ports.push(port);
    connects.push(Date.now());
    return port;
  };
  copies += 1;
  const native = await import(`../../src/platform/native.js?copy=${copies}`);
  const open = () => ports.filter(p => p.open).length;
  return { fake, ports, connects, native, open };
}

const WHO = { browser: 'edge', profile: '1a2b3c4d', name: 'work' };
const who = async () => ({ ...WHO });
const calls = [];
const handle = async (action, payload, ctx) => {
  calls.push({ action, payload, ctx });
  return action === 'ping' ? 'pong' : { echo: payload };
};

await check('[N1] startNative while a port is open opens no second one', async () => {
  const { ports, native, open } = await setup();
  native.startNative(handle, who);
  native.startNative(handle, who);
  await flush();
  native.startNative(handle, who);
  await sleep(RECONNECT_MAX_MS);
  assert.strictEqual(ports.length, 1, `${ports.length} ports`);
  assert.strictEqual(open(), 1);
  assert.strictEqual(ports[0].name, 'com.tabmanager.host');
});

await check('[N1] the keepalive and a pending reconnect together reopen one port, never two', async () => {
  const { ports, native, open } = await setup();
  native.startNative(handle, who);
  await flush();
  ports[0].drop();
  // The keepalive alarm fires while the reconnect timer is pending, then again after it
  native.startNative(handle, who);
  await sleep(1);
  native.startNative(handle, who);
  await sleep(RECONNECT_MIN_MS + 50);
  native.startNative(handle, who);
  await sleep(2 * RECONNECT_MAX_MS);
  assert.strictEqual(ports.length, 2, `${ports.length} ports after one drop`);
  assert.strictEqual(open(), 1);
});

await check('[N2] reconnect backoff starts at RECONNECT_MIN_MS and doubles up to RECONNECT_MAX_MS', async () => {
  const { ports, connects, native } = await setup();
  native.startNative(handle, who);
  await flush();
  const want = [];
  for (let d = RECONNECT_MIN_MS; want.length < 7; d = Math.min(2 * d, RECONNECT_MAX_MS)) want.push(d);
  const got = [];
  for (let i = 0; i < want.length; i++) {
    const t = Date.now();
    ports.at(-1).drop();
    await until(`reconnect ${i + 1}`, () => ports.length === i + 2);
    got.push(connects.at(-1) - t);
  }
  assert.ok(got.every((g, i) => Math.abs(g - want[i]) <= 5), `waits ${got} want ${want}`);
});

await check('[N2] any message from the host resets the backoff to RECONNECT_MIN_MS', async () => {
  const { ports, connects, native } = await setup();
  native.startNative(handle, who);
  await flush();
  for (let i = 0; i < 3; i++) {
    ports.at(-1).drop();
    await until('a reconnect', () => ports.length === i + 2);
  }
  // The next wait would be 8x the first; a message on the new port proves the host is back
  ports.at(-1).deliver({ id: 'ping', action: 'ping', payload: {} });
  await flush();
  const t = Date.now();
  ports.at(-1).drop();
  await until('the reconnect after a message', () => ports.length === 5);
  assert.ok(Math.abs(connects.at(-1) - t - RECONNECT_MIN_MS) <= 5, `waited ${connects.at(-1) - t}ms`);
});

await check('[N3] a reply up to the native cap goes as is; one byte over gets BASE\'s size error (bytes, not characters)', async () => {
  const { native } = await setup();
  const overhead = Buffer.byteLength(JSON.stringify({ id: 7, result: '' }));
  const fits = 'x'.repeat(NATIVE_REPLY_MAX - overhead);
  let r = native.sizedReply(7, fits);
  assert.ok(r.id === 7 && r.result === fits, 'a reply of exactly NATIVE_REPLY_MAX bytes must go');
  r = native.sizedReply(7, fits + 'x');
  assert.deepStrictEqual(r, { id: 7, result: { error: 'the answer is 64 MB, over the 64 MB one native message can carry: narrow it '
    + '(a smaller selection or filter) or split it' } });
  // Two UTF-8 bytes per character: few enough characters, too many bytes
  const wide = 'é'.repeat((NATIVE_REPLY_MAX - overhead) / 2 + 1);
  r = native.sizedReply(7, wide);
  assert.ok(r.result?.error?.startsWith('the answer is 64 MB, over the 64 MB'), JSON.stringify(r).slice(0, 200));
  const small = { tabs: [1, 2], text: 'é' };
  assert.deepStrictEqual(native.sizedReply('s1-2', small), { id: 's1-2', result: small });
});

await check('[R6-JS-13] [N3] a reply is sized without a second encoded copy of it (no Blob, no TextEncoder)', async () => {
  const { native } = await setup();
  const overhead = Buffer.byteLength(JSON.stringify({ id: 7, result: '' }));
  const made = [];
  const { Blob: RealBlob, TextEncoder: RealEncoder } = globalThis;
  globalThis.Blob = class extends RealBlob { constructor(...a) { made.push('Blob'); super(...a); } };
  globalThis.TextEncoder = class extends RealEncoder { constructor() { made.push('TextEncoder'); super(); } };
  try {
    assert.strictEqual(native.sizedReply(7, 'small').result, 'small');
    // Near the cap, in two- and four-byte characters: still counted exactly, still no copy
    const near = '€'.repeat(Math.floor((NATIVE_REPLY_MAX - overhead) / 3));
    assert.strictEqual(native.sizedReply(7, near).result, near);
    assert.ok(native.sizedReply(7, `${near}😀`).result.error?.startsWith('the answer is 64 MB'));
  } finally {
    Object.assign(globalThis, { Blob: RealBlob, TextEncoder: RealEncoder });
  }
  assert.deepStrictEqual(made, [], 'sizing a reply made an encoded copy of it');
});

await check('[N3] a reply that isn\'t JSON (BigInt, a cycle) gets BASE\'s encode error, also through the port', async () => {
  const { ports, native } = await setup();
  const cyclic = { a: 1 };
  cyclic.self = cyclic;
  for (const bad of [{ n: 10n }, cyclic, [1n]]) {
    const r = native.sizedReply('s1-3', bad);
    assert.strictEqual(r.id, 's1-3');
    const error = r.result?.error ?? '';
    assert.ok(error.startsWith('the answer can\'t be encoded as JSON (') && error.endsWith('): return plain data'), error);
    assert.deepStrictEqual(Object.keys(r.result), ['error']);
  }
  native.startNative(async () => ({ big: 1n }), who);
  await flush();
  ports[0].deliver({ id: 's9-1', action: 'getTabs', payload: {} });
  await flush();
  const reply = ports[0].sent.find(m => m.id === 's9-1');
  assert.ok(reply && reply.result.error.startsWith('the answer can\'t be encoded as JSON ('), JSON.stringify(ports[0].sent));
});

await check('[N4] a reply to a port that died meanwhile is dropped with a warning, never thrown, never sent to the new port', async () => {
  const { ports, native } = await setup();
  let finish;
  const slow = (action, payload) => (action === 'getTabs' ? new Promise(r => { finish = () => r({ late: true }); }) : handle(action, payload));
  native.startNative(slow, who);
  await flush();
  ports[0].deliver({ id: 's1-1', action: 'getTabs', payload: {} });
  await flush();
  ports[0].drop();
  await until('the reconnect', () => ports.length === 2);
  await flush();
  const warned = [];
  const warn = console.warn;
  console.warn = (...args) => warned.push(args.map(String).join(' '));
  const before = escaped.length;
  try {
    finish();
    await flush(10);
  } finally {
    console.warn = warn;
  }
  assert.strictEqual(escaped.length, before, escaped.slice(before).join('; '));
  assert.ok(warned.length >= 1, 'no warning for the dropped reply');
  assert.ok(!ports[1].sent.some(m => m.id === 's1-1'), `the old port's reply went to the new one: ${JSON.stringify(ports[1].sent)}`);
  assert.ok(!ports[0].sent.some(m => m.id === 's1-1'));
});

await check('[N5] identify carries browser, profile, name, the manifest version and protocol 1, on every (re)connect', async () => {
  const { ports, native } = await setup({ version: '4.0.0' });
  assert.strictEqual(native.PROTOCOL, 1);
  native.startNative(handle, who);
  await flush();
  const want = { action: 'identify', payload: { ...WHO, version: '4.0.0', protocol: 1 } };
  assert.deepStrictEqual(ports[0].sent[0], want);
  ports[0].drop();
  await until('the reconnect', () => ports.length === 2);
  await flush();
  assert.deepStrictEqual(ports[1].sent[0], want);
  assert.strictEqual(ports[1].sent.filter(m => m.action === 'identify').length, 1);
});

await check('[R6-JS-9] [N5] an identify that failed is sent again by the next startNative (keepalive) on the open port, once', async () => {
  const { ports, native } = await setup();
  let fails = 1;
  const flaky = async () => {
    if (fails-- > 0) throw new Error('IO error: storage busy');
    return { ...WHO };
  };
  native.startNative(handle, flaky);
  await flush();
  assert.deepStrictEqual(ports[0].sent, [], 'identify went out although it failed');
  for (let i = 0; i < 3; i++) {
    native.startNative(handle, flaky);
    await flush();
  }
  assert.strictEqual(ports.length, 1, 'the keepalive opened another port');
  assert.deepStrictEqual(ports[0].sent.filter(m => m.action === 'identify').map(m => m.payload.profile), [WHO.profile],
    JSON.stringify(ports[0].sent));
});

await check('[R6-JS-9] [N5] a reconnect while the dropped port\'s identify is still pending identifies the new port at once',
  async () => {
    const { ports, native } = await setup();
    let n = 0, release;
    const slow = () => (++n === 1 ? new Promise(r => { release = () => r({ ...WHO }); }) : Promise.resolve({ ...WHO }));
    native.startNative(handle, slow);
    await flush();
    ports[0].drop();
    await until('the reconnect', () => ports.length === 2);
    await flush();
    const identifies = p => p.sent.filter(m => m.action === 'identify').length;
    assert.strictEqual(identifies(ports[1]), 1, 'the new port waited for the dropped one\'s identify');
    release();
    await flush();
    native.startNative(handle, slow);
    await flush();
    assert.deepStrictEqual([identifies(ports[0]), identifies(ports[1])], [0, 1]);
  });

await check('[N5] requests reach the handler as (action, payload, {source: native}); replies carry their id; postRename renames', async () => {
  const { ports, native } = await setup();
  native.postRename('early'); // no port yet: nothing to tell, nothing thrown
  calls.length = 0;
  native.startNative(handle, who);
  await flush();
  ports[0].deliver({ id: 's4-1', action: 'getTabs', payload: { a: 1 } });
  ports[0].deliver({ id: 'ping', action: 'ping' });
  await flush();
  assert.deepStrictEqual(calls.map(c => [c.action, c.payload, c.ctx?.source]), [['getTabs', { a: 1 }, 'native'], ['ping', {}, 'native']]);
  assert.deepStrictEqual(ports[0].sent.slice(1), [{ id: 's4-1', result: { echo: { a: 1 } } }, { id: 'ping', result: 'pong' }]);
  native.postRename('dayjob');
  native.postRename(null);
  assert.deepStrictEqual(ports[0].sent.slice(-2), [{ action: 'rename', payload: { name: 'dayjob' } }, { action: 'rename', payload: { name: null } }]);
});

if (failures.length) {
  console.log(`\nnative.test: FAILED ${failures.length} of ${failures.length + passed}:\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log(`\nnative.test: all ${passed} checks passed`);
// The virtual clock and any reconnect timer would keep node running
process.exit(0);
