// ESLint for the extension's JS (scripts/test.sh lint runs it from the repo root with this config). Correctness rules
// everywhere; the style gates of docs/architecture.md §3.8 (120 columns, functions ≤ 40 lines, complexity ≤ 10, ≤ 6
// parameters, no magic numbers in src/) and §1.4's one owner per chrome.* namespace on the rewrite's code. BASE's
// modules (src/*.js beside the new folders, preview.js) keep the correctness rules only until the swap deletes them.
// Generated files are measured by nothing (§1.3). Paths are relative to the repo root (basePath).
import js from '@eslint/js';
import globals from 'globals';

// The rewrite's code, gated by §3.8
const SRC = ['extension/src/{core,platform,services,features}/**/*.js', 'extension/src/{registry,dispatch,worker}.js'];
const GATED = [...SRC, 'extension/popup/**/*.js', 'extension/page-src/**/*.js'];
// Generated (scripts/gen/*.mjs, and BASE's gen-*.mjs until the swap): checked by `scripts/gen/all --check`, not measured
const GENERATED = ['extension/src/gen/**', 'extension/src/page.js', 'extension/src/contract.js'];
// chrome.* namespace -> its one owner module (§1.4; extension/test/unit/layers.test.mjs checks the same from imports)
const OWNERS = [['debugger', 'platform/cdp.js'], ['scripting', 'platform/scripting.js'], ['tabs', 'platform/tabs.js'],
  ['windows', 'platform/tabs.js'], ['tabGroups', 'platform/tabs.js'], ['storage', 'platform/store.js']];
const OWNER_FILES = [...new Set(OWNERS.map(([, owner]) => owner))];
// One rule entry holds every restriction: ESLint keeps only the last config's options for a rule, so one config per
// namespace would leave only the last one enforced
const restrictChrome = owners => ['error', ...owners.map(([prop, owner]) =>
  ({ object: 'chrome', property: prop, message: `chrome.${prop} only in ${owner}` }))];

export default [
  { basePath: '../..' },
  { ignores: ['**/node_modules/**', 'mcp-server/**', 'native-host/**', ...GENERATED] },
  js.configs.recommended,
  {
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    rules: {
      // `x != null` (null or undefined) is the one loose comparison the code means
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      // `catch {}` / `catch (_) {}`: best-effort cleanup that may fail
      'no-empty': ['error', { allowEmptyCatch: true }],
      // Stub parameters keep their names for readability (`_tabId`); unused catch bindings are fine; `{ ok, ...rest }`
      // drops keys on purpose
      'no-unused-vars': ['error', { args: 'after-used', argsIgnorePattern: '^_', caughtErrors: 'none', ignoreRestSiblings: true }],
    },
  },
  // The service worker and its modules; page.js functions run inside tabs, so the page's globals too
  {
    files: ['extension/src/**/*.js'],
    languageOptions: { globals: { ...globals.serviceworker, ...globals.browser, ...globals.webextensions } },
  },
  // In-page sources (scripts/gen/page.mjs, and BASE's gen-page.mjs, generate from them): code that runs inside tabs
  {
    files: ['extension/page-src/**/*.js'],
    languageOptions: { globals: globals.browser },
  },
  // The popups: the rewrite's (popup/) and BASE's (preview.js)
  {
    files: ['extension/popup/**/*.js', 'extension/preview.js'],
    languageOptions: { globals: { ...globals.browser, ...globals.webextensions } },
  },
  // Node tests and their harnesses: node, plus the chrome.* stubs they install and the page code they evaluate
  {
    files: ['extension/*.mjs', 'extension/*.test.js', 'extension/test/**/*.mjs'],
    languageOptions: { globals: { ...globals.node, ...globals.webextensions, ...globals.browser } },
  },
  { files: ['extension/*.test.js'], languageOptions: { sourceType: 'commonjs' } },
  // This config, the generators, the lint checks, the live e2e's helpers
  { files: ['scripts/**/*.mjs'], languageOptions: { globals: globals.node } },
  // §3.8: line length, function length, complexity and parameter count on the rewrite's code (page-src included: its
  // long in-page functions became lib helpers)
  {
    files: GATED,
    rules: {
      'max-len': ['error', { code: 120 }],
      'max-lines-per-function': ['error', { max: 40 }],
      complexity: ['error', 10],
      'max-params': ['error', 6],
    },
  },
  // §3.8: a number in src/ is a named constant (or comes from the contract), except −1…2 and the unit factors
  {
    files: SRC,
    rules: { 'no-magic-numbers': ['error', { ignore: [-1, 0, 1, 2, 1000, 1024] }] },
  },
  // §1.4: each chrome.* namespace has one owner module; chrome.runtime.connectNative only in platform/native.js
  {
    files: SRC,
    ignores: OWNER_FILES.map(owner => `extension/src/${owner}`),
    rules: { 'no-restricted-properties': restrictChrome(OWNERS) },
  },
  // An owner module may use its own namespaces, no other's
  ...OWNER_FILES.map(file => ({
    files: [`extension/src/${file}`],
    rules: { 'no-restricted-properties': restrictChrome(OWNERS.filter(([, owner]) => owner !== file)) },
  })),
  {
    files: SRC,
    ignores: ['extension/src/platform/native.js'],
    rules: {
      'no-restricted-syntax': ['error', {
        selector: "MemberExpression[object.object.name='chrome'][object.property.name='runtime'][property.name='connectNative']",
        message: 'chrome.runtime.connectNative only in platform/native.js',
      }],
    },
  },
];
