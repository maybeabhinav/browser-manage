// Helper (not a test) for features-tracking.test.mjs: the stored tracking state's load when storage misbehaves at worker
// start, in a worker of its own (the load runs once per worker). argv[2] is JSON {world, mode}:
// - 'activate': the worker starts on the world (its errors may fail the start's storage reads); then the tabs in
//   `activate` are activated, `updates` url changes come in for the first of them, storage recovers (world.errors
//   dropped) when `recover` is set, the tabs in `after` are activated, and the batched write's time (and a load retry's)
//   passes. Prints {stored: storage's tabTracking then, loads: how many times the entries were read}.
// - 'heldLoad': storage.local reads are held while the worker starts, the `calls` are made then, and the reads released;
//   the `after` calls are made once those answered. Prints {answers, later: what each call answered}.
import process from 'node:process';
import { start } from './platform-kit.mjs';
import { flush, sleep, json, NATIVE } from './dispatch-kit.mjs';

// Past a load retry's back-off and the tracking entries' batched write (listeners.js, state.js PERSIST_MS)
const AFTER_PERSIST_MS = 8000;
const { world, mode, activate, updates = 0, recover = false, calls = [], after = [] } = JSON.parse(process.argv[2] ?? '{}');
const fire = async ids => {
  for (const tabId of [ids ?? []].flat()) {
    fake.events.tabsActivated.fire({ tabId, windowId: 1 });
    await flush(20);
  }
};
const { fake } = start(world);
if (mode === 'heldLoad') fake.hold('storage.local.get');
await import('../../src/worker.js');
const { dispatch } = await import('../../src/dispatch.js');
await flush(40);
const out = {};
if (mode === 'activate') {
  await fire(activate);
  for (let i = 0; i < updates; i++) {
    fake.events.tabsUpdated.fire([activate].flat()[0], { url: `https://b.com/page${i}` });
    await flush(2);
  }
  if (recover) delete world.errors;
  await fire(after);
  await sleep(AFTER_PERSIST_MS);
  await flush(10);
  out.stored = fake.state.storage.local.tabTracking;
  out.loads = fake.log.filter(e => e.api === 'storage.local.get' && JSON.stringify(e.args).includes('tabTracking')).length;
} else {
  const pending = calls.map(([action, payload]) => dispatch(action, payload ?? {}, NATIVE));
  await flush(10);
  fake.release('storage.local.get');
  out.answers = (await Promise.all(pending)).map(json);
  out.later = [];
  for (const [action, payload] of after) out.later.push(json(await dispatch(action, payload ?? {}, NATIVE)));
}
process.stdout.write(`${JSON.stringify(out)}\n`, () => process.exit(0));
