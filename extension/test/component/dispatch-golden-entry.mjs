// Helper (not a test): the module dispatch-goldens.test.mjs hands the golden runner (test/harness/golden.mjs --run
// <case> --module <this> --export dispatch). It starts the rewrite's worker (src/worker.js, which wires everything at
// import) and exports its dispatch, wrapped to note what the worker logged while each call ran: console.error/warn
// lines go to stderr as `golden-log <json>` (the DI2 sweep reads them). BM_DISPATCH_ENTRY=<path> replays another
// module instead (BASE's src/main.js: the goldens' own check).
import console from 'node:console';
import process from 'node:process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ENTRY = process.env.BM_DISPATCH_ENTRY;
let run;
if (ENTRY) ({ dispatch: run } = await import(pathToFileURL(resolve(ENTRY)).href));
else {
  await import('../../src/worker.js');
  ({ dispatch: run } = await import('../../src/dispatch.js'));
}

// Logged text without stack traces: the first line of each argument
const line = args => args.map(a => (a instanceof Error ? `${a.name}: ${a.message}` : String(a?.message ?? a)).split('\n')[0]).join(' ');

export async function dispatch(action, payload, ctx) {
  const logged = [];
  const { error, warn } = console;
  console.error = (...args) => { logged.push(['error', line(args)]); };
  console.warn = (...args) => { logged.push(['warn', line(args)]); };
  try {
    return await run(action, payload, ctx);
  } finally {
    console.error = error;
    console.warn = warn;
    for (const l of logged) process.stderr.write(`golden-log ${JSON.stringify([action, ...l])}\n`);
  }
}
