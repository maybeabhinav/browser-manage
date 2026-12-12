// Run: node scripts/lint/invariants.mjs   (scripts/test.sh lint)
// CT6 (docs/architecture.md §4.3): every invariant ID the architecture doc defines (written in bold where it is defined,
// **C3**) has at least one test titled with it: a string literal in a test file that starts with `[ID]`, alone or after
// other IDs (`'[PU2] [PV2] opening the popup…'`, `"""[H1] frames come out whole…"""`). Test files are the ones
// scripts/test.sh runs: extension/*.test.{mjs,js}, extension/test/**/*.{test,smoke}.mjs, mcp-server/tests/**/test_*.py.
// Exits 1 naming each ID without a test, 2 when the doc defines none (a broken doc, not a pass).
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const DOC = join(ROOT, 'docs', 'architecture.md');

const ID = '[A-Z]{1,3}[0-9]{1,2}';

/** The invariant IDs a doc defines (bold), in first-seen order, without repeats */
export function definedIds(doc) {
  return [...new Set([...doc.matchAll(new RegExp(`\\*\\*(${ID})\\*\\*`, 'g'))].map(m => m[1]))];
}

/** Source without block comments and whole-line `//` or `#` comments: a commented-out test titles nothing */
const uncommented = source => source.replace(/\/\*[\s\S]*?\*\//g, '').split('\n')
  .filter(line => !/^\s*(?:\/\/|#)/.test(line)).join('\n');

/** The IDs a test source titles tests with: `[ID]`s at the start of a string literal ('…', "…", `…`, """…""") */
export function titledIds(source) {
  const ids = new Set();
  for (const m of uncommented(source).matchAll(new RegExp(`(?:'|"|\`)((?:\\[${ID}\\]\\s*)+)`, 'g'))) {
    for (const id of m[1].matchAll(new RegExp(`\\[(${ID})\\]`, 'g'))) ids.add(id[1]);
  }
  return ids;
}

/** Every file under dir (recursively) whose name passes keep; a missing dir has none */
function walk(dir, keep) {
  let names;
  try { names = readdirSync(dir); } catch { return []; } // swallow: no such dir, no tests in it
  return names.flatMap(name => {
    const p = join(dir, name);
    if (name === 'node_modules' || name.startsWith('.')) return [];
    return statSync(p).isDirectory() ? walk(p, keep) : keep(name) ? [p] : [];
  });
}

/** The test files, as scripts/test.sh finds them */
export function testFiles(root = ROOT) {
  const ext = join(root, 'extension');
  const top = readdirSync(ext).filter(n => /\.test\.(mjs|js)$/.test(n)).map(n => join(ext, n));
  return [...top, ...walk(join(ext, 'test'), n => /\.(test|smoke)\.mjs$/.test(n)),
    ...walk(join(root, 'mcp-server', 'tests'), n => /^test_.*\.py$/.test(n))];
}

/** The defined IDs no test title names, and how many were checked */
export function untested(doc, sources) {
  const titled = new Set(sources.flatMap(s => [...titledIds(s)]));
  const ids = definedIds(doc);
  return { ids, missing: ids.filter(id => !titled.has(id)) };
}

// Run as a script (not imported): compared as real paths, since a path through a symlink (macOS's /var -> /private/var
// temp dirs) names the same file
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const files = testFiles();
  const { ids, missing } = untested(readFileSync(DOC, 'utf8'), files.map(f => readFileSync(f, 'utf8')));
  if (!ids.length) {
    console.error(`${relative(ROOT, DOC)} defines no invariant IDs (bold **ID**)`);
    process.exit(2);
  }
  if (missing.length) {
    console.error(`invariants without a test titled [ID] (${missing.length} of ${ids.length}): ${missing.join(' ')}`);
    process.exit(1);
  }
  console.log(`all ${ids.length} invariants of ${relative(ROOT, DOC)} have a test titled with their ID (${files.length} files)`);
}
