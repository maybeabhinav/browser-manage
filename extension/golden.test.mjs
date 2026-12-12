// Extension goldens (spec §4.2b): a dispatch on FakeChrome answers every golden in extension/test/golden exactly as
// recorded: results byte for byte, mutating calls in order (sorted argument keys, generated ids normalized), elapsed
// virtual time where a case says timing: exact (test/harness/golden.mjs compare). BM_DISPATCH picks the dispatch:
// unset or 'base' → BASE's (extension/src/main.js); 'rewrite' → the rewrite's worker (extension/src/worker.js, which
// exports the dispatch it wires); any other value → that module's path (it must export dispatch). The rewrite answers
// the cases mcp-server/tests/golden/CHANGES.md lists differently, on purpose: those are checked against the row instead.
// Each case runs in a child process of its own (the worker's modules keep state), a few at a time.
// Run: node extension/golden.test.mjs, or BM_DISPATCH=rewrite node extension/golden.test.mjs
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { BASE_MAIN, compare, loadGoldens } from './test/harness/golden.mjs';

const RUNNER = fileURLToPath(new URL('./test/harness/golden.mjs', import.meta.url));
// The goldens pin virtual-clock times, and the clock moves 1 ms per event-loop turn: Node 22 takes different turns than the
// 24/26 the goldens were recorded on, so an older Node skips the replay (CI's node-unit job on Node 24 runs it)
const GOLDEN_MIN_NODE = 24;
if (Number(process.versions.node.split('.')[0]) < GOLDEN_MIN_NODE) {
  console.log(`golden replay skipped on Node ${process.versions.node} (needs ${GOLDEN_MIN_NODE}+: virtual-clock times differ)`);
  process.exit(0);
}
// Children at once: enough to finish well inside the js target's 60 s, few enough to stay light on a shared machine
const PARALLEL = Math.max(1, Math.min(4, availableParallelism() - 1));
// A case's child never needs more than a few seconds (virtual clock); a stuck one fails the test instead of hanging it
const CASE_TIMEOUT_MS = 20000;
const REWRITE_WORKER = fileURLToPath(new URL('./src/worker.js', import.meta.url));
const TARGET = process.env.BM_DISPATCH || 'base';
const MODULE = TARGET === 'base' ? BASE_MAIN : TARGET === 'rewrite' ? REWRITE_WORKER : resolve(TARGET);
// The owner-approved changes (CHANGES.md rows) the rewrite makes, by `action: case name`: what the new answer must be
const CHANGED = {
  // setProfileName is popup-only (contract source: popup): refused from native, nothing written
  'setProfileName: from native (BASE accepted it)': got => (typeof got.result?.error === 'string' && !got.calls?.length
    ? [] : [`expected a refusal with no mutating call, got ${JSON.stringify(got)}`]),
};

// One case in a child (golden.mjs --run): its result, or { crashed }
function runCase(file) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [RUNNER, '--run', file, '--module', MODULE], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), CASE_TIMEOUT_MS);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const last = out.trim().split('\n').pop();
      try {
        resolve(JSON.parse(last));
      } catch {
        resolve({ crashed: `exit ${code}${signal ? ` (${signal})` : ''}: ${err.trim().split('\n').slice(-2).join(' | ')}` });
      }
    });
  });
}

if (!existsSync(MODULE)) {
  console.log(`SKIP extension goldens: ${MODULE} is gone (after the swap the rewrite's dispatch replays them)`);
  process.exit(0);
}
const cases = loadGoldens();
if (!cases.length) throw new Error('no extension goldens found');
const tmp = mkdtempSync(join(tmpdir(), 'bm-ext-golden-'));
const results = new Array(cases.length);
let next = 0;
async function worker() {
  while (next < cases.length) {
    const i = next++;
    const file = join(tmp, `${i}.json`);
    writeFileSync(file, JSON.stringify(cases[i]));
    results[i] = await runCase(file);
  }
}
try {
  await Promise.all(Array.from({ length: PARALLEL }, worker));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
const changed = c => (TARGET === 'base' ? undefined : CHANGED[`${c.action}: ${c.name}`]);
const check = (c, got) => (changed(c) ? changed(c)(got) : compare(c, got));
const diffs = cases.flatMap((c, i) => check(c, results[i]).map(d => `${c.action}: ${c.name}\n  ${d}`));
const what = { base: "BASE's dispatch", rewrite: "the rewrite's dispatch (src/worker.js)" }[TARGET] ?? `${MODULE}'s dispatch`;
if (diffs.length) {
  console.error(`${diffs.length} differences between the extension goldens and ${what}:\n${diffs.slice(0, 15).join('\n')}`);
  process.exit(1);
}
const nChanged = cases.filter(changed).length;
const asListed = nChanged ? `, ${nChanged} changed as CHANGES.md lists` : '';
console.log(`extension goldens OK (${what} answers ${cases.length - nChanged} of ${cases.length} as recorded: results, `
  + `mutating calls, exact timings${asListed})`);
