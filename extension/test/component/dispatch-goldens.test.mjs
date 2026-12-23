// Run: node extension/test/component/dispatch-goldens.test.mjs
// The extension goldens (architecture.md §4.2b, extension/test/golden: recorded on BASE) replayed through the rewrite's worker and
// dispatch (dispatch-golden-entry.mjs), one child process per case, a few at a time: results byte for byte (key order
// included), the mutating chrome calls in order, the virtual elapsed time where a case says timing: exact
// (test/harness/golden.mjs compare). The only allowed differences are the extension rows of
// mcp-server/tests/golden/CHANGES.md, and each must take the form written here. On the same run, three sweeps over
// every golden (architecture.md §3.1, §3.6): [DI1] no call rejects or crashes; [DI2] no call logs a contract violation (a success
// carrying a top-level error, i.e. a failure not built with fail()); [FO1] no native call without allowFocus moves focus.
import assert from 'node:assert';
import console from 'node:console';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout, clearTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import { compare, loadGoldens, ROOT } from '../harness/golden.mjs';
import { isWireFailure } from './dispatch-kit.mjs';

const RUNNER = fileURLToPath(new URL('../harness/golden.mjs', import.meta.url));
const ENTRY = fileURLToPath(new URL('./dispatch-golden-entry.mjs', import.meta.url));
// As extension/golden.test.mjs: the goldens pin virtual-clock times, which Node before 24 reaches in other turns
const GOLDEN_MIN_NODE = 24;
if (Number(process.versions.node.split('.')[0]) < GOLDEN_MIN_NODE) {
  console.log(`golden replay skipped on Node ${process.versions.node} (needs ${GOLDEN_MIN_NODE}+: virtual-clock times differ)`);
  process.exit(0);
}
const PARALLEL = Math.max(1, Math.min(4, availableParallelism() - 1));
const CASE_TIMEOUT_MS = 20000;

// The extension golden cases CHANGES.md lets differ (owner-approved rows), and the form each must take instead. A row
// this test doesn't know, or a form here CHANGES.md doesn't list, fails: the table is the one list of allowed changes
const CHANGES_MD = join(ROOT, 'mcp-server/tests/golden/CHANGES.md');
const oneCall = got => (got.calls.length === 1 ? [] : [`more than the reload: ${JSON.stringify(got.calls)}`]);
// D12: a browser without a debugger reloads the tab itself, and answers as the debugger path does
const reloaded = (r, call, hard, ready) => [
  ...(r?.ok === true && r.action === 'reload' && r.ready === ready ? [] : [`not a reload's answer: ${JSON.stringify(r)}`]),
  ...(JSON.stringify([call?.api, call?.args]) === JSON.stringify(['tabs.reload', [5, { bypassCache: hard }]]) ? []
    : [`not the tab's reload: ${JSON.stringify(call)}`]),
];
const NEW_FORM = {
  'action: reload [none]': got => [...reloaded(got.result, got.calls[0], true, 'complete'), ...oneCall(got)],
  'action: reload wait none [none]': got => [...reloaded(got.result, got.calls[0], false, 'loading'), ...oneCall(got)],
  'action: alert then reload [none]': (got, c) => [
    ...reloaded(got.then[0], got.calls.at(-1), false, 'complete'),
    ...compare({ ...c, timing: undefined, expect: { ...c.expect, then: undefined } },
      { ...got, calls: got.calls.slice(0, -1), then: undefined }),
  ],
  // Spec §2.1 PF: naming the profile is the human's call; from native it is refused, and nothing is written or sent
  'setProfileName: from native (BASE accepted it)': got => [
    ...(isWireFailure(got.result) ? [] : [`not a refusal: ${JSON.stringify(got.result)}`]),
    ...(got.calls.length ? [`chrome calls on a refusal: ${JSON.stringify(got.calls)}`] : []),
  ],
  // Crop follow-up: a hidden tab's element crop is measured again (cropBox without scrolling) after a frame was
  // rendered for it; the answer and every other call as recorded
  'screenshot: crop selector': (got, c) => {
    const i = got.calls.findIndex(e => e.fn === 'cropBox' && e.args?.[2] === false);
    const after = i > 0 && got.calls[i - 1].fn === 'cropBox' && got.calls[i - 1].args?.[2] === true;
    return [...(after ? [] : [`no re-measure right after the measure: ${JSON.stringify(got.calls)}`]),
      ...compare(c, { ...got, calls: got.calls.filter((_, k) => k !== i) })];
  },
};
function allowedChanges() {
  const rows = [...readFileSync(CHANGES_MD, 'utf8').matchAll(/`extension\/test\/golden\/([\w-]+)\.json`\s+"([^"]+)"/g)];
  return rows.map(([, file, name]) => `${file}: ${name}`);
}

