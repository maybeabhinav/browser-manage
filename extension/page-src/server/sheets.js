// In-page functions the MCP server runs in a Google Sheets tab through runScript (browser_sheets_write, spec D7):
// scripts/gen/page.mjs writes their sources into mcp-server/browser_manage/gen/page_fns.py, and the server calls them
// with js_call (JSON-encoded arguments), so no JS is built from strings
import { clean } from '../lib/dom.js';

// Whether a basic filter is on in the shown sheet tab (its toolbar toggle is pressed): the name box can't select a row
// it hides
export function sheetsFilterOn() {
  const t = document.querySelector('#t-autofilter-toggle');
  return !!t && t.getAttribute('aria-pressed') === 'true';
}

// What the name box shows: the selected cell's address, or the name of a named range covering it
export function sheetsNameBox() {
  return document.querySelector('#t-name-box').value;
}

// After a cell write: is a Sheets dialog up (protected range, invalid input)? Report it and close it so the next
// cells aren't blocked; a warning-only protection ("edit anyway?") is accepted only when the caller allows it (accept)
export function sheetsDialog(accept) {
  const d = [...document.querySelectorAll('.modal-dialog')].find(x => x.offsetParent);
  if (!d) return null;
  const text = clean(d.innerText).slice(0, 300);
  const warning = /shouldn.t be changed accidentally|edit anyway/i.test(text);
  const accepted = accept && warning;
  const btn = n => d.querySelector('button[name=' + n + ']');
  const b = (accepted && btn('ok')) || btn('cancel') || btn('ok') || d.querySelector('.modal-dialog-title-close');
  const press = t => b.dispatchEvent(new MouseEvent(t, { bubbles: true, view: window }));
  if (b) for (const t of ['mousedown', 'mouseup', 'click']) press(t);
  return { text, warning, accepted: !!accepted };
}

// Put a value into the open cell editor as one paste: any characters (an em dash has no key; keystroke typing
// fell back to insertText, which doesn't open Sheets' editor) and line breaks inside the cell. Returns what
// the editor then holds, so it can be checked before Enter commits it
export function sheetsPaste(value) {
  const ed = document.querySelector('#waffle-rich-text-editor');
  ed.focus();
  document.execCommand('selectAll');
  const dt = new DataTransfer();
  dt.setData('text/plain', value);
  ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  return ed.innerText;
}

// The read-back: each ref's current value as the gviz CSV endpoint answers it ({ ref: csv text }), fetched inside the
// tab so it uses the user's session; gid: the sheet tab (null: the first one)
export async function sheetsReadCells(sheetId, gid, refs) {
  const out = {};
  for (const ref of refs) {
    const url = '/spreadsheets/d/' + sheetId + '/gviz/tq?tqx=out:csv&headers=0' + (gid ? '&gid=' + gid : '')
      + '&range=' + encodeURIComponent(ref) + '&t=' + Date.now();
    const r = await fetch(url, { cache: 'no-store' });
    out[ref] = await r.text();
  }
  return out;
}
