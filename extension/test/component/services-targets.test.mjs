// Run: node extension/test/component/services-targets.test.mjs
// services/targets.js (architecture.md §2.1 L2) on FakeChrome: what an action targets. refSelector/targetSelector turn read_page refs
// ("ref_12", "12", 12) into selectors; notFound says what the agent hears when the target is not on the page;
// resolveTextTarget(tabId, q) marks the element a click text=... means (markByText, in the page) so the click goes
// through the selector path, and release() removes the mark. Invariants TG1–TG2.
import assert from 'node:assert';
import process from 'node:process';
import { start, someTabs, check, finish, flush, errorText, outcome, pageCallsSince } from './platform-kit.mjs';
import { fail } from '../../src/core/errors.js';

const world = { tabs: someTabs(1, 6), page: {} };
const { fake } = start(world);
const targets = await import('../../src/services/targets.js');
await flush(40);

const unhandled = [];
process.on('unhandledRejection', e => { unhandled.push(e); });

await check('[TG1] a text click gets a mark of its own; release() removes that same mark', async () => {
  const i = fake.log.length;
  const { q, release } = await targets.resolveTextTarget(1, { action: 'click', text: 'Save' });
  const [mark] = pageCallsSince(fake, i, 'markByText');
  assert.ok(mark, 'markByText never ran');
  assert.strictEqual(mark.args[0], 'Save');
  const attr = mark.args[1];
  assert.match(attr, /^data-bm-text-[0-9a-f]{8}$/);
  assert.strictEqual(q.selector, `[${attr}]`, 'the click does not target the marked element');
  assert.strictEqual(q.byText, true);
  assert.strictEqual(q.text, 'Save');
  assert.deepStrictEqual(pageCallsSince(fake, i, 'unmarkText'), [], 'unmarked before release');
  release();
  await flush();
  const unmarks = pageCallsSince(fake, i, 'unmarkText');
  assert.strictEqual(unmarks.length, 1);
  assert.deepStrictEqual(unmarks[0].args, [attr]);
});

await check('[TG1] withTextTarget releases the mark however the action ends', async () => {
  const ends = [['returns', async () => 'clicked'], ['throws', async () => { throw new Error('click failed'); }],
    ['fails', async () => fail('selector not found: [x]')]];
  for (const [how, act] of ends) {
    const i = fake.log.length;
    let seen;
    await outcome(targets.withTextTarget(6, { action: 'click', text: 'Save' }, async q => { seen = q; return act(); }));
    await flush();
    const [mark] = pageCallsSince(fake, i, 'markByText');
    assert.ok(mark, how);
    assert.strictEqual(seen?.selector, `[${mark.args[1]}]`, how);
    const unmarks = pageCallsSince(fake, i, 'unmarkText');
    assert.deepStrictEqual(unmarks.map(e => e.args), [[mark.args[1]]], `${how}: the mark stayed`);
  }
});

await check('[TG1] two text clicks get different marks', async () => {
  const i = fake.log.length;
  const a = await targets.resolveTextTarget(2, { action: 'click', text: 'Go' });
  const b = await targets.resolveTextTarget(2, { action: 'click', text: 'Go' });
  assert.notStrictEqual(a.q.selector, b.q.selector);
  a.release(); b.release();
  await flush();
  assert.strictEqual(pageCallsSince(fake, i, 'unmarkText').length, 2);
});

await check('[TG1] a release whose unmark fails (the page navigated away) neither throws nor rejects', async () => {
  world.page.unmarkText = { $throw: 'Frame with ID 0 was removed.' };
  try {
    const { release } = await targets.resolveTextTarget(3, { action: 'click', text: 'Next' });
    assert.doesNotThrow(release);
    await flush(10);
  } finally {
    delete world.page.unmarkText;
  }
  assert.deepStrictEqual(unhandled.map(e => e?.message), []);
});

await check('[TG1] anything but a text click is left as it is, with nothing to release', async () => {
  const i = fake.log.length;
  for (const q of [{ action: 'click', selector: '#a' }, { action: 'click', x: 5, y: 6 }, { action: 'type', text: 'hi', selector: '#a' }]) {
    const r = await targets.resolveTextTarget(4, q);
    assert.deepStrictEqual(r.q, q);
    r.release();
  }
  await flush();
  assert.deepStrictEqual(fake.log.slice(i).filter(e => e.fn), [], 'a page function ran');
});

await check('[TG1] a text no element has is refused with BASE\'s text and leaves no mark to release', async () => {
  world.page.markByText = null;
  const i = fake.log.length;
  let text;
  try {
    text = await errorText(targets.resolveTextTarget(5, { action: 'click', text: 'Nope' }));
  } finally {
    delete world.page.markByText;
  }
  assert.strictEqual(text, 'no element with text "Nope"');
  await flush();
  assert.deepStrictEqual(pageCallsSince(fake, i, 'unmarkText'), []);
});

await check('[TG2] a ref without digits is refused as `bad ref: <ref>`; any other target is not', () => {
  assert.strictEqual(targets.refSelector('abc'), null);
  assert.strictEqual(targets.badRef({ ref: 'abc' }), 'bad ref: abc');
  assert.strictEqual(targets.badRef({ ref: 'ref_' }), 'bad ref: ref_');
  assert.strictEqual(targets.badRef({ ref: '' }), 'bad ref: ');
  for (const p of [{ ref: 'ref_12' }, { ref: 0 }, { selector: '#a' }, { text: 'Save' }, {}]) {
    assert.strictEqual(targets.badRef(p), null, JSON.stringify(p));
  }
});

await check('[TG2] refs in every form name the same element; a selector is kept; a ref wins over a selector', () => {
  for (const ref of ['ref_12', '12', 12, 'ref12']) assert.strictEqual(targets.refSelector(ref), '[data-bm-ref="12"]', String(ref));
  assert.strictEqual(targets.targetSelector({ selector: '#go' }), '#go');
  assert.strictEqual(targets.targetSelector({ ref: 7, selector: '#go' }), '[data-bm-ref="7"]');
  assert.strictEqual(targets.targetSelector({ ref: 0 }), '[data-bm-ref="0"]');
});

await check('targets: notFound says what was not found, in BASE\'s words', () => {
  assert.strictEqual(targets.notFound({ ref: 5 }), 'ref 5 not found (page changed? read the page again)');
  assert.strictEqual(targets.notFound({ selector: '#x' }), 'selector not found: #x');
  assert.strictEqual(targets.notFound({ selector: '[data-bm-text-1]', byText: true, text: 'Save' }),
    'the element with text "Save" disappeared before the click (the page changed); try again');
});

finish('services-targets');
