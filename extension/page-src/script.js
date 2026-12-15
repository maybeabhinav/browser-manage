// In-page functions run in the page's main world: run_script's fallback (script.js) and download's page fetch
// (download.js)
import { readCapped, textStart } from './lib/body.js';

// runScript fallback body: indirect eval in the page's main world (subject to the page's own CSP).
// Top-level await/return are SyntaxErrors for eval: retry as an awaited expression, then as an async
// function body (there the value comes from `return`, since eval can't report a body's last expression).
// Only a parse error moves on to the next form: eval throws it before any of the code runs, and a wrapper that parses
// never throws (its errors reject the promise it returns). The value is awaited apart from that, so code that ran is
// never run again, whatever it throws (JSON.parse's SyntaxError included). One contrived case still runs twice: code
// that itself throws a SyntaxError with one of these messages while running (its own `eval("await 1")`) looks like a
// parse error and runs again in the wrapper; telling them apart needs a parse that doesn't run the code, which eval
// has not
export async function pageEval(c) {
  const parse = src => { try { return { v: (0, eval)(src) }; } catch (err) { return { err }; } };
  let r = parse(c);
  if (r.err instanceof SyntaxError && /await is only valid|Illegal return/.test(r.err.message)) {
    for (const src of [`(async () => (${c}\n))()`, `(async () => {\n${c}\n})()`]) {
      const w = parse(src);
      if (!(w.err instanceof SyntaxError)) { r = w; break; }
    }
  }
  if (r.err) return { ok: false, err: String(r.err) };
  try {
    const v = await r.v;
    return { ok: true, s: JSON.stringify(v) ?? 'undefined', t: typeof v };
  } catch (e) {
    return { ok: false, err: String(e) };
  }
}

// download, page mode (run_script's path, so it runs in the page's main world): fetch url with the page's cookies and
// answer its status, MIME type, final URL, Content-Disposition and the body as base64; max: the byte limit (a body
// past it is read only that far: tooBig with stopped); an HTTP error answers the start of a text body instead; a fetch
// that throws (CORS, network) answers fetchError
export async function pageDownload(url, max) {
  try {
    const r = await fetch(url, { credentials: 'include' });
    const mime = (r.headers.get('content-type') || '').split(';')[0].trim();
    const head = { status: r.status, mime, url: r.url || url, disposition: r.headers.get('content-disposition') };
    if (r.status >= 400) {
      return { ...head, bodyStart: /^text\/|json|xml/.test(mime) ? await textStart(r, 300) : '' };
    }
    const len = Number(r.headers.get('content-length'));
    if (len > max) return { ...head, tooBig: len };
    const body = await readCapped(r, max);
    if (body.stopped) return { ...head, tooBig: body.n, stopped: true };
    const blob = new Blob(body.chunks);
    const data = await new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(String(fr.result));
      fr.onerror = () => rej(fr.error);
      fr.readAsDataURL(blob);
    });
    return { ...head, bytes: blob.size, b64: data.slice(data.indexOf(',') + 1) };
  } catch (e) {
    return { fetchError: String(e) };
  }
}
