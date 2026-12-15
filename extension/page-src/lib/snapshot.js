// snapshotPage's units (read_page / find): the role and name tables, the walk, the line format, find's scoring and the
// tree's budget. Plain functions of their inputs, so each can be read on its own; gen/page.mjs copies them into it
import { clean, idsText } from './dom.js';

// The stable ref an element gets, and the next free ref number (on <html>, so refs stay unique across reads)
export const REF_ATTR = 'data-bm-ref';
export const REF_NEXT_ATTR = 'data-bm-ref-next';
export const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD', 'SLOT', 'BR',
  'WBR']);
export const INTERACTIVE_ROLES = new Set(['link', 'button', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox',
  'listbox', 'option', 'slider', 'spinbutton', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'treeitem', 'fileinput', 'clickable']);
export const NAME_FROM_CONTENT = new Set(['link', 'button', 'heading', 'tab', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'option', 'treeitem', 'cell', 'columnheader', 'rowheader', 'clickable', 'switch', 'listitem',
  'paragraph']);
export const INPUT_ROLES = {
  checkbox: 'checkbox', radio: 'radio', range: 'slider', button: 'button', submit: 'button', reset: 'button',
  image: 'button', file: 'fileinput', search: 'searchbox', number: 'spinbutton'
};
export const TAG_ROLES = {
  BUTTON: 'button', TEXTAREA: 'textbox', OPTION: 'option', NAV: 'navigation', MAIN: 'main', HEADER: 'banner',
  FOOTER: 'contentinfo', ASIDE: 'complementary', FORM: 'form', DIALOG: 'dialog', TABLE: 'table', TR: 'row',
  TH: 'columnheader', TD: 'cell', UL: 'list', OL: 'list', LI: 'listitem', SUMMARY: 'button', DETAILS: 'group',
  IFRAME: 'iframe', VIDEO: 'video', P: 'paragraph', H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading',
  H5: 'heading', H6: 'heading'
};

export const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export const isHidden = el => {
  if (el.hidden || el.getAttribute('aria-hidden') === 'true') return true;
  if (el.checkVisibility) return !el.checkVisibility({ visibilityProperty: true });
  const cs = getComputedStyle(el);
  return cs.display === 'none' || cs.visibility === 'hidden';
};

// The role of an <a>, <input> or <select> (null: an <a> without href); undefined for any other tag
export const formRole = el => {
  if (el.tagName === 'A') return el.hasAttribute('href') ? 'link' : null;
  if (el.tagName === 'INPUT') return INPUT_ROLES[(el.type || '').toLowerCase()] || 'textbox';
  if (el.tagName === 'SELECT') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
  return undefined;
};

// The role of an <img> or <svg> (null: a decorative <img alt=""> or an unnamed <svg>); undefined for any other tag
export const imageRole = el => {
  if (el.tagName === 'IMG') return el.getAttribute('alt') === '' ? null : 'img';
  if (el.tagName !== 'svg' && el.tagName !== 'SVG') return undefined;
  return el.getAttribute('aria-label') || el.querySelector('title') ? 'img' : null;
};

// The role an element's behaviour gives it when its tag gives none: an editable region, or something clickable
export const behaviourRole = el => {
  if (el.isContentEditable && el.hasAttribute('contenteditable')) return 'textbox';
  // div/span "buttons" in app UIs (Grafana, GCP): pointer cursor not inherited from a pointer parent
  if (el.hasAttribute('onclick') || (el.hasAttribute('tabindex') && el.tabIndex >= 0)) return 'clickable';
  const parent = el.parentElement;
  if (getComputedStyle(el).cursor === 'pointer' && (!parent || getComputedStyle(parent).cursor !== 'pointer')) {
    return 'clickable';
  }
  return null;
};

export const roleOf = el => {
  const explicit = el.getAttribute('role');
  if (explicit) return explicit.split(/\s+/)[0];
  const form = formRole(el);
  if (form !== undefined) return form;
  const image = imageRole(el);
  if (image !== undefined) return image;
  return TAG_ROLES[el.tagName] || behaviourRole(el);
};

