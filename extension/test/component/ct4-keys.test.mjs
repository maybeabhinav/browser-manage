// Run: node extension/test/component/ct4-keys.test.mjs
// [CT4] extension side (architecture.md §4.3): every extension golden (extension/test/golden, recorded on BASE) runs through the
// rewrite's worker and dispatch with its payload wrapped in a Proxy that records which keys the extension reads; the
// keys read must be among the action's declared payload keys in the contract (contract/actions.json through the
// generated src/gen/contract.js). An unknown action declares none. The server side of CT4 (FakeExtension refuses an
// undeclared key) is WS5's.
// The sweep is only as good as its paths, so it also checks the Proxy changes nothing (every result still equals its
// golden, the CHANGES.md rows aside: dispatch-goldens.test.mjs checks their form) and that every action that declares
// payload keys had some read recorded. What it can't see: reads of a copy (`{...p}`: browser_action's normalized `q`,
// upload's report payload) happen on a plain object; the copy itself is checked (an undeclared key copied along is a
// finding), and the actions that copy are named in the PASS line.
// This file is also the module the golden runner imports for each case (test/harness/golden.mjs --run <case> --module
// <this file> --export dispatch): imported, it starts the worker and exports the recording dispatch.
// BM_DISPATCH_ENTRY=<path> sweeps another module that exports dispatch and starts its worker at import (a stub
// answering nothing must fail this test, architecture.md §4.5 step 5).
import assert from 'node:assert';
import console from 'node:console';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout, clearTimeout } from 'node:timers';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const IS_MAIN = !!process.argv[1] && resolve(process.argv[1]) === SELF;
const TAG = 'ct4-reads ';

// Names a runtime probes on any object it is handed, not payload keys: await and Promise resolution look up `then`,
// JSON.stringify looks up `toJSON`, and Object.prototype's members (hasOwnProperty, toString, ...) are methods.
// Symbol-keyed probes (Symbol.toPrimitive, Symbol.iterator, util.inspect's) are left out the same way
const PROBES = new Set(['then', 'toJSON', ...Object.getOwnPropertyNames(Object.prototype)]);

// Where in extension/src a read happened (the first stack frame there), so a finding names the line to fix
const SRC_FRAME = /\/extension\/(src\/[^:)\s]+:\d+)/;
const whereInSrc = () => new Error().stack.split('\n').map(l => SRC_FRAME.exec(l)?.[1]).find(Boolean) ?? '?';

// A payload behind a Proxy that notes every string key the code reads: a property read (also through destructuring),
// `key in payload`, a descriptor probe (Object.hasOwn). Enumeration (spread, Object.assign, JSON.stringify,
// Object.entries) is noted apart: its per-key reads ("copied") are what a copy takes along, not a read of one key.
// For a key outside `declared`, the first place that read it is kept too
export function recording(payload, declared) {
  const seen = { reads: new Set(), copied: new Set(), enumerated: false, where: {} };
  const listed = new Set(), pending = new Set();
  const note = (k, own) => {
    if (typeof k !== 'string' || (PROBES.has(k) && !own)) return;
    if (pending.delete(k)) seen.copied.add(k);
    else seen.reads.add(k);
    if (!declared.has(k) && !Object.hasOwn(seen.where, k)) seen.where[k] = whereInSrc();
  };
  const proxy = new Proxy(payload, {
    get(t, k, r) { note(k, Object.hasOwn(t, k)); return Reflect.get(t, k, r); },
    has(t, k) { note(k, Object.hasOwn(t, k)); return Reflect.has(t, k); },
    ownKeys(t) {
      seen.enumerated = true;
      const keys = Reflect.ownKeys(t);
      for (const k of keys) if (typeof k === 'string') listed.add(k);
      return keys;
    },
    getOwnPropertyDescriptor(t, k) {
      // After ownKeys, a descriptor of a listed key is the enumeration's own step (its get follows: a copy)
      if (listed.has(k)) pending.add(k);
      else note(k, Object.hasOwn(t, k));
      return Reflect.getOwnPropertyDescriptor(t, k);
    },
  });
  return { proxy, seen };
}

