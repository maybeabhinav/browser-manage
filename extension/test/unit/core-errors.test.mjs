// Run: node extension/test/unit/core-errors.test.mjs
// core/errors.js (architecture.md §2.1 L0, §3.1): fail() makes a frozen, branded Failure from a message and failure fields; toWire
// turns it into BASE's wire answer ({error, ...fields}, error first) and leaves data alone; classify(thrown, action) turns
// whatever a handler throws into a Failure and never throws itself. Invariants E1–E4.
import assert from 'node:assert';
import { RULES } from '../../src/gen/contract.js';
import {
  fail, isFailure, toWire, classify, TimeoutError, DebuggerUnavailableError, PageScriptError, setStrictFailures,
  isStrictFailures,
} from '../../src/core/errors.js';
import { check, finish, sameJson } from './core-kit.mjs';

// BASE's answer for a tab id Chrome no longer knows (main.js goneTab)
const goneText = id => `tab ${id} no longer exists (closed, or the browser restarted and renumbered its tabs). Find it: `
  + 'browser_get_tabs_ext url_contains=<part of its URL>, or name it so it survives restarts: browser_tab name=<name> url=<URL>';
// BASE's debugger refusals (cdp.js noDebuggerResult / debuggerRefusal)
const missingText = what => `${what} needs the debugger, which this browser doesn't have`;
const foreignText = what => `${what} needs the debugger, which is blocked by another extension's frame in this tab`;

// Everything a handler or a chrome.* callback has been seen to throw, and some it could
const ODD_THROWS = [
  ['undefined', undefined], ['null', null], ['an empty string', ''], ['a string', 'boom'], ['zero', 0], ['NaN', NaN],
  ['a boolean', false], ['a BigInt', 10n], ['a symbol', Symbol('s')], ['a plain object', {}], ['an array', ['x']],
  ['an object whose message is a number', { message: 5 }], ['an object whose message is null', { message: null }],
  ['an object without a prototype', Object.create(null)], ['a function', () => 1], ['an Error without a message', new Error()],
  ['a frozen object', Object.freeze({ message: 'frozen' })],
  ['an object whose message getter throws', { get message() { throw new Error('getter'); } }],
  ['a proxy that throws on every read', new Proxy({}, { get() { throw new Error('trap'); } })],
];

await check('[E1] classify never throws, for any thrown value, and its Failure goes on the wire as JSON with a string error', () => {
  for (const [what, thrown] of ODD_THROWS) {
    let f;
    assert.doesNotThrow(() => { f = classify(thrown, 'readPage'); }, `classify threw on ${what}`);
    assert.ok(isFailure(f), `classify(${what}) is not a Failure`);
    let wire;
    assert.doesNotThrow(() => { wire = toWire(f); }, `toWire threw on the Failure of ${what}`);
    assert.strictEqual(typeof wire?.error, 'string', `classify(${what}) has no string error`);
    assert.doesNotThrow(() => JSON.stringify(wire), `the wire answer for ${what} is not JSON`);
  }
});

await check('[E1] classify keeps BASE\'s text for an Error, a thrown string and a chrome-style object', () => {
  sameJson(toWire(classify(new Error('kaput'), 'readPage')), { error: 'kaput' });
  sameJson(toWire(classify('plain words', 'readPage')), { error: 'plain words' });
  sameJson(toWire(classify({ message: 'from chrome' }, 'readPage')), { error: 'from chrome' });
  sameJson(toWire(classify(new TimeoutError('executeScript timed out after 8000ms'), 'readPage')),
    { error: 'executeScript timed out after 8000ms' });
  sameJson(toWire(classify(new PageScriptError('page script failed: x is not defined'), 'runScript')),
    { error: 'page script failed: x is not defined' });
});

await check('[E2] "No tab with id: N" becomes BASE\'s gone text with gone: true, whatever form it was thrown in', () => {
  sameJson(toWire(classify(new Error('No tab with id: 12.'), 'readPage')), { error: goneText(12), gone: true });
  sameJson(toWire(classify('No tab with id: 7.', 'action')), { error: goneText(7), gone: true });
  sameJson(toWire(classify({ message: 'No tab with id: 3.' }, 'screenshot')), { error: goneText(3), gone: true });
  // Inside a longer message, as a wrapped chrome error reads
  sameJson(toWire(classify(new Error('Error: No tab with id: 44.'), 'waitFor')), { error: goneText(44), gone: true });
  // A message that only looks alike is left alone
  sameJson(toWire(classify(new Error('No tab with id: abc'), 'waitFor')), { error: 'No tab with id: abc' });
});

await check('[E2] ... and when a handler returns it as a Failure: the text replaced in place, gone appended', () => {
  sameJson(toWire(fail('No tab with id: 9.')), { error: goneText(9), gone: true });
  sameJson(toWire(fail('No tab with id: 9.', { url: 'https://a.example/', title: 'A' })),
    { error: goneText(9), url: 'https://a.example/', title: 'A', gone: true });
  sameJson(toWire(fail('selector not found: #x')), { error: 'selector not found: #x' });
});