// The name aria-label, aria-labelledby or the element's <label>s give it ('' when none does)
export const labelName = el => {
  const label = clean(el.getAttribute('aria-label')) || idsText(el, 'aria-labelledby');
  if (label) return label;
  return el.labels && el.labels.length ? clean([...el.labels].map(l => l.innerText || l.textContent).join(' ')) : '';
};

// An image's name: an <img>'s alt, or the <title> of an img role ('' when that is empty); null when neither applies
export const mediaName = (el, role) => {
  if (el.tagName === 'IMG' && el.alt) return clean(el.alt);
  const title = role === 'img' && el.querySelector ? el.querySelector('title') : null;
  return title ? clean(title.textContent) : null;
};

export const nameOf = (el, role) => {
  const label = labelName(el);
  if (label) return label;
  const media = mediaName(el, role);
  if (media !== null) return media;
  if (role === 'button' && el.tagName === 'INPUT' && el.value) return clean(el.value);
  const content = NAME_FROM_CONTENT.has(role) ? clean(el.innerText || el.textContent) : '';
  return content || clean(el.getAttribute('title') || '');
};

export const directText = el => clean([...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent)
  .join(' '));

export const childrenOf = el => [...(el.shadowRoot ? el.shadowRoot.children : []), ...el.children];

// Elements the walk skips with everything under them
export const walkSkips = el => !el || SKIP_TAGS.has(el.tagName) || isHidden(el);

// Whether the walk lists el (of role): interactive ones always; with all (find, or filter 'all') a role outside a node
// named by its content, or the plain text right in an element: { include, text }
export const walkListing = (el, role, all, named) => {
  if (INTERACTIVE_ROLES.has(role)) return { include: true, text: '' };
  if (!all) return { include: false, text: '' };
  if (role && !['list', 'row', 'group'].includes(role)) return { include: !named, text: '' };
  if (named) return { include: false, text: '' };
  const text = directText(el);
  return { include: text.length > 0, text };
};

// The candidate nodes under start in document order: {el, depth, role, interactive, text}; mode and filter as
// snapshotPage's options
export const collectNodes = (start, mode, filter) => {
  const nodes = [];
  const all = mode === 'find' || filter === 'all';
  // named: inside a node whose name comes from its content, so plain text below it is already shown
  const walk = (el, depth, named) => {
    if (walkSkips(el)) return;
    const role = roleOf(el);
    const { include, text } = walkListing(el, role, all, named);
    if (include) nodes.push({ el, depth, role, interactive: INTERACTIVE_ROLES.has(role), text });
    if (role === 'iframe' || role === 'img') return;
    const nowNamed = named || (include && NAME_FROM_CONTENT.has(role));
    for (const c of childrenOf(el)) walk(c, include ? depth + 1 : depth, nowNamed);
  };
  walk(start, 0, false);
  return nodes;
};

// Refs for this read: of(el) gives an element its ref (a new number when it has none); save() stores the next free
// number for the next read
export const refCounter = () => {
  const root = document.documentElement;
  let next = parseInt(root.getAttribute(REF_NEXT_ATTR) || '1', 10) || 1;
  return {
    of(el) {
      let r = el.getAttribute(REF_ATTR);
      if (!r) { r = String(next++); el.setAttribute(REF_ATTR, r); }
      return r;
    },
    save() { root.setAttribute(REF_NEXT_ATTR, String(next)); },
  };
};

// A line's field bits: a heading's level, a field's value and placeholder (shorter beside a name)
export const fieldBits = (n, name) => {
  const el = n.el, bits = [];
  if (n.role === 'heading') bits.push(`level=${el.getAttribute('aria-level') || el.tagName.slice(1)}`);
  const valued = ['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider', 'listbox'].includes(n.role);
  if ('value' in el && valued && el.value) bits.push(`value="${cut(String(el.value), 60)}"`);
  if (el.placeholder) bits.push(`placeholder="${cut(el.placeholder, name ? 40 : 60)}"`);
  return bits;
};

// A line's state bits: checked (or selected), disabled, expanded
export const stateBits = el => {
  const bits = [];
  const on = a => el.getAttribute(a) === 'true';
  if (el.checked || on('aria-checked') || on('aria-selected')) bits.push('checked');
  if (el.disabled || on('aria-disabled')) bits.push('disabled');
  if (el.getAttribute('aria-expanded')) bits.push(`expanded=${el.getAttribute('aria-expanded')}`);
  return bits;
};

