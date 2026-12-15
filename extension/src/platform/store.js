// @ts-check
// The only module that touches chrome.storage. A stored value is read and changed through a handle: key(name) for one
// storage key, keys([...]) for several that are always written together (in one storage write, in that order). Every
// read-modify-write of a key runs in that key's own queue, so concurrent updates lose nothing; values are cached per
// key once read, and the cache is dropped whenever storage reports a change (the popup writes keys too).

/**
 * @typedef {'local' | 'session'} Area
 * @typedef {{ loaded: boolean, value: unknown, gen: number, tail: Promise<void> }} Slot
 * @typedef {(value: unknown) => boolean} Validate
 */

/** @type {Map<string, Slot>} */
const slots = new Map(); // `${area}:${name}` -> its cache and queue
let watching = false;

/**
 * @param {Area} area
 * @param {string} name
 * @returns {Slot}
 */
function slot(area, name) {
  const id = `${area}:${name}`;
  let s = slots.get(id);
  if (!s) {
    s = { loaded: false, value: undefined, gen: 0, tail: Promise.resolve() };
    slots.set(id, s);
  }
  return s;
}

// A change from anywhere (another extension page, or our own write) drops the cached value: the next read asks storage,
// in the key's queue, so it sees every write queued before it
function watchChanges() {
  if (watching) return;
  watching = true;
  chrome.storage.onChanged.addListener((changes, area) => {
    for (const name of Object.keys(changes)) {
      const s = slots.get(`${area}:${name}`);
      if (s) {
        s.loaded = false;
        s.gen++;
      }
    }
  });
}

/**
 * fn once every operation queued before it on all of these slots has settled (slots taken in one fixed order, so two
 * groups sharing keys can't wait on each other); a failed fn doesn't stop the next.
 * @template T
 * @param {Slot[]} held
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
function queued(held, fn) {
  const before = Promise.all(held.map(s => s.tail));
  const run = before.then(fn);
  // swallow: the caller gets run's own rejection; the queue only needs to know it settled
  const tail = run.then(() => {}, () => {});
  for (const s of held) s.tail = tail;
  return run;
}

/**
 * The stored values of names, from the cache or storage (inside the queue).
 * @param {Area} area
 * @param {string[]} names
 * @param {Slot[]} held
 */
async function load(area, names, held) {
  if (held.some(s => !s.loaded)) {
    const gens = held.map(s => s.gen);
    // Every name, not only the missing ones: a cached one may be dropped by a change while storage answers, and is
    // then read from what storage answered (it was never asked for, so its fallback was read)
    const got = await chrome.storage[area].get(names);
    // A change reported while storage answered: don't cache what may already be stale
    held.forEach((s, i) => {
      if (!s.loaded && s.gen === gens[i]) Object.assign(s, { loaded: true, value: got[names[i]] });
    });
    return names.map((n, i) => (held[i].loaded ? held[i].value : got[n]));
  }
  return held.map(s => s.value);
}

/**
 * Stored values as callers read them: a value that is missing or fails its check reads as its fallback; callers
 * always get their own copy.
 * @param {string[]} names
 * @param {unknown[]} raw
 * @param {Record<string, unknown>} fallback
 * @param {Record<string, Validate>} validate
 */
const decode = (names, raw, fallback, validate) => Object.fromEntries(names.map((n, i) => {
  const ok = raw[i] !== undefined && (!validate[n] || validate[n](raw[i]));
  return [n, structuredClone(ok ? raw[i] : fallback[n])];
}));

/**
 * The values of names that values has, as a copy of their own (in names' order): what is written and cached is never
 * an object a caller still holds, so changing it later can't change the cache.
 * @param {string[]} names
 * @param {Record<string, unknown>} values
 */
const own = (names, values) =>
  Object.fromEntries(names.filter(n => Object.hasOwn(values, n)).map(n => [n, structuredClone(values[n])]));

