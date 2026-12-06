// Run: node extension/util.test.mjs
import assert from 'node:assert/strict';
import { detectBrowser } from './src/util.js';

const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36';
const EDGE = CHROME + ' Edg/154.0.0.0';
assert.equal(detectBrowser(CHROME), 'chrome');
assert.equal(detectBrowser(EDGE), 'edge');
assert.equal(detectBrowser(CHROME, ['Chromium', 'Brave', 'Not A(Brand']), 'brave', "Brave says Chrome in the UA but carries a 'Brave' brand");
assert.equal(detectBrowser(CHROME, ['Chromium', 'Microsoft Edge']), 'edge');
assert.equal(detectBrowser(CHROME, ['Chromium', 'Google Chrome']), 'chrome');
assert.equal(detectBrowser(CHROME, [], true), 'brave', 'navigator.brave.isBrave() alone is enough');
assert.equal(detectBrowser(CHROME + ' Brave/154', []), 'chrome', 'a Brave token in the UA proves nothing; brands or navigator.brave do');
assert.equal(detectBrowser('Mozilla/5.0 Edge/18.0 (old EdgeHTML, no slash token)'), 'chrome', "only 'Edg/' marks Chromium Edge");
console.log('detectBrowser OK');
