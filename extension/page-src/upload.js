// In-page functions for browser_upload (upload.js)
import { DIALOG_SEL, deepAll, deepQuery } from './lib/dom.js';

// upload, debugger path: the file input itself (Runtime.evaluate keeps it as a remote object), or an error string
export function uploadTarget(sel) {
  let all;
  try { all = deepAll(sel); } catch (e) { return `bad selector: ${e.message}`; }
  if (!all.length) return `no element matches ${sel}`;
  const inputs = all.filter(x => x.tagName === 'INPUT' && x.type === 'file');
  if (!inputs.length) {
    const el = all[0];
    return `element is <${el.tagName.toLowerCase()}${el.type ? ` type=${el.type}` : ''}>, not a file input`;
  }
  // Pages keep several hidden file inputs (X: composer + profile dialog); the one in an open dialog is the live one
  return inputs.find(x => x.closest(DIALOG_SEL)) || inputs[0];
}

// Describes the file input an upload went into, with how many elements the selector matched, open shadow roots
// included like the pick (this = the input)
export function describeUploadTarget(sel) {
  const tid = this.getAttribute('data-testid');
  const accept = this.accept ? `[accept="${this.accept.slice(0, 40)}"]` : '';
  return {
    target: 'input' + (tid ? `[data-testid="${tid}"]` : '') + accept + (this.closest(DIALOG_SEL) ? ' (in dialog)' : ''),
    matches: deepAll(sel).length,
  };
}

// upload, no-debugger fallback: build Files from base64 and assign them like a user pick (input + change fire)
export function setInputFiles(sel, files) {
  let el;
  try { el = deepQuery(sel); } catch (e) { return `bad selector: ${e.message}`; }
  if (!el) return `no element matches ${sel}`;
  if (el.tagName !== 'INPUT' || el.type !== 'file') return 'not a file input';
  const dt = new DataTransfer();
  for (const f of files) {
    const bin = atob(f.b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    dt.items.add(new File([bytes], f.name, { type: f.type || 'application/octet-stream' }));
  }
  el.files = dt.files;
  el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return 'ok';
}
