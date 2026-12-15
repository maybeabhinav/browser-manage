// Run: node extension/test/component/features-read.test.mjs
// features/read.js and features/upload.js (architecture.md §2.1 L3) through dispatch on FakeChrome. RD1: the upload answers with
// the description of the input the files went into, taken on that very input, with the page's count of matching inputs
// (shadow roots included, counted in the page: WS3's Chrome tests check the count itself; here, that the extension
// hands it on unchanged). RD2: get_page_text pages as BASE: max_chars, offset and timeout_ms clamped into the contract's
// ranges before the page is asked, BASE's texts for a timeout, a selector or ref not found, a bad ref, a page that
// can't be scripted, and the page's own answer (chars, offset, returned, more) passed through as it came. Reading
// goes through chrome.scripting in the isolated world, never the debugger.
import assert from 'node:assert';
import { LIMITS, PAGE_TEXT_MAX_CHARS, PAGE_TEXT_TIMEOUT_MS, READ_PAGE_MAX_CHARS } from '../../src/gen/contract.js';
import { startWorker, check, finish, text, someTabs } from './dispatch-kit.mjs';

const world = { tabs: someTabs(5, 5), page: {} };
const { fake, call } = await startWorker(world);

// The page calls of one function since log position i: [{ api, world, args }]
const pageCallsOf = (i, fn) => fake.log.slice(i).filter(e => e.fn === fn);
const NOT_SCRIPTABLE = 'page returned nothing (not scriptable: browser/extension page?)';
const TEXT_LIMIT = LIMITS.PAGE_TEXT_MAX_CHARS, TEXT_TIMEOUT = LIMITS.PAGE_TEXT_TIMEOUT_MS;

await check('[RD1] the upload answers with the input\'s own description and the page\'s count of matches, as given', async () => {
  world.page.describeUploadTarget = { target: 'input[data-testid="drop"] (in dialog)', matches: 3 };
  try {
    const i = fake.log.length;
    const r = await call('uploadFiles', { tabId: 5, selector: '#f', paths: ['/x/a.txt', '/x/b.txt'], report: false });
    assert.strictEqual(text(r), text({ ok: true, uploaded: 2, mode: 'debugger', target: 'input[data-testid="drop"] (in dialog)',
      matches: 3 }));
    const set = fake.log.slice(i).findIndex(e => e.method === 'DOM.setFileInputFiles');
    const described = fake.log.slice(i).findIndex(e => e.fn === 'describeUploadTarget');
    assert.ok(set >= 0 && described > set, `files set at ${set}, input described at ${described}`);
    assert.strictEqual(fake.log[i + described].method, 'Runtime.callFunctionOn', 'described on the found input itself');
    assert.deepStrictEqual(fake.log[i + described].args, ['#f'], 'counted with the caller\'s selector');
  } finally {
    delete world.page.describeUploadTarget;
  }
});

await check('[RD1] a ref is the input\'s selector for finding, describing and counting', async () => {
  world.page.describeUploadTarget = { target: 'input#f', matches: 1 };
  try {
    const i = fake.log.length;
    const r = await call('uploadFiles', { tabId: 5, ref: 'ref_7', paths: ['/x/a.txt'], report: false });
    assert.strictEqual(text(r), text({ ok: true, uploaded: 1, mode: 'debugger', target: 'input#f', matches: 1 }));
    assert.deepStrictEqual(pageCallsOf(i, 'uploadTarget').map(e => e.args), [['[data-bm-ref="7"]']]);
    assert.deepStrictEqual(pageCallsOf(i, 'describeUploadTarget').map(e => e.args), [['[data-bm-ref="7"]']]);
  } finally {
    delete world.page.describeUploadTarget;
  }
});

await check('[RD2] get_page_text: max_chars and offset clamped into the contract\'s range before the page is asked', async () => {
  const rows = [
    [{}, { offset: 0, maxChars: PAGE_TEXT_MAX_CHARS }],
    [{ maxChars: TEXT_LIMIT.min - 1 }, { offset: 0, maxChars: TEXT_LIMIT.min }],
    [{ maxChars: TEXT_LIMIT.max * 10 }, { offset: 0, maxChars: TEXT_LIMIT.max }],
    [{ maxChars: 1234.6, offset: 10.4 }, { offset: 10, maxChars: 1235 }],
    [{ maxChars: NaN, offset: -5 }, { offset: 0, maxChars: PAGE_TEXT_MAX_CHARS }],
    [{ maxChars: '500', offset: '7' }, { offset: 0, maxChars: PAGE_TEXT_MAX_CHARS }],
  ];
  for (const [p, want] of rows) {
    const i = fake.log.length;
    const r = await call('getPageText', { tabId: 5, ...p });
    assert.strictEqual(r.text, 'hello', text(r));
    const [c] = pageCallsOf(i, 'pageText');
    assert.ok(c, `${text(p)}: the page was not asked`);
    assert.deepStrictEqual({ offset: c.args[0].offset, maxChars: c.args[0].maxChars }, want, text(p));
  }
});

await check('[RD2] get_page_text: the scope names a ref or the selector; a ref becomes its selector', async () => {
  let i = fake.log.length;
  await call('getPageText', { tabId: 5, ref: 'ref_9' });
  let [c] = pageCallsOf(i, 'pageText');
  assert.deepStrictEqual([c.args[0].selector, c.args[0].scope], ['[data-bm-ref="9"]', ' (ref ref_9)']);
  i = fake.log.length;
  await call('getPageText', { tabId: 5, selector: '#main' });
  [c] = pageCallsOf(i, 'pageText');
  assert.deepStrictEqual([c.args[0].selector, c.args[0].scope], ['#main', ' (selector)']);
});

