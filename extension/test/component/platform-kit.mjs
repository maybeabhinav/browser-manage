// Test helper (not a test) for the component tests of src/platform and src/services: FakeChrome (test/harness) on a
// virtual clock, checks titled with the invariant they prove ("[C1] ..."), and small readers of the fake's call log.
// start(world) must run before the module under test is imported (platform modules read chrome.* at import).
// The clock: timers and Date are node's mock timers, moved 1 ms after every event-loop turn (setImmediate stays real), so
// every promise chain settles before time moves and a wait ends on the same virtual ms on every run. pause() stops the
// automatic steps; advance(ms) then moves time by exactly ms. No check sleeps or reads the wall clock.
import assert from 'node:assert';
import console from 'node:console';
import process from 'node:process';
import { mock } from 'node:test';
import { setImmediate } from 'node:timers';
import { createFakeChrome, flush } from '../harness/fake-chrome.mjs';
import { toWire } from '../../src/core/errors.js';

export { flush };
// A virtual wait (the mocked setTimeout)
export const sleep = ms => new Promise(r => globalThis.setTimeout(r, ms));
// Where the virtual clock starts (the goldens' start), so timestamps are the same on every run
export const CLOCK_START = Date.UTC(2026, 0, 1);
// A wait longer than this (virtual) means it never ends: fail with that instead of spinning
const MAX_VIRTUAL_MS = 30 * 60_000;

function useClock() {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: CLOCK_START });
  let auto = true, on = true;
  const pump = () => {
    if (!on) return;
    if (auto) {
      mock.timers.tick(1);
      if (Date.now() - CLOCK_START > MAX_VIRTUAL_MS) {
        console.error(`virtual clock passed ${MAX_VIRTUAL_MS}ms: a wait never ended`);
        process.exit(1);
      }
    }
    setImmediate(pump);
  };
  setImmediate(pump);
  return {
    pause() { auto = false; },
    resume() { auto = true; },
    // Move a paused clock by exactly ms, one ms per event-loop turn
    async advance(ms) {
      for (let i = 0; i < ms; i++) {
        mock.timers.tick(1);
        await new Promise(r => setImmediate(r));
      }
    },
    stop() { on = false; mock.timers.reset(); },
  };
}

let clock = null;
// The virtual clock, then FakeChrome as globalThis.chrome: { fake, clock, world } (world stays live: the fake reads
// world.page, world.cdp, world.errors and world.loadMs at call time, so a check can change them)
export function start(world = {}) {
  clock = useClock();
  const fake = createFakeChrome(world).install();
  return { fake, clock, world };
}

// Tabs id..last on https://site<id>.example/ in window 1, loaded and in the background
export const someTabs = (first, last, over = {}) => Array.from({ length: last - first + 1 }, (_, i) => ({
  id: first + i, url: `https://site${first + i}.example/page`, title: `Tab ${first + i}`, ...over,
}));

const failures = [];
let passed = 0;
export async function check(title, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${title}`);
  } catch (e) {
    failures.push(title);
    console.log(`FAIL ${title}\n${e?.stack || e}\n`);
  }
}

// Ends the process: modules under test keep timers (idle detach, expiry) that would keep node running
export function finish(name) {
  clock?.stop();
  if (failures.length) {
    console.log(`\n${name}: FAILED ${failures.length} of ${failures.length + passed}:\n  ${failures.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`\n${name}: all ${passed} checks passed`);
  process.exit(0);
}

// A promise's outcome without throwing: { value } or { error }
export const outcome = p => Promise.resolve(p).then(value => ({ value }), error => ({ error }));
// p's outcome, or { hung: true } while it is still pending after ms (virtual): a wait that should end fails fast
export const within = (p, ms) => Promise.race([outcome(p), sleep(ms).then(() => ({ hung: true }))]);
// What an agent would get: a Failure as its wire answer, data as it is
export const wire = x => toWire(x);
// The error text of a call that failed in any of the forms a service may use: thrown, a Failure, or an {error} answer
export async function errorText(p) {
  const r = await outcome(p);
  if (r.error) return r.error?.message ?? String(r.error);
  const w = wire(r.value);
  return w && typeof w === 'object' ? w.error : undefined;
}

// The fake's call log, read: calls of one API (for one tab), and the CDP methods sent since a log position
export const calls = (fake, api, tabId) => fake.log.filter(e => e.api === api && (tabId === undefined || e.args?.[0] === tabId));
export const methodsSince = (fake, i) => fake.log.slice(i).filter(e => e.api === 'debugger.sendCommand').map(e => e.method);
export const pageCallsSince = (fake, i, name) => fake.log.slice(i).filter(e => e.fn === name);
export const attachedNow = (fake, tabId) => fake.state.attached.has(tabId);

// The same JSON text, key order included (what an agent reads; deepStrictEqual ignores key order)
export function sameJson(actual, expected, message) {
  // (node's assert refuses an explicit undefined message)
  const args = [JSON.stringify(actual), JSON.stringify(expected), ...(message === undefined ? [] : [message])];
  assert.strictEqual(...args);
}
