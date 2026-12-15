// Run: node extension/test/unit/core-allowlist.test.mjs
// core/allowlist.js (architecture.md §2.1 L0): hostAllowed(host, list), the script allowlist rule run_script and download apply.
// A list entry allows its own host and its true subdomains, '*' allows every host, and a stored value that isn't a list
// (corrupt) allows nothing. Invariants AL1–AL3.
import assert from 'node:assert';
import { hostAllowed } from '../../src/core/allowlist.js';
import { check, finish } from './core-kit.mjs';

const LIST = ['github.com', 'localhost', 'docs.example.org'];

await check('[AL1] an entry allows its exact host and its subdomains', () => {
  for (const host of ['github.com', 'gist.github.com', 'a.b.github.com', 'localhost', 'docs.example.org', 'x.docs.example.org']) {
    assert.strictEqual(hostAllowed(host, LIST), true, host);
  }
});

await check('[AL1] a host that only ends with an entry\'s letters, or contains it, is refused', () => {
  for (const host of ['evil-github.com', 'notgithub.com', 'github.com.attacker.io', 'github.co', 'example.org', 'xdocs.example.org',
    'mylocalhost', 'localhost.evil.io', '']) {
    assert.strictEqual(hostAllowed(host, LIST), false, host);
  }
});

await check('[AL1] an empty list allows nothing', () => {
  assert.strictEqual(hostAllowed('github.com', []), false);
});

await check('[AL2] a stored value that is not a list allows nothing, not even what it names', () => {
  for (const corrupt of ['*', 'github.com', null, undefined, {}, { 0: '*', length: 1 }, 42, true, new Set(['*'])]) {
    for (const host of ['github.com', 'anything.example']) {
      assert.strictEqual(hostAllowed(host, corrupt), false, `${JSON.stringify(corrupt)} allowed ${host}`);
    }
  }
});

await check('[AL3] \'*\' allows every host, alone or beside other entries', () => {
  for (const host of ['anything.example', 'github.com', 'evil-github.com', 'localhost']) {
    assert.strictEqual(hostAllowed(host, ['*']), true, host);
    assert.strictEqual(hostAllowed(host, ['x.com', '*']), true, host);
  }
});

finish('core-allowlist');
