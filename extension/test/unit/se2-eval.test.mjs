// Run: node extension/test/unit/se2-eval.test.mjs
// [SE2] (architecture.md §3.4, §1.4): no code the extension hands the page is built from a template literal outside pageCall()
// (gen/page.js functions applied to JSON-encoded arguments). A contract check over source by nature, like PV1
// (test/unit/popup.test.mjs): the rewrite's code (extension/src/{core,platform,services,features}, dispatch.js,
// registry.js, worker.js, popup/; BASE's flat src/*.js go at the swap, src/gen is generated) is read with comments and
// string/template text blanked, and every code-carrying argument is followed:
//   sinks   CDP params' code fields: Runtime.evaluate `expression`, Runtime.callFunctionOn `functionDeclaration`,
//           Runtime.compileScript `expression`, Page.addScriptToEvaluateOnNewDocument `source` (whoever sends them:
//           cmd, sendDebuggerCommand, chrome.debugger.sendCommand); chrome.scripting.executeScript's `func`/`files`
//           (its `args` are JSON data); onLeftoverCleanup(expression) (evaluated in every tab at worker start)
//   follows a const/let/var to its initializer, a call to a function of the file or an imported one to its returned
//           expressions, a parameter of a named function to every call of that function (in its file and where it is
//           imported): evalValue(cmd, expression) and a local `evaluate = expression => cmd(...)` become sinks so
//   stops at pageCall(...) (its arguments are data), member reads (p.code: data the caller sent), anonymous callbacks'
//           parameters, globals
// A backtick reached on any of those paths is a violation. One documented exception: services/evaluate.js's
// asFunctionBody wraps run_script's caller code in an async function, as BASE did (docs/rewrite-notes.md, WS2 item
// 13); the scan must still reach it, or the exception is stale. The scanner first runs on small made-up trees, so a
// rule that stopped catching anything fails here too.
import assert from 'node:assert';
import console from 'node:console';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, finish } from './core-kit.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
// The rewrite's code: these folders and the entry files (BASE's flat src/*.js beside them are deleted at the swap)
const SCANNED_DIRS = ['extension/src/core', 'extension/src/platform', 'extension/src/services',
  'extension/src/features', 'extension/popup'];
const SCANNED_FILES = ['extension/src/dispatch.js', 'extension/src/registry.js', 'extension/src/worker.js'];
// CDP methods whose params carry code, and those params' code fields
const CDP_CODE = {
  'Runtime.evaluate': ['expression'], 'Runtime.callFunctionOn': ['functionDeclaration'],
  'Runtime.compileScript': ['expression'], 'Page.addScriptToEvaluateOnNewDocument': ['source'],
};
const CDP_METHOD = new RegExp(`(['"])(${Object.keys(CDP_CODE).map(k => k.replace('.', '\\.')).join('|')})\\1`, 'g');
// Calls whose argument at an index becomes code: 'code' (the value is code) or { fields } (an object, those fields are)
const CODE_CALLS = { executeScript: [0, { fields: ['func', 'files'] }], onLeftoverCleanup: [0, 'code'] };
// The documented exceptions: a function whose returned template literal may become code, and why
const EXCEPTIONS = [{
  file: 'extension/src/services/evaluate.js', fn: 'asFunctionBody',
  why: "run_script's caller code wrapped in an async function, as BASE (rewrite-notes WS2 item 13)",
}];
const KEYWORDS = new Set(['const', 'let', 'var', 'new', 'typeof', 'instanceof', 'await', 'async', 'return', 'function',
  'true', 'false', 'null', 'undefined', 'this', 'in', 'of', 'void', 'delete', 'if', 'else', 'yield', 'super']);
const OPEN = '([{', CLOSE = ')]}';
const IDENT = /[A-Za-z_$][\w$]*/g;