// A link's href as a line shows it: path and query on this page's origin, else the whole URL
export const shortHref = href => {
  try {
    const u = new URL(href, location.href);
    return u.origin === location.origin ? u.pathname + u.search : u.href;
  } catch {
    return href;
  }
};

// A line's target bits: a link's href, an iframe's src
export const targetBits = n => {
  if (n.role === 'link') return [`href="${cut(shortHref(n.el.getAttribute('href') || ''), 80)}"`];
  return n.role === 'iframe' && n.el.src ? [`src="${cut(n.el.src, 80)}"`] : [];
};

// One node's line: role, name, ref (from refOf) and the states worth knowing, after indent
export const snapshotLine = (n, indent, refOf) => {
  if (!n.role) return `${indent}text "${cut(n.text, 120)}"`;
  const name = cut(n.name || nameOf(n.el, n.role), 100);
  const head = `${indent}${n.role}${name ? ` "${name.replace(/"/g, "'")}"` : ''} [ref=${refOf(n.el)}]`;
  return [head, ...fieldBits(n, name), ...stateBits(n.el), ...targetBits(n)].join(' ');
};

// snapshotPage's options, defaults filled in (maxChars, which tree needs, is the caller's: READ_PAGE_MAX_CHARS)
export const snapshotOptions = opts => {
  const { mode = 'tree', filter = 'interactive', maxChars, ref = null, query = '' } = opts || {};
  return { mode, filter, maxChars, ref, query };
};

// find's query words (q: the cleaned, lower-cased query)
export const queryTokens = q => q.split(/[^\p{L}\p{N}]+/u).filter(t => t.length > 1);

// What find searches in a node: its role, name, placeholder, title, value and id, lower-cased
export const findHay = n => {
  const name = n.role ? nameOf(n.el, n.role) : n.text;
  const attr = a => n.el.getAttribute && n.el.getAttribute(a);
  const value = 'value' in n.el && typeof n.el.value === 'string' ? n.el.value : '';
  const extra = [attr('placeholder'), attr('title'), value, n.el.id].filter(Boolean).join(' ');
  return `${n.role || 'text'} ${name} ${extra}`.toLowerCase();
};

// A node's find score: the share of query words it holds (spaces ignored too), +0.5 when it holds the whole query,
// +0.2 when interactive; 0 when it holds no query word
export const findScore = (n, q, tokens) => {
  const hay = findHay(n);
  const squash = hay.replace(/\s+/g, '');
  let hit = 0;
  for (const t of tokens) if (hay.includes(t) || squash.includes(t)) hit++;
  if (!hit) return 0;
  let score = hit / tokens.length;
  if (hay.includes(q) || squash.includes(q.replace(/\s+/g, ''))) score += 0.5;
  if (n.interactive) score += 0.2;
  return score;
};

// find: nodes scored by how many query words their role, name and attributes hold; the best 20, as lines
// (line(n, indent)). Nothing scored: fallback()'s entries (textFallback, the page's plain text)
export const findResult = (nodes, q, tokens, line, fallback) => {
  const scored = [];
  nodes.forEach((n, i) => {
    const score = findScore(n, q, tokens);
    if (score) scored.push({ n, score, i });
  });
  if (!scored.length) scored.push(...fallback());
  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  return { matches: scored.length, lines: scored.slice(0, 20).map(s => line(s.n, '')) };
};

// tree: one indented line per node, whole lines up to maxChars
export const treeResult = (nodes, maxChars, line) => {
  const lines = nodes.map(n => line(n, '  '.repeat(n.depth)));
  const total = lines.reduce((sum, l) => sum + l.length + 1, 0);
  const kept = [];
  let used = 0;
  for (const l of lines) {
    if (used + l.length + 1 > maxChars) break;
    kept.push(l);
    used += l.length + 1;
  }
  return { nodes: lines.length, chars: total, truncated: kept.length < lines.length, tree: kept.join('\n') };
};

// The page's url, title and scroll position, in every read_page/find answer
export const pageMeta = () => {
  const height = document.scrollingElement ? document.scrollingElement.scrollHeight : 0;
  const scroll = { y: Math.round(scrollY), height, viewport: innerHeight };
  return { url: location.href, title: document.title, scroll };
};
