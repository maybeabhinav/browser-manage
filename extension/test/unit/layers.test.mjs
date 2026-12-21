// Run: node extension/test/unit/layers.test.mjs
// The extension's layers (architecture.md §1.4, §3.8), from the `import … from` lines of extension/src (no dependencies):
//   L0 core/, gen/ (pure)  L1 platform/ (the only chrome.* users)  L2 services/  L3 features/  L4 dispatch.js, registry.js
//   L5 worker.js
// A module imports only its own layer or lower; a feature imports no other feature (modules of one feature's own folder
// may import each other); no import cycles; each chrome.* namespace has one owner module (debugger: platform/cdp.js,
// scripting: platform/scripting.js, tabs/windows/tabGroups: platform/tabs.js, storage: platform/store.js,
// runtime.connectNative: platform/native.js), other chrome.* only in platform/ and worker.js; `.pendingUrl` only in
// core/urls.js; L0 imports with no chrome at all and starts nothing at import.
// BASE's modules (src/*.js beside the new folders) are not part of the layout until the swap deletes them; a module of
// the layout must not import them. The checker runs first on small made-up trees, so a rule that stopped catching
// anything fails here too.
import assert from 'node:assert';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';
import { check, finish } from './core-kit.mjs';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));

// The modules WS1 delivers (architecture.md §2.1 L0–L2): the layout is not empty, so the checks below check something
const WS1_MODULES = [
  'core/errors.js', 'core/async.js', 'core/numbers.js', 'core/urls.js', 'core/keys.js', 'core/classifier.js', 'core/allowlist.js',
  'core/diff.js', 'platform/cdp.js', 'platform/scripting.js', 'platform/tabs.js', 'platform/store.js', 'services/loader.js',
  'services/observe.js', 'services/paint.js', 'services/visible.js', 'services/viewport.js', 'services/dialog.js',
  'services/targets.js', 'services/wait.js', 'services/navigation.js', 'services/report.js',
];
// chrome.* namespace (or namespace.member) -> the one module that may use it
const OWNERS = {
  debugger: 'platform/cdp.js', scripting: 'platform/scripting.js', tabs: 'platform/tabs.js', windows: 'platform/tabs.js',
  tabGroups: 'platform/tabs.js', storage: 'platform/store.js', 'runtime.connectNative': 'platform/native.js',
  // chrome.dom exists only in a content script's isolated world: page-src/frames.js's functions run there
  dom: 'gen/page.js',
};
// Besides platform/, the entry may wire chrome.runtime (onMessage) and chrome.alarms itself
const ENTRY_NAMESPACES = new Set(['runtime', 'alarms']);

// The layer of a module (path relative to src/, posix), or null for a file outside the layout
function layerOf(rel) {
  const top = rel.split('/')[0];
  const layers = { core: 0, gen: 0, platform: 1, services: 2, features: 3 };
  if (rel.includes('/') && top in layers) return layers[top];
  if (rel === 'dispatch.js' || rel === 'registry.js') return 4;
  if (rel === 'worker.js') return 5;
  return null;
}
// The feature a features/ module belongs to: its folder under features/, or the file itself
const featureOf = rel => rel.split('/').slice(0, 2).join('/');

// Source without comments and without plain string literals ('...', "..."): mentions in prose don't count. Template
// literals stay (their ${...} is code)
function code(src) {
  let out = '', i = 0;
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && n === '*') { const end = src.indexOf('*/', i + 2); i = end < 0 ? src.length : end + 2; continue; }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      out += `${c}${c}`; i = j + 1; continue;
    }
    out += c; i++;
  }
  return out;
}

// Module specifiers a source imports (static, re-exports, side-effect imports, dynamic import with a literal)
function importsOf(src) {
  const noComments = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
  const specs = [];
  for (const re of [/(?:^|[;\n}])\s*(?:import|export)\s[^;]*?\sfrom\s*['"]([^'"]+)['"]/g, /(?:^|[;\n])\s*import\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g]) {
    for (const m of noComments.matchAll(re)) specs.push(m[1]);
  }
  return specs;
}