// The runner's side: the module under test (the rewrite's worker, then dispatch.js), and a dispatch that hands it the
// payload behind the Proxy and writes what was read to stderr, one `ct4-reads <json>` line per call
const CONTRACT = new URL('../../src/gen/contract.js', import.meta.url).href;
// An action's declared payload keys (contract/actions.json); an unknown action declares none
const declaredKeys = (actions, action) =>
  new Set(Object.hasOwn(actions, action) ? Object.keys(actions[action].payload) : []);
let run, ACTIONS;
if (!IS_MAIN) {
  ({ ACTIONS } = await import(CONTRACT));
  const entry = process.env.BM_DISPATCH_ENTRY;
  if (entry) ({ dispatch: run } = await import(pathToFileURL(resolve(entry)).href));
  else {
    await import(new URL('../../src/worker.js', import.meta.url).href);
    ({ dispatch: run } = await import(new URL('../../src/dispatch.js', import.meta.url).href));
  }
}

export async function dispatch(action, payload, ctx) {
  const { proxy, seen } = recording(payload ?? {}, declaredKeys(ACTIONS, action));
  try {
    return await run(action, proxy, ctx);
  } finally {
    const { enumerated, where } = seen;
    const line = { action, reads: [...seen.reads], copied: [...seen.copied], enumerated, where };
    process.stderr.write(`${TAG}${JSON.stringify(line)}\n`);
  }
}

// The test's side
const TITLE = '[CT4] every extension golden, through dispatch, reads only its action\'s declared payload keys';
const RUNNER = fileURLToPath(new URL('../harness/golden.mjs', import.meta.url));
// As extension/golden.test.mjs: the goldens pin virtual-clock times, which Node before 24 reaches in other turns, so
// results would differ there for reasons that are not CT4's
const GOLDEN_MIN_NODE = 24;
const PARALLEL = Math.max(1, Math.min(4, availableParallelism() - 1));
const CASE_TIMEOUT_MS = 20000;

// One case in a child: { got (the runner's result, or { crashed }), calls: [{action, reads, copied, enumerated}] }
function runCase(file) {
  return new Promise(done => {
    const child = spawn(process.execPath, [RUNNER, '--run', file, '--module', SELF, '--export', 'dispatch'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), CASE_TIMEOUT_MS);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const lines = err.split('\n');
      const calls = lines.filter(l => l.startsWith(TAG)).map(l => JSON.parse(l.slice(TAG.length)));
      const rest = lines.filter(l => l && !l.startsWith(TAG));
      try {
        done({ got: JSON.parse(out.trim().split('\n').pop()), calls });
      } catch {
        done({ got: { crashed: `exit ${code}${signal ? ` (${signal})` : ''}: ${rest.slice(-2).join(' | ')}` }, calls });
      }
    });
  });
}

// The extension golden cases CHANGES.md lets differ from BASE (owner-approved rows): `<action>: <case name>`
function allowedChanges(root) {
  const md = readFileSync(join(root, 'mcp-server/tests/golden/CHANGES.md'), 'utf8');
  const rows = md.matchAll(/`extension\/test\/golden\/([\w-]+)\.json`\s+"([^"]+)"/g);
  return new Set([...rows].map(([, f, n]) => `${f}: ${n}`));
}

