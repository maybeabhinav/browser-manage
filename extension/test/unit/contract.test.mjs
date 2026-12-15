// Run: node extension/test/unit/contract.test.mjs
// The contract (docs/architecture.md §1.2–1.3, §3.2, §4.3): contract/*.json is the one place the facts both sides use live;
// scripts/gen/contract.mjs writes extension/src/gen/contract.js, mcp-server/browser_manage/shared/contract.py and its copy in
// native-host/bm_shared/, and the server's mcp-server/browser_manage/gen/contract_types.py from it, and refuses a contract
// that breaks a timeout or size inequality (BU1–BU5) or misses a trait (CT2); scripts/gen/all --check exits 1 naming a stale
// file (CT1). Every generator run happens in a throwaway copy of the checkout (under TMPDIR), never here.
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const GEN_CONTRACT = 'scripts/gen/contract.mjs';
const GEN_ALL = 'scripts/gen/all';
const JS_OUT = 'extension/src/gen/contract.js';
const PY_OUT = 'mcp-server/browser_manage/shared/contract.py';
const HOST_OUT = 'native-host/bm_shared/contract.py';
const TYPES_OUT = 'mcp-server/browser_manage/gen/contract_types.py';
// The outputs a limit's value is written into; the typed boundary (TYPES_OUT) holds no limit
const LIMIT_OUTPUTS = [JS_OUT, PY_OUT, HOST_OUT];
const OUTPUTS = [...LIMIT_OUTPUTS, TYPES_OUT];
// Each contract file and the key its table may sit under ({"actions": {...}} beside an "about" text, as BASE's contract.json)
const FILES = {
  actions: ['contract/actions.json', 'actions'],
  subActions: ['contract/sub_actions.json', 'sub_actions', 'subActions'],
  limits: ['contract/limits.json', 'limits'],
  rules: ['contract/rules.json', 'rules'],
};
// What a generator run may rewrite: restored after each case that changed the contract
const TOUCHED = ['contract', 'extension/src/gen', 'mcp-server/browser_manage/shared', 'mcp-server/browser_manage/gen',
  'native-host/bm_shared'];
const SUB_TRAITS = ['input', 'tabLevel', 'navigation', 'reported', 'focus', 'honors'];
const BUDGET_BASES = ['DEFAULT_S', 'ACTION_S', 'SHOT_S', 'CDP_S'];
// Room left for the other fields of a native message that carries a base64 body (BU4, BU5)
const ENVELOPE_BYTES = 64 * 1024;

// Every check runs even when an earlier one failed, so one run lists every broken rule; the file fails at the end
const failures = [];
async function check(what, fn) {
  try {
    await fn();
    console.log(`ok   ${what}`);
  } catch (e) {
    failures.push(what);
    console.log(`FAIL ${what}\n${e.stack || e.message}\n`);
  }
}

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const readJson = (root, rel) => JSON.parse(readFileSync(join(root, rel), 'utf8'));
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Documentation keys a contract file may carry beside its entries
const isDocKey = k => k.startsWith('$') || k.startsWith('_') || ['about', 'doc', 'description', 'comment'].includes(k);

// The object holding one contract file's entries (mutable: edits go through it)
function tableOf(doc, kind) {
  const [, ...keys] = FILES[kind];
  return keys.map(k => doc[k]).find(isObj) ?? doc;
}
// One contract file's entries as [name, value] pairs, documentation keys left out
const entriesOf = (doc, kind) => Object.entries(tableOf(doc, kind)).filter(([k]) => !isDocKey(k));

function readContract(root = ROOT) {
  const docs = Object.fromEntries(Object.entries(FILES).map(([kind, [rel]]) => [kind, readJson(root, rel)]));
  const tables = Object.fromEntries(Object.keys(FILES).map(kind => [kind, Object.fromEntries(entriesOf(docs[kind], kind))]));
  return { docs, ...tables };
}