// chrome.* uses: [{ ns, member }] (member may be null); computed access (chrome[...]) and handing chrome itself around
// count as ns '*'
function chromeUses(src) {
  const c = code(src);
  const uses = [];
  for (const m of c.matchAll(/(?<![\w$])chrome\s*(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)(?:\s*(?:\?\.|\.)\s*([A-Za-z_$][\w$]*))?/g)) {
    uses.push({ ns: m[1], member: m[2] ?? null });
  }
  for (const m of c.matchAll(/(?<![\w$.])chrome\s*(?:\?\.)?\s*\[|=\s*(?:globalThis\s*\.\s*)?chrome\s*[;,)\n]/g)) uses.push({ ns: '*', member: m[0] });
  return uses;
}

// Every rule over a tree ({ 'core/a.js': source, ... }, paths relative to src/): the broken rules as text
function violations(tree) {
  const out = [];
  const files = Object.keys(tree);
  const graph = new Map();
  for (const rel of files) {
    const layer = layerOf(rel);
    if (layer === null) continue;
    const deps = [];
    for (const spec of importsOf(tree[rel])) {
      if (!spec.startsWith('.')) { out.push(`${rel} imports a package (${spec}): the extension has no dependencies`); continue; }
      const target = posix.normalize(posix.join(posix.dirname(rel), spec));
      if (target.startsWith('..')) { out.push(`${rel} imports ${spec}, outside src/`); continue; }
      if (!(target in tree)) { out.push(`${rel} imports ${spec}, which does not exist`); continue; }
      // BASE's generated page.js stands in for gen/page.js (WS3's) only until that exists
      const tl = target === 'page.js' && !('gen/page.js' in tree) ? 0 : layerOf(target);
      if (tl === null) { out.push(`${rel} imports ${target}, a module outside the layout (BASE's, deleted at the swap)`); continue; }
      if (tl > layer) out.push(`${rel} (L${layer}) imports ${target} (L${tl}): only its own layer or lower`);
      if (layer === 3 && tl === 3 && featureOf(rel) !== featureOf(target)) out.push(`${rel} imports ${target}: features never import each other`);
      deps.push(target);
    }
    graph.set(rel, deps);
    for (const { ns, member } of chromeUses(tree[rel])) {
      const owner = OWNERS[`${ns}.${member}`] ?? OWNERS[ns];
      if (ns === '*') out.push(`${rel} reaches chrome without naming the namespace (${member.trim()})`);
      else if (owner && owner !== rel) out.push(`${rel} uses chrome.${ns}${member ? `.${member}` : ''}: only ${owner} may`);
      else if (!owner && layer !== 1 && !(layer === 5 && ENTRY_NAMESPACES.has(ns))) out.push(`${rel} (L${layer}) uses chrome.${ns}: only platform/ may`);
    }
    if (rel !== 'core/urls.js' && /\.\s*pendingUrl\b/.test(code(tree[rel]))) {
      out.push(`${rel} reads .pendingUrl: only core/urls.js may (currentUrl/targetUrl)`);
    }
  }
  // Cycles: depth-first, each one named by its path
  const state = new Map();
  const walk = (node, path) => {
    state.set(node, 'open');
    for (const dep of graph.get(node) ?? []) {
      if (state.get(dep) === 'open') out.push(`import cycle: ${[...path.slice(path.indexOf(dep)), dep].join(' -> ')}`);
      else if (!state.has(dep)) walk(dep, [...path, dep]);
    }
    state.set(node, 'done');
  };
  for (const node of graph.keys()) if (!state.has(node)) walk(node, [node]);
  return out;
}

