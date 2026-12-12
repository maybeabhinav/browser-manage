// Helper (not a test) for dispatch-worker.test.mjs: starts the worker under the user agent in argv[2] (and the FakeChrome
// world in argv[3], JSON) and prints what it posted to the native host as one JSON line. The browser name (PF1) is
// read when the port connects, at worker start, so each user agent needs a worker, i.e. a process, of its own.
import process from 'node:process';

Object.defineProperty(globalThis, 'navigator', { value: { userAgent: process.argv[2] }, configurable: true });
const { startWorker } = await import('./dispatch-kit.mjs');
const { fake } = await startWorker(JSON.parse(process.argv[3] ?? '{}'));
process.stdout.write(`${JSON.stringify({ messages: fake.port.messages, storage: fake.state.storage.local })}\n`,
  () => process.exit(0));