/**
 * Write items (own()'s copy) in one storage write, then cache them: only once storage took them, so a failed write
 * leaves the cached values as they were, and only a key no change was reported for meanwhile (another page may have
 * written it after this write landed: the next read asks storage, as load does).
 * @param {Area} area
 * @param {string[]} names
 * @param {Slot[]} held
 * @param {Record<string, unknown>} items
 */
async function write(area, names, held, items) {
  const gens = held.map(s => s.gen);
  await chrome.storage[area].set(items);
  for (const [i, n] of names.entries()) {
    if (Object.hasOwn(items, n) && held[i].gen === gens[i]) Object.assign(held[i], { loaded: true, value: items[n] });
  }
}

/**
 * A handle on several storage keys written together (in one storage write, in names' order).
 * @param {string[]} names
 * @param {{ area?: Area, fallback?: Record<string, unknown>, validate?: Record<string, Validate>,
 *   fresh?: boolean }} [opts]
 */
export function keys(names, { area = 'local', fallback = {}, validate = {}, fresh = false } = {}) {
  watchChanges();
  const held = names.map(n => slot(area, n));
  const read = async () => {
    // fresh: storage is asked every time (another page's write is seen before its change event arrives)
    if (fresh) for (const s of held) s.loaded = false;
    return decode(names, await load(area, names, held), fallback, validate);
  };
  return {
    /** The values ({ name: value }), as of every write queued before this read. */
    get: () => queued(held, read),
    /**
     * Read, change, write, in the keys' queue: fn gets a copy of the values and changes it in place (returning
     * nothing) or returns new ones; resolves what was written (not the cached object). Rejects (nothing cached
     * changes) when fn or the write fails. fn must not use a handle on these same keys (it would wait for itself).
     * @param {(values: Record<string, any>) => unknown} fn
     */
    update: fn => queued(held, async () => {
      const draft = await read();
      const returned = await fn(draft);
      const next = /** @type {Record<string, unknown>} */ (returned === undefined ? draft : returned);
      await write(area, names, held, own(names, next));
      return next;
    }),
    /**
     * Write these values (keys of names only), in the queue; copied now, so changing them after the call changes
     * nothing.
     * @param {Record<string, unknown>} values
     */
    set: values => {
      const items = own(names, values);
      return queued(held, () => write(area, names, held, items));
    },
  };
}

/**
 * A handle on one storage key: get() its value (fallback when missing or when validate says it's corrupt),
 * update(fn) a serialized read-modify-write (fn changes the copy it gets in place, or returns the new value; resolves
 * the value written), set(value).
 * @param {string} name
 * @param {{ area?: Area, fallback?: unknown, validate?: Validate, fresh?: boolean }} [opts]
 */
export function key(name, { area = 'local', fallback, validate, fresh = false } = {}) {
  const group = keys([name],
    { area, fallback: { [name]: fallback }, validate: validate ? { [name]: validate } : {}, fresh });
  return {
    /** @returns {Promise<any>} */
    get: () => group.get().then(v => v[name]),
    /**
     * @param {(value: any) => unknown} fn
     * @returns {Promise<any>}
     */
    update: fn => group.update(async v => {
      const returned = await fn(v[name]);
      return { [name]: returned === undefined ? v[name] : returned };
    }).then(v => v[name]),
    /** @param {unknown} value */
    set: value => group.set({ [name]: value }),
  };
}

// This browser session's id, made on first use and kept in chrome.storage.session. The browser clears that when it
// restarts (and renumbers its tabs), and when the extension is reloaded or updated; a worker restart keeps it
/** @type {Promise<string> | null} */
let bootIdPromise = null;

/**
 * This browser session's id (a tab id counts only in the session that saw it).
 * @returns {Promise<string>}
 */
export function bootId() {
  bootIdPromise ||= readOrMakeBootId().catch(e => {
    bootIdPromise = null; // a failure is not remembered: the next call tries again
    throw e;
  });
  return bootIdPromise;
}

async function readOrMakeBootId() {
  const { bootId: id } = await chrome.storage.session.get('bootId');
  if (typeof id === 'string' && id) return id;
  const fresh = crypto.randomUUID();
  await chrome.storage.session.set({ bootId: fresh });
  return fresh;
}
