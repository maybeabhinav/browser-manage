// Run: node extension/test/component/platform-store.test.mjs
// platform/store.js (architecture.md §2.1 L1, §3.3) on FakeChrome: the one owner of chrome.storage. key(name, { area, fallback,
// validate }) → { get, update(fn), set }: one queue per storage key, so read-modify-writes never lose each other's work;
// a failed write leaves the value as it was; a stored value that fails validate reads as the fallback. bootId(): this
// browser session's id, kept in storage.session. Invariants ST1–ST3. A change another page makes while a write is on
// its way is never hidden by caching that write [R7-J-md18].
import assert from 'node:assert';
import { start, check, finish, outcome, flush, calls } from './platform-kit.mjs';

const world = {
  tabs: [],
  storage: { local: { corruptList: 'not a list', corruptMap: [1, 2], goodList: ['kept'] }, session: {} },
};
const { fake } = start(world);
const store = await import('../../src/platform/store.js');
await flush(40);

// Let held storage writes through one at a time, with the event loop turning between them
async function drip(name) {
  for (let i = 0; i < 500 && (fake.held(name) || i < 3); i++) {
    fake.release(name, 1);
    await flush(2);
  }
  fake.release(name);
}

await check('[ST1] 40 concurrent updates of one key lose nothing, with every write held up', async () => {
  const k = store.key('st1Counter', { fallback: 0 });
  fake.hold('storage.local.set');
  fake.hold('storage.local.get');
  const updates = Array.from({ length: 40 }, () => k.update(v => v + 1));
  try {
    await flush();
    fake.release('storage.local.get');
    await drip('storage.local.set');
  } finally {
    fake.release('storage.local.get');
    fake.release('storage.local.set');
  }
  await Promise.all(updates);
  assert.strictEqual(await k.get(), 40);
  assert.strictEqual(fake.state.storage.local.st1Counter, 40);
});

await check('[ST1] two handles on one storage key share its queue', async () => {
  const a = store.key('st1Shared', { fallback: [] });
  const b = store.key('st1Shared', { fallback: [] });
  fake.hold('storage.local.set');
  const updates = [];
  for (let i = 0; i < 10; i++) updates.push(a.update(v => [...v, `a${i}`]), b.update(v => [...v, `b${i}`]));
  try {
    await flush();
    await drip('storage.local.set');
  } finally {
    fake.release('storage.local.set');
  }
  await Promise.all(updates);
  assert.strictEqual(fake.state.storage.local.st1Shared.length, 20, JSON.stringify(fake.state.storage.local.st1Shared));
  assert.deepStrictEqual((await a.get()).length, 20);
});

await check('[ST2] a failed write rejects update and leaves the value as it was', async () => {
  const k = store.key('st2Value', { fallback: 0 });
  await k.set(5);
  world.errors = { 'storage.local.set': 'QUOTA_BYTES quota exceeded' };
  let r;
  try {
    r = await outcome(k.update(v => v + 1));
  } finally {
    delete world.errors;
  }
  assert.match(String(r.error?.message), /QUOTA_BYTES/);
  assert.strictEqual(await k.get(), 5, 'the failed write\'s value was kept');
  assert.strictEqual(fake.state.storage.local.st2Value, 5);
  await k.update(v => v + 1);
  assert.strictEqual(await k.get(), 6, 'the key works again after a failure');
});

await check('[ST2] a failed set rejects and leaves the value as it was', async () => {
  const k = store.key('st2Set', { fallback: 'none' });
  await k.set('first');
  world.errors = { 'storage.local.set': 'QUOTA_BYTES quota exceeded' };
  let r;
  try {
    r = await outcome(k.set('second'));
  } finally {
    delete world.errors;
  }
  assert.match(String(r.error?.message), /QUOTA_BYTES/);
  assert.strictEqual(await k.get(), 'first');
});

await check('[ST2] the queue goes on after a failed write: the next update starts from the kept value', async () => {
  const k = store.key('st2Queue', { fallback: 0 });
  await k.set(10);
  world.errors = { 'storage.local.set': { $seq: ['QUOTA_BYTES quota exceeded', null] } };
  let first, second;
  try {
    [first, second] = await Promise.all([outcome(k.update(v => v + 1)), outcome(k.update(v => v + 100))]);
  } finally {
    delete world.errors;
  }
  assert.match(String(first.error?.message), /QUOTA_BYTES/);
  assert.ok(!second.error, `the second update failed too: ${second.error}`);
  assert.strictEqual(await k.get(), 110, 'the second update saw the failed write\'s value');
  assert.strictEqual(fake.state.storage.local.st2Queue, 110);
});

await check('[ST2] an update that changes an object or array in place, then fails to write, leaves the value as it was', async () => {
  const obj = store.key('st2Object', { fallback: {} });
  await obj.set({ a: 1, list: [1], nested: { n: 1 } });
  const list = store.key('st2Array', { fallback: [] });
  await list.set(['kept']);
  world.errors = { 'storage.local.set': 'QUOTA_BYTES quota exceeded' };
  let r1, r2;
  try {
    r1 = await outcome(obj.update(v => { v.a = 2; v.list.push(2); v.nested.n = 2; v.added = true; }));
    r2 = await outcome(list.update(v => { v.push('lost'); v[0] = 'changed'; }));
  } finally {
    delete world.errors;
  }
  assert.match(String(r1.error?.message), /QUOTA_BYTES/);
  assert.match(String(r2.error?.message), /QUOTA_BYTES/);
  assert.deepStrictEqual(await obj.get(), { a: 1, list: [1], nested: { n: 1 } }, 'the failed update changed the cached object');
  assert.deepStrictEqual(await list.get(), ['kept'], 'the failed update changed the cached array');
});