// A limit's value as written: limits.json writes {value, min?, max?, doc}
const valueOf = entry => (isObj(entry) ? entry.value : entry);
// A value, min or max as limits.json writes it: a number, or an expression over other limits (+ - * / and parentheses)
function evalExpr(src, resolve) {
  if (typeof src === 'number') return src;
  const toks = String(src).match(/\d+(?:\.\d+)?|[A-Za-z_]\w*|[-+*/()]/g) ?? [];
  let i = 0;
  const atom = () => {
    const t = toks[i++];
    if (t === '(') { const v = sum(); assert.strictEqual(toks[i++], ')', `unbalanced limit expression ${src}`); return v; }
    if (t === '-') return -atom();
    return /^\d/.test(t) ? Number(t) : resolve(t);
  };
  const prod = () => { let v = atom(); while (toks[i] === '*' || toks[i] === '/') v = toks[i++] === '*' ? v * atom() : v / atom(); return v; };
  const sum = () => { let v = prod(); while (toks[i] === '+' || toks[i] === '-') v = toks[i++] === '+' ? v + prod() : v - prod(); return v; };
  const v = sum();
  assert(i === toks.length && Number.isFinite(v), `bad limit expression ${JSON.stringify(src)}`);
  return v;
}
// Every limit's number, its expression evaluated: name -> number
function numbers(limits) {
  const done = new Map();
  const value = (name, stack) => {
    assert(name in limits, `limit expression names an unknown limit ${name}`);
    assert(!stack.includes(name), `limit expressions loop: ${[...stack, name].join(' -> ')}`);
    if (!done.has(name)) done.set(name, evalExpr(valueOf(limits[name]), n => value(n, [...stack, name])));
    return done.get(name);
  };
  return Object.fromEntries(Object.keys(limits).map(n => [n, value(n, [])]));
}
// The limits.json key for a name §3.2 uses: the name itself, else the name with a unit suffix (DOWNLOAD_MAX_BYTES)
function limitKey(limits, name) {
  if (name in limits) return name;
  const found = Object.keys(limits).filter(k => k.startsWith(`${name}_`) && /^[A-Z]+$/.test(k.slice(name.length + 1)));
  return found.length === 1 ? found[0] : null;
}
// A limit's number in the unit its name says: X_S may be written as X_MS (seconds = ms / 1000)
function lim(limits, name) {
  const key = limitKey(limits, name);
  if (key) return numbers(limits)[key];
  const ms = name.endsWith('_S') && limitKey(limits, `${name.slice(0, -2)}_MS`);
  if (ms) return numbers(limits)[ms] / 1000;
  throw new Error(`contract/limits.json has no ${name} (§3.2 names it)`);
}
// Set a limit (its key as limitKey finds it), widening its declared range so the range alone can't refuse the value
function setLimit(limits, name, value) {
  const key = limitKey(limits, name);
  assert(key, `contract/limits.json has no ${name}`);
  if (!isObj(limits[key])) { limits[key] = value; return; }
  const bound = b => evalExpr(b, n => numbers(limits)[n]);
  limits[key].value = value;
  if (limits[key].min !== undefined && bound(limits[key].min) > value) limits[key].min = value;
  if (limits[key].max !== undefined && bound(limits[key].max) < value) limits[key].max = value;
}

// A copy of the checkout (tracked and untracked files, ignored ones left out) in a fresh dir under TMPDIR
function copyCheckout() {
  const dir = mkdtempSync(join(tmpdir(), 'bm-ct-'));
  const listed = spawnSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: ROOT, encoding: 'utf8' });
  if (listed.status === 0) {
    for (const rel of listed.stdout.split('\0').filter(Boolean)) {
      const src = join(ROOT, rel);
      if (!existsSync(src) || !statSync(src).isFile()) continue;
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      cpSync(src, join(dir, rel));
    }
  } else {
    cpSync(ROOT, dir, { recursive: true, filter: src => !/(^|\/)(node_modules|\.git|__pycache__)$/.test(src) });
  }
  return dir;
}

// Every file under the dirs a generator run may rewrite: path -> bytes
function snapshot(root) {
  const files = new Map();
  const walk = rel => {
    const abs = join(root, rel);
    if (!existsSync(abs)) return;
    if (statSync(abs).isDirectory()) {
      for (const name of readdirSync(abs)) if (name !== '__pycache__') walk(join(rel, name));
    } else files.set(rel, readFileSync(abs));
  };
  TOUCHED.forEach(walk);
  return files;
}
function restore(root, snap) {
  for (const [rel, bytes] of snapshot(root)) if (!snap.has(rel) || !snap.get(rel).equals(bytes)) rmSync(join(root, rel));
  for (const [rel, bytes] of snap) writeFileSync(join(root, rel), bytes);
}
const changedFiles = (root, snap) => [...snapshot(root)].filter(([rel, b]) => !snap.get(rel)?.equals(b)).map(([rel]) => rel)
  .concat([...snap.keys()].filter(rel => !existsSync(join(root, rel))));

const run = (root, cmd, args) => {
  const r = spawnSync(cmd, args, { cwd: root, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? r.error.message : ''}` };
};
// The contract generator, writing (it validates first: a refused contract exits non-zero and writes nothing)
const generate = root => run(root, process.execPath, [join(root, GEN_CONTRACT)]);
const checkAll = root => run(root, join(root, GEN_ALL), ['--check']);

// A refusal is a message naming what is wrong, not a crash: no JS stack frames, no Python traceback
function assertRefused(r, names, why) {
  assert.notStrictEqual(r.status, 0, `${why}: the generator accepted it\n${r.out}`);
  assert.doesNotMatch(r.out, /^\s+at .+:\d+:\d+\)?$|Traceback \(most recent call last\)/m, `${why}: it crashed instead of refusing\n${r.out}`);
  for (const name of names) {
    const re = name instanceof RegExp ? name : new RegExp(`(^|[^\\w])${escapeRe(name)}([^\\w]|$)`);
    assert.match(r.out, re, `${why}: the message doesn't name ${name}\n${r.out}`);
  }
}

