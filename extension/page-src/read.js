// In-page functions for reading pages: read_page/find, page text, wait_for (read.js) and download's link target (download.js)
import { clean, deepQuery, normText, renderedText } from './lib/dom.js';
import { REF_ATTR, collectNodes, findResult, pageMeta, queryTokens, refCounter, snapshotLine, treeResult } from './lib/snapshot.js';

// read_page / find: compact role+name tree with stable refs (data-bm-ref), walking open shadow roots.
// opts: { mode: 'tree' | 'find', filter: 'interactive' | 'all', maxChars, ref, query }
export function snapshotPage(opts) {
  try {
    const { mode = 'tree', filter = 'interactive', maxChars = 30000, ref = null, query = '' } = opts || {};
    const meta = pageMeta();
    // find's query words, checked before the walk: an empty query would walk the whole page for nothing
    const q = mode === 'find' ? clean(query).toLowerCase() : '';
    const tokens = queryTokens(q);
    if (mode === 'find' && !tokens.length) return { ...meta, error: 'query is empty' };
    const start = ref != null ? deepQuery(`[${REF_ATTR}="${String(ref).replace(/\D/g, '')}"]`) : document.body;
    if (ref != null && !start) return { error: `ref ${ref} not found (page changed? read the page again)` };
    const refs = refCounter();
    const nodes = collectNodes(start, mode, filter);
    const line = (n, indent) => snapshotLine(n, indent, refs.of);
    const out = mode === 'find' ? findResult(nodes, q, tokens, line) : treeResult(nodes, maxChars, line);
    refs.save();
    return { ...meta, ...out };
  } catch (e) {
    return { error: `read_page failed in page: ${e && e.message}` };
  }
}

// get_page_text: readable text of a scope root (selector, open shadow roots included; scope labels it in `source`) or
// of the main content (article/main when substantial, else body), maxChars of it from offset
export function pageText(opts) {
  const { selector = null, scope = ' (selector)', offset = 0, maxChars = 8000 } = opts || {};
  // Keeps line breaks (unlike the whitespace-collapsing `clean` of the other in-page functions)
  const tidy = t => (t || '').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  // [text, fromTextContent]: the rendered text, tidied (text nodes in a tab that never painted: renderedText)
  const textOf = e => {
    const [raw, fromContent] = renderedText(e);
    return [tidy(fromContent ? raw.replace(/[ \t]+/g, ' ') : raw), fromContent];
  };
  const main = () => {
    const body = document.body;
    const [bt, bf] = textOf(body);
    const candidates = [document.querySelector('article'), document.querySelector('main'), document.querySelector('[role=main]')];
    for (const c of candidates.filter(Boolean)) {
      const [t, f] = textOf(c);
      if (t.length > 200 || t.length > bt.length * 0.25) return [c, t, f, ''];
    }
    return [body, bt, bf, ''];
  };
  let picked;
  if (selector) {
    let el;
    try { el = deepQuery(selector); } catch (e) { return { error: `bad selector: ${e.message}` }; }
    if (!el) return { notFound: true, pageChars: main()[1].length };
    picked = [el, ...textOf(el), scope];
  } else picked = main();
  const [el, text, fromContent, how] = picked;
  const name = el ? `<${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}>` : '<body>';
  const part = text.slice(offset, offset + maxChars);
  return {
    url: location.href, title: document.title, source: name + how + (fromContent ? ' (textContent)' : ''), chars: text.length, offset,
    returned: part.length, more: Math.max(0, text.length - offset - part.length), truncated: offset + part.length < text.length, text: part,
  };
}

// wait_for probe: is the selector present (open shadow roots included) / is the text on the page? Text is a substring of
// the rendered text (or the text nodes of a tab that never painted), whitespace runs collapsed, in "smart case": with a
// capital in it, case counts ("Saved" isn't met by "Unsaved changes", "Error" is gone from "0 errors found"); all lower
// case, case is ignored as click text= ignores it (normText)
export function waitProbe(p) {
  const out = {};
  try {
    if (p.selector) out.selector = !!deepQuery(p.selector);
  } catch (e) {
    return { error: `bad selector: ${e.message}` };
  }
  if (p.text) {
    const fold = p.text === p.text.toLowerCase() ? normText : clean;
    out.text = !!document.body && fold(renderedText(document.body)[0]).includes(fold(p.text));
  }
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