// The real tree: every .js file under src/, by posix path relative to src/
function readTree() {
  const tree = {};
  const visit = dir => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) visit(full);
      else if (name.endsWith('.js')) tree[relative(SRC, full).split(sep).join('/')] = readFileSync(full, 'utf8');
    }
  };
  visit(SRC);
  return tree;
}

// ---------- the checker itself, on made-up trees ----------
const ok = { 'core/a.js': 'export const a = 1;\n', 'core/b.js': "import { a } from './a.js';\nexport const b = a;\n" };
const flags = (tree, pattern) => {
  const v = violations(tree);
  assert.ok(v.some(x => pattern.test(x)), `not caught (${pattern}); got: ${JSON.stringify(v)}`);
};

await check('[layers] the checker passes a clean tree and catches an upward import', () => {
  assert.deepStrictEqual(violations({
    ...ok, 'platform/p.js': "import { b } from '../core/b.js';\nexport const p = () => b;\n",
    'services/s.js': "import { p } from '../platform/p.js';\nimport { a } from '../core/a.js';\nexport const s = [p, a];\n",
  }), []);
  flags({ ...ok, 'services/s.js': 'export const s = 1;\n', 'core/c.js': "import { s } from '../services/s.js';\n" }, /core\/c\.js \(L0\) imports services\/s\.js \(L2\)/);
  flags({ ...ok, 'platform/p.js': "export {\n  x,\n} from '../features/f.js';\n", 'features/f.js': 'export const x = 1;\n' }, /platform\/p\.js \(L1\) imports features/);
});

await check('[layers] the checker catches a feature importing another, and allows one feature\'s own folder', () => {
  const tree = { 'features/a.js': "import { b } from './b.js';\n", 'features/b.js': 'export const b = 1;\n',
    'features/action/run.js': "import { v } from './validate.js';\n", 'features/action/validate.js': 'export const v = 1;\n' };
  const v = violations(tree);
  assert.ok(v.some(x => /features\/a\.js imports features\/b\.js/.test(x)), JSON.stringify(v));
  assert.ok(!v.some(x => /features\/action/.test(x)), JSON.stringify(v));
});

await check('[layers] the checker catches a cycle, a missing module and a module outside the layout', () => {
  flags({ 'core/a.js': "import './b.js';\n", 'core/b.js': "import { c } from './c.js';\n", 'core/c.js': "export * from './a.js';\n" }, /import cycle: core\/a\.js -> core\/b\.js -> core\/c\.js -> core\/a\.js/);
  flags({ 'services/s.js': "const m = await import('./gone.js');\n" }, /does not exist/);
  flags({ 'services/s.js': "import { x } from '../util.js';\n", 'util.js': 'export const x = 1;\n' }, /outside the layout/);
  flags({ 'core/a.js': "import x from 'lodash';\n" }, /package/);
});

await check('[layers] BASE\'s src/page.js may stand in for gen/page.js only while gen/page.js does not exist', () => {
  const user = { 'services/s.js': "import { pageState } from '../page.js';\n", 'page.js': 'export function pageState() {}\n' };
  assert.deepStrictEqual(violations(user), []);
  flags({ ...user, 'gen/page.js': 'export function pageState() {}\n' }, /services\/s\.js imports page\.js, a module outside the layout/);
});

