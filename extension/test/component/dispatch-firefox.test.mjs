// Run: node extension/test/component/dispatch-firefox.test.mjs
// The extension in a Firefox-family browser (architecture.md §2.1 C10): no chrome.debugger, but tabs.captureTab. What each contract
// action answers there: the debugger-free path, or a refusal with unsupported: true; never a crash.
import assert from 'node:assert';
import { ACTIONS } from '../../src/gen/contract.js';
import { TINY_JPEG } from '../harness/fake-chrome.mjs';
import { startWorker, check, finish, focusChanges, samplePayloads, someTabs, text } from './dispatch-kit.mjs';

const TAB = 2;
const shots = [];
let tooBig = false;
const { fake, call } = await startWorker({
  debugger: 'none', tabs: someTabs(1, 4),
  captureTab: (id, opts) => {
    shots.push(opts);
    if (tooBig && opts.scale !== 1) throw new Error('capture too large');
    return `data:image/jpeg;base64,${TINY_JPEG}`;
  },
});

await check('[C10] every contract action answers without a debugger; only what needs one is refused, with unsupported: true',
  async () => {
    const refused = new Set();
    for (const [action, payload] of samplePayloads(TAB)) {
      if (action === 'reloadExtension') continue;
      const r = await call(action, payload);
      if (r?.unsupported) refused.add(action === 'action' ? payload.action : action);
      assert.ok(!/undefined|not a function|Cannot read/.test(r?.error ?? ''), `${action} ${text(payload)}: ${text(r)}`);
    }
    assert.deepStrictEqual([...refused].sort(), ['debugCapture', 'dialog', 'getTabsWithMemory', 'paint', 'readConsole',
      'readNetwork', 'setViewport', 'visible']);
    assert.ok(Object.keys(ACTIONS).length > refused.size);
  });

await check('[C10] a screenshot takes a background tab through tabs.captureTab, without touching focus', async () => {
  fake.clearLog();
  const plain = await call('screenshot', { tabId: TAB });
  assert.ok(plain.data === TINY_JPEG && plain.mode === 'captureTab' && plain.fullPage === false, text(plain));
  const crop = await call('screenshot', { tabId: TAB, selector: '#a' });
  assert.strictEqual(crop.mode, 'captureTab (crop unsupported here, whole viewport)');
  assert.deepStrictEqual(focusChanges(fake), []);
  assert.ok(!fake.log.some(e => e.api === 'tabs.captureVisibleTab'), 'the visible window was captured');
  tooBig = true;
  shots.length = 0;
  const scaled = await call('screenshot', { tabId: TAB });
  assert.ok(scaled.data && shots.length === 2 && shots[1].scale === 1, text(shots));
});

await check('[C10] [U1] Firefox\'s add-on store is refused as a browser page there', async () => {
  fake.state.tabs.get(TAB).url = 'https://addons.mozilla.org/en-US/firefox/';
  const r = await call('getPageText', { tabId: TAB });
  assert.ok(r.browserPage === true, text(r));
});

finish('dispatch-firefox.test');
