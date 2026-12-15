// @ts-check
// Writes the generated contract modules from contract/*.json (dev-only, plain node, no dependencies):
//   extension/src/gen/contract.js, mcp-server/browser_manage/shared/contract.py (the data both sides read),
//   mcp-server/browser_manage/gen/contract_types.py (the server's typed boundary over it), and a copy of every
//   mcp-server/browser_manage/shared/*.py in native-host/bm_shared/ (the host can't import the server's package).
// Usage: node scripts/gen/contract.mjs [--check]
//   (no flag) regenerate; --check: exit 0 when every output is current, 1 naming each stale one; a bad contract
//   exits 2.
// contract/*.json is the one place the facts both sides use are written (architecture.md §1.2): the validator
// (scripts/gen/lib/validate.mjs) checks their shapes and the timeout-budget invariants (BU1-BU5, architecture.md
// §3.2) before anything is written. The parts live in scripts/gen/lib/: types (the type mini-language), limits (limit
// expressions), budget (the IPC wait formula), validate, render (the modules' text); this file loads, compares and
// writes.
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { renderJs, renderPy, renderPyTypes } from './lib/render.mjs';
import { SOURCES } from './lib/types.mjs';

/** @typedef {import('./lib/types.mjs').Contract} Contract */

export { budgetS, clampNumber, termMs } from './lib/budget.mjs';
export { evalExpression, resolveLimits } from './lib/limits.mjs';
export { pyLiteral, renderJs, renderPy, renderPyTypes } from './lib/render.mjs';
export { SOURCES, parseType, payloadSchema } from './lib/types.mjs';
export { validateContract } from './lib/validate.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const JS_OUT = 'extension/src/gen/contract.js';
export const PY_OUT = 'mcp-server/browser_manage/shared/contract.py';
export const PY_TYPES_OUT = 'mcp-server/browser_manage/gen/contract_types.py';
export const SHARED_DIR = 'mcp-server/browser_manage/shared';
export const HOST_COPY_DIR = 'native-host/bm_shared';
const SELF = 'scripts/gen/contract.mjs';

// ---------- loading ----------

/**
 * The four contract files as parsed JSON: { actions, subActions, limits, rules }; a missing or malformed file throws
 * naming it
 * @param {string} [root]
 * @returns {Contract}
 */
export function loadContract(root = ROOT) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, rel] of Object.entries(SOURCES)) {
    let text;
    try {
      text = readFileSync(join(root, rel), 'utf8');
    } catch (e) {
      const err = /** @type {NodeJS.ErrnoException} */ (e);
      throw new Error(`${rel}: can't read it (${err.code || err.message})`, { cause: e });
    }
    try {
      out[key] = JSON.parse(text);
    } catch (e) {
      throw new Error(`${rel}: not JSON (${/** @type {Error} */ (e).message})`, { cause: e });
    }
  }
  return /** @type {Contract} */ (out);
}

/**
 * A shared module's copy for the host: a header line, then the original unchanged
 * @param {string} name
 * @param {string} text
 */
export function hostCopy(name, text) {
  return `# GENERATED copy of ${SHARED_DIR}/${name} by ${SELF}: do not edit; edit the original and regenerate.\n`
    + text;
}

/**
 * Every output file's expected text: { relative path: text }. The host copies are of the shared dir as it will be
 * once contract.py is written (its other modules as they are on disk)
 * @param {string} [root]
 * @returns {Record<string, string>}
 */
export function outputs(root = ROOT) {
  const c = loadContract(root);
  const js = renderJs(c), py = renderPy(c);
  /** @type {Record<string, string>} */
  const out = { [JS_OUT]: js, [PY_OUT]: py, [PY_TYPES_OUT]: renderPyTypes(c) };
  const shared = join(root, SHARED_DIR);
  const names = new Set(existsSync(shared) ? readdirSync(shared).filter(f => f.endsWith('.py')) : []);
  names.add('contract.py');
  for (const name of [...names].sort()) {
    const text = name === 'contract.py' ? py : readFileSync(join(shared, name), 'utf8');
    out[`${HOST_COPY_DIR}/${name}`] = hostCopy(name, text);
  }
  return out;
}

/**
 * Files in the host copy dir with no original any more (a shared module was removed)
 * @param {string} root
 * @param {Record<string, string>} expected
 */
function orphans(root, expected) {
  const dir = join(root, HOST_COPY_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(f => f.endsWith('.py')).map(f => `${HOST_COPY_DIR}/${f}`)
    .filter(f => !(f in expected));
}

/**
 * The outputs whose file on disk differs from (or lacks) the expected text
 * @param {string} root
 * @param {Record<string, string>} files
 */
function staleFiles(root, files) {
  return Object.entries(files).filter(([rel, text]) => {
    try { return readFileSync(join(root, rel), 'utf8') !== text; } catch { return true; }
  }).map(([rel]) => rel);
}

/**
 * Regenerate (or --check) every output; the exit status
 * @param {string[]} args
 * @param {string} [root]
 */
export function main(args, root = ROOT) {
  if (args.some(a => a !== '--check')) { console.error(`usage: node ${SELF} [--check]`); return 2; }
  let files;
  try { files = outputs(root); } catch (e) { console.error(/** @type {Error} */ (e).message); return 2; }
  const stale = staleFiles(root, files);
  const extra = orphans(root, files);
  const orphaned = () => {
    for (const rel of extra) console.error(`${rel} copies a module ${SHARED_DIR} no longer has: delete it`);
  };
  if (args.includes('--check')) {
    if (!stale.length && !extra.length) return 0;
    for (const rel of stale) console.error(`${rel} is stale: run node ${SELF}`);
    orphaned();
    return 1;
  }
  for (const rel of stale) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), files[rel]);
    console.log(`wrote ${rel}`);
  }
  orphaned();
  return extra.length ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
