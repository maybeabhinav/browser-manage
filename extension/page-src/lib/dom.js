// Helpers shared by the in-page functions, each written once. scripts/gen-page.mjs copies the ones a function uses
// into its body in extension/src/page.js: executeScript and Runtime.evaluate serialize only the function's own source

// An open dialog
export const DIALOG_SEL = '[role=dialog],[aria-modal=true]';

// Elements that take a click: what markByText clicks, and what snapshotPage's find fallback lists
export const CLICKABLE = 'a[href],button,summary,label,select,input[type=button],input[type=submit],input[type=reset],' +
  'input[type=checkbox],input[type=radio],[role=button],[role=link],[role=menuitem],[role=menuitemcheckbox],' +
  '[role=menuitemradio],[role=tab],[role=option],[role=checkbox],[role=radio],' +
  '[role=switch],[role=treeitem],[onclick],[tabindex]:not([tabindex="-1"])';

// Every match (open shadow roots included)
export const deepAll = (q, root = document, out = []) => {
  out.push(...root.querySelectorAll(q));
  for (const x of root.querySelectorAll('*')) if (x.shadowRoot) deepAll(q, x.shadowRoot, out);
  return out;
};

// The match a user would hit when there are several: visible, on top at its centre (a modal over the page), inside an
// open dialog; the hidden inline copy of a widget loses
export const pick = q => {
  const all = deepAll(q);
  if (all.length < 2) return all[0] || null;
  const score = x => {
    const r = x.getBoundingClientRect();
    if (!r.width || !r.height || getComputedStyle(x).visibility === 'hidden') return 0;
    const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return 1 + (top && (top === x || x.contains(top)) ? 2 : 0) + (x.closest(DIALOG_SEL) ? 1 : 0);
  };
  return all.map(x => [score(x), x]).sort((a, b) => b[0] - a[0])[0][1];
};

// The first match, open shadow roots included (depth-first), or null
export const deepQuery = (sel, root = document) => {
  const hit = root.querySelector(sel);
  if (hit) return hit;
  for (const e of root.querySelectorAll('*')) if (e.shadowRoot) { const h = deepQuery(sel, e.shadowRoot); if (h) return h; }
  return null;
};

// The focused element, followed into open shadow roots
export const deepActive = () => {
  let a = document.activeElement;
  while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
  return a;
};

// The document and every open shadow root in it, breadth-first
export const shadowRoots = () => {
  const roots = [document];
  for (let i = 0; i < roots.length; i++) for (const e of roots[i].querySelectorAll('*')) if (e.shadowRoot) roots.push(e.shadowRoot);
  return roots;
};

// Whitespace runs collapsed to one space, trimmed
export const clean = s => (s || '').replace(/\s+/g, ' ').trim();

// Text as click text= compares it: whitespace runs collapsed, case ignored (wait_for text and expect_text: waitProbe)
export const normText = s => clean(s).toLowerCase();

// An element's rendered text (innerText), or, when that is empty (a tab that never painted can report it so while its
// text is there), its text nodes outside scripts and styles: [text, fromTextContent]
export const renderedText = e => {
  const t = (e && e.innerText) || '';
  if (t.trim() || !e) return [t, false];
  let s = '';
  const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
  for (let n; (n = w.nextNode());) if (!n.parentElement.closest('script,style,noscript,template')) s += n.data + ' ';
  return [s, !!s.trim()];
};

// Whether element a takes text. An iframe counts: its document can't be inspected from here
export const isEditable = a => !!a && (a.tagName === 'IFRAME' || a.isContentEditable
  || (/^(INPUT|TEXTAREA)$/.test(a.tagName) && !a.readOnly && !a.disabled));
