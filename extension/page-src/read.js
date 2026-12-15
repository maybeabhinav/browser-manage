// In-page functions for reading pages: read_page/find, page text, wait_for (read.js) and download's link target
// (download.js)
import { deepQuery, renderedText } from './lib/dom.js';
import { mainText, textPart, tidyText } from './lib/pagetext.js';
import { REF_ATTR, collectNodes, findResult, pageMeta, queryTokens, refCounter, snapshotLine } from './lib/snapshot.js';
import { snapshotOptions, treeResult } from './lib/snapshot.js';
import { normText, textFallback, textMatch } from './lib/text.js';

// read_page / find: compact role+name tree with stable refs (data-bm-ref), walking open shadow roots.
// opts: { mode: 'tree' | 'find', filter: 'interactive' | 'all', maxChars, ref, query }
export function snapshotPage(opts) {
  try {
    const o = snapshotOptions(opts);
    const meta = pageMeta();
    // find's query words, checked before the walk: an empty query would walk the whole page for nothing
    const q = o.mode === 'find' ? normText(o.query) : '';
    const tokens = queryTokens(q);
    if (o.mode === 'find' && !tokens.length) return { ...meta, error: 'query is empty' };
    const start = o.ref != null ? deepQuery(`[${REF_ATTR}="${String(o.ref).replace(/\D/g, '')}"]`) : document.body;
    if (o.ref != null && !start) return { error: `ref ${o.ref} not found (page changed? read the page again)` };
    const refs = refCounter();
    const nodes = collectNodes(start, o.mode, o.filter);
    const line = (n, indent) => snapshotLine(n, indent, refs.of);
    const out = o.mode === 'find'
      ? findResult(nodes, q, tokens, line, () => textFallback(q, tokens)) : treeResult(nodes, o.maxChars, line);
    refs.save();
    return { ...meta, ...out };
  } catch (e) {
    return { error: `read_page failed in page: ${e && e.message}` };
  }
}

// get_page_text: readable text of a scope root (selector, open shadow roots included; scope labels it in `source`) or
// of the main content (article/main when substantial, else body), maxChars of it from offset (the caller's, clamped
// into PAGE_TEXT_MAX_CHARS)
export function pageText(opts) {
  const { selector = null, scope = ' (selector)', offset = 0, maxChars } = opts || {};
  if (!selector) return textPart(mainText(), offset, maxChars);
  let el;
  try { el = deepQuery(selector); } catch (e) { return { error: `bad selector: ${e.message}` }; }
  if (!el) return { notFound: true, pageChars: mainText()[1].length };
  return textPart([el, ...tidyText(el), scope], offset, maxChars);
}

// wait_for probe: is the selector present (open shadow roots included) / is the text on the page? Text is a substring
// of the rendered text (or the text nodes of a tab that never painted), whitespace runs collapsed, in "smart case"
// (textMatch): with a capital in it, case counts ("Saved" isn't met by "Unsaved changes", "Error" is gone from
// "0 errors found"); all lower case, case is ignored as click text= ignores it
export function waitProbe(p) {
  const out = {};
  try {
    if (p.selector) out.selector = !!deepQuery(p.selector);
  } catch (e) {
    return { error: `bad selector: ${e.message}` };
  }
  if (p.text) out.text = !!document.body && !!textMatch(renderedText(document.body)[0], p.text, true);
  return out;
}

// download's target: the URL an element points at (href, src, data, a media element's current source), or one of a
// link or media element inside it (a card around its download link); absolute; open shadow roots included
export function linkTarget(sel) {
  let el;
  try { el = deepQuery(sel); } catch (e) { return { error: `bad selector: ${e.message}` }; }
  if (!el) return { error: 'not found' };
  const own = e => e.getAttribute('href') || e.currentSrc || e.getAttribute('src') || e.getAttribute('data') || '';
  let u = own(el);
  if (!u) {
    const inner = el.querySelector('a[href],img[src],video,audio,source[src],embed[src],iframe[src],object[data]');
    if (inner) u = own(inner);
  }
  let url;
  try { url = u ? new URL(u, document.baseURI).href : null; } catch { url = null; }
  // Only what fetch can get: no javascript: or mailto: links
  if (!url || !/^(https?|blob|data):/.test(url)) return { error: 'no url', tag: el.tagName.toLowerCase() };
  return { url };
}
