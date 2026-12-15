// Run: node extension/test/component/dispatch-registry.test.mjs
// src/registry.js (architecture.md §2.1 L4, §4.3 CT3, JS side): ACTIONS = the contract's actions joined with the features'
// handlers, checked at import both ways: a contract action without a handler, or a handler the contract doesn't name,
// throws naming it, so the worker fails at start (the smoke and unit tests see it) instead of answering "Unknown
// action" in the field. Each case imports the modules in a fresh process (dispatch-registry-child.mjs) under a contract
// edited by a module hook: no source is read, nothing in the module under test is patched.
import assert from 'node:assert';
import process from 'node:process';
import console from 'node:console';
import * as nodeModule from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, URL } from 'node:url';
import { ACTION_NAMES, ACTIONS } from '../../src/gen/contract.js';
import { check, finish } from './dispatch-kit.mjs';

const CHILD = fileURLToPath(new URL('./dispatch-registry-child.mjs', import.meta.url));
const src = name => fileURLToPath(new URL(`../../src/${name}`, import.meta.url));
const [CONTRACT, REGISTRY, DISPATCH, WORKER] = ['gen/contract.js', 'registry.js', 'dispatch.js', 'worker.js'].map(src);

// The contract edits need module.registerHooks (Node 22.15+): on an older Node those cases are skipped, as the golden
// replay is below 24
const checkEdited = typeof nodeModule.registerHooks === 'function' ? check
  : async title => console.log(`skip ${title} (module.registerHooks needs Node 22.15+; this is ${process.versions.node})`);

// Import modules in a child under a contract edit: { [path]: {ok, exports, actions} | {ok: false, message} }
function importUnder(edit, ...modules) {
  const out = spawnSync(process.execPath, [CHILD, edit, ...modules], { encoding: 'utf8', timeout: 60_000 });
  const last = (out.stdout || '').trim().split('\n').pop();
  try { return JSON.parse(last); } catch { throw new Error(`child failed: ${(out.stderr || '').trim().split('\n').slice(-3).join(' | ')}`); }
}

await check('[CT3] the registry, dispatch and the worker import cleanly with the generated contract', async () => {
  const r = importUnder('none', REGISTRY, DISPATCH, WORKER);
  for (const m of [REGISTRY, DISPATCH, WORKER]) assert.ok(r[m].ok, `${m}: ${r[m].message}`);
  assert.ok(r[DISPATCH].exports.includes('dispatch'), 'dispatch.js exports dispatch');
});

await check('[CT3] registry.js exports ACTIONS with exactly the contract\'s actions, in its order', async () => {
  const r = importUnder('none', REGISTRY);
  assert.ok(r[REGISTRY].ok, r[REGISTRY].message);
  assert.deepStrictEqual(r[REGISTRY].actions, ACTION_NAMES);
  assert.deepStrictEqual(Object.keys(ACTIONS), ACTION_NAMES);
});

await checkEdited('[CT3] a contract action with no handler makes the registry throw at import, naming it', async () => {
  const r = importUnder('extra', CONTRACT, REGISTRY);
  assert.ok(r[CONTRACT].ok && r[CONTRACT].actions.includes('zzExtra'), 'the hook added zzExtra to the contract');
  assert.strictEqual(r[REGISTRY].ok, false, 'registry.js imported with an action it has no handler for');
  assert.match(r[REGISTRY].message, /zzExtra/);
});

await checkEdited('[CT3] ... and the worker fails to start on it (what the smoke test sees)', async () => {
  const r = importUnder('extra', WORKER);
  assert.strictEqual(r[WORKER].ok, false, 'worker.js started with an action it has no handler for');
  assert.match(r[WORKER].message, /zzExtra/);
});

await checkEdited('[CT3] a handler for an action the contract lacks makes the registry throw at import, naming it', async () => {
  const r = importUnder('missing', CONTRACT, REGISTRY);
  assert.ok(r[CONTRACT].ok && !r[CONTRACT].actions.includes('ping'), 'the hook removed ping from the contract');
  assert.strictEqual(r[REGISTRY].ok, false, 'registry.js imported with a handler the contract lacks');
  assert.match(r[REGISTRY].message, /\bping\b/);
});

finish('dispatch-registry.test');