// Every value under property `key` in `root` (a module namespace, then CONTRACT, then limits ...), a few levels down
function findAll(root, key, depth = 4, out = [], seen = new Set()) {
  if (root === null || typeof root !== 'object' || seen.has(root) || depth < 0) return out;
  seen.add(root);
  if (Object.prototype.hasOwnProperty.call(root, key)) out.push(root[key]);
  for (const v of Object.values(root)) findAll(v, key, depth - 1, out, seen);
  return out;
}
// The objects in `root` whose own keys are exactly `names` (in any order): candidates for the generated actions or
// sub-actions table (a generated per-action map, budgets say, has the same keys)
function findTables(root, names, depth = 4, out = [], seen = new Set()) {
  if (root === null || typeof root !== 'object' || seen.has(root) || depth < 0) return out;
  seen.add(root);
  const keys = Object.keys(root);
  if (keys.length === names.length && names.every(n => keys.includes(n))) out.push(root);
  for (const v of Object.values(root)) findTables(v, names, depth - 1, out, seen);
  return out;
}
// The candidate table every entry of `written` matches (assertEntry); the first one's mismatch when none does
function matchingTable(root, written, kind) {
  const tables = findTables(root, Object.keys(written));
  assert(tables.length, `no exported table with exactly the ${Object.keys(written).length} entries of ${FILES[kind][0]}`);
  const errors = [];
  for (const t of tables) {
    try {
      for (const [name, entry] of Object.entries(written)) assertEntry(t[name], entry, `${kind}.${name}`);
      return t;
    } catch (e) { errors.push(e.message); }
  }
  throw new Error(errors[0]);
}
const deepEq = (a, b) => { try { assert.deepStrictEqual(a, b); return true; } catch { return false; } };
// Every trait the contract writes for `name` is in the generated entry, equal (the generator may add derived keys)
function assertEntry(generated, written, where) {
  assert(isObj(generated), `${where}: missing from the generated module`);
  for (const [k, v] of Object.entries(written)) {
    if (isDocKey(k)) continue;
    assert.deepStrictEqual(generated[k], v, `${where}.${k}: generated ${JSON.stringify(generated[k])}, written ${JSON.stringify(v)}`);
  }
}
// A generated copy: the original's bytes, after at most a few leading comment lines of its own (a "GENERATED copy" header)
function isCopyOf(copy, original) {
  const c = copy.toString('utf8'), o = original.toString('utf8');
  return c.endsWith(o) && c.slice(0, c.length - o.length).split('\n').slice(0, -1).every(l => l.startsWith('#'));
}
const importFresh = async path => import(`${pathToFileURL(path).href}?t=${Date.now()}-${Math.random()}`);

// --- the contract as checked in -------------------------------------------------------------------------------------------

let contract;
await check('[CT2] the contract files parse and each has entries', () => {
  contract = readContract();
  for (const kind of Object.keys(FILES)) assert(Object.keys(contract[kind]).length > 0, `${FILES[kind][0]} has no entries`);
});
if (!contract) {
  console.log('\nFAILED: contract/*.json missing or unreadable; nothing else can be checked');
  process.exit(1);
}
const { actions, subActions, limits, rules } = contract;

await check('[BU2] the checked-in limits keep the host\'s pending TTL longer than the longest IPC wait', () => {
  assert(lim(limits, 'PENDING_TTL_S') > lim(limits, 'MAX_TIMEOUT_S'), [lim(limits, 'PENDING_TTL_S'), lim(limits, 'MAX_TIMEOUT_S')]);
});
await check('[BU3] the checked-in limits fit a wait_for slice\'s IPC wait under the cap, and a slice under the extension\'s wait', () => {
  const sliceWait = lim(limits, 'WAIT_SLICE_MS') / 1000 + lim(limits, 'CDP_S') + 2 + lim(limits, 'LOAD_WAIT_S');
  assert(sliceWait <= lim(limits, 'MAX_TIMEOUT_S'), `slice IPC wait ${sliceWait}s > MAX_TIMEOUT_S ${lim(limits, 'MAX_TIMEOUT_S')}`);
  assert(lim(limits, 'WAIT_SLICE_MS') <= lim(limits, 'WAIT_MAX_MS'), [lim(limits, 'WAIT_SLICE_MS'), lim(limits, 'WAIT_MAX_MS')]);
});
await check('[BU4] the checked-in download cap fits base64 in one extension-to-host message', () => {
  assert(Math.ceil(lim(limits, 'DOWNLOAD_MAX') / 3) * 4 + ENVELOPE_BYTES <= lim(limits, 'MAX_FROM_EXTENSION'));
});
await check('[BU5] the checked-in upload fallback cap fits base64 in one host-to-extension message', () => {
  assert(Math.ceil(lim(limits, 'UPLOAD_FALLBACK_MAX') / 3) * 4 + ENVELOPE_BYTES <= lim(limits, 'MAX_TO_EXTENSION'));
});
await check('[CT2] every action has a budget, a payload and a reply spec; its source is native, popup or both', () => {
  for (const [name, a] of Object.entries(actions)) {
    for (const trait of ['budget', 'payload', 'reply']) assert(trait in a, `action ${name} has no ${trait}`);
    if ('source' in a) assert(['native', 'popup', 'both'].includes(a.source), `action ${name}: source ${a.source}`);
  }
});
await check('[CT2] every sub-action has all traits and honors; domLimits lists every field honoured on cdp only', () => {
  for (const [name, s] of Object.entries(subActions)) {
    for (const trait of SUB_TRAITS) assert(trait in s, `sub-action ${name} has no ${trait}`);
    const cdp = s.honors.cdp ?? [], dom = s.honors.dom;
    if (!Array.isArray(dom)) continue;
    for (const field of cdp.filter(f => !dom.includes(f))) {
      assert(isObj(s.domLimits) && field in s.domLimits, `sub-action ${name}: ${field} is honoured on cdp only, not in domLimits`);
    }
  }
});

