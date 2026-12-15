// Helper (not a test) for dispatch-worker.test.mjs: starts the worker on FakeChrome whose chrome.alarms.get answers the
// alarm in argv[2] (JSON: an alarm a worker made before this one, or null) and prints the names of the alarms this
// worker created, as one JSON line. The alarms are made at worker start, so each case needs a worker, i.e. a process.
import process from 'node:process';
import { start, flush } from './platform-kit.mjs';

const existing = JSON.parse(process.argv[2] ?? 'null');
const { fake } = start({});
// FakeChrome's alarms have no get: Chrome's answers an alarm by name, undefined when there is none
fake.chrome.alarms.get = async name => (existing?.name === name ? existing : undefined);
await import('../../src/worker.js');
await flush(40);
const created = fake.log.filter(e => e.api === 'alarms.create').map(e => e.args[0]).sort();
process.stdout.write(`${JSON.stringify({ created })}\n`, () => process.exit(0));