await check('[layers] the checker catches chrome.* outside its owner, outside platform/, and computed', () => {
  flags({ 'platform/tabs.js': 'export const f = id => chrome.debugger.detach({ tabId: id });\n' }, /platform\/tabs\.js uses chrome\.debugger/);
  flags({ 'services/s.js': 'export const f = () => globalThis.chrome?.tabs.get(1);\n' }, /services\/s\.js uses chrome\.tabs/);
  flags({ 'services/s.js': 'export const f = () => chrome.alarms.create("x");\n' }, /services\/s\.js \(L2\) uses chrome\.alarms/);
  flags({ 'platform/cdp.js': 'export const f = () => chrome.runtime.connectNative("x");\n' }, /only platform\/native\.js/);
  flags({ 'platform/cdp.js': "export const f = () => chrome['tabs'];\n" }, /without naming the namespace/);
  flags({ 'features/x.js': 'const c = globalThis.chrome;\nexport const f = () => c;\n' }, /without naming the namespace/);
  flags({ 'services/s.js': 'export const u = t => t.pendingUrl || t.url;\n' }, /pendingUrl/);
  // What is allowed: the owner, the entry's runtime and alarms, a mention in a comment or a message
  assert.deepStrictEqual(violations({
    'platform/cdp.js': 'export const f = () => chrome.debugger.attach({ tabId: 1 }, "1.3");\n',
    'platform/store.js': 'export const f = () => chrome.storage.local.get("k");\n',
    'platform/native.js': 'export const f = () => [chrome.runtime.connectNative("h"), chrome.runtime.getManifest()];\n',
    'worker.js': 'chrome.runtime.onMessage.addListener(() => {});\nchrome.alarms.onAlarm.addListener(() => {});\n',
    'services/s.js': "// chrome.tabs.get is platform/tabs.js's\nexport const e = 'use chrome.tabs.get here';\n",
    'core/urls.js': 'export const targetUrl = t => t.pendingUrl || t.url;\n',
  }), []);
});

// ---------- the real tree ----------
const tree = readTree();
const layout = Object.keys(tree).filter(rel => layerOf(rel) !== null).sort();

await check('[layers] every L0–L2 module of the spec exists', () => {
  const missing = WS1_MODULES.filter(rel => !(rel in tree));
  assert.deepStrictEqual(missing, []);
});

await check('[layers] each module imports only its own layer or lower, features import no other feature, no cycles', () => {
  assert.deepStrictEqual(violations(tree).filter(v => !/chrome|pendingUrl/.test(v)), []);
});

await check('[layers] each chrome.* namespace is used by its one owner only; nothing above L1 but the entry touches chrome', () => {
  assert.deepStrictEqual(violations(tree).filter(v => /chrome/.test(v)), []);
});

await check('[layers] .pendingUrl is read in core/urls.js only', () => {
  assert.deepStrictEqual(violations(tree).filter(v => /pendingUrl/.test(v)), []);
});

await check('[layers] L0 (core/, gen/) imports with no chrome at all and starts no timer at import', async () => {
  assert.strictEqual(globalThis.chrome, undefined);
  const started = [];
  const real = { setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval };
  globalThis.setTimeout = (...a) => { started.push('setTimeout'); return real.setTimeout(...a); };
  globalThis.setInterval = (...a) => { started.push('setInterval'); return real.setInterval(...a); };
  try {
    for (const rel of layout.filter(r => layerOf(r) === 0)) {
      await import(pathToFileURL(join(SRC, rel)).href);
    }
  } finally {
    Object.assign(globalThis, real);
  }
  assert.deepStrictEqual(started, []);
});

await check('[T4] focusTab is used by no core, platform or service module but its owner (focus only on gated paths)', () => {
  const users = layout.filter(rel => layerOf(rel) <= 2 && rel !== 'platform/tabs.js' && /\bfocusTab\b/.test(code(tree[rel])));
  assert.deepStrictEqual(users, []);
  assert.ok(/\bfocusTab\b/.test(code(tree['platform/tabs.js'] ?? '')), 'platform/tabs.js defines focusTab');
});

await check('[LD3] ensureLoaded/ensureLoadedFor are used by dispatch.js only, where the inPage predicate gates them', () => {
  const users = layout.filter(rel => rel !== 'services/loader.js' && rel !== 'dispatch.js'
    && /\bensureLoaded(For)?\b/.test(code(tree[rel])));
  assert.deepStrictEqual(users, []);
  assert.ok(/\bensureLoaded\b/.test(code(tree['services/loader.js'] ?? '')), 'services/loader.js defines ensureLoaded');
});

finish('layers');
