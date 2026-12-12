// Helper (not a test) for dispatch-registry.test.mjs, run as `node dispatch-registry-child.mjs <edit> <module>...`: with
// FakeChrome installed, imports each module (a path under extension/src) and prints one JSON line: per module {ok,
// exports} or {ok: false, message}. <edit> changes the contract every module sees, through a module hook on
// src/gen/contract.js (nothing in the module under test is patched): 'none', 'extra' (an action zzExtra the handlers
// lack) or 'missing' (no ping in the contract, while a handler for it exists).
import process from 'node:process';
import * as nodeModule from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createFakeChrome } from '../harness/fake-chrome.mjs';

const [edit, ...modules] = process.argv.slice(2);
const CONTRACT = '/extension/src/gen/contract.js';
const EDITS = {
  extra: o => `export const ACTIONS = Object.freeze({ ...${o}.ACTIONS, zzExtra: ${o}.ACTIONS.ping });
export const ACTION_NAMES = Object.freeze([...${o}.ACTION_NAMES, 'zzExtra']);`,
  missing: o => `const { ping: _ping, ...rest } = ${o}.ACTIONS;
export const ACTIONS = Object.freeze(rest);
export const ACTION_NAMES = Object.freeze(${o}.ACTION_NAMES.filter(n => n !== 'ping'));`,
};
if (EDITS[edit]) {
  nodeModule.registerHooks({
    load(url, context, nextLoad) {
      if (!url.endsWith(CONTRACT)) return nextLoad(url, context);
      const orig = JSON.stringify(`${url}?orig`);
      // A module's own exports shadow the star re-export: everything else of the contract stays as generated
      const source = `import * as o from ${orig};\nexport * from ${orig};\n${EDITS[edit]('o')}\n`;
      return { format: 'module', source, shortCircuit: true };
    },
  });
}
createFakeChrome({}).install();
const out = {};
for (const m of modules) {
  try {
    const mod = await import(pathToFileURL(resolve(m)).href);
    out[m] = { ok: true, exports: Object.keys(mod).sort(), actions: mod.ACTIONS ? Object.keys(mod.ACTIONS) : null };
  } catch (e) {
    out[m] = { ok: false, message: String(e?.message ?? e) };
  }
}
process.stdout.write(`${JSON.stringify(out)}\n`, () => process.exit(0));