// One case in a child: { got, logs } (got = the runner's result, or { crashed })
function runCase(file) {
  return new Promise(done => {
    const child = spawn(process.execPath, [RUNNER, '--run', file, '--module', ENTRY, '--export', 'dispatch'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), CASE_TIMEOUT_MS);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const logs = err.split('\n').filter(l => l.startsWith('golden-log ')).map(l => JSON.parse(l.slice('golden-log '.length)));
      const rest = err.split('\n').filter(l => l && !l.startsWith('golden-log '));
      try {
        done({ got: JSON.parse(out.trim().split('\n').pop()), logs });
      } catch {
        done({ got: { crashed: `exit ${code}${signal ? ` (${signal})` : ''}: ${rest.slice(-2).join(' | ')}` }, logs });
      }
    });
  });
}

const cases = loadGoldens();
assert.ok(cases.length >= 499, `only ${cases.length} extension goldens`);
const tmp = mkdtempSync(join(tmpdir(), 'bm-ws2-golden-'));
const runs = new Array(cases.length);
let next = 0;
async function worker() {
  while (next < cases.length) {
    const i = next++;
    const file = join(tmp, `${i}.json`);
    writeFileSync(file, JSON.stringify(cases[i]));
    runs[i] = await runCase(file);
  }
}
try {
  await Promise.all(Array.from({ length: PARALLEL }, worker));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

const problems = [];
const key = c => `${c.action}: ${c.name}`;
const listed = allowedChanges();
for (const k of listed) if (!NEW_FORM[k]) problems.push(`CHANGES.md allows "${k}", and this test knows no form for it: add one`);
for (const k of Object.keys(NEW_FORM)) if (!listed.includes(k)) problems.push(`"${k}" differs from BASE, and CHANGES.md doesn't list it`);
const casesByKey = new Map(cases.map((c, i) => [key(c), i]));
for (const k of listed) if (!casesByKey.has(k)) problems.push(`CHANGES.md names golden "${k}", which doesn't exist`);

// Focus moves in a call list (architecture.md §3.6); a case is focus-free when it calls only from native and never sets allowFocus
const focusMoves = calls => (calls ?? []).filter(e => (e.api === 'tabs.update' && e.args?.[1]?.active)
  || (e.api === 'windows.update' && e.args?.[1]?.focused) || (e.api === 'tabs.create' && e.args?.[0]?.active));
const focusFree = c => [c, ...(c.then ?? [])].every(s => (s.ctx?.source ?? 'native') === 'native' && s.payload?.allowFocus !== true);
// What a contract-violation log looks like: dispatch flags a success that carries a top-level error (DI2)
const VIOLATION = /violat|contract|top-level error|error key|fail\(\)/i;

let identical = 0, changed = 0, logged = 0;
cases.forEach((c, i) => {
  const { got, logs } = runs[i];
  if (got.crashed) { problems.push(`[DI1] ${key(c)}: ${got.crashed}`); return; }
  if (NEW_FORM[key(c)] && listed.includes(key(c))) {
    // A CHANGES.md row: the new form, not BASE's answer
    const bad = NEW_FORM[key(c)](got, c);
    if (bad.length) problems.push(`${key(c)} (a CHANGES.md row): ${bad.join('; ')}`);
    else changed += 1;
  } else {
    const diffs = compare(c, got);
    if (!diffs.length) identical += 1;
    else problems.push(`${key(c)}\n  ${diffs.join('\n  ')}`);
  }
  for (const [action, level, text] of logs) {
    logged += 1;
    if (VIOLATION.test(text)) problems.push(`[DI2] ${key(c)}: ${action} logged a contract violation (${level}): ${text}`);
  }
  if (focusFree(c)) {
    if (focusMoves(c.expect.calls).length) problems.push(`[FO1] ${key(c)}: BASE's own calls move focus: the rule is wrong`);
    for (const e of focusMoves(got.calls)) problems.push(`[FO1] ${key(c)}: moved focus without allowFocus: ${JSON.stringify(e)}`);
  }
});

if (problems.length) {
  console.error(`${problems.length} problems replaying ${cases.length} extension goldens through the rewrite's dispatch:\n`
    + `${problems.slice(0, 20).join('\n')}${problems.length > 20 ? `\n... and ${problems.length - 20} more` : ''}`);
  process.exit(1);
}
console.log(`[DI1] [DI2] [FO1] extension goldens through the rewrite's dispatch: ${identical} of ${cases.length} identical, `
  + `${changed} as CHANGES.md allows; no crash, no contract violation logged (${logged} other log lines), no focus moved`);
