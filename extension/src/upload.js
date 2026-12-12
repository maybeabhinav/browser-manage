// --- browser_upload's step that sets the files (actions.js uploadReported runs it with the change report) ---
import { withDebugger, inPage, pageCall, isDebuggerUnavailable, unavailableReason, NOT_SCRIPTABLE } from './cdp.js';
import { uploadTarget, describeUploadTarget, setInputFiles } from './page.js';
import { targetSelector } from './target.js';

// Debugger path: DOM.setFileInputFiles with real paths (any size, fires input + change).
// Fallback when another extension's frame blocks the debugger (or there is none): p.files = [{name, type, b64}]
// sent by the server
export async function uploadFiles(tabId, p = {}) {
  if (typeof tabId !== 'number') return { error: 'tabId (number) required' };
  const selector = targetSelector(p);
  if (!selector) return { error: 'upload needs ref or selector of the file input' };
  if (!Array.isArray(p.paths) || !p.paths.length) return { error: 'paths required' };
  let reason;
  try {
    return await withDebugger(tabId, async (cmd) => {
      const r = await cmd('Runtime.evaluate', { expression: pageCall(uploadTarget, selector), returnByValue: false });
      // A page error has no node to set files on: its own message, not CDP's "Object id doesn't reference a Node"
      if (r.exceptionDetails) {
        const x = r.exceptionDetails;
        // The thrown object stays in the page's object table until released, like the input below
        for (const objectId of new Set([r.result?.objectId, x.exception?.objectId])) {
          if (objectId) cmd('Runtime.releaseObject', { objectId }).catch(() => {});
        }
        return { error: `page script failed: ${(x.exception?.description || x.text || 'unknown error').split('\n')[0]}` };
      }
      if (r.result.type === 'string') return { error: r.result.value };
      let which;
      try {
        await cmd('DOM.setFileInputFiles', { files: p.paths, objectId: r.result.objectId });
        // Name the input the files went into: with several matching inputs, a wrong pick shows up here, not later
        const described = await cmd('Runtime.callFunctionOn', {
          objectId: r.result.objectId, functionDeclaration: String(describeUploadTarget), arguments: [{ value: selector }],
          returnByValue: true,
        });
        which = described.result.value || {};
      } finally {
        cmd('Runtime.releaseObject', { objectId: r.result.objectId }).catch(() => {});
      }
      return { ok: true, uploaded: p.paths.length, mode: 'debugger', ...which };
    });
  } catch (e) {
    if (!isDebuggerUnavailable(e)) return { error: e.message };
    reason = unavailableReason(e);
  }
  if (!Array.isArray(p.files) || !p.files.length) {
    return { error: `${reason[0].toUpperCase()}${reason.slice(1)}, and the files are too large for the in-page fallback (700KB total)` };
  }
  const r = await inPage(tabId, setInputFiles, [selector, p.files]);
  // No answer at all is a failure too: { error: undefined } would read as success
  return r === 'ok' ? { ok: true, uploaded: p.files.length, mode: `in-page (${reason})` } : { error: r || NOT_SCRIPTABLE };
}
