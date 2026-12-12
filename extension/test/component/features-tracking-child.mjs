// Helper (not a test) for features-tracking.test.mjs: starts the worker on the FakeChrome world in argv[2] (JSON) and
// prints, as one JSON line, what getTabTracking answers once the worker has started. Stored tracking is loaded once, at
// worker start, so each stored state needs a worker, i.e. a process, of its own.
import process from 'node:process';
import { startWorker } from './dispatch-kit.mjs';

const { call } = await startWorker(JSON.parse(process.argv[2] ?? '{}'));
const tracking = await call('getTabTracking');
process.stdout.write(`${JSON.stringify({ tracking })}\n`, () => process.exit(0));
