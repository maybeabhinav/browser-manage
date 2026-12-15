// A fetch answer's body read as it arrives, never past a cap (download's page mode). The worker's reader
// (src/features/download.js readCapped) follows the same rule: page code must be self-contained, so it is written twice

// The body's chunks and their length, the read stopped once more than max bytes came: a big body is never held
// whole in the page, whatever its Content-Length said (none, a wrong one, or the compressed size)
export const readCapped = async (r, max) => {
  if (!r.body) { // a body-less answer (204, 304): read whole, as the worker's reader does
    const bytes = new Uint8Array(await r.arrayBuffer());
    return { chunks: [bytes], n: bytes.length, stopped: false };
  }
  const reader = r.body.getReader();
  const chunks = [];
  let n = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    n += next.value.length;
    chunks.push(next.value);
    if (n > max) {
      reader.cancel().catch(() => {});
      return { chunks, n, stopped: true };
    }
  }
  return { chunks, n, stopped: false };
};

// The start of a text body (an HTTP error's, quoted): its first chars characters, read no further (a character takes
// at most 4 bytes in UTF-8)
export const textStart = async (r, chars) => {
  const { chunks } = await readCapped(r, chars * 4);
  const utf8 = new TextDecoder();
  return (chunks.map(c => utf8.decode(c, { stream: true })).join('') + utf8.decode()).slice(0, chars);
};
