// Test helper (not a test): timers and Date on a virtual clock, so a test of a 1s wait neither sleeps 1s nor fails on
// a busy runner. setTimeout/setInterval and Date are node:test's mock timers; the clock moves stepMs after every
// event-loop turn (setImmediate stays real), so the code under test runs as usual, every promise chain settles before
// the clock moves, and a wait ends on the same virtual ms on every run and every machine.
// Call it before importing the modules under test. Waits in the test itself (setTimeout) are virtual too. The clock
// keeps node running: end the test with stop() or process.exit().
// (Moved here from extension/virtual-clock.mjs for the rewrite's tests; node's globals imported for the lint config.)
import console from 'node:console';
import process from 'node:process';
import { mock } from 'node:test';
import { setImmediate } from 'node:timers';

export function useVirtualClock({ now = Date.now(), stepMs = 1, maxMs = 10 * 60_000 } = {}) {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now });
  const start = now;
  let elapsed = 0, on = true;
  const pump = () => {
    if (!on) return;
    mock.timers.tick(stepMs);
    elapsed += stepMs;
    // A wait that never ends would otherwise spin here until the target's timeout: fail with the reason instead
    if (elapsed > maxMs) { console.error(`virtual clock passed ${maxMs}ms: a wait never ended (or the test never called stop())`); process.exit(1); }
    setImmediate(pump);
  };
  setImmediate(pump);
  return {
    // Virtual ms since the clock started
    elapsed: () => Date.now() - start,
    stop() { on = false; mock.timers.reset(); },
  };
}