await check('[E3] a missing debugger refuses with BASE\'s text and unsupported: true', () => {
  const e = new DebuggerUnavailableError('missing');
  assert.ok(e instanceof Error);
  assert.strictEqual(e.reason, 'missing');
  sameJson(toWire(classify(e, 'paint')), { error: missingText('paint'), unsupported: true });
  sameJson(toWire(classify(e, 'Viewport emulation')), { error: missingText('Viewport emulation'), unsupported: true });
});

await check('[E3] a foreign extension frame refuses with BASE\'s text and no unsupported flag', () => {
  const e = new DebuggerUnavailableError('foreign-frame');
  assert.strictEqual(e.reason, 'foreign-frame');
  const wire = toWire(classify(e, 'reload'));
  sameJson(wire, { error: foreignText('reload') });
  assert.ok(!('unsupported' in wire), 'unsupported is only for a browser without the debugger');
});

await check('[E4] fail() refuses an `error` field', () => {
  assert.throws(() => fail('message', { error: 'second message' }));
  assert.throws(() => fail('message', { gone: true, error: 'x' }));
});

await check('[E4] fail() refuses a field name outside rules.failureFields, and takes every one inside it', () => {
  assert.throws(() => fail('message', { notAFailureField: 1 }));
  assert.throws(() => fail('message', { Gone: true }), 'field names are case-sensitive');
  for (const name of RULES.failureFields) {
    const f = fail('message', { [name]: true });
    sameJson(toWire(f), { error: 'message', [name]: true }, name);
  }
});

await check('[E4] isStrictFailures reads the setting without changing it (tests run strict)', () => {
  assert.strictEqual(isStrictFailures(), true);
  const was = setStrictFailures(false);
  try {
    assert.deepStrictEqual([isStrictFailures(), isStrictFailures()], [false, false]);
  } finally {
    setStrictFailures(was);
  }
  assert.strictEqual(isStrictFailures(), true);
});

await check('[E4] in the extension (not strict) an unknown field is dropped with a warning naming it, never its value; '
  + 'the real error stays', () => {
  const warnings = [];
  const realWarn = globalThis.console.warn;
  globalThis.console.warn = (...args) => { warnings.push(args.map(a => String(a)).join(' ')); };
  const wasStrict = setStrictFailures(false);
  let unknown, shadow;
  try {
    unknown = fail('the real error', { gone: true, secretField: 'secret-value-123' });
    shadow = fail('another real error', { error: 'shadow-text-456', url: 'https://a.example/' });
  } finally {
    setStrictFailures(wasStrict);
    globalThis.console.warn = realWarn;
  }
  assert.strictEqual(wasStrict, true, 'tests run strict');
  assert.ok(isFailure(unknown) && isFailure(shadow));
  sameJson(toWire(unknown), { error: 'the real error', gone: true });
  sameJson(toWire(shadow), { error: 'another real error', url: 'https://a.example/' });
  assert.ok(warnings.some(w => w.includes('secretField')), `no warning names the field: ${JSON.stringify(warnings)}`);
  assert.ok(warnings.some(w => w.includes('error')), `no warning for the error field: ${JSON.stringify(warnings)}`);
  assert.ok(!warnings.some(w => w.includes('secret-value-123') || w.includes('shadow-text-456')), `a value was logged: ${warnings}`);
  // Strict again once restored
  assert.throws(() => fail('message', { secretField: 1 }));
});

await check('[E4] a Failure is frozen and branded: a look-alike {error} object is not one', () => {
  const f = fail('nope', { gone: true });
  assert.ok(isFailure(f));
  assert.ok(Object.isFrozen(f));
  assert.throws(() => { f.error = 'changed'; }, 'a module is strict: writing to a frozen object throws');
  for (const notOne of [{ error: 'nope' }, { error: 'nope', gone: true }, toWire(f), null, undefined, 'nope', new Error('nope')]) {
    assert.ok(!isFailure(notOne), `${JSON.stringify(notOne)} counted as a Failure`);
  }
});

await check('[E4] toWire puts error first, then the fields in their order; data passes unchanged', () => {
  sameJson(toWire(fail('gone', { gone: true, url: 'https://a.example/', title: 'A' })),
    { error: 'gone', gone: true, url: 'https://a.example/', title: 'A' });
  sameJson(toWire(fail('bare')), { error: 'bare' });
  const data = { ok: true, nested: { error: 'part of the data' }, list: [1, 2] };
  sameJson(toWire(data), data);
  for (const v of [[], [1, { a: 2 }], 'text', 0, false, null]) assert.deepStrictEqual(toWire(v), v);
  assert.strictEqual(toWire(undefined), undefined);
});

finish('core-errors');