await check('[ST2] a value read is the caller\'s own copy: changing it changes neither the cache nor a later write', async () => {
  const k = store.key('st2Copy', { fallback: {} });
  await k.set({ a: 1, list: [1] });
  const got = await k.get();
  got.a = 'changed';
  got.list.push('changed');
  assert.deepStrictEqual(await k.get(), { a: 1, list: [1] });
  await k.update(v => { v.b = 2; });
  assert.deepStrictEqual(fake.state.storage.local.st2Copy, { a: 1, list: [1], b: 2 });
});

await check('[ST2] the cache keeps what was written: changing the object given to set, or the one update answered, changes '
  + 'neither get() nor a later write', async () => {
  const k = store.key('st2Alias', { fallback: {} });
  const given = { a: 1, nested: { n: 1 } };
  await k.set(given);
  given.a = 999;
  given.nested.n = 999;
  assert.deepStrictEqual(await k.get(), { a: 1, nested: { n: 1 } }, 'the cache is the caller\'s object');
  const answered = await k.update(v => { v.b = 2; });
  if (answered && typeof answered === 'object') {
    answered.a = 'changed';
    answered.b = 'changed';
  }
  assert.deepStrictEqual(await k.get(), { a: 1, nested: { n: 1 }, b: 2 }, 'the cache is the object update answered');
  assert.deepStrictEqual(fake.state.storage.local.st2Alias, { a: 1, nested: { n: 1 }, b: 2 });
  await k.update(v => { v.c = 3; });
  assert.deepStrictEqual(fake.state.storage.local.st2Alias, { a: 1, nested: { n: 1 }, b: 2, c: 3 }, 'a stale value was written');
});

await check('[ST3] a stored value that fails validate reads as the fallback', async () => {
  const list = store.key('corruptList', { fallback: [], validate: Array.isArray });
  assert.deepStrictEqual(await list.get(), []);
  const isMap = v => !!v && typeof v === 'object' && !Array.isArray(v);
  const map = store.key('corruptMap', { fallback: {}, validate: isMap });
  assert.deepStrictEqual(await map.get(), {});
  const good = store.key('goodList', { fallback: [], validate: Array.isArray });
  assert.deepStrictEqual(await good.get(), ['kept']);
});

await check('[ST3] update starts from the fallback when the stored value fails validate', async () => {
  const list = store.key('corruptList', { fallback: [], validate: Array.isArray });
  await list.update(v => [...v, 'first']);
  assert.deepStrictEqual(fake.state.storage.local.corruptList, ['first']);
});

await check('[ST3] a missing value reads as the fallback', async () => {
  assert.strictEqual(await store.key('neverWritten', { fallback: 42 }).get(), 42);
});

await check('[R6-JS-5] a group read whose cached key changes while storage answers the others gets the stored value, '
  + 'never the fallback', async () => {
  fake.state.storage.local.raceA = 'A1';
  fake.state.storage.local.raceB = 'B1';
  const a = store.key('raceA', { fallback: 'FALLBACK' });
  const group = store.keys(['raceA', 'raceB'], { fallback: { raceA: 'FALLBACK', raceB: 'FALLBACK' } });
  assert.strictEqual(await a.get(), 'A1'); // raceA cached, raceB not
  fake.hold('storage.local.get');
  let read;
  try {
    read = group.get();
    await flush(5);
    // Another extension page writes raceA while storage answers: its change event drops raceA's cached value
    await fake.chrome.storage.local.set({ raceA: 'A2' });
  } finally {
    fake.release('storage.local.get');
  }
  assert.deepStrictEqual(await read, { raceA: 'A2', raceB: 'B1' });
  assert.deepStrictEqual(await group.get(), { raceA: 'A2', raceB: 'B1' });
});

await check('[ST2] [R7-J-md18] a write whose key another page changed while storage took it doesn\'t cache over that '
  + 'change: the next read is what storage holds', async () => {
  const k = store.key('raceW', { fallback: 'FALLBACK' });
  const { set } = fake.chrome.storage.local;
  // Another extension page writes raceW right after ours landed, its change event in before our write resolves
  fake.chrome.storage.local.set = async items => {
    await set(items);
    if (Object.hasOwn(items, 'raceW')) await set({ raceW: 'theirs' });
  };
  try {
    await k.set('mine');
  } finally {
    fake.chrome.storage.local.set = set;
  }
  assert.strictEqual(fake.state.storage.local.raceW, 'theirs');
  assert.strictEqual(await k.get(), 'theirs', 'the cache kept our write over the newer one in storage');
});

await check('store: area session keeps its values in storage.session', async () => {
  const k = store.key('sessionThing', { area: 'session', fallback: null });
  await k.set('v');
  assert.strictEqual(fake.state.storage.session.sessionThing, 'v');
  assert.ok(!('sessionThing' in fake.state.storage.local));
  assert.strictEqual(await k.get(), 'v');
});

await check('store: bootId is made once, kept in storage.session, the same for concurrent first callers', async () => {
  const [a, b] = await Promise.all([store.bootId(), store.bootId()]);
  assert.strictEqual(typeof a, 'string');
  assert.ok(a.length > 0);
  assert.strictEqual(a, b);
  assert.strictEqual(await store.bootId(), a);
  assert.strictEqual(fake.state.storage.session.bootId, a);
  const writes = calls(fake, 'storage.session.set').filter(e => e.args?.[0]?.includes('bootId'));
  assert.strictEqual(writes.length, 1);
});

finish('platform-store');