await check('[CT2] the focus traits are exactly §3.6\'s: openTabs focuses when active, the sub-action activate always', () => {
  const focusing = Object.entries(actions).filter(([, a]) => a.focus != null).map(([n, a]) => [n, a.focus]);
  assert.deepStrictEqual(focusing, [['openTabs', { whenKey: 'active' }]]);
  assert.deepStrictEqual(Object.entries(subActions).filter(([, s]) => s.focus !== false).map(([n, s]) => [n, s.focus]), [['activate', true]]);
});

// --- the generated modules ------------------------------------------------------------------------------------------------

let gen;
await check('[CT1] extension/src/gen/contract.js loads in node with no chrome global', async () => {
  assert.strictEqual(globalThis.chrome, undefined);
  gen = await import(pathToFileURL(join(ROOT, JS_OUT)).href);
});
await check('[CT1] generated files start with a GENERATED header', () => {
  for (const rel of OUTPUTS) {
    const lines = readFileSync(join(ROOT, rel), 'utf8').split('\n').filter(l => !l.startsWith('#!'));
    assert.match(lines[0], /GENERATED/, `${rel} starts with ${JSON.stringify(lines[0])}`);
  }
});
await check('[CT1] the host copy of contract.py is the server\'s, byte for byte after its own header', () => {
  assert(isCopyOf(readFileSync(join(ROOT, HOST_OUT)), readFileSync(join(ROOT, PY_OUT))), `${HOST_OUT} is not a copy of ${PY_OUT}`);
});
await check('[CT1] contract.js is self-contained: it loads alone, so the worker needs no JSON module import (Chrome 103)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bm-ct-js-'));
  try {
    writeFileSync(join(dir, 'contract.js'), readFileSync(join(ROOT, JS_OUT)));
    const alone = await importFresh(join(dir, 'contract.js'));
    assert(Object.keys(alone).length > 0, 'contract.js exports nothing');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
await check('[CT1] contract.js holds every action of contract/actions.json with its traits as written', () => {
  assert(gen, 'contract.js did not load');
  const table = matchingTable(gen, actions, 'actions');
  assert.deepStrictEqual(Object.keys(table), Object.keys(actions), 'actions are in another order than in the contract');
});
await check('[CT1] contract.js holds every sub-action of contract/sub_actions.json with its traits as written', () => {
  assert(gen, 'contract.js did not load');
  matchingTable(gen, subActions, 'subActions');
});
await check('[CT1] contract.js holds every limit of contract/limits.json with its value', () => {
  assert(gen, 'contract.js did not load');
  const num = numbers(limits);
  const bound = b => evalExpr(b, n => num[n]);
  // Every place the module holds a limit agrees: the number itself, or an entry whose value (and min/max) evaluate to it
  const agrees = (v, name, entry) => v === num[name] || deepEq(v, entry) || (isObj(v) && v.value === num[name] &&
    ['min', 'max'].every(k => entry[k] === undefined || v[k] === bound(entry[k]) || v[k] === entry[k]));
  for (const [name, entry] of Object.entries(limits)) {
    const found = findAll(gen, name);
    assert(found.length && found.every(v => agrees(v, name, entry)), `${name}: ${num[name]}, contract.js has ${JSON.stringify(found)}`);
  }
});
await check('[CT1] contract.js holds every rule of contract/rules.json as written', () => {
  assert(gen, 'contract.js did not load');
  for (const [name, rule] of Object.entries(rules)) {
    const found = findAll(gen, name);
    // A pattern may be generated as the RegExp it describes
    const same = v => deepEq(v, rule) || (typeof rule === 'string' && v instanceof RegExp && v.source === rule);
    assert(found.length && found.every(same), `${name} not in contract.js as written (found ${JSON.stringify(found).slice(0, 200)})`);
  }
  assert(Array.isArray(rules.failureFields) && rules.failureFields.length > 0, 'rules.failureFields is not a list');
});

// A contract type as the JSDoc type a payload typedef must give it (an optional key: absent, or null too)
const JSDOC = { int: 'number', num: 'number', str: 'string', bool: 'boolean', obj: 'Record<string, any>', any: 'any', null: 'null' };
function jsdocOf(spec) {
  const optional = spec.endsWith('?');
  const parts = (optional ? spec.slice(0, -1) : spec).split('|')
    .map(p => (p.startsWith('list<') ? `Array<${JSDOC[p.slice(5, -1)]}>` : JSDOC[p]));
  const types = [...new Set(parts)];
  if (types.includes('any')) return 'any';
  if (optional && !types.includes('null')) types.push('null');
  return types.join(' | ');
}
await check('[CT7] contract.js types every action\'s payload: a JSDoc typedef per action, a property per key, and Payloads', () => {
  const text = readFileSync(join(ROOT, JS_OUT), 'utf8');
  const cap = n => n[0].toUpperCase() + n.slice(1);
  for (const [name, a] of Object.entries(actions)) {
    const block = new RegExp(`@typedef \\{object\\} ${cap(name)}Payload\\n((?: \\* @property .*\\n)*) \\*/`).exec(text);
    assert(block, `no typedef ${cap(name)}Payload`);
    const props = [...block[1].matchAll(/@property \{(.+)\} (\[?)(\w+)\]?/g)].map(m => [m[3], m[2] === '[', m[1]]);
    const want = Object.entries(a.payload).map(([k, t]) => [k, t.endsWith('?'), jsdocOf(t)]);
    assert.deepStrictEqual(props, want, `${cap(name)}Payload`);
    assert.match(text, new RegExp(`^ \\*   ${name}: ${cap(name)}Payload,$`, 'm'), `Payloads lacks ${name}`);
  }
});

// The handler table's entries in registry.js: { action: the feature function that gets its payload, or null (none, or
// one the inline arrow reads itself, contextually typed by Handlers) }
function handlerFunctions(registry) {
  const body = /\/\*\* @type \{Handlers\} \*\/\nconst handlers = \{\n([\s\S]*?)\n\};/.exec(registry);
  assert(body, 'registry.js has no `/** @type {Handlers} */ const handlers = {...}`');
  const out = {};
  for (const line of body[1].split('\n').filter(l => /^ {2}\w/.test(l))) {
    const short = /^ {2}(\w+),$/.exec(line);
    const inline = /^ {2}(\w+): (?:async )?(?:\((\w*)[^)]*\)|(\w+)) => (.*),$/.exec(line);
    assert(short || inline, `registry.js: an entry the check can't read: ${line}`);
    if (short) { out[short[1]] = short[1]; continue; }
    const param = inline[2] || inline[3];
    const call = param && new RegExp(`(\\w+)\\(${param}[,)]`).exec(inline[4]);
    out[inline[1]] = call ? call[1] : null;
  }
  return out;
}
// Where registry.js imports each feature function from
const featureFiles = registry => Object.fromEntries([...registry.matchAll(/import \{([^}]*)\} from '(\.\/features\/[^']+)'/g)]
  .flatMap(([, names, rel]) => names.split(',').map(n => n.trim()).filter(Boolean).map(n => [n, join(ROOT, 'extension/src', rel)])));
