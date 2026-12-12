// Test helper (not a test): the world platform-cdp-start.test.mjs needs installed before it imports platform/cdp.js (a
// static import, so this runs first): the virtual clock and a FakeChrome whose debugger is still attached to tabs 1 and 2
// from before a worker restart. `order` notes, in order, each leftover cleanup the page ran and each attach and detach.
import { DEFAULT_PAGE } from '../harness/fake-chrome.mjs';
import { start, someTabs } from './platform-kit.mjs';

export const order = [];
export const { fake, clock, world } = start({ tabs: someTabs(1, 4), attached: [1, 2] });
// The leftover cleanup the test registers runs this page function; its answer says which tab ran it
DEFAULT_PAGE.leftoverUndo = ({ tab }) => { order.push(`cleanup ${tab.id}`); return 'undone'; };
for (const name of ['attach', 'detach']) {
  const real = fake.chrome.debugger[name];
  fake.chrome.debugger[name] = (target, ...rest) => { order.push(`${name} ${target.tabId}`); return real(target, ...rest); };
}