// --- source with comments and literal text blanked ---
const stringEnd = (src, i) => {
  let k = i + 1;
  while (k < src.length && src[k] !== src[i] && src[k] !== '\n') k += src[k] === '\\' ? 2 : 1;
  return k + 1;
};
const regexEnd = (src, i) => {
  let k = i + 1, cls = false;
  while (k < src.length && src[k] !== '\n' && (cls || src[k] !== '/')) {
    if (src[k] === '[') cls = true;
    else if (src[k] === ']') cls = false;
    k += src[k] === '\\' ? 2 : 1;
  }
  return k + 1;
};
// The end of a comment starting at i (i itself when none starts there)
function commentEnd(src, i) {
  if (src[i] !== '/' || (src[i + 1] !== '/' && src[i + 1] !== '*')) return i;
  const e = src[i + 1] === '/' ? src.indexOf('\n', i) : src.indexOf('*/', i + 2);
  if (e < 0) return src.length;
  return src[i + 1] === '/' ? e : e + 2;
}
// A `/` that starts a regex literal, from the code before it: an operator or bracket, or a keyword like return
const startsRegex = (prev, word) => /[(,=:[!&|?{};+\-*%<>~^]/.test(prev) || prev === ''
  || /^(?:return|typeof|case|in|of|void|delete|new|throw)$/.test(word);

// The same text, as long, with comments, string contents, template text and regex bodies blanked (newlines kept):
// what's left is code, quotes, backticks and the ${ } of templates
export function mask(src) {
  const out = src.split('');
  const blank = (a, b) => { for (let k = a; k < b && k < out.length; k++) if (out[k] !== '\n') out[k] = ' '; };
  const holes = [];
  let i = 0, depth = 0, prev = '', word = '', inTemplate = false;
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (inTemplate) {
      if (c === '`') { inTemplate = false; prev = '`'; i += 1; continue; }
      if (c === '$' && n === '{') { holes.push(depth); inTemplate = false; prev = '{'; i += 2; continue; }
      const step = c === '\\' ? 2 : 1;
      blank(i, i + step);
      i += step;
      continue;
    }
    const end = commentEnd(src, i);
    if (end > i) { blank(i, end); i = end; continue; }
    if (c === '\'' || c === '"' || (c === '/' && startsRegex(prev, word))) {
      const end = c === '/' ? regexEnd(src, i) : stringEnd(src, i);
      blank(i + 1, end - 1);
      [i, prev, word] = [end, c, ''];
      continue;
    }
    if (c === '`') { inTemplate = true; i += 1; continue; }
    if (c === '}' && holes.length && depth === holes[holes.length - 1]) {
      holes.pop();
      [inTemplate, i] = [true, i + 1];
      continue;
    }
    depth += c === '{' ? 1 : c === '}' ? -1 : 0;
    if (/\s/.test(c)) { word = ''; i += 1; continue; }
    word = /[\w$]/.test(c) ? (/[\w$]/.test(prev) && word ? word + c : c) : '';
    [prev, i] = [c, i + 1];
  }
  return out.join('');
}

// --- brackets, arguments, statements, on masked text ---
function matching(m, i) {
  let d = 0;
  for (let k = i; k < m.length; k++) {
    if (OPEN.includes(m[k])) d += 1;
    else if (CLOSE.includes(m[k]) && --d === 0) return k;
  }
  return m.length;
}
// The comma-separated spans inside the brackets opened at `open`
function splitArgs(m, open) {
  const close = matching(m, open), spans = [];
  let d = 0, s = open + 1;
  for (let k = open + 1; k < close; k++) {
    if (OPEN.includes(m[k])) d += 1;
    else if (CLOSE.includes(m[k])) d -= 1;
    else if (m[k] === ',' && d === 0) { spans.push([s, k]); s = k + 1; }
  }
  if (m.slice(s, close).trim()) spans.push([s, close]);
  return spans;
}
// The end of the argument that starts at s: the next comma or closer at its own depth
function argEnd(m, s) {
  let d = 0;
  for (let k = s; k < m.length; k++) {
    if (OPEN.includes(m[k])) d += 1;
    else if (CLOSE.includes(m[k]) && --d < 0) return k;
    else if (m[k] === ',' && d === 0) return k;
  }
  return m.length;
}
// The end of a declaration's initializer that starts at s: `;` at its depth, or a line starting the next statement
function stmtEnd(m, s) {
  let d = 0;
  for (let k = s; k < m.length; k++) {
    if (OPEN.includes(m[k])) d += 1;
    else if (CLOSE.includes(m[k]) && --d < 0) return k;
    else if (d === 0 && m[k] === ';') return k;
    else if (d === 0 && m[k] === '\n' && /^\s*(?:const|let|var|function|async|export|import|return|if|for)\b/
      .test(m.slice(k + 1, k + 40))) return k;
  }
  return m.length;
}
const skipSpace = (m, k) => { while (k < m.length && /\s/.test(m[k])) k += 1; return k; };
const lineOf = (text, at) => text.slice(0, at).split('\n').length;

// --- definitions: variables (their initializer) and named functions (parameters, body, returned expressions) ---
function paramNames(m, open) {
  return splitArgs(m, open).map(([a, b]) => /^\s*(?:\.\.\.)?([A-Za-z_$][\w$]*)/.exec(m.slice(a, b))?.[1] ?? null);
}
// A function starting at s (arrow, async arrow or function expression), or null: { params, body: [a, b], block }
function functionAt(m, s, end) {
  let k = skipSpace(m, s);
  if (m.startsWith('async', k)) k = skipSpace(m, k + 'async'.length);
  if (m.startsWith('function', k)) k = m.indexOf('(', k);
  let params, after;
  if (m[k] === '(') [params, after] = [paramNames(m, k), skipSpace(m, matching(m, k) + 1)];
  else {
    const one = /^[A-Za-z_$][\w$]*/.exec(m.slice(k));
    if (!one) return null;
    [params, after] = [[one[0]], skipSpace(m, k + one[0].length)];
  }
  if (m.startsWith('=>', after)) after = skipSpace(m, after + 2);
  else if (m[after] !== '{') return null;
  return m[after] === '{' ? { params, body: [after, matching(m, after)], block: true } : { params, body: [after, end] };
}
function definitions(m) {
  const defs = [];
  for (const x of m.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=(?![=>])/g)) {
    const init = [x.index + x[0].length, stmtEnd(m, x.index + x[0].length)];
    defs.push({ name: x[1], at: x.index, init, fn: functionAt(m, init[0], init[1]) });
  }
  // A plain assignment at a statement's start (`e = ...;`) also gives the name its value
  for (const x of m.matchAll(/(?<=^|[;{}]|\n)[ \t]*([A-Za-z_$][\w$]*)\s*=(?![=>])/g)) {
    const at = x.index + x[0].indexOf(x[1]), init = [x.index + x[0].length, stmtEnd(m, x.index + x[0].length)];
    if (!KEYWORDS.has(x[1])) defs.push({ name: x[1], at, init, fn: functionAt(m, init[0], init[1]) });
  }
  for (const x of m.matchAll(/\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
    const open = x.index + x[0].length - 1, b = m.indexOf('{', matching(m, open));
    defs.push({ name: x[1], at: x.index, init: [x.index, matching(m, b)], fn: { params: paramNames(m, open),
      body: [b, matching(m, b)], block: true } });
  }
  return defs;
}
// The expressions a function returns: an arrow's expression body, else each `return ...;` in its body
function returned(m, fn) {
  if (!fn.block) return [fn.body];
  const [a, b] = fn.body;
  return [...m.slice(a, b).matchAll(/\breturn\b/g)].map(x => [a + x.index + 'return'.length,
    Math.min(b, stmtEnd(m, a + x.index + 'return'.length))]);
}
// Local name → { file, name } for every named import of a file (paths repo-relative, posix)
function imports(file, src) {
  const out = {};
  for (const x of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    const from = posix.normalize(posix.join(posix.dirname(file), x[2]));
    for (const spec of x[1].split(',').map(s => s.trim()).filter(Boolean)) {
      const [name, local = name] = spec.split(/\s+as\s+/);
      out[local] = { file: from, name };
    }
  }
  return out;
}

// --- the scan ---
function load(files) {
  const st = { files: {}, sinks: [], violations: [], exceptionHits: new Set(), seen: new Set(), derived: new Set() };
  for (const [file, src] of Object.entries(files)) {
    const m = mask(src);
    st.files[file] = { src, m, defs: definitions(m), imports: imports(file, src) };
  }
  return st;
}
// The definition `name` refers to at offset `at` of a file (the closest one before it, else any), across one import
// (null for a parameter of the named function around `at`, unless the name is redefined inside it)
function resolveName(st, file, name, at) {
  const f = st.files[file], fn = enclosing(f, at);
  const local = f.defs.filter(d => d.name === name && d.at !== at);
  const inner = local.filter(d => d.at < at && (!fn || d.at >= fn.fn.body[0])).pop();
  if (!inner && fn?.fn.params.includes(name)) return null;
  const def = inner ?? local.filter(d => d.at < at).pop() ?? local[0];
  if (def) return { file, def };
  const imp = f.imports[name];
  const there = imp && st.files[imp.file]?.defs.find(d => d.name === imp.name);
  return there ? { file: imp.file, def: there } : null;
}
// The innermost named function whose body holds offset `at`
const enclosing = (f, at) => f.defs.filter(d => d.fn && d.fn.body[0] <= at && at <= d.fn.body[1])
  .sort((x, y) => (x.fn.body[1] - x.fn.body[0]) - (y.fn.body[1] - y.fn.body[0]))[0];
const kindKey = kind => (kind === 'code' ? 'code' : kind.fields.join(','));

function violation(st, file, at, why) {
  st.violations.push(`${file}:${lineOf(st.files[file].src, at)}: ${why}`);
}
// The spans of [a, b) outside pageCall(...) calls
function outsidePageCall(m, a, b) {
  const out = [];
  let s = a;
  for (const x of m.slice(a, b).matchAll(/(?<![\w$.])pageCall\s*\(/g)) {
    const open = a + x.index + x[0].length - 1;
    if (open < s) continue;
    out.push([s, a + x.index]);
    s = matching(m, open) + 1;
  }
  out.push([s, b]);
  return out;
}

// An expression whose value becomes code
function checkCode(st, file, a, b, from) {
  const key = `${file}:${a}:${b}:code`;
  if (st.seen.has(key)) return;
  st.seen.add(key);
  const { m } = st.files[file];
  for (const [s, e] of outsidePageCall(m, a, b)) {
    const tick = m.indexOf('`', s);
    if (tick >= 0 && tick < e) violation(st, file, tick, `a template literal becomes code (${from})`);
    for (const x of m.slice(s, e).matchAll(IDENT)) followName(st, file, s + x.index, x[0], from);
  }
}
function followName(st, file, at, name, from) {
  const { m } = st.files[file];
  const before = m.slice(0, at).trimEnd(), after = skipSpace(m, at + name.length);
  if (KEYWORDS.has(name) || /\.$/.test(before) || /^\d/.test(name)) return;
  if (m[after] === ':' && /[{,]$/.test(before)) return;
  const found = resolveName(st, file, name, at);
  if (m[after] === '(') return found?.def.fn && followCall(st, found, from);
  if (m[after] === '.' || m[after] === '[' || m.startsWith('?.', after)) return;
  if (found && !found.def.fn) return checkCode(st, found.file, ...found.def.init, from);
  if (!found) deriveFromParam(st, file, at, name, 'code');
}
function followCall(st, { file, def }, from) {
  const ex = EXCEPTIONS.find(x => x.file === file && x.fn === def.name);
  if (ex) { st.exceptionHits.add(`${file} ${def.name}`); return; }
  for (const [a, b] of returned(st.files[file].m, def.fn)) checkCode(st, file, a, b, `${from} → ${def.name}()`);
}
// An object whose `fields` become code ({ expression: ..., ...spread }, or a name for one)
function checkParams(st, file, a, b, kind, from) {
  const { m, src } = st.files[file];
  const s = skipSpace(m, a);
  if (m[s] === '{') {
    for (const [ps, pe] of splitArgs(m, s)) {
      const spread = /^\s*\.\.\./.exec(m.slice(ps, pe));
      const kv = /^\s*(?:([A-Za-z_$][\w$]*)|(['"])([^'"]*)\2)\s*:/.exec(src.slice(ps, pe));
      const key = kv ? (kv[1] ?? kv[3]) : m.slice(ps, pe).trim();
      if (spread) checkParams(st, file, ps + spread[0].length, pe, kind, from);
      else if (kind.fields.includes(key)) checkCode(st, file, kv ? ps + kv[0].length : ps, pe, `${from} .${key}`);
    }
    return;
  }
  const name = /^[A-Za-z_$][\w$]*/.exec(m.slice(s, b))?.[0];
  const found = name && resolveName(st, file, name, s);
  if (found && !found.def.fn) checkParams(st, found.file, ...found.def.init, kind, from);
  else if (name && !found) deriveFromParam(st, file, s, name, kind);
}
const checkKind = (st, file, [a, b], kind, from) =>
  (kind === 'code' ? checkCode(st, file, a, b, from) : checkParams(st, file, a, b, kind, from));

// A parameter reaching a sink makes its function a sink at that index: every call of it is checked
function deriveFromParam(st, file, at, name, kind) {
  const fn = enclosing(st.files[file], at);
  const index = fn?.fn.params.indexOf(name) ?? -1;
  if (index < 0) return;
  const key = `${file}#${fn.name}#${index}#${kindKey(kind)}`;
  if (st.derived.has(key)) return;
  st.derived.add(key);
  for (const [where, local] of callersOf(st, file, fn.name)) {
    for (const call of callsOf(st.files[where].m, local)) {
      const arg = call[index];
      if (!arg) continue;
      const site = `${where}:${lineOf(st.files[where].src, arg[0])}`;
      st.sinks.push(`${site} ${fn.name}(${name})`);
      checkKind(st, where, arg, kind, `${fn.name}(${name}) at ${site}`);
    }
  }
}
// The files that call a function, and the name it has there
function callersOf(st, file, name) {
  const out = [[file, name]];
  for (const [other, f] of Object.entries(st.files)) {
    for (const [local, imp] of Object.entries(f.imports)) {
      if (imp.file === file && imp.name === name) out.push([other, local]);
    }
  }
  return out;
}
// The argument spans of every call of `name` in masked text (not its definition; a method of something else only
// when `member`: chrome.scripting.executeScript)
function callsOf(m, name, member = false) {
  const out = [];
  const before = member ? '(?<![\\w$])' : '(?<![\\w$.])';
  for (const x of m.matchAll(new RegExp(`${before}${name.replace(/\$/g, '\\$')}\\s*\\(`, 'g'))) {
    if (/\bfunction\s*$/.test(m.slice(0, x.index))) continue;
    out.push(splitArgs(m, x.index + x[0].length - 1));
  }
  return out;
}

// Every sink of a file: CDP methods named by a string literal in code, and the code-taking calls
function scanFile(st, file) {
  const { src, m } = st.files[file];
  for (const x of src.matchAll(CDP_METHOD)) {
    if (m[x.index] !== x[1]) continue;
    const comma = skipSpace(m, x.index + x[0].length);
    if (m[comma] !== ',') continue;
    st.sinks.push(`${file}:${lineOf(src, x.index)} ${x[2]}`);
    const at = `${x[2]} at ${file}:${lineOf(src, x.index)}`;
    checkParams(st, file, comma + 1, argEnd(m, comma + 1), { fields: CDP_CODE[x[2]] }, at);
  }
  for (const [name, [index, kind]] of Object.entries(CODE_CALLS)) {
    for (const call of callsOf(m, name, true)) {
      if (!call[index]) continue;
      st.sinks.push(`${file}:${lineOf(src, call[index][0])} ${name}`);
      checkKind(st, file, call[index], kind, `${name} at ${file}:${lineOf(src, call[index][0])}`);
    }
  }
}
export function scan(files) {
  const st = load(files);
  for (const file of Object.keys(files)) scanFile(st, file);
  return st;
}

// --- the scanner on made-up trees ---
const CDP_SRC = 'export const evalValue = (cmd, expression, extra = {}) =>\n'
  + '  cmd(\'Runtime.evaluate\', { expression, returnByValue: true, ...extra }).then(r => r.result.value);\n'
  + 'export const pageCall = (fn, ...args) => `(${fn})(${args.map(a => JSON.stringify(a)).join(", ")})`;\n'
  + 'export const onLeftoverCleanup = expression => { list.push(expression); };\n';
const feature = body => ({
  'extension/src/platform/cdp.js': CDP_SRC,
  'extension/src/features/x.js': 'import { evalValue, pageCall, onLeftoverCleanup } from \'../platform/cdp.js\';\n'
    + `export async function run(cmd, sel) {\n${body}\n}\n`,
});
const flagged = files => scan(files).violations;

await check('[SE2] the scanner flags a template literal handed to Runtime.evaluate directly, through a const, a helper '
  + 'or a wrapper, and a template-built callFunctionOn, executeScript func or leftover cleanup', () => {
  const cases = {
    direct: 'await cmd(\'Runtime.evaluate\', { expression: `document.querySelector(${JSON.stringify(sel)})` });',
    'through evalValue': 'await evalValue(cmd, `document.title + ${sel}`);',
    'a const first': 'const expr = `document.querySelector("${sel}")`;\n  await evalValue(cmd, expr);',
    'a let, assigned later': 'let e;\n  e = `x${sel}`;\n  const f = e;\n  await evalValue(cmd, f);',
    'a helper': 'const build = s => `find(${s})`;\n  await evalValue(cmd, build(sel));',
    'a local wrapper': 'const ev = expression => cmd(\'Runtime.evaluate\', { expression, awaitPromise: true });\n'
      + '  await ev(`go(${sel})`);',
    'a params object': 'const params = { expression: `a(${sel})`, returnByValue: true };\n'
      + '  await sendDebuggerCommand(1, \'Runtime.evaluate\', params);',
    callFunctionOn: 'await cmd(\'Runtime.callFunctionOn\', { objectId: 1,\n'
      + '    functionDeclaration: `function () { ${sel} }` });',
    'executeScript func': 'await chrome.scripting.executeScript({ target: { tabId: 1 },\n'
      + '    func: new Function(`${sel}`) });',
    'a leftover cleanup': 'onLeftoverCleanup(`undo(${sel})`);',
  };
  for (const [what, body] of Object.entries(cases)) {
    assert.ok(flagged(feature(body)).length >= 1, `${what}: not flagged:\n${body}`);
  }
});

await check('[SE2] the scanner allows pageCall (template literals among its arguments too), constants, data fields, '
  + 'comments and strings', () => {
  const body = [
    'await evalValue(cmd, pageCall(find, `#${sel}`, sel));',
    'const MEASURE = \'({ w: innerWidth })\';\n  await evalValue(cmd, MEASURE);',
    'await cmd(\'Runtime.evaluate\', { expression: pageCall(find), objectGroup: `group-${sel}` });',
    'await chrome.scripting.executeScript({ target: { tabId: 1 }, func: find, args: [`#${sel}`] });',
    '// await cmd(\'Runtime.evaluate\', { expression: `${sel}` });',
    'const doc = "cmd(\'Runtime.evaluate\', { expression: `${sel}` })";',
    'throw new Error(`no ${sel}`);',
  ].join('\n  ');
  assert.deepStrictEqual(flagged(feature(body)), []);
  const st = scan(feature(body));
  assert.ok(st.sinks.length >= 4, `the made-up sinks weren't all found: ${st.sinks}`);
});

await check('[SE2] the scanner allows the documented exception by name only: another template-returning helper beside '
  + 'it is flagged', () => {
  const evaluate = body => ({
    ...feature(''),
    'extension/src/services/evaluate.js': 'const asFunctionBody = code => `(async () => {\\n${code}\\n})()`;\n'
      + 'export async function runIt(cmd, code) {\n  const evaluate = expression => cmd(\'Runtime.evaluate\', '
      + `{ expression, replMode: true });\n  let r = await evaluate(code);\n  ${body}\n}\n`,
  });
  const ok = scan(evaluate('r = await evaluate(asFunctionBody(code));'));
  assert.deepStrictEqual(ok.violations, []);
  assert.deepStrictEqual([...ok.exceptionHits], ['extension/src/services/evaluate.js asFunctionBody']);
  const other = evaluate('const wrap = c => `(${c})()`;\n  r = await evaluate(wrap(code));');
  assert.strictEqual(flagged(other).length, 1, 'a second helper is no exception');
});

// --- the tree ---
function* jsFiles(dir) {
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) yield* jsFiles(p);
    else if (/\.m?js$/.test(e)) yield p;
  }
}
function treeFiles() {
  const paths = [...SCANNED_DIRS.flatMap(d => [...jsFiles(join(ROOT, d))]), ...SCANNED_FILES.map(f => join(ROOT, f))];
  return Object.fromEntries(paths.filter(existsSync).map(p => [relative(ROOT, p).split('\\').join('/'),
    readFileSync(p, 'utf8')]));
}

await check('[SE2] no Runtime.evaluate/callFunctionOn/executeScript code in the rewrite is built from a template '
  + 'literal outside pageCall (the one documented exception reached and allowed)', () => {
  const files = treeFiles();
  assert.ok(Object.keys(files).length > 40, `only ${Object.keys(files).length} source files scanned`);
  const st = scan(files);
  assert.deepStrictEqual(st.violations, [], 'code built from a template literal outside pageCall');
  // The scan reaches the code channels it should (not vacuous), and every exception is still in use
  assert.ok(st.sinks.length >= 20, `only ${st.sinks.length} code sinks found:\n${st.sinks.join('\n')}`);
  for (const ex of EXCEPTIONS) {
    assert.ok(st.exceptionHits.has(`${ex.file} ${ex.fn}`), `stale exception ${ex.file} ${ex.fn} (${ex.why})`);
  }
  console.log(`  ${Object.keys(files).length} files, ${st.sinks.length} code sinks, ${st.derived.size} wrapper `
    + `parameters followed, exceptions: ${[...st.exceptionHits].join(', ')}`);
});

finish('se2-eval');
