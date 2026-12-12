// Test helper (not a test) for the unit tests of the extension's pure layer (src/core, src/gen): checks run in order,
// each titled with the invariant it proves ("[E1] ..."), every one runs even after another failed (so one run lists every
// broken invariant), and finish() ends the process with status 1 when any failed.
import assert from 'node:assert';
import console from 'node:console';
import process from 'node:process';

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

// Ends the process (a module under test may leave a timer behind; the result is known by now)
export function finish(name) {
  if (failures.length) {
    console.log(`\n${name}: FAILED ${failures.length} of ${failures.length + passed}:\n  ${failures.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`\n${name}: all ${passed} checks passed`);
  process.exit(0);
}

// The same JSON text, key order included (what an agent reads; deepStrictEqual ignores key order)
export function sameJson(actual, expected, message) {
  // (node's assert refuses an explicit undefined message)
  const args = [JSON.stringify(actual), JSON.stringify(expected), ...(message === undefined ? [] : [message])];
  assert.strictEqual(...args);
}
