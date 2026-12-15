// The keyboard's tables, written once (US layout): page code gets them copied in (lib/input.js, the DOM path), and
// scripts/gen/page.mjs writes them to extension/src/gen/keys.js for core/keys.js (the CDP path)
export const KEYS = {
  // A chord's modifier names, as the KeyboardEvent flag each sets
  modifiers: {
    alt: 'altKey', option: 'altKey', control: 'ctrlKey', ctrl: 'ctrlKey', meta: 'metaKey', cmd: 'metaKey',
    command: 'metaKey', shift: 'shiftKey',
  },
  // Each flag's own key (its left one, pressed alone): DOM key, code, key code, and the CDP modifier bit it sets
  flags: {
    altKey: ['Alt', 'AltLeft', 18, 1], ctrlKey: ['Control', 'ControlLeft', 17, 2],
    metaKey: ['Meta', 'MetaLeft', 91, 4], shiftKey: ['Shift', 'ShiftLeft', 16, 8],
  },
  // Common short names for keys, as the DOM key values events need
  aliases: { Esc: 'Escape', Space: ' ', Spacebar: ' ', Del: 'Delete', Return: 'Enter' },
  // Punctuation: character -> [code, key code, the character Shift gives on that key]
  punct: {
    '-': ['Minus', 189, '_'], '=': ['Equal', 187, '+'], '[': ['BracketLeft', 219, '{'], ']': ['BracketRight', 221, '}'],
    '\\': ['Backslash', 220, '|'], ';': ['Semicolon', 186, ':'], "'": ['Quote', 222, '"'], ',': ['Comma', 188, '<'],
    '.': ['Period', 190, '>'], '/': ['Slash', 191, '?'], '`': ['Backquote', 192, '~'],
  },
  // What Shift gives on the digit keys 0-9
  digitShifted: ')!@#$%^&*(',
};
