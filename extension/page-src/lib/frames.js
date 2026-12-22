// Runs in the extension's isolated world: the one place chrome.dom exists (it opens closed shadow roots, where
// password managers keep their frames)

// Elements that load a document of their own, and where its URL is
export const FRAME_URL = { iframe: 'src', frame: 'src', embed: 'src', object: 'data' };

// The URL a frame element was given, or '' (any other element)
export const frameUrl = el => (FRAME_URL[el.localName] ? String(el[FRAME_URL[el.localName]] ?? '') : '');

// Other extensions' frames in this frame, closed shadow roots included. own: this extension's origin
// (chrome-extension://<id>/), whose frames are left alone. A frame sent to another extension's page without its URL
// attribute saying so (about:blank, then a navigation) is not found
export const foreignFrames = own => {
  const dom = globalThis.chrome?.dom;
  const found = [];
  const walk = root => {
    for (const el of root.querySelectorAll('*')) {
      const url = frameUrl(el);
      if (url.startsWith('chrome-extension://') && !url.startsWith(own)) found.push(el);
      // openOrClosedShadowRoot throws for an element that can't host a shadow root (an SVG element, say)
      const shadow = el instanceof HTMLElement ? (dom ? dom.openOrClosedShadowRoot(el) : el.shadowRoot) : null;
      if (shadow) walk(shadow);
    }
  };
  walk(document);
  return found;
};
