// Run: node extension/test/unit/page_gen.test.mjs
// scripts/gen/page.mjs (architecture.md §1.3: BASE's gen-page.mjs moved, same grammar and errors) writes extension/src/gen/page.js
// from extension/page-src, and, from page-src/server/, mcp-server/browser_manage/gen/page_fns.py (D7: the server's
// in-page sources as Python strings, 3.9 syntax). Checked here: the generator's rules on small in-memory sources
// (BASE's cases), that both checked-in outputs are current and self-contained, page_fns.py's strings (escaping, the
// helpers each carries, Python 3.9 syntax), and the CLI on a copy of the tree (stale, write, source error).
import assert from 'node:assert';
import console from 'node:console';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');
const PAGE_SRC = join(ROOT, 'extension/page-src');
const GEN = join(ROOT, 'scripts/gen/page.mjs');
const PAGE_JS = 'extension/src/gen/page.js';
const PAGE_FNS = 'mcp-server/browser_manage/gen/page_fns.py';
const PYTHON = process.env.PYTHON || 'python3';
// The helper block's marker lines inside a generated function (BASE's generator: same grammar)
const BEGIN = '  // shared helpers (generated from page-src/lib)';
const END = '  // end of shared helpers';

const failures = [];
async function check(what, fn) {
  try {
    await fn();
    console.log(`ok   ${what}`);
  } catch (e) {
    failures.push(what);
    console.log(`FAIL ${what}\n  ${String(e?.message || e).split('\n').join('\n  ')}\n`);
  }
}
const finish = () => {
  if (failures.length) { console.log(`page_gen: ${failures.length} check(s) failed`); process.exit(1); }
  console.log('page_gen OK');
};

let gen = {};
await check('scripts/gen/page.mjs loads and exports generate({ lib, entries }) and readSources(dir)', async () => {
  assert(existsSync(GEN), 'no scripts/gen/page.mjs');
  gen = await import(pathToFileURL(GEN).href);
  assert.strictEqual(typeof gen.generate, 'function');
  assert.strictEqual(typeof gen.readSources, 'function');
});
if (typeof gen.generate !== 'function') finish();
const { generate, readSources } = gen;

// A helper is "used" where its name stands as an identifier on a line that isn't a comment-only line (a spread too)
const codeLines = text => text.split('\n').filter(l => !l.trim().startsWith('//'));
const uses = (text, name) => new RegExp(`(?<![\\w$])(?<![^.]\\.)(?<!^\\.)${name.replace(/\$/g, '\\$')}(?![\\w$])`, 'm')
  .test(codeLines(text).join('\n'));
// The helpers copied into one function's source: the names declared between the marker lines; null without markers
function copiedHelpers(fnSrc) {
  const lines = fnSrc.split('\n');
  const open = lines.indexOf(BEGIN), close = lines.indexOf(END);
  if (open < 0 && close < 0) return null;
  assert(open >= 0 && close > open, `marker lines missing or out of order:\n${fnSrc}`);
  assert.strictEqual(lines.lastIndexOf(BEGIN), open, 'two helper blocks in one function');
  return lines.slice(open + 1, close).map(l => l.match(/^ {2}(?:const|(?:async )?function) ([\w$]+)/)?.[1]).filter(Boolean);
}
const moduleOf = text => import(`data:text/javascript,${encodeURIComponent(text)}`);
const libFiles = () => readdirSync(join(PAGE_SRC, 'lib')).filter(f => f.endsWith('.js'))
  .map(f => ({ file: `lib/${f}`, text: readFileSync(join(PAGE_SRC, 'lib', f), 'utf8') }));
