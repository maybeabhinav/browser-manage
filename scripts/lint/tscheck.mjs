// Run: node scripts/lint/tscheck.mjs   (scripts/test.sh lint, before tsc -p scripts/lint/tsconfig.json and
// tsconfig.gen.json)
// D5: tsc checks the extension's JS (tsconfig.json) and the generators (tsconfig.gen.json) through JSDoc types, file by
// file: checkJs is off so the generated src/gen/*.js the extension imports are not checked, and every file under a
// config's "include" globs must opt in with a first line `// @ts-check`. This fails naming each file that doesn't, so a
// new module can't skip the type check by omission.
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const LINT = dirname(fileURLToPath(import.meta.url));
const ROOT = join(LINT, '..', '..');
// The configs tsc runs with (scripts/test.sh lint): the extension's, the generators'
export const CONFIGS = ['tsconfig.json', 'tsconfig.gen.json'];

/** A tsconfig without its // comment lines (JSON with comments, as tsc reads it) */
const readConfig = (name = 'tsconfig.json') =>
  JSON.parse(readFileSync(join(LINT, name), 'utf8').replace(/^\s*\/\/.*$/gm, ''));

/** Every file under dir whose name ends with ext, recursively */
function walk(dir, ext) {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p, ext) : p.endsWith(ext) ? [p] : [];
  });
}

/** The files a tsconfig include pattern names: `dir/**\/*.<ext>`, `dir/*.<ext>` or one file (the forms the configs use) */
function expand(pattern) {
  const abs = join(LINT, pattern);
  const glob = /^(.*?)\/(\*\*\/)?\*(\.m?js)$/.exec(abs);
  if (!glob) return [abs];
  const [, dir, deep, ext] = glob;
  return deep ? walk(dir, ext) : readdirSync(dir).filter(n => n.endsWith(ext)).map(n => join(dir, n));
}

export function unchecked(config = readConfig()) {
  const files = config.include.flatMap(expand);
  if (!files.length) throw new Error('a tsconfig includes no files');
  return files.filter(f => !readFileSync(f, 'utf8').startsWith('// @ts-check\n')).map(f => relative(ROOT, f));
}

// Run as a script (not imported): compared as real paths, since a path through a symlink (macOS's /var -> /private/var
// temp dirs) names the same file
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const bad = CONFIGS.flatMap(name => unchecked(readConfig(name)));
  for (const f of bad) console.error(`${f}: first line is not // @ts-check (tsc skips it; D5)`);
  process.exit(bad.length ? 1 : 0);
}
