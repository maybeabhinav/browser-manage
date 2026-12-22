// @ts-check
// browser_upload (uploadFiles): a file input gets the files, with browser_action's change report and expect_*. With
// the debugger: DOM.setFileInputFiles with the real paths (any size, fires input + change). Where another extension's
// frame blocks the debugger (or there is none): the files the server sent ([{ name, type, b64 }], up to the fallback
// cap) are set by a page script.
import { UPLOAD_FALLBACK_MAX, UPLOAD_PAUSE_MS } from '../gen/contract.js';
import { NOT_SCRIPTABLE, fail, isDebuggerUnavailable, messageOf, unavailableReason } from '../core/errors.js';
import { pageCall, withDebugger } from '../platform/cdp.js';
import { runInPageMaybe } from '../platform/scripting.js';
import { tellingDrops } from '../services/foreign-frames.js';
import { actionTimeout } from '../services/navigation.js';
import { reportAround } from '../services/report.js';
import { targetSelector } from '../services/targets.js';
import { describeUploadTarget, setInputFiles, uploadTarget } from '../gen/page.js';

/** @typedef {import('../platform/cdp.js').Cmd} Cmd */
/** @typedef {import('../gen/contract.js').UploadFilesPayload} UploadFilesPayload */

/**
 * uploadFiles (browser_upload): the upload with its change report; the page gets a moment to react before the second
 * snapshot (a preview, a status line).
 * @param {UploadFilesPayload} p
 */
export async function uploadFiles(p) {
  const { tabId } = p;
  if (typeof tabId !== 'number') return fail('tabId (number) required');
  const opts = { nav: false, timeoutMs: actionTimeout(p), target: targetSelector(p) ?? null, actionKeys: false };
  return tellingDrops(onDrop => reportAround(tabId, { ...p, action: 'upload' }, () => setFiles(tabId, p, onDrop),
    { ...opts, pause: UPLOAD_PAUSE_MS }));
}

/**
 * The step that sets the files: through the debugger, else the in-page fallback.
 * @param {number} tabId
 * @param {UploadFilesPayload} p
 * @param {import('../platform/cdp.js').OnDrop} onDrop
 */
async function setFiles(tabId, p, onDrop) {
  const selector = targetSelector(p);
  if (!selector) return fail('upload needs ref or selector of the file input');
  if (!Array.isArray(p.paths) || !p.paths.length) return fail('paths required');
  let reason;
  try {
    return await withDebugger(tabId, cmd => viaDebugger(cmd, selector, p.paths), { onDrop });
  } catch (e) {
    if (!isDebuggerUnavailable(e)) return fail(messageOf(e));
    reason = unavailableReason(e);
  }
  if (!Array.isArray(p.files) || !p.files.length) {
    return fail(`${reason[0].toUpperCase()}${reason.slice(1)}, and the files are too large for the in-page fallback `
      + `(${UPLOAD_FALLBACK_MAX / 1024}KB total)`);
  }
  const r = await runInPageMaybe(tabId, setInputFiles, [selector, p.files]);
  // No answer at all is a failure too
  return r === 'ok' ? { ok: true, uploaded: p.files.length, mode: `in-page (${reason})` } : fail(r || NOT_SCRIPTABLE);
}

/**
 * Release remote objects, best effort (not awaited).
 * @param {Cmd} cmd
 * @param {Iterable<string | undefined>} ids
 */
function release(cmd, ids) {
  for (const objectId of new Set(ids)) {
    if (objectId) cmd('Runtime.releaseObject', { objectId }).catch(() => {}); // swallow: the page may be gone
  }
}

/**
 * The debugger path: the input as a remote object, the files set on it, and which input took them.
 * @param {Cmd} cmd
 * @param {string} selector
 * @param {string[]} paths
 */
async function viaDebugger(cmd, selector, paths) {
  const r = await cmd('Runtime.evaluate', { expression: pageCall(uploadTarget, selector), returnByValue: false });
  // A page error has no node to set files on: its own message, not CDP's "Object id doesn't reference a Node"
  if (r.exceptionDetails) {
    const x = r.exceptionDetails;
    // The thrown object stays in the page's object table until released, like the input below
    release(cmd, [r.result?.objectId, x.exception?.objectId]);
    return fail(`page script failed: ${(x.exception?.description || x.text || 'unknown error').split('\n')[0]}`);
  }
  if (r.result.type === 'string') return fail(r.result.value);
  let which;
  try {
    await cmd('DOM.setFileInputFiles', { files: paths, objectId: r.result.objectId });
    // Name the input the files went into: with several matching inputs, a wrong pick shows up here, not later
    const described = await cmd('Runtime.callFunctionOn', {
      objectId: r.result.objectId, functionDeclaration: String(describeUploadTarget), arguments: [{ value: selector }],
      returnByValue: true,
    });
    which = described.result.value || {};
  } finally {
    release(cmd, [r.result.objectId]);
  }
  return { ok: true, uploaded: paths.length, mode: 'debugger', ...which };
}
