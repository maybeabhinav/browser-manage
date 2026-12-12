// pageText's units (get_page_text): its tidy text, the main-content pick and the answer's paging
import { renderedText } from './dom.js';

// Keeps line breaks (unlike the whitespace-collapsing `clean` of the other in-page functions)
export const tidy = t => (t || '').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n')
  .trim();

// [text, fromTextContent]: the rendered text, tidied (text nodes in a tab that never painted: renderedText)
export const tidyText = e => {
  const [raw, fromContent] = renderedText(e);
  return [tidy(fromContent ? raw.replace(/[ \t]+/g, ' ') : raw), fromContent];
};

// The main content, article/main when substantial, else body: [element, text, fromTextContent, '']
export const mainText = () => {
  const body = document.body;
  const [bt, bf] = tidyText(body);
  const candidates = ['article', 'main', '[role=main]'].map(q => document.querySelector(q));
  for (const c of candidates.filter(Boolean)) {
    const [t, f] = tidyText(c);
    if (t.length > 200 || t.length > bt.length * 0.25) return [c, t, f, ''];
  }
  return [body, bt, bf, ''];
};

// pageText's answer for a picked [element, text, fromTextContent, scope label]: maxChars of the text from offset
export const textPart = ([el, text, fromContent, how], offset, maxChars) => {
  const name = el ? `<${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}>` : '<body>';
  const part = text.slice(offset, offset + maxChars);
  return {
    url: location.href, title: document.title, source: name + how + (fromContent ? ' (textContent)' : ''),
    chars: text.length, offset, returned: part.length, more: Math.max(0, text.length - offset - part.length),
    truncated: offset + part.length < text.length, text: part,
  };
};