// A function's first parameter in its module ('' when it takes none) and the type its JSDoc's first @param gives it
function firstParam(text, fn) {
  const m = new RegExp(`(/\\*\\*(?:(?!\\*/)[\\s\\S])*\\*/)\\n(?:export (?:async )?function ${fn}\\((\\w*)|export const ${fn} = `
    + `(?:async )?(?:\\((\\w*)|(\\w+) =>))`).exec(text);
  const bare = !m && new RegExp(`export (?:async )?function ${fn}\\(\\)|export const ${fn} = (?:async )?\\(\\) =>`).test(text);
  if (bare) return { param: '', type: null };
  assert(m, `no documented export ${fn}`);
  return { param: m[2] ?? m[3] ?? m[4], type: /@param \{(.+?)\} \[?\w+/.exec(m[1])?.[1] ?? null };
}
// Whether type names the action's generated payload type, directly or through a typedef of the file that aliases it
function namesPayload(type, action, text) {
  const own = `${action[0].toUpperCase()}${action.slice(1)}Payload`;
  const gen = `import\\('(?:\\.\\.?/)+gen/contract\\.js'\\)`;
  const direct = [new RegExp(`^${gen}\\.${own}$`), new RegExp(`^${gen}\\.Payloads\\['${action}'\\]$`)];
  if (direct.some(re => re.test(type))) return true;
  const alias = new RegExp(`@typedef \\{${gen}\\.(${own}|Payloads\\['${action}'\\])\\} ${type.replace(/[[\]']/g, '\\$&')} \\*/`);
  return (type === own || type === `Payloads['${action}']` || type === 'Payloads') && alias.test(text)
    || (type === `Payloads['${action}']` && new RegExp(`@typedef \\{${gen}\\.Payloads\\} Payloads \\*/`).test(text));
}
await check('[CT7] each handler annotates its payload with its own action\'s generated type; registry.js types the table as Handlers', () => {
  const registry = readFileSync(join(ROOT, 'extension/src/registry.js'), 'utf8');
  assert.match(registry, /@typedef \{\{ \[A in keyof Payloads\]: \(payload: Payloads\[A\], ctx: Ctx\) => unknown \}\} Handlers/);
  const fns = handlerFunctions(registry), files = featureFiles(registry);
  assert.deepStrictEqual(Object.keys(fns), Object.keys(actions), 'the handler table names other actions than the contract');
  const wrong = [];
  for (const [action, fn] of Object.entries(fns)) {
    if (!fn) continue;
    assert(files[fn], `${action}: ${fn} is not imported from features/`);
    const text = readFileSync(files[fn], 'utf8');
    const { param, type } = firstParam(text, fn);
    if (param && !(type && namesPayload(type, action, text))) wrong.push(`${action}: ${fn}(${param}) is typed ${type}`);
  }
  assert.deepStrictEqual(wrong, [], 'handlers whose payload is not their action\'s generated type');
});

// --- the generators on a copy of the checkout -----------------------------------------------------------------------------

const WORK = copyCheckout();
const CLEAN = snapshot(WORK);
const contractCase = async (what, edit, expect) => check(what, () => {
  try {
    for (const [kind, [rel]] of Object.entries(FILES)) {
      const doc = readJson(WORK, rel);
      if (edit(kind, tableOf(doc, kind), doc) !== false) writeFileSync(join(WORK, rel), `${JSON.stringify(doc, null, 2)}\n`);
    }
    const r = generate(WORK);
    if (expect === true) {
      assert.strictEqual(r.status, 0, `the generator refused a valid contract:\n${r.out}`);
    } else {
      assertRefused(r, expect, what);
      const wrote = changedFiles(WORK, CLEAN).filter(rel => !rel.startsWith('contract/'));
      assert.deepStrictEqual(wrote, [], `a refused contract still wrote ${wrote}`);
    }
  } finally { restore(WORK, CLEAN); }
});
// One edit to one contract file; the other files are left as they are
const only = (want, fn) => (kind, table, doc) => (kind === want ? fn(table, doc) : false);

await check('[CT1] scripts/gen/all --check passes on the checked-in tree and writes nothing', () => {
  const r = checkAll(WORK);
  assert.strictEqual(r.status, 0, `gen/all --check on a clean copy:\n${r.out}`);
  assert.deepStrictEqual(changedFiles(WORK, CLEAN), [], '--check wrote files');
});
await check('[CT1] regenerating the checked-in contract rewrites every output byte for byte', () => {
  try {
    const r = generate(WORK);
    assert.strictEqual(r.status, 0, r.out);
    assert.deepStrictEqual(changedFiles(WORK, CLEAN), [], 'the generator\'s output differs from the checked-in files');
  } finally { restore(WORK, CLEAN); }
});
for (const rel of OUTPUTS) {
  await check(`[CT1] gen/all --check exits 1 naming a stale ${rel}`, () => {
    try {
      writeFileSync(join(WORK, rel), `${readFileSync(join(WORK, rel), 'utf8')}\n${rel.endsWith('.py') ? '#' : '//'} stale\n`);
      const r = checkAll(WORK);
      assert.strictEqual(r.status, 1, `exit ${r.status}:\n${r.out}`);
      assert(r.out.includes(rel), `the message doesn't name ${rel}:\n${r.out}`);
    } finally { restore(WORK, CLEAN); }
  });
  await check(`[CT1] gen/all --check exits 1 naming a missing ${rel}`, () => {
    try {
      rmSync(join(WORK, rel));
      const r = checkAll(WORK);
      assert.strictEqual(r.status, 1, `exit ${r.status}:\n${r.out}`);
      assert(r.out.includes(rel), `the message doesn't name ${rel}:\n${r.out}`);
    } finally { restore(WORK, CLEAN); }
  });
}
await check('[CT1] a contract edit leaves every output stale until regenerated, then both sides carry the new value', async () => {
  // A limit no inequality, budget or worst case uses, so the edit stays valid
  const used = JSON.stringify(actions) + JSON.stringify(subActions) + Object.values(limits).map(e => JSON.stringify([valueOf(e), e.min, e.max])).join();
  const inBu = ['PENDING_TTL', 'MAX_TIMEOUT', 'WAIT_SLICE', 'WAIT_MAX', 'CDP', 'LOAD_WAIT', 'DOWNLOAD_MAX', 'UPLOAD_FALLBACK_MAX',
    'MAX_FROM_EXTENSION', 'MAX_TO_EXTENSION', ...BUDGET_BASES.map(b => b.slice(0, -2))];
  const name = Object.keys(limits).find(n => typeof valueOf(limits[n]) === 'number' && !used.includes(n) && !inBu.some(p => n.startsWith(p)));
  assert(name, 'no free limit to edit');
  const next = numbers(limits)[name] + 1;
  try {
    const doc = readJson(WORK, FILES.limits[0]);
    setLimit(tableOf(doc, 'limits'), name, next);
    writeFileSync(join(WORK, FILES.limits[0]), `${JSON.stringify(doc, null, 2)}\n`);
    let r = checkAll(WORK);
    assert.strictEqual(r.status, 1, `--check after editing ${name}: exit ${r.status}\n${r.out}`);
    for (const rel of LIMIT_OUTPUTS) assert(r.out.includes(rel), `--check doesn't name ${rel} stale after editing ${name}:\n${r.out}`);
    r = generate(WORK);
    assert.strictEqual(r.status, 0, r.out);
    r = checkAll(WORK);
    assert.strictEqual(r.status, 0, `--check right after regenerating:\n${r.out}`);
    const fresh = await importFresh(join(WORK, JS_OUT));
    assert(findAll(fresh, name).some(v => v === next || valueOf(v) === next), `regenerated contract.js lacks ${name} = ${next}`);
    assert(isCopyOf(readFileSync(join(WORK, HOST_OUT)), readFileSync(join(WORK, PY_OUT))), 'the host copy was not regenerated with it');
  } finally { restore(WORK, CLEAN); }
});

// --- the validator (CT2) --------------------------------------------------------------------------------------------------

const firstAction = pred => Object.keys(actions).find(n => pred(actions[n]));
const inPageAction = firstAction(a => a.inPage === true) ?? Object.keys(actions)[0];

await check('[CT2] a contract file that is not JSON is refused, naming the file', () => {
  try {
    writeFileSync(join(WORK, FILES.limits[0]), '{"ACTION_TIMEOUT_MS": ');
    const r = generate(WORK);
    assertRefused(r, ['limits.json'], 'broken limits.json');
  } finally { restore(WORK, CLEAN); }
});
await contractCase('[CT2] the unchanged contract, rewritten, is accepted', () => undefined, true);
await contractCase(`[CT2] an action without a budget is refused, naming it (${inPageAction})`,
  only('actions', t => { delete t[inPageAction].budget; }), [inPageAction, 'budget']);
await contractCase(`[CT2] an action without a reply spec is refused, naming it (${inPageAction})`,
  only('actions', t => { delete t[inPageAction].reply; }), [inPageAction, 'reply']);
await contractCase('[CT2] an action whose source is not native, popup or both is refused',
  only('actions', t => { t[inPageAction].source = 'agent'; }), [inPageAction, 'source']);
await contractCase('[CT2] an action whose resend is not safe, unsafe or {safeUnless} is refused',
  only('actions', t => { t[inPageAction].resend = 'sometimes'; }), [inPageAction, 'resend']);
await contractCase('[CT2] an action whose inPage is not one of the declared forms is refused',
  only('actions', t => { t[inPageAction].inPage = 'sometimes'; }), [inPageAction, 'inPage']);
await contractCase('[CT2] a budget base outside DEFAULT_S/ACTION_S/SHOT_S/CDP_S is refused',
  only('actions', t => { t[inPageAction].budget = { ...t[inPageAction].budget, base: 'NO_SUCH_S' }; }), [inPageAction, /NO_SUCH_S|base/]);
const msAction = firstAction(a => Array.isArray(a.budget?.plusMs) && a.budget.plusMs.length > 0);
if (msAction) {
  await contractCase(`[CT2] a budget adding a payload key the action doesn't declare is refused (${msAction})`,
    only('actions', t => { t[msAction].budget.plusMs = [...t[msAction].budget.plusMs, 'noSuchKeyMs']; }), [msAction, 'noSuchKeyMs']);
}
const typedAction = firstAction(a => isObj(a.payload) && Object.keys(a.payload).length > 0);
await contractCase(`[CT2] a payload type outside the type mini-language is refused (${typedAction})`,
  only('actions', t => { t[typedAction].payload = { ...t[typedAction].payload, oddKey: 'integer' }; }), [typedAction, /integer|oddKey/]);

const subName = Object.keys(subActions)[0];
for (const trait of SUB_TRAITS) {
  await contractCase(`[CT2] a sub-action without ${trait} is refused, naming it (${subName})`,
    only('subActions', t => { delete t[subName][trait]; }), [subName, trait]);
}
// A sub-action with a field honoured on both channels: dropping it from dom makes it cdp-only
const both = Object.entries(subActions).map(([n, s]) => [n, (s.honors?.cdp ?? []).find(f => (s.honors?.dom ?? []).includes(f) &&
  !(isObj(s.domLimits) && f in s.domLimits))]).find(([, f]) => f);
await check('[CT2] some sub-action honours a field on both channels (for the domLimits cases)', () => assert(both, 'none found'));
if (both) {
  const [sub, field] = both;
  const cdpOnly = t => { t[sub].honors.dom = t[sub].honors.dom.filter(f => f !== field); };
  await contractCase(`[CT2] a field honoured on cdp but not dom and missing from domLimits is refused (${sub}.${field})`,
    only('subActions', cdpOnly), [sub, field]);
  await contractCase(`[CT2] the same cdp-only field with its reason in domLimits is accepted (${sub}.${field})`,
    only('subActions', t => { cdpOnly(t); t[sub].domLimits = { ...(t[sub].domLimits ?? {}), [field]: 'test: the DOM path has no such knob' }; }),
    true);
}
const limited = Object.entries(subActions).find(([, s]) => isObj(s.domLimits) && Object.keys(s.domLimits).length > 0);
if (limited) {
  const [sub, s] = limited;
  const field = Object.keys(s.domLimits)[0];
  await contractCase(`[CT2] dropping the domLimits reason of a cdp-only field is refused (${sub}.${field})`,
    only('subActions', t => { delete t[sub].domLimits[field]; }), [sub, field]);
}

// --- the timeout and size inequalities (§3.2), at their boundaries -------------------------------------------------------

await contractCase('[BU2] a pending TTL equal to MAX_TIMEOUT_S is refused',
  only('limits', t => setLimit(t, 'PENDING_TTL_S', lim(limits, 'MAX_TIMEOUT_S'))), [/BU2|PENDING_TTL_S/]);
await contractCase('[BU2] a pending TTL one second over MAX_TIMEOUT_S is accepted',
  only('limits', t => setLimit(t, 'PENDING_TTL_S', lim(limits, 'MAX_TIMEOUT_S') + 1)), true);
await contractCase('[BU3] a wait_for slice longer than the extension\'s WAIT_MAX_MS is refused',
  only('limits', t => setLimit(t, 'WAIT_SLICE_MS', lim(limits, 'WAIT_MAX_MS') + 1)), [/BU3|WAIT_SLICE_MS|WAIT_MAX_MS/]);
await contractCase('[BU3] a wait_for slice equal to WAIT_MAX_MS is accepted',
  only('limits', t => setLimit(t, 'WAIT_SLICE_MS', lim(limits, 'WAIT_MAX_MS'))), true);
await contractCase('[BU3] a MAX_TIMEOUT_S under a wait_for slice\'s IPC wait (slice + CDP_S + 2 + LOAD_WAIT_S) is refused',
  only('limits', t => setLimit(t, 'MAX_TIMEOUT_S',
    lim(limits, 'WAIT_SLICE_MS') / 1000 + lim(limits, 'CDP_S') + 2 + lim(limits, 'LOAD_WAIT_S') - 1)), [/BU3|WAIT_SLICE_MS|MAX_TIMEOUT_S/]);
// The largest cap whose base64 (4 bytes per 3, rounded up) plus the envelope still fits, and one byte more
const largestFitting = cap => 3 * Math.floor((cap - ENVELOPE_BYTES) / 4);
await contractCase('[BU4] the largest download whose base64 + 64 KiB fits MAX_FROM_EXTENSION is accepted',
  only('limits', t => setLimit(t, 'DOWNLOAD_MAX', largestFitting(lim(limits, 'MAX_FROM_EXTENSION')))), true);
await contractCase('[BU4] one byte more is refused',
  only('limits', t => setLimit(t, 'DOWNLOAD_MAX', largestFitting(lim(limits, 'MAX_FROM_EXTENSION')) + 1)), [/BU4|DOWNLOAD_MAX/]);
await contractCase('[BU5] the largest upload fallback whose base64 + 64 KiB fits MAX_TO_EXTENSION is accepted',
  only('limits', t => setLimit(t, 'UPLOAD_FALLBACK_MAX', largestFitting(lim(limits, 'MAX_TO_EXTENSION')))), true);
await contractCase('[BU5] one byte more is refused',
  only('limits', t => setLimit(t, 'UPLOAD_FALLBACK_MAX', largestFitting(lim(limits, 'MAX_TO_EXTENSION')) + 1)), [/BU5|UPLOAD_FALLBACK_MAX/]);

// BU1: an action whose declared extension worst case no longer fits its budget (+ 2 s). worstCase is raised past any
// budget the cap allows, whatever its form (seconds, an expression of limits, or {s: [limits], plusMs, plusS})
const raise = (wc, by) => {
  if (typeof wc === 'number') return wc + by;
  if (typeof wc === 'string') return `${wc} + ${by}`;
  if (Array.isArray(wc)) return [...wc, by];
  if (isObj(wc)) return { ...wc, plusS: (typeof wc.plusS === 'number' ? wc.plusS : 0) + by };
  return wc;
};
const worst = Object.keys(actions).filter(n => actions[n].worstCase !== undefined);
await check('[BU1] actions.json declares a worstCase for every action', () => {
  assert.deepStrictEqual(Object.keys(actions).filter(n => actions[n].worstCase === undefined), []);
});
// One action per budget form: an in-page one, the screenshot base, payload ms keys, a per-item budget, a transfer
const forms = [a => a.inPage === true, a => a.budget?.base === 'SHOT_S', a => a.budget?.plusMs, a => a.budget?.perItem, a => a.budget?.transferIf];
const picked = [...new Set(forms.map(f => worst.find(n => f(actions[n]))).filter(Boolean))];
for (const name of picked) {
  await contractCase(`[BU1] a worst case past ${name}'s budget is refused, naming ${name}`,
    only('actions', t => { t[name].worstCase = raise(t[name].worstCase, 10 * lim(limits, 'MAX_TIMEOUT_S')); }), [name]);
}
// At the boundary, on an action whose budget is its base alone (no load wait, no payload terms): worst case + 2 s equal
// to the budget fits, half a second more doesn't
const plain = worst.find(n => actions[n].inPage === false && Object.keys(actions[n].budget).join() === 'base' &&
  isObj(actions[n].worstCase) && Object.keys(actions[n].worstCase).every(k => ['plusS', 'note'].includes(k)));
if (plain) {
  const room = lim(limits, actions[plain].budget.base) - 2;
  await contractCase(`[BU1] ${plain}: a worst case 2 s under its budget is accepted`,
    only('actions', t => { t[plain].worstCase = { plusS: room }; }), true);
  await contractCase(`[BU1] ${plain}: a worst case 1.5 s under its budget is refused`,
    only('actions', t => { t[plain].worstCase = { plusS: room + 0.5 }; }), [plain]);
}
// The same on an in-page action: its budget gets LOAD_WAIT_S, and so does its worst case (the tab may load first)
const inPagePlain = worst.find(n => actions[n].inPage === true && Object.keys(actions[n].budget).join() === 'base');
if (inPagePlain) {
  const room = lim(limits, actions[inPagePlain].budget.base) - 2;
  await contractCase(`[BU1] ${inPagePlain} (in the page): own worst case 2 s under its base budget is accepted`,
    only('actions', t => { t[inPagePlain].worstCase = { plusS: room }; }), true);
  await contractCase(`[BU1] ${inPagePlain} (in the page): 1.5 s under is refused, the load wait counted on both sides`,
    only('actions', t => { t[inPagePlain].worstCase = { plusS: room + 0.5 }; }), [inPagePlain]);
}

rmSync(WORK, { recursive: true, force: true });
if (failures.length) {
  console.log(`\nFAILED ${failures.length}:\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('\nall contract checks passed');