async function sweep(cases) {
  const tmp = mkdtempSync(join(tmpdir(), 'bm-ct4-'));
  const runs = new Array(cases.length);
  let next = 0;
  const worker = async () => {
    while (next < cases.length) {
      const i = next++;
      const file = join(tmp, `${i}.json`);
      writeFileSync(file, JSON.stringify(cases[i]));
      runs[i] = await runCase(file);
    }
  };
  try {
    await Promise.all(Array.from({ length: PARALLEL }, worker));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return runs;
}

// What one case's calls read, added to the tally: { steps, identical, readBy (action → keys read), copiers (actions
// that enumerated their payload), undeclared (`<action>.<key>` → { cases, where: the src lines that read it }) }
function tallyCase(t, c, { got, calls }, { compare, changed }) {
  const name = `${c.action}: ${c.name}`;
  const want = [c, ...(c.then ?? [])].map(s => s.action);
  if (got.crashed) return t.problems.push(`${name}: crashed: ${got.crashed}`);
  if (calls.length !== want.length || calls.some((x, j) => x.action !== want[j])) {
    const seenActions = JSON.stringify(calls.map(x => x.action));
    return t.problems.push(`${name}: recorded ${seenActions}, the case calls ${JSON.stringify(want)}`);
  }
  // The Proxy must change nothing, or the reads were recorded on a path the golden doesn't pin
  const diffs = changed.has(name) ? null : compare(c, got);
  if (diffs?.length) t.problems.push(`${name}: behind the Proxy the result differs\n  ${diffs.join('\n  ')}`);
  else if (diffs) t.identical += 1;
  for (const x of calls) tallyCall(t, c.name, x);
}

function tallyCall(t, caseName, x) {
  const keys = declaredKeys(ACTIONS, x.action);
  const finding = (k, how = '') => {
    const f = t.undeclared.get(`${x.action}.${k}${how}`) ?? { cases: [], where: new Set() };
    f.cases.push(caseName);
    f.where.add(x.where[k] ?? '?');
    t.undeclared.set(`${x.action}.${k}${how}`, f);
  };
  t.steps += 1;
  if (!t.readBy.has(x.action)) t.readBy.set(x.action, new Set());
  for (const k of x.reads) {
    t.readBy.get(x.action).add(k);
    if (!keys.has(k)) finding(k);
  }
  // A copy that takes an undeclared key along hands it on unchecked: the same finding as reading it
  for (const k of x.copied) if (!keys.has(k)) finding(k, ' (copied)');
  if (x.enumerated) t.copiers.add(x.action);
}

// The problems a finished tally shows: undeclared reads, and an action the sweep never reached or never read for
function problemsOf(t) {
  const out = [...t.problems];
  for (const [key, { cases: names, where }] of t.undeclared) {
    out.push(`${key}: read but not among the action's declared payload keys (contract/actions.json), at `
      + `${[...where].join(', ')}; first in "${names[0]}"${names.length > 1 ? ` (+${names.length - 1} cases)` : ''}`);
  }
  // Not vacuous: every action was swept, and every action that declares payload keys had some read recorded
  for (const action of Object.keys(ACTIONS)) {
    if (!t.readBy.has(action)) out.push(`${action}: no golden reached dispatch with it`);
    else if (declaredKeys(ACTIONS, action).size && !t.readBy.get(action).size) {
      out.push(`${action}: declares payload keys, none was read`);
    }
  }
  return out;
}

async function main() {
  if (Number(process.versions.node.split('.')[0]) < GOLDEN_MIN_NODE) {
    console.log(`SKIP ${TITLE}: Node ${process.versions.node} (needs ${GOLDEN_MIN_NODE}+: virtual-clock times differ)`);
    return;
  }
  const { compare, loadGoldens, ROOT } = await import(pathToFileURL(RUNNER).href);
  ({ ACTIONS } = await import(CONTRACT));
  const cases = loadGoldens();
  assert.ok(cases.length >= 499, `only ${cases.length} extension goldens`);
  const runs = await sweep(cases);
  const changed = allowedChanges(ROOT);
  const t = { problems: [], steps: 0, identical: 0, readBy: new Map(), copiers: new Set(), undeclared: new Map() };
  cases.forEach((c, i) => tallyCase(t, c, runs[i], { compare, changed }));
  const problems = problemsOf(t);
  if (problems.length) {
    console.error(`FAIL ${TITLE}: ${problems.length} problems sweeping ${cases.length} extension goldens:\n`
      + `${problems.slice(0, 30).join('\n')}${problems.length > 30 ? `\n... and ${problems.length - 30} more` : ''}`);
    process.exit(1);
  }
  const declared = a => declaredKeys(ACTIONS, a);
  const used = [...t.readBy].reduce((n, [a, ks]) => n + [...ks].filter(k => declared(a).has(k)).length, 0);
  const all = Object.keys(ACTIONS).reduce((n, a) => n + declared(a).size, 0);
  console.log(`PASS ${TITLE}: ${t.steps} dispatch calls of ${cases.length} goldens `
    + `(${t.identical} identical behind the Proxy, ${changed.size} CHANGES.md rows), ${used} of ${all} declared keys `
    + `read; enumerated by: ${[...t.copiers].sort().join(', ') || 'none'}`);
}

if (IS_MAIN) await main();