await check('[RD2] get_page_text: the page\'s answer is the result, key order and paging fields as it came', async () => {
  const page = { url: 'https://site5.example/page', title: 'Tab 5', source: 'selector', chars: 9000, offset: 8000, returned: 1000,
    more: 0, text: 'x'.repeat(10), note: 'end of the text' };
  world.page.pageText = page;
  try {
    assert.strictEqual(text(await call('getPageText', { tabId: 5, selector: '#r', offset: 8000 })), text(page));
  } finally {
    delete world.page.pageText;
  }
});

await check('[RD2] get_page_text: a page that hangs times out with BASE\'s text, the timeout clamped to the contract\'s range', async () => {
  world.page.pageText = { $hang: true };
  try {
    for (const [timeoutMs, waited] of [[1000, 1000], [5, TEXT_TIMEOUT.min], [undefined, PAGE_TEXT_TIMEOUT_MS],
      [TEXT_TIMEOUT.max * 10, TEXT_TIMEOUT.max]]) {
      const t0 = Date.now();
      const r = await call('getPageText', { tabId: 5, timeoutMs });
      const took = Date.now() - t0;
      assert.strictEqual(text(r), text({ error: `reading the page text timed out after ${waited}ms (a big or busy page); `
        + 'pass selector for a smaller part of it, or a larger timeout_ms' }), `timeoutMs ${timeoutMs}`);
      assert.ok(took >= waited && took < waited + 1000, `timeoutMs ${timeoutMs}: waited ${took}ms (virtual)`);
    }
  } finally {
    delete world.page.pageText;
  }
});

await check('[RD2] get_page_text: not found by selector names the page\'s size; by ref says read the page again', async () => {
  world.page.pageText = { notFound: true, pageChars: 1234 };
  try {
    assert.strictEqual(text(await call('getPageText', { tabId: 5, selector: '#nope' })),
      text({ error: 'selector not found: #nope (the page has 1234 chars without a selector)' }));
    assert.strictEqual(text(await call('getPageText', { tabId: 5, ref: 'ref_9' })),
      text({ error: 'ref ref_9 not found (page changed? read the page again)' }));
  } finally {
    delete world.page.pageText;
  }
});

await check('[RD2] get_page_text: a bad ref is refused before the page is asked; no answer means not scriptable', async () => {
  for (const ref of ['x', '', 'ref_']) {
    const i = fake.log.length;
    assert.strictEqual(text(await call('getPageText', { tabId: 5, ref })), text({ error: `bad ref: ${ref}` }), ref);
    assert.deepStrictEqual(pageCallsOf(i, 'pageText'), []);
  }
  world.page.pageText = null;
  try {
    assert.strictEqual(text(await call('getPageText', { tabId: 5 })), text({ error: NOT_SCRIPTABLE }));
  } finally {
    delete world.page.pageText;
  }
});

await check('[RD2] reading runs in the page\'s isolated world through chrome.scripting, never the debugger', async () => {
  const i = fake.log.length;
  await call('getPageText', { tabId: 5 });
  await call('readPage', { tabId: 5 });
  await call('findInPage', { tabId: 5, query: 'go' });
  const reads = fake.log.slice(i).filter(e => e.fn === 'pageText' || e.fn === 'snapshotPage');
  assert.strictEqual(reads.length, 3);
  for (const e of reads) assert.deepStrictEqual([e.api, e.world], ['scripting.executeScript', 'ISOLATED'], e.fn);
  assert.deepStrictEqual(fake.log.slice(i).filter(e => e.api.startsWith('debugger.')), []);
});

await check('[read] read_page asks for the interactive tree by default (BASE\'s max chars); filter all and a ref pass on', async () => {
  let i = fake.log.length;
  await call('readPage', { tabId: 5 });
  assert.deepStrictEqual(pageCallsOf(i, 'snapshotPage')[0].args[0],
    { mode: 'tree', filter: 'interactive', maxChars: READ_PAGE_MAX_CHARS, ref: null });
  i = fake.log.length;
  await call('readPage', { tabId: 5, filter: 'all', ref: 'ref_3', maxChars: 500 });
  assert.deepStrictEqual(pageCallsOf(i, 'snapshotPage')[0].args[0], { mode: 'tree', filter: 'all', maxChars: 500, ref: 'ref_3' });
  i = fake.log.length;
  await call('readPage', { tabId: 5, filter: 'bogus' });
  assert.strictEqual(pageCallsOf(i, 'snapshotPage')[0].args[0].filter, 'interactive');
});

await check('[read] find needs a query; read_page and find answer not scriptable for a page with no answer', async () => {
  for (const query of [undefined, '']) {
    assert.strictEqual(text(await call('findInPage', { tabId: 5, query })), text({ error: 'tabId (number) and query required' }));
  }
  world.page.snapshotPage = null;
  try {
    assert.strictEqual(text(await call('readPage', { tabId: 5 })), text({ error: NOT_SCRIPTABLE }));
    assert.strictEqual(text(await call('findInPage', { tabId: 5, query: 'go' })), text({ error: NOT_SCRIPTABLE }));
  } finally {
    delete world.page.snapshotPage;
  }
});

finish('features-read.test');