// name -> where it is defined, for every `export const|function NAME` of page-src/lib
const libNames = () => [...new Set(libFiles().flatMap(s => [...s.text.matchAll(/^export (?:const|(?:async )?function) ([\w$]+)/gm)].map(m => m[1])))];
// What a function's source lacks or repeats among the lib helpers it uses
function selfContainedProblems(name, src, helpers) {
  const copied = copiedHelpers(src) ?? [];
  const bad = [];
  const missing = helpers.filter(n => uses(src, n) && !copied.includes(n));
  if (missing.length) bad.push(`${name} uses ${missing.join(', ')} but carries no copy`);
  const twice = copied.filter((n, i) => copied.indexOf(n) !== i);
  if (twice.length) bad.push(`${name} carries ${twice.join(', ')} more than once`);
  const foreign = copied.filter(n => !helpers.includes(n));
  if (foreign.length) bad.push(`${name}'s helper block declares ${foreign.join(', ')}, not a page-src/lib helper`);
  return bad;
}
// page_fns.py's strings, read by Python itself: its str constants, and the str values of its dicts and lists, as
// { name: value } (a dict's entries by their key)
function pyStrings(file) {
  const py = 'import json, runpy, sys\ng = runpy.run_path(sys.argv[1])\nout = {}\n'
    + 'for k, v in g.items():\n'
    + '    if k.startswith("__"): continue\n'
    + '    if isinstance(v, str): out[k] = v\n'
    + '    elif isinstance(v, dict): out.update({str(a): b for a, b in v.items() if isinstance(b, str)})\n'
    + '    elif isinstance(v, (list, tuple)): out.update({k + str(i): b for i, b in enumerate(v) if isinstance(b, str)})\n'
    + 'print(json.dumps(out))';
  const r = spawnSync(PYTHON, ['-I', '-c', py, file], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `${PYTHON} could not load ${file}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}
const fnSources = strings => Object.values(strings).filter(v => /^(async\s+)?function\s*[\w$]+\s*\(/.test(v));
const fnName = src => src.match(/function\s*([\w$]+)/)[1];
// Python's own grammar check at 3.9 (the host side imports nothing of it, but generated Python stays 3.9-syntax)
function py39Syntax(file) {
  const py = 'import ast, sys\nast.parse(open(sys.argv[1], encoding="utf-8").read(), feature_version=(3, 9))';
  const r = spawnSync(PYTHON, ['-I', '-c', py, file], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `${file} is not Python 3.9 syntax: ${r.stderr}`);
}

// --- The checked-in sources and outputs ---
// Every BASE page.js function keeps its name (BASE's worker and the rewrite's both import them by name)
const BASE_ENTRIES = ['saveScroll', 'restoreScroll', 'cropBox', 'focusForTyping', 'domAction', 'selectorCenter', 'describePoint', 'markByText',
  'unmarkText', 'activeEditable', 'markEditor', 'inEditor', 'clearEditorMark', 'resetInputCounter', 'inputCount', 'historyGo', 'pageState',
  'domSize', 'snapshotPage', 'pageText', 'waitProbe', 'linkTarget', 'pageEval', 'pageDownload', 'uploadTarget', 'describeUploadTarget', 'setInputFiles'];

await check('page-src/lib/text.js holds normText and textMatch (the one text matcher, §2.1)', () => {
  const text = readFileSync(join(PAGE_SRC, 'lib/text.js'), 'utf8');
  for (const n of ['normText', 'textMatch']) assert.match(text, new RegExp(`^export (?:const|function) ${n}\\b`, 'm'), `no ${n}`);
});
await check('each lib helper is defined exactly once across page-src (lib, entries and server)', () => {
  const all = [];
  const walk = sub => {
    for (const e of readdirSync(join(PAGE_SRC, sub), { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(sub, e.name));
      else if (e.name.endsWith('.js')) all.push({ file: join(sub, e.name), text: readFileSync(join(PAGE_SRC, sub, e.name), 'utf8') });
    }
  };
  walk('');
  const bad = [];
  for (const name of libNames()) {
    const def = new RegExp(`(?<![\\w$.])(?:const|let|var|function)\\s+${name.replace(/\$/g, '\\$')}(?![\\w$])`);
    const at = all.flatMap(s => s.text.split('\n').map((l, i) => (!l.trim().startsWith('//') && def.test(l) ? `page-src/${s.file}:${i + 1}` : null))
      .filter(Boolean));
    if (at.length !== 1) bad.push(`${name} is defined ${at.length} times: ${at.join(', ')}`);
  }
  assert.deepStrictEqual(bad, []);
});
await check(`CLI: node scripts/gen/page.mjs --check exits 0 (${PAGE_JS} and ${PAGE_FNS} are current)`, () => {
  const r = spawnSync(process.execPath, [GEN, '--check'], { cwd: ROOT, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `exit ${r.status}: ${r.stdout}${r.stderr}`);
});
await check(`${PAGE_JS} is generate(readSources(page-src)), byte for byte`, () => {
  const want = generate(readSources(PAGE_SRC)), have = readFileSync(join(ROOT, PAGE_JS), 'utf8');
  if (want === have) return;
  const a = want.split('\n'), b = have.split('\n');
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  assert.fail(`stale at line ${i + 1}: generated ${JSON.stringify(a[i])}, file has ${JSON.stringify(b[i])}`);
});
await check(`${PAGE_JS}: GENERATED header naming scripts/gen/page.mjs, no imports, every BASE entry, each a self-contained named function`, async () => {
  const text = readFileSync(join(ROOT, PAGE_JS), 'utf8');
  assert.match(text.split('\n')[0], /^\/\/ GENERATED by scripts\/gen\/page\.mjs\b/);
  assert(!/^import /m.test(text), 'an import line (functions serialized into tabs cannot import)');
  const page = await import(pathToFileURL(join(ROOT, PAGE_JS)).href);
  assert.deepStrictEqual(BASE_ENTRIES.filter(n => !(n in page)), [], 'BASE entries missing');
  const helpers = libNames();
  const bad = [];
  for (const [name, fn] of Object.entries(page)) {
    if (typeof fn !== 'function' || fn.name !== name) { bad.push(`export ${name} is not a function named ${name}`); continue; }
    try { new Function(`return (${String(fn)})`); } catch (e) { bad.push(`${name} doesn't parse on its own: ${e.message}`); }
    bad.push(...selfContainedProblems(name, String(fn), helpers));
  }
  assert.deepStrictEqual(bad, []);
});
await check(`${PAGE_FNS}: GENERATED header, Python 3.9 syntax, one self-contained function source per page-src/server entry`, () => {
  const file = join(ROOT, PAGE_FNS);
  assert.match(readFileSync(file, 'utf8').split('\n')[0], /^# GENERATED\b.*scripts\/gen\/page\.mjs/);
  py39Syntax(file);
  const serverDir = join(PAGE_SRC, 'server');
  const entries = readdirSync(serverDir).filter(f => f.endsWith('.js'))
    .flatMap(f => [...readFileSync(join(serverDir, f), 'utf8').matchAll(/^export (?:async )?function ([\w$]+)\(/gm)].map(m => m[1]));
  assert(entries.length > 0, 'page-src/server holds no entry (sheets.js, D7)');
  const sources = fnSources(pyStrings(file));
  const byName = new Map(sources.map(s => [fnName(s), s]));
  assert.deepStrictEqual(entries.filter(n => !byName.has(n)), [], 'server entries without a source in page_fns.py');
  const helpers = libNames();
  const bad = [];
  for (const [name, src] of byName) {
    try {
      assert.strictEqual(new Function(`return (${src})`)().name, name);
    } catch (e) { bad.push(`${name} doesn't parse on its own: ${e.message}`); }
    bad.push(...selfContainedProblems(name, src, helpers));
  }
  assert.deepStrictEqual(bad, []);
});

await check(`${PAGE_FNS}: js_call(name, *args) is (source)(JSON-encoded args): no JS built from strings (§3.4, D7)`, () => {
  const file = join(ROOT, PAGE_FNS);
  const sources = new Map(fnSources(pyStrings(file)).map(s => [fnName(s), s]));
  const [name, src] = [...sources][0] ?? [];
  assert(name, 'page_fns.py holds no function source');
  const args = [1, 'a"b\\c</script>\'', null, { k: ['é', '\u2028', '${x}'] }, true, -2.5];
  const py = 'import json, runpy, sys\ng = runpy.run_path(sys.argv[1])\nprint(json.dumps(g["js_call"](sys.argv[2], *json.loads(sys.argv[3]))))';
  const r = spawnSync(PYTHON, ['-I', '-c', py, file, name, JSON.stringify(args)], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `js_call failed: ${r.stderr}`);
  const code = JSON.parse(r.stdout);
  const head = `(${src})(`;
  assert(code.startsWith(head) && code.endsWith(')'), `js_call(${name}, ...) is not (its source)(args):\n${code.slice(0, 300)}`);
  assert.deepStrictEqual(JSON.parse(`[${code.slice(head.length, -1)}]`), args);
  new Function(code); // compiles as a script (never run: the function would touch a page)
});

// --- §1.3 on in-memory sources (BASE's fixture: the grammar is unchanged) ---
const file = (name, ...lines) => ({ file: name, text: `${lines.join('\n')}\n` });
const lineOf = (f, text) => f.text.split('\n').indexOf(text) + 1;
const DOM = file('lib/dom.js',
  '// Shared helpers (a file comment: no item directly below it, so dropped)',
  '',
  '// the dialog selector',
  "export const DIALOG_SEL = '[role=dialog],[aria-modal=true]';",
  '',
  '// every match, through open shadow roots',
  'export const deepAll = (sel, root = document) => {',
  '  let out = [...root.querySelectorAll(sel)];',
  '',
  "  for (const el of root.querySelectorAll('*')) if (el.shadowRoot) out = out.concat(deepAll(sel, el.shadowRoot));",
  '  return out;',
  '};',
  '',
  '// the first match inside a dialog, else the first',
  'export function pick(sel) {',
  '  // unlike the one-match query, prefers a dialog',
  '  const all = deepAll(sel);',
  '  return all.find(e => e.closest(DIALOG_SEL)) || all[0];',
  '}',
  '',
  '// one match (pick is only named in this comment)',
  'export function deepQuery(sel, root = document) {',
  '  return root.querySelector(sel);',
  '}',
);
const SNAP = file('lib/snapshot.js',
  '// cut to n characters',
  'export const cut = (s, n) => (s.length > n ? s.slice(0, n) : s);',
  '',
  'export function labelOf(sel) {',
  '  return cut(String(pick(sel)?.textContent), 10);',
  '}',
);
const CAPTURE = file('capture.js',
  '// Capture entries (a file comment, dropped)',
  '',
  '// what this file imports (above an import, dropped)',
  "import { deepQuery } from './lib/dom.js';",
  '',
  '// scroll position (no helpers)',
  'export function saveIt() {',
  '  return [scrollX, scrollY];',
  '}',
  '',
  '// a box',
  'export function boxOf(sel) {',
  '  const el = deepQuery(sel);',
  '  return el ? el.getBoundingClientRect().toJSON() : null;',
  '}',
  '',
  '// a trailing comment (dropped)',
);
const INPUT = file('input.js',
  "import { pick } from './lib/dom.js';",
  "import { labelOf } from './lib/snapshot.js';",
  '',
  '// click the best match',
  'export async function clickIt(sel) {',
  '  const el = pick(sel);',
  '',
  '  // a comment line in the body, kept',
  '  el?.click();',
  '  return el ? labelOf(sel) : null;',
  '}',
  '',
  'export function noted() {',
  '  // a comment naming no shared helper',
  '  return 1;',
  '}',
  '',
  'export function lookalikes(a) {',
  "  return [a.deepAll, a?.pick, deepAllX, $pick, pick_, 'x'];",
  '}',
  '',
  'export function pickIt(sel) {',
  '  return pick(sel);',
  '}',
);
const LIB = [DOM, SNAP];
const ENTRIES = [CAPTURE, INPUT];
const DIALOG_SEL_COPY = ['  // the dialog selector', "  const DIALOG_SEL = '[role=dialog],[aria-modal=true]';"];
const DEEP_ALL_COPY = [
  '  // every match, through open shadow roots',
  '  const deepAll = (sel, root = document) => {',
  '    let out = [...root.querySelectorAll(sel)];',
  '',
  "    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) out = out.concat(deepAll(sel, el.shadowRoot));",
  '    return out;',
  '  };',
];
const PICK_COPY = [
  '  // the first match inside a dialog, else the first',
  '  function pick(sel) {',
  '    // unlike the one-match query, prefers a dialog',
  '    const all = deepAll(sel);',
  '    return all.find(e => e.closest(DIALOG_SEL)) || all[0];',
  '  }',
];
const EXPECTED = [
  '// scroll position (no helpers)',
  'export function saveIt() {',
  '  return [scrollX, scrollY];',
  '}',
  '',
  '// a box',
  'export function boxOf(sel) {',
  BEGIN,
  '  // one match (pick is only named in this comment)',
  '  function deepQuery(sel, root = document) {',
  '    return root.querySelector(sel);',
  '  }',
  END,
  '  const el = deepQuery(sel);',
  '  return el ? el.getBoundingClientRect().toJSON() : null;',
  '}',
  '',
  '// click the best match',
  'export async function clickIt(sel) {',
  BEGIN,
  ...DIALOG_SEL_COPY,
  ...DEEP_ALL_COPY,
  ...PICK_COPY,
  '  // cut to n characters',
  '  const cut = (s, n) => (s.length > n ? s.slice(0, n) : s);',
  '  function labelOf(sel) {',
  '    return cut(String(pick(sel)?.textContent), 10);',
  '  }',
  END,
  '  const el = pick(sel);',
  '',
  '  // a comment line in the body, kept',
  '  el?.click();',
  '  return el ? labelOf(sel) : null;',
  '}',
  '',
  'export function noted() {',
  '  // a comment naming no shared helper',
  '  return 1;',
  '}',
  '',
  'export function lookalikes(a) {',
  "  return [a.deepAll, a?.pick, deepAllX, $pick, pick_, 'x'];",
  '}',
  '',
  'export function pickIt(sel) {',
  BEGIN,
  ...DIALOG_SEL_COPY,
  ...DEEP_ALL_COPY,
  ...PICK_COPY,
  END,
  '  return pick(sel);',
  '}',
].join('\n') + '\n';

let out = '', mod = {};
await check('§1.3: generate() takes the fixture and its output loads as a module', async () => {
  out = generate({ lib: LIB, entries: ENTRIES });
  mod = await moduleOf(out);
});
await check('§1.3 output: GENERATED comment header, then the entries one blank line apart with their helper blocks, one final \\n', () => {
  assert.match(out.split('\n')[0], /^\/\/ GENERATED by scripts\/gen\/page\.mjs\b/);
  assert(out.endsWith(EXPECTED), `the output after its header differs from BASE's grammar:\n${out}`);
  const header = out.slice(0, out.length - EXPECTED.length).split('\n').filter(l => l.trim());
  assert(header.every(l => l.startsWith('// ')), `header lines must be comments:\n${header.join('\n')}`);
  assert(header.some(l => l.includes('node scripts/gen/page.mjs')), 'the header must say how to regenerate');
  assert(!out.endsWith('\n\n'), 'must end with exactly one \\n');
});
await check('§1.3: imports, file comments and comments not directly above an item are dropped', () => {
  assert(!/^import /m.test(out), 'an import line was kept');
  assert(!out.includes('dropped'), 'an unattached comment was kept');
});
const helpersIn = name => {
  assert.strictEqual(typeof mod[name], 'function', `the generated fixture has no function ${name}`);
  return copiedHelpers(String(mod[name]));
};
await check('§1.3: entry uses deepQuery only → only deepQuery copied', () => assert.deepStrictEqual(helpersIn('boxOf'), ['deepQuery']));
await check('§1.3: entry uses pick → DIALOG_SEL, deepAll, pick copied, in lib order (transitive closure)', () => {
  assert.deepStrictEqual(helpersIn('pickIt'), ['DIALOG_SEL', 'deepAll', 'pick']);
});
await check('§1.3: the closure spans lib files, in lib order (files by name, then file order)', () => {
  assert.deepStrictEqual(helpersIn('clickIt'), ['DIALOG_SEL', 'deepAll', 'pick', 'cut', 'labelOf']);
});
await check('§1.3: comment lines in a body are kept and copy nothing; a helper named only in the comment above an item '
  + 'is not copied', () => {
  assert.strictEqual(helpersIn('noted'), null);
  assert(!helpersIn('boxOf').includes('pick'));
});
await check('§1.3: a use is the name as a whole identifier, not a property or a longer name', () => assert.strictEqual(helpersIn('lookalikes'), null));
await check('§1.3: entry uses no helper → emitted verbatim, no marker lines', () => {
  assert.strictEqual(String(mod.saveIt), 'function saveIt() {\n  return [scrollX, scrollY];\n}');
});

function genError(lib, entries) {
  try {
    generate({ lib, entries });
  } catch (e) {
    assert(e instanceof Error, `threw a non-Error: ${e}`);
    return e.message;
  }
  return null;
}
function errors(lib, entries, test) {
  const msg = genError(lib, entries);
  assert(msg !== null, 'generate() did not throw');
  if (typeof test === 'string') assert.strictEqual(msg, test);
  else if (test instanceof RegExp) assert.match(msg, test);
  else for (const re of test) assert.match(msg, re);
}
const fnA = file('a.js', 'export function a(sel) {', '  return pick(sel);', '}');
const at = (f, line) => new RegExp(`page-src/${f.replace(/[./]/g, '\\$&')}:${line}(?!\\d)`);
const PICK_LINE = lineOf(DOM, 'export function pick(sel) {');

await check('§1.3 error: a column-0 line that is not an import, comment or export', () => {
  errors(LIB, [file('a.js', 'export function a() {', '  return 1;', '}', 'const oops = 1;')],
    'page-src/a.js:4: top-level line is not an import, comment or export: const oops = 1;');
  errors([...LIB, file('lib/x.js', 'let y = 2;')], [fnA], 'page-src/lib/x.js:1: top-level line is not an import, comment or export: let y = 2;');
  errors(LIB, [file('a.js', 'export function a() {', 'return 1;', '}')], /^page-src\/a\.js:2: /);
});
await check('§1.3 error: importing a name no lib file exports', () => {
  errors(LIB, [file('a.js', "import { deepAll, nope } from './lib/dom.js';", '', 'export function a() {', "  return deepAll('a');", '}')],
    'page-src/a.js:1: unknown helper nope');
});
await check('§1.3 error: export const in an entry file', () => {
  errors(LIB, [file('a.js', 'export function a() {', '  return 1;', '}', '', 'export const B = 1;')], /^page-src\/a\.js:5: /);
});
await check('§1.3 error: two lib items with one name name both places', () => {
  errors([...LIB, file('lib/zz.js', 'export function pick(sel) {', '  return sel;', '}')], [fnA],
    [/^page-src\/lib\/(dom|zz)\.js:\d+: /, at('lib/dom.js', PICK_LINE), at('lib/zz.js', 1), /\bpick\b/]);
});
await check('§1.3 error: two entries with one name name both places', () => {
  errors(LIB, [file('a.js', 'export function twice() {', '  return 1;', '}'), file('b.js', '', 'export function twice() {', '  return 2;', '}')],
    [/^page-src\/[ab]\.js:\d+: /, at('a.js', 1), at('b.js', 2), /\btwice\b/]);
});
await check('§1.3 error: an entry named like a helper names both places', () => {
  errors(LIB, [file('a.js', 'export function pick(sel) {', '  return sel;', '}')],
    [/^page-src\/(a|lib\/dom)\.js:\d+: /, at('a.js', 1), at('lib/dom.js', PICK_LINE), /\bpick\b/]);
});
await check('§1.3 error: an entry declaration line not ending in {', () => {
  errors(LIB, [file('a.js', 'export function spread(a,', '  b) {', '  return a + b;', '}')], 'page-src/a.js:1: spread: the declaration line must end with {');
});
await check('§1.3 error: a helper uses one defined later in lib order', () => {
  errors([file('lib/a.js', 'export const first = sel => later(sel);'), file('lib/b.js', 'export const later = sel => sel;')],
    [file('e.js', 'export function e(sel) {', '  return first(sel);', '}')], /^page-src\/lib\/a\.js:\d+: first uses later, which is defined later$/);
});
await check('[R7-S-5] §1.3 error: a shared helper named only on a line starting with // (a comment, or a use inside a '
  + 'multi-line string the line grammar would miss) fails, naming the line', () => {
  errors(LIB, [file('a.js', 'export function a() {', '  const s = `', '  // ${pick("x")}', '  `;', '  return s;', '}')],
    /^page-src\/a\.js:3: a names pick only on a line starting with \/\/: /);
  errors(LIB, [file('a.js', 'export function a(sel) {', '  // like pick, but plain', '  return sel;', '}')],
    /^page-src\/a\.js:2: a names pick only on a line starting with \/\/: /);
  errors([...LIB, file('lib/zz.js', 'export const last = sel => {', '  // not deepAll', '  return sel;', '};')], [fnA],
    /^page-src\/lib\/zz\.js:2: last names deepAll only on a line starting with \/\/: /);
});
await check('§1.3 error: an entry declares a shared helper it also uses', () => {
  errors(LIB, [file('a.js', 'export function own(sel) {', '  const pick = s => s;', '  return pick(sel);', '}')],
    /^page-src\/a\.js:\d+: own declares pick, a shared helper it also uses$/);
});
await check('§1.3: same input → byte-identical output, and generate() leaves its input as it was', () => {
  const input = { lib: LIB, entries: ENTRIES };
  const before = globalThis.structuredClone(input);
  assert.strictEqual(generate(input), generate(input));
  assert.deepStrictEqual(input, before);
});

// --- The CLI, on a copy of the tree with a server/ entry of its own ---
const cli = (cwd, ...args) => {
  const r = spawnSync(process.execPath, ['scripts/gen/page.mjs', ...args], { cwd, encoding: 'utf8' });
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
};
// A server entry whose source needs escaping in a Python string, using a lib helper
const TRICKY = [
  'export function bmTricky(a) {',
  '  const quotes = [\'it\\\'s\', "say \\"hi\\"", `t${a}\\\\n`, \'"""\', "\'\'\'", \'é ✓ \\u2028\'];',
  '  return [deepQuery(a), quotes];',
  '}',
];
await check('CLI (in a copy): both outputs written; stale → --check exits 1 naming the file; a source error exits 2 and writes nothing', () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'bm-pagegen-'));
  try {
    cpSync(join(ROOT, 'scripts/gen'), join(dir, 'scripts/gen'), { recursive: true });
    cpSync(PAGE_SRC, join(dir, 'extension/page-src'), { recursive: true });
    mkdirSync(join(dir, 'extension/src/gen'), { recursive: true });
    mkdirSync(join(dir, 'mcp-server/browser_manage/gen'), { recursive: true });
    const server = join(dir, 'extension/page-src/server/zz_tricky.js');
    const dom = readFileSync(join(dir, 'extension/page-src/lib/dom.js'), 'utf8');
    assert.match(dom, /^export const deepQuery\b|^export function deepQuery\b/m, 'the fixture uses lib/dom.js deepQuery');
    // Imported the way the checked-in server entries import lib helpers (their path to lib/)
    const serverDir = join(dir, 'extension/page-src/server');
    const prefix = readdirSync(serverDir).map(f => readFileSync(join(serverDir, f), 'utf8'))
      .map(t => t.match(/^import \{[^}]*\} from '([^']*)lib\/[\w.-]+\.js';$/m)?.[1]).find(Boolean) ?? '../';
    writeFileSync(server, [`import { deepQuery } from '${prefix}lib/dom.js';`, '', '// a fixture entry', ...TRICKY, ''].join('\n'));

    let r = cli(dir);
    assert.strictEqual(r.status, 0, `write: exit ${r.status}: ${r.output}`);
    const pageJs = join(dir, PAGE_JS), pageFns = join(dir, PAGE_FNS);
    const writtenJs = readFileSync(pageJs, 'utf8'), writtenPy = readFileSync(pageFns, 'utf8');
    assert.strictEqual(cli(dir, '--check').status, 0, '--check right after a write');
    // The tricky source round-trips through Python byte for byte, with deepQuery carried
    const src = fnSources(pyStrings(pageFns)).find(s => fnName(s) === 'bmTricky');
    assert(src, `page_fns.py has no bmTricky:\n${writtenPy}`);
    for (const line of TRICKY.slice(1)) assert(src.includes(line), `bmTricky lost ${JSON.stringify(line)}:\n${src}`);
    assert((copiedHelpers(src) ?? []).includes('deepQuery'), `bmTricky carries no deepQuery:\n${src}`);
    py39Syntax(pageFns);

    for (const [path, text] of [[pageJs, writtenJs], [pageFns, writtenPy]]) {
      const rel = path.slice(dir.length + 1);
      writeFileSync(path, `${text}${rel.endsWith('.py') ? '#' : '//'} edited by hand\n`);
      r = cli(dir, '--check');
      assert.strictEqual(r.status, 1, `stale ${rel}: --check exit ${r.status}: ${r.output}`);
      assert(r.output.includes(rel), `--check must name ${rel}: ${r.output}`);
      assert.notStrictEqual(readFileSync(path, 'utf8'), text, '--check must not write');
      writeFileSync(path, text);
    }
    rmSync(pageFns);
    r = cli(dir, '--check');
    assert.strictEqual(r.status, 1, `missing page_fns.py: --check exit ${r.status}: ${r.output}`);
    assert(cli(dir).status === 0 && readFileSync(pageFns, 'utf8') === writtenPy, 'a write recreates page_fns.py');

    writeFileSync(server, `${readFileSync(server, 'utf8')}const oops = 1;\n`);
    const line = readFileSync(server, 'utf8').split('\n').length - 1;
    for (const args of [['--check'], []]) {
      r = cli(dir, ...args);
      assert.strictEqual(r.status, 2, `source error (${args.join(' ') || 'write'}): exit ${r.status}: ${r.output}`);
      assert(r.output.includes(`page-src/server/zz_tricky.js:${line}: top-level line is not an import, comment or export: const oops = 1;`), r.output);
      assert.deepStrictEqual([readFileSync(pageJs, 'utf8'), readFileSync(pageFns, 'utf8')], [writtenJs, writtenPy], 'a source error must not write');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- BASE's page_gen.test.mjs cases the checks above dropped ---
// §1.2: every BASE page.js function is an entry in the page-src file that groups it by caller
const ENTRY_FILES = {
  'capture.js': ['saveScroll', 'restoreScroll', 'cropBox'],
  'input.js': ['focusForTyping', 'domAction', 'selectorCenter', 'describePoint', 'markByText', 'unmarkText',
    'activeEditable', 'markEditor', 'inEditor', 'clearEditorMark', 'resetInputCounter', 'inputCount', 'historyGo'],
  'observe.js': ['pageState', 'domSize'],
  'read.js': ['snapshotPage', 'pageText', 'waitProbe', 'linkTarget'],
  'script.js': ['pageEval', 'pageDownload'],
  'upload.js': ['uploadTarget', 'describeUploadTarget', 'setInputFiles'],
};
await check('readSources(page-src): lib/, entry and server/ files, paths relative to page-src, sorted by name, text as on disk', () => {
  const src = readSources(PAGE_SRC);
  const files = k => src[k].map(s => s.file);
  for (const k of ['lib', 'entries', 'server']) {
    assert.deepStrictEqual(files(k), [...files(k)].sort(), `${k} must be sorted by name`);
    for (const s of src[k]) assert.strictEqual(s.text, readFileSync(join(PAGE_SRC, s.file), 'utf8'), `${s.file}: text differs from the file`);
  }
  assert(files('lib').every(f => f.startsWith('lib/')), `lib files outside lib/: ${files('lib')}`);
  assert(files('server').every(f => f.startsWith('server/')), `server files outside server/: ${files('server')}`);
  assert(!files('entries').some(f => f.includes('/')), `lib or server files among the entries: ${files('entries')}`);
  for (const f of ['lib/dom.js', 'lib/snapshot.js']) assert(files('lib').includes(f), `no page-src/${f} (lib: ${files('lib')})`);
  for (const f of Object.keys(ENTRY_FILES)) assert(files('entries').includes(f), `no page-src/${f} (entries: ${files('entries')})`);
});
await check('every BASE page.js function is an entry in the page-src file §1.2 groups it in', () => {
  const wrong = [];
  for (const [f, names] of Object.entries(ENTRY_FILES)) {
    const t = existsSync(join(PAGE_SRC, f)) ? readFileSync(join(PAGE_SRC, f), 'utf8') : '';
    for (const n of names) if (!new RegExp(`^export (?:async )?function ${n}\\(`, 'm').test(t)) wrong.push(`${n} not in page-src/${f}`);
  }
  assert.deepStrictEqual(wrong, []);
});
await check('§1.3: generate(readSources(page-src)) is the same text on every run', () => {
  assert.strictEqual(generate(readSources(PAGE_SRC)), generate(readSources(PAGE_SRC)));
});
await check('§1.3 error: two lib items with one name in one file name both places', () => {
  errors([file('lib/dom.js', 'export const A = 1;', 'export const A = 2;')], [file('a.js', 'export function a() {', '  return A;', '}')],
    [/^page-src\/lib\/dom\.js:\d+: /, at('lib/dom.js', 1), at('lib/dom.js', 2), /\bA\b/]);
});
await check('§1.3 error: an entry declaration line ending in a comment, not {', () => {
  errors(LIB, [file('a.js', '', 'export async function later() { // starts here', '  return 1;', '}')],
    'page-src/a.js:2: later: the declaration line must end with {');
});
await check('§1.3 error: a helper uses one defined later in the same lib file', () => {
  errors([file('lib/dom.js', 'export function pick(sel) {', '  return deepAll(sel)[0];', '}', '',
    'export const deepAll = sel => [...document.querySelectorAll(sel)];')], [fnA], /^page-src\/lib\/dom\.js:\d+: pick uses deepAll, which is defined later$/);
});
await check('§1.3 error: an entry declares a shared helper it also uses, as let, var or a function too', () => {
  for (const decl of ['let pick = s => s;', 'var pick = s => s;', 'function pick(s) { return s; }']) {
    errors(LIB, [file('a.js', 'export function own(sel) {', `  ${decl}`, '  return pick(sel);', '}')],
      /^page-src\/a\.js:\d+: own declares pick, a shared helper it also uses$/);
  }
});

finish();
