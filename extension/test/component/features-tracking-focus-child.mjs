// Helper (not a test) for features-tracking-focus.test.mjs: starts the worker on the FakeChrome world in argv[2]'s JSON
// {world, early, late, persistMs} and prints, as one JSON line, what tracking holds. Storage reads are held while the
// worker starts, so `early` tab activations arrive before the stored state loaded (as the event that woke the worker
// does); `late` ones after it. Stored tracking is loaded once, at worker start, so each stored state needs a worker, i.e.
// a process, of its own. Prints {switchedAt (virtual ms of the early activations), loaded (getTabTracking after the
// load), lateAt, tracking (after the late activations), trackingBoot (storage's, persistMs after that)}.
import process from 'node:process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { start } from './platform-kit.mjs';
import { flush, sleep, json, NATIVE } from './dispatch-kit.mjs';

const { world, early = [], late = [], persistMs = 0 } = JSON.parse(process.argv[2] ?? '{}');
const { fake } = start(world);
fake.hold('storage.local.get');
async function importWorker() {
  const entryPath = process.env.BM_DISPATCH_ENTRY;
  if (entryPath) return import(pathToFileURL(resolve(entryPath)).href);
  await import('../../src/worker.js');
  return import('../../src/dispatch.js');
}
const { dispatch } = await importWorker();
const tracking = async () => (json(await dispatch('getTabTracking', {}, NATIVE))).data;
const activate = tabId => fake.events.tabsActivated.fire({ tabId, windowId: 1 });

const switchedAt = Date.now();
early.forEach(activate);
await sleep(50);
fake.release('storage.local.get');
await sleep(500);
await flush(20);
const loaded = await tracking();
const lateAt = Date.now();
late.forEach(activate);
await sleep(10);
const out = { switchedAt, loaded, lateAt, tracking: await tracking() };
await sleep(persistMs);
out.trackingBoot = fake.state.storage.local.trackingBoot;
process.stdout.write(`${JSON.stringify(out)}\n`, () => process.exit(0));
