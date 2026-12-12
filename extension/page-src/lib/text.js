// The one text matcher: click text= (markByText), wait_for / expect_text (waitProbe) and find's text fallback all
// compare page text through textMatch, so a text one of them sees on the page the others see too
import { clean, clickTarget, isRendered } from './dom.js';
import { SKIP_TAGS, roleOf } from './snapshot.js';

// Text as click text= compares it: whitespace runs collapsed, case ignored (wait_for text and expect_text: waitProbe)
export const normText = s => clean(s).toLowerCase();

// Whether hay holds needle, whitespace runs collapsed in both: 'exact' (hay is the needle), 'partial' (hay holds it) or
// null. Case is ignored, except in "smart case" (smartCase, and a capital in the needle): then case counts, so
// "Saved" isn't met by "Unsaved changes" and "Error" is gone from "0 errors found"
export const textMatch = (hay, needle, smartCase = false) => {
  const fold = smartCase && needle !== needle.toLowerCase() ? clean : normText;
  const h = fold(hay), n = fold(needle);
  if (h === n) return 'exact';
  return h.includes(n) ? 'partial' : null;
};

// find's text test: the cleaned text holds the whole query (q), or every query word (tokens)
export const textHit = (text, q, tokens) => !!textMatch(text, q) || tokens.every(k => textMatch(text, k));

// Nothing matched by role and name: plain text the walk skipped (inside a named node, or reported hidden in
// a tab that never painted), listed as its nearest clickable ancestor so the ref can be clicked
export const textFallback = (q, tokens) => {
  const found = [], seen = new Set();
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let t; (t = w.nextNode()) && found.length < 20;) {
    const txt = clean(t.textContent);
    const el = t.parentElement;
    if (!el || SKIP_TAGS.has(el.tagName) || !textHit(txt, q, tokens)) continue;
    const target = clickTarget(el, 6);
    if (seen.has(target)) continue;
    seen.add(target);
    const n = { el: target, role: roleOf(target) || 'text', name: txt, interactive: false };
    found.push({ n, score: 0, i: found.length });
  }
  return found;
};

// Whether a text click may pick e: rendered, and not inside [hidden] or aria-hidden
export const clickShown = e => !e.closest('[hidden],[aria-hidden=true]') && isRendered(e);

// The text an element's label attributes give it: aria-label, title, an input's value
export const labelText = e => normText([e.getAttribute('aria-label'), e.getAttribute('title'),
  e.tagName === 'INPUT' ? e.value : ''].filter(Boolean).join(' '));

// An element's text as normText gives it, or null once it passes 200 chars. Read node by node so it stops there: this
// runs for every text node holding the first word, and a big ancestor's whole textContent costs its whole subtree
export const shortText = e => {
  const MAX_TEXT = 200;
  const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
  let s = '';
  for (let n; (n = w.nextNode());) {
    s += n.data.replace(/\s+/g, ' ');
    if (s.length > MAX_TEXT && normText(s).length > MAX_TEXT) return null;
  }
  return normText(s);
};

// From a text node's element up (a few levels, short texts only) to the first element whose whole text holds want:
// add(element, 'exact' | 'partial')
export const climbToText = (start, want, add) => {
  for (let e = start, up = 0; e && up < 4 && !/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|BODY|HTML)$/.test(e.tagName);
    up++, e = e.parentElement) {
    const t = shortText(e);
    if (t === null) return;
    const how = textMatch(t, want);
    if (how) { add(e, how); return; }
  }
};

// click text='s candidates for want (normText'd): { exact, partial }. Text nodes holding its first word, climbed to the
// element whose whole text has it ("View <b>Statement</b>" splits across nodes); labels (aria-label, title, button
// value) too. Depth-first through shadow roots (not shadowRoots()'s breadth-first order): the order decides which
// match is clicked
export const textCandidates = want => {
  const found = { exact: [], partial: [] };
  const add = (e, how) => { if (how) found[how].push(e); };
  const first = want.split(' ')[0];
  const scan = root => {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n; (n = w.nextNode());) {
      if (n.textContent.toLowerCase().includes(first)) climbToText(n.parentElement, want, add);
    }
    for (const e of root.querySelectorAll('[aria-label],[title],input[value]')) add(e, textMatch(labelText(e), want));
    for (const e of root.querySelectorAll('*')) if (e.shadowRoot) scan(e.shadowRoot);
  };
  scan(document);
  return found;
};

// What click text= clicks: the exact matches (else the partial ones), each as the element a user means by it
// (clickTarget), the first shown one of those (else the first); null when nothing matched. matches: how many
export const textClickTarget = want => {
  const { exact, partial } = textCandidates(want);
  const targets = [...new Set((exact.length ? exact : partial).map(e => clickTarget(e, Infinity)))];
  return { target: targets.find(clickShown) || targets[0] || null, matches: targets.length };
};
