// Run: node scripts/lint/tscheck.mjs   (scripts/test.sh lint, before tsc -p scripts/lint/tsconfig.json)
// D5: tsc checks the extension's JS through JSDoc types, file by file: tsconfig.json has checkJs off so the generated
// src/gen/*.js its files import are not checked, and every file under its "include" globs must opt in with a first line
// `// @ts-check`. This fails naming each file that doesn't, so a new module can't skip the type check by omission.
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const LINT = dirname(fileURLToPath(import.meta.url));
const ROOT = join(LINT, '..', '..');

/** tsconfig.json without its // comment lines (JSON with comments, as tsc reads it) */
const readConfig = () => JSON.parse(readFileSync(join(LINT, 'tsconfig.json'), 'utf8').replace(/^\s*\/\/.*$/gm, ''));

/** Every .js file under dir, recursively */
function walk(dir) {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.js') ? [p] : [];
  });
}

/** The files a tsconfig include pattern names: `dir/**\/*.js`, `dir/*.js` or one file (the forms tsconfig.json uses) */
function expand(pattern) {
  const abs = join(LINT, pattern);
  if (abs.endsWith('/**/*.js')) return walk(abs.slice(0, -'/**/*.js'.length));
  if (abs.endsWith('/*.js')) {
    const dir = abs.slice(0, -'/*.js'.length);
    return readdirSync(dir).filter(n => n.endsWith('.js')).map(n => join(dir, n));
  }
  return [abs];
}

export function unchecked(config = readConfig()) {
  const files = config.include.flatMap(expand);
  if (!files.length) throw new Error('tsconfig.json includes no files');
  return files.filter(f => !readFileSync(f, 'utf8').startsWith('// @ts-check\n')).map(f => relative(ROOT, f));
}

// Run as a script (not imported): compared as real paths, since a path through a symlink (macOS's /var -> /private/var
// temp dirs) names the same file
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const bad = unchecked();
  for (const f of bad) console.error(`${f}: first line is not // @ts-check (tsc skips it; D5)`);
  process.exit(bad.length ? 1 : 0);
}
