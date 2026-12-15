// Run: node extension/test/component/dispatch-focus.test.mjs
// Focus (architecture.md §3.6): the user's window and tab change focus only in platform/tabs.focusTab, and only on paths dispatch
// gates by the contract's focus traits: openTabs {whenKey: active} (dispatch), sub-action activate (the action pipeline,
// after validation, as BASE: AC4). A native call needs allowFocus === true; a popup call is a human. FO1 sweeps every
// contract action and sub-action from native without allowFocus; FO2: visible mode and hidden-tab input (focus
// emulation) never move the user's focus. T4's "focusTab only on dispatch-gated paths" is this sweep (§2.1 L1).
import assert from 'node:assert';
import { SUB_ACTIONS } from '../../src/gen/contract.js';
import {
  startWorker, check, finish, text, NATIVE, POPUP, focusChanges, samplePayloads, focusPayloads, focusError, someTabs,
} from './dispatch-kit.mjs';

// The user is on tab 6 in window 1 (focused); the agent works in background tabs 5 and 8; window 2 is behind
const world = {
  windows: [{ id: 1, focused: true }, { id: 2, focused: false }],
  tabs: [...someTabs(5, 5), { ...someTabs(6, 6)[0], active: true }, { ...someTabs(7, 7)[0], windowId: 2, active: true },
    ...someTabs(8, 8)],
  storage: { local: { scriptAllowlist: ['*'] } },
};
const { fake, call } = await startWorker(world);

// Who has focus: the active tab per window, and the focused window
const focusState = () => ({
  active: [...fake.state.tabs.values()].filter(t => t.active).map(t => [t.windowId, t.id]).sort(),
  focused: [...fake.state.windows.values()].filter(w => w.focused).map(w => w.id),
});
const USER = { active: [[1, 6], [2, 7]], focused: [1] };
const withoutAllow = ([action, p]) => { const { allowFocus, ...rest } = p; return [action, rest]; };

await check('[FO1] [T4] every contract action and sub-action from native without allowFocus moves no focus', async () => {
  const runs = [...samplePayloads(5), ...focusPayloads(5)].map(withoutAllow);
  const subs = new Set(runs.filter(([a]) => a === 'action').map(([, p]) => p.action));
  assert.deepStrictEqual([...subs].sort(), Object.keys(SUB_ACTIONS).sort(), 'every sub-action swept');
  const moved = [];
  let ran = 0;
  for (const [action, payload] of runs) {
    const i = fake.log.length;
    const r = await call(action, payload, NATIVE);
    if (r !== undefined && !(r && r.error)) ran += 1;
    for (const e of focusChanges(fake, i)) moved.push(`${action} ${text(payload)}: ${e.api} ${text(e.args)}`);
  }
  assert.deepStrictEqual(moved, []);
  assert.ok(ran >= runs.length / 2, `only ${ran} of ${runs.length} sweep calls ran: the sweep saw too little`);
  assert.deepStrictEqual(focusState(), USER);
});

await check('[FO1] each focus-taking call from native is refused with BASE\'s text and its label', async () => {
  const labels = { openTabs: 'open_tabs active=true', activate: 'activate' };
  for (const [action, payload] of focusPayloads(5).map(withoutAllow)) {
    const label = labels[action === 'action' ? payload.action : action];
    assert.ok(label, `no BASE label known for ${action} ${text(payload)}: add it here`);
    assert.strictEqual(text(await call(action, payload, NATIVE)), text({ error: focusError(label) }), label);
  }
});

await check('[FO1] the sweep can see focus: with allowFocus=true every focus-taking call moves it (and only then)', async () => {
  for (const [action, payload] of focusPayloads(8)) {
    const i = fake.log.length;
    const r = await call(action, { ...payload, allowFocus: true }, NATIVE);
    assert.ok(focusChanges(fake, i).length >= 1, `${action} ${text(payload)}: ${text(r)}`);
  }
  assert.deepStrictEqual(focusState().active.find(([w]) => w === 1), [1, 8], 'activate made tab 8 the active one');
});

await check('[FO1] the popup is a human: its focus-taking calls run without allowFocus', async () => {
  for (const [action, payload] of focusPayloads(6)) {
    const i = fake.log.length;
    const r = await call(action, payload, POPUP);
    assert.ok(focusChanges(fake, i).length >= 1, `${action} from the popup: ${text(r)}`);
  }
});

await check('[AC4] activate\'s focus gate comes after validation, as BASE: a bad call answers its validation error', async () => {
  const rows = [
    [{ tabId: 'x' }, 'tabId (number) required'],
    [{ tabId: 5, x: -1 }, 'x must be a number of CSS px in 0..100000'],
    [{ tabId: 5, deltaY: Infinity }, 'deltaY must be a number of px within ±100000'],
    [{ tabId: 5, wait: 99999 }, 'wait must be 0..30000 ms'],
    [{ tabId: 5, ref: 'x' }, 'bad ref: x'],
  ];
  for (const [p, error] of rows) {
    const i = fake.log.length;
    assert.strictEqual(text(await call('action', { action: 'activate', ...p }, NATIVE)), text({ error }), text(p));
    assert.deepStrictEqual(focusChanges(fake, i), []);
  }
  assert.strictEqual(text(await call('action', { tabId: 5, action: 'activate' }, NATIVE)), text({ error: focusError('activate') }));
});

await check('[FO2] visible mode, hidden-tab input (focus emulation), paint and offscreen capture leave the user\'s focus', async () => {
  // The user back on tab 6 (the checks above moved focus on purpose)
  for (const t of fake.state.tabs.values()) if (t.windowId === 1) t.active = t.id === 6;
  const runs = [
    ['action', { action: 'visible', ms: 1000 }], ['action', { action: 'click', x: 30, y: 40, real: true, wait: 0 }],
    ['action', { action: 'click', selector: '#b', wait: 0 }], ['action', { action: 'type', selector: '#a', text: 'hi', wait: 0 }],
    ['action', { action: 'key', key: 'Enter', wait: 0 }], ['action', { action: 'scroll', wait: 0 }],
    ['action', { action: 'paint', ms: 500 }], ['screenshot', {}], ['action', { action: 'visible', ms: 0 }],
  ];
  for (const [action, p] of runs) {
    const i = fake.log.length;
    const r = await call(action, { tabId: 5, ...p }, NATIVE);
    assert.ok(r && typeof r === 'object' && !r.error, `${action} ${text(p)} failed: ${text(r)}`);
    assert.deepStrictEqual(focusChanges(fake, i), [], `${action} ${text(p)}`);
    assert.deepStrictEqual(focusState(), USER, `${action} ${text(p)} moved the user's focus`);
  }
});

finish('dispatch-focus.test');
