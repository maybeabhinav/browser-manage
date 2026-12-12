// pageState's units (the change report's page snapshot): dialogs, notices, the target's state, the focused element
import { clean, deepActive, idsText, isRendered } from './dom.js';

// The interactive elements the snapshot counts (shown ones)
export const INTERACTIVE_SEL = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],'
  + '[role=link],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=tab],[role=option],[role=checkbox],'
  + '[role=radio],[role=switch],[role=textbox],[role=combobox],[contenteditable=""],[contenteditable=true]';
// The headings worth a notice (h1-h3)
export const HEADING_SEL = 'h1,h2,h3,[role=heading][aria-level="1"],[role=heading][aria-level="2"],'
  + '[role=heading][aria-level="3"]';

// An element's text, rendered where it can be, whitespace collapsed
export const elText = e => clean(e.innerText || e.textContent);

// A dialog's name: its label, the text its aria-labelledby names, its heading, the start of its text, else its tag
export const dialogName = e => {
  const h = e.querySelector('h1,h2,h3,h4,h5,h6,[role=heading]');
  return clean(e.getAttribute('aria-label')) || idsText(e, 'aria-labelledby') || (h ? elText(h) : '')
    || elText(e).slice(0, 80) || e.tagName.toLowerCase();
};

// The open dialogs' names (all(q): every match in the document and its open shadow roots)
export const openDialogs = all => all('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]')
  .filter(isRendered).map(dialogName);

// An invalid field's name: its label, placeholder or name attribute, else its tag
export const fieldName = e => clean(e.getAttribute('aria-label'))
  || (e.labels && e.labels[0] ? clean(e.labels[0].textContent) : '')
  || clean(e.getAttribute('placeholder')) || e.getAttribute('name') || e.tagName.toLowerCase();

// An invalid field's notice: its name and the message its aria-errormessage (or aria-describedby) names
export const invalidNote = e => [fieldName(e), idsText(e, 'aria-errormessage') || idsText(e, 'aria-describedby')]
  .filter(Boolean).join(': ');

// Notices most worth hearing first: alerts and status messages, invalid fields, then headings (capped: a feed
// can have hundreds of h3)
export const pageNotes = all => {
  const notes = [];
  const add = (kind, t) => { t = clean(t); if (t && notes.length < 100) notes.push(`${kind} "${t.slice(0, 200)}"`); };
  for (const e of all('[role=alert],[role=status],[aria-live]:not([aria-live=off])')) {
    if (isRendered(e)) add(e.getAttribute('role') === 'alert' ? 'alert' : 'status', elText(e));
  }
  for (const e of all('[aria-invalid=true]')) if (isRendered(e)) add('invalid', invalidNote(e));
  for (const e of all(HEADING_SEL)) if (isRendered(e)) add('heading', elText(e));
  return notes;
};

// The first element matching sel in roots (null when none, or when sel is no valid selector)
export const firstIn = (roots, sel) => {
  let el = null;
  try { for (const r of roots) if ((el = r.querySelector(sel))) break; } catch { el = null; }
  return el;
};

// The target's state worth reporting: its aria states, checked for a checkbox/radio, else a field's value length
export const targetState = el => {
  const target = {};
  for (const a of ['aria-expanded', 'aria-pressed', 'aria-checked', 'aria-selected']) {
    if (el.hasAttribute(a)) target[a] = el.getAttribute(a);
  }
  if (/^(checkbox|radio)$/.test(el.type) && typeof el.checked === 'boolean') target.checked = el.checked;
  else if (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) target.value_length = String(el.value).length;
  return target;
};

// The focused element as the report names it: tag, id and the start of its label, placeholder or text
export const focusName = e => {
  const n = clean(e.getAttribute('aria-label') || e.getAttribute('placeholder') || e.innerText || '').slice(0, 40);
  return e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (n ? ` "${n}"` : '');
};

// The focused element worth reporting, by focusName: none when it is the target itself (the clicked button, the field
// typed into: no news), <body> or <html>
export const focusNews = targetEl => {
  const a = deepActive();
  if (!a || a === targetEl || a === document.body || a === document.documentElement) return null;
  return focusName(a);
};
