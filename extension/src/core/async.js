// @ts-check
// Waiting and ordering helpers: sleeps, bounded waits, per-key queues, bounded concurrency. Pure: timers only once
// called, no chrome.*, nothing runs at import.
import { TimeoutError } from './errors.js';

/** @param {number} ms */
export const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * p, or a TimeoutError `<label> timed out after <ms>ms` once ms passed. A stuck call must reject so the caller can
 * recover (and the debugger session gets dropped); otherwise every later command on the tab queues behind it.
 * @template T
 * @param {Promise<T>} p
 * @param {number} ms
 * @param {string} label
 * @returns {Promise<T>}
 */
export function withTimeout(p, ms, label) {
  // swallow: only marks p handled; the race below still reports its rejection
  p.catch(() => {});
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const expire = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new TimeoutError(`${label} timed out after ${ms}ms`)), ms);
  });
  // Cleared once p settles: hot loops (frame pumps) would otherwise pile up one pending timer per call
  return /** @type {Promise<T>} */ (Promise.race([p, expire]).finally(() => clearTimeout(timer)));
}

/**
 * Calls for one key run one after another, each once the previous one settled (FIFO; a call that failed doesn't stop
 * the next): per-tab state that is checked, then awaited on (a pin), then recorded can't be changed in between.
 * @returns {<T>(key: unknown, fn: () => T | Promise<T>) => Promise<T>}
 */
export function serialByKey() {
  /** @type {Map<unknown, Promise<void>>} */
  const tails = new Map();
  return (key, fn) => {
    const run = (tails.get(key) || Promise.resolve()).then(fn);
    // swallow: the caller gets run's own rejection; the queue only needs to know it settled
    const tail = run.then(() => {}, () => {});
    tails.set(key, tail);
    tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    return run;
  };
}

/**
 * One such queue for everything (serialByKey with a single key): queue(fn) runs fn once every call queued before it
 * has settled, and returns fn's promise. For read-modify-writes of one storage key and other one-at-a-time work.
 * @returns {<T>(fn: () => T | Promise<T>) => Promise<T>}
 */
export function serialQueue() {
  const serial = serialByKey();
  return fn => serial(0, fn);
}

/**
 * fn over items with at most `limit` running at once; the results keep the items' order.
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
export async function mapLimit(items, limit, fn) {
  /** @type {R[]} */
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
