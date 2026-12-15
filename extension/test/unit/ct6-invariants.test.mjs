// Run: node extension/test/unit/ct6-invariants.test.mjs
// [CT6] (architecture.md §4.3, §4.5): every invariant ID in docs/architecture.md appears in some test title
// ("[ID] <behaviour>"); scripts/lint/invariants.mjs is the checker. It is driven as a black box (its exit status and
// the IDs it names), on a throwaway copy of the tree for every edit, so the checkout is never touched: it passes on the
// tree; an ID taken out of every test title fails, naming that ID, also when a longer ID with the same start stays (H1
// beside H10–H12) and when the ID is still written in a comment (a comment is no test title); and an invariant added
// to the doc that no test covers fails, naming it.
import assert from 'node:assert';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { check, finish } from './core-kit.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CHECKER = 'scripts/lint/invariants.mjs';
const DOC = 'docs/architecture.md';
// What a copy of the tree leaves out: VCS, environments, caches
const SKIP = new Set(['.git', 'node_modules', '.venv', '__pycache__', '.mypy_cache', '.ruff_cache']);
// Where test titles live: an ID is edited out of the source files here (the doc and scripts/lint are left alone)
const TEST_ROOTS = ['extension', 'mcp-server', 'native-host'];
const SOURCE = /\.(?:mjs|js|py)$/;
// The checker reads text files; this only stops a hung one
const TIMEOUT_MS = 60000;

// Run the checker of a tree in it: { status, out }
function runChecker(root) {
  const p = spawnSync(process.execPath, [join(root, CHECKER)], { cwd: root, encoding: 'utf8', timeout: TIMEOUT_MS });
  return { status: p.status, out: `${p.stdout ?? ''}${p.stderr ?? ''}${p.error ? String(p.error) : ''}` };
}

// A throwaway copy of the checkout; fn(root, base) runs on it (base: the checker's run on the unedited copy), then the
// copy is removed. Each edit is judged against base, so an ID some other workstream has yet to test doesn't hide it
function onCopy(fn) {
  const tmp = mkdtempSync(join(tmpdir(), 'bm-ct6-'));
  try {
    const root = join(tmp, 'repo');
    cpSync(ROOT, root, { recursive: true, filter: src => !SKIP.has(basename(src)) });
    const base = runChecker(root);
    assert.ok(base.status === 0 || base.status === 1, `the checker crashed on an unedited copy:\n${base.out}`);
    return fn(root, base);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function* sourceFiles(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name) || e.name === 'golden') continue;
    const path = join(dir, e.name);
    if (e.isDirectory()) yield* sourceFiles(path);
    else if (SOURCE.test(e.name)) yield path;
  }
}

// Lines naming an ID where no title is (appended to a test source of the copy, which is read, never run)
const outsideTitles = (file, id) => (file.endsWith('.py')
  ? `# ${id} is still covered, says this comment\nNOTE = "covered elsewhere: [${id}]"\n# check("[${id}] off")\n`
  : `// ${id} is still covered, says this comment\nexport const NOTE = 'covered elsewhere: [${id}]';\n`
    + `// await check('[${id}] commented out', () => {});\n/* await check('[${id}] in a block comment', () => {}); */\n`);

const idPattern = id => new RegExp(`\\b${id}\\b`, 'g');
// The ID written so no ID pattern reads it: a lower-case letter after its letters (AL1 -> ALx1)
const defaced = id => id.replace(/^([A-Z]+)/, '$1x');

// Take an ID out of every test source file under the copy (titles, and anything else naming it); the files touched.
// keepOutsideTitles: each touched file then names it again where no title is: a comment, and a string that only
// mentions it after other words
function dropId(root, id, { keepOutsideTitles = false } = {}) {
  const touched = [];
  for (const top of TEST_ROOTS) {
    for (const file of sourceFiles(join(root, top))) {
      const text = readFileSync(file, 'utf8');
      if (!idPattern(id).test(text)) continue;
      let out = text.replace(idPattern(id), defaced(id));
      if (keepOutsideTitles) out += outsideTitles(file, id);
      writeFileSync(file, out);
      touched.push(file);
    }
  }
  assert.ok(touched.length, `no test source names ${id}: pick an ID the tree covers`);
  return touched;
}

// The checker must fail on the edited copy and name the ID, which it didn't name on the unedited one
function assertCaught(root, base, id, what) {
  assert.ok(!idPattern(id).test(base.out), `${id} is missing before any edit:\n${base.out}`);
  const r = runChecker(root);
  assert.notStrictEqual(r.status, 0, `${what}: the checker passed\n${r.out}`);
  assert.notStrictEqual(r.status, null, `${what}: the checker did not finish\n${r.out}`);
  assert.ok(idPattern(id).test(r.out), `${what}: the checker failed without naming ${id}:\n${r.out}`);
}

const doc = readFileSync(join(ROOT, DOC), 'utf8');
// The IDs the edits below use are the doc's (each edit would prove nothing otherwise)
for (const id of ['AL1', 'AL2', 'AL3', 'H1', 'H10']) assert.ok(idPattern(id).test(doc), `${DOC} lacks ${id}`);

await check('[CT6] scripts/lint/invariants.mjs passes on the tree: each invariant of the doc has a test', () => {
  const r = runChecker(ROOT);
  assert.strictEqual(r.status, 0, r.out);
});

await check('[CT6] an invariant ID taken out of every test title fails the checker, naming it', () => {
  onCopy((root, base) => {
    dropId(root, 'AL1');
    assertCaught(root, base, 'AL1', 'AL1 out of every title');
  });
});

await check('[CT6] a longer ID with the same start covers nothing: the shorter one missing fails', () => {
  onCopy((root, base) => {
    dropId(root, 'H1');
    assertCaught(root, base, 'H1', 'H1 out of every title (H10 kept)');
  });
});

await check('[CT6] an ID named only in comments (a commented-out test too) and mid-string titles nothing: it fails', () => {
  onCopy((root, base) => {
    dropId(root, 'AL2', { keepOutsideTitles: true });
    assertCaught(root, base, 'AL2', 'AL2 only in comments and mid-string');
  });
});

await check('[CT6] an invariant added to docs/architecture.md that no test covers fails the checker, naming it', () => {
  onCopy((root, base) => {
    const path = join(root, DOC);
    const text = readFileSync(path, 'utf8');
    assert.ok(!idPattern('AL4').test(text), `${DOC} already has AL4: pick another new ID`);
    // Beside AL3 in its own row, written as the doc writes AL3 where it defines it (bold, when it marks definitions):
    // AL4 a rule written into the doc before any test has it
    const all = [...text.matchAll(/(\**)\bAL3\b(\**)/g)];
    const def = all.find(m => m[1] && m[2]) ?? all[0];
    const added = `${def[1]}AL4${def[2]} a rule no test covers yet; `;
    const edited = `${text.slice(0, def.index)}${added}${text.slice(def.index)}`;
    assert.notStrictEqual(edited, text);
    writeFileSync(path, edited);
    assertCaught(root, base, 'AL4', 'AL4 added to the doc');
  });
});

finish('ct6-invariants');
