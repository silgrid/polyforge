// The phone terminal's key bar (WorkspaceShell.tsx, M-TERM of dev.30): what its keys send, and what the next key sends
// after its sticky Ctrl or Alt. The bytes are the ones xterm sends for the same key with the modifier held
// (@xterm/xterm src/common/input/Keyboard.ts), so a shell or an editor cannot tell the bar from a keyboard.

/** The sticky modifiers: pressed once, each applies to the next key only. */
export type Modifiers = { ctrl: boolean; alt: boolean };

const esc = '\x1b';
const arrows: Record<string, string> = { ArrowUp: 'A', ArrowDown: 'B', ArrowRight: 'C', ArrowLeft: 'D' };

/**
 * The control character a held Ctrl makes of `char`: @, A–Z, [, \, ], ^, _ (any case, and the shifted { | } ~) by
 * their low five bits, and the digit row's VT aliases (Ctrl+2 NUL, Ctrl+3–7 ESC…US, Ctrl+8 DEL); Ctrl+/ and Ctrl+- are
 * US (undo in readline and Emacs), Ctrl+? DEL. Undefined: a character without one.
 */
function control(char: string): string | undefined {
  const code = char.charCodeAt(0);
  if (char.length !== 1) return undefined;
  if (code >= 0x40 && code <= 0x7e) return String.fromCharCode(code & 0x1f);
  const alias: Record<string, number> = { ' ': 0, '2': 0, '3': 0x1b, '4': 0x1c, '5': 0x1d, '6': 0x1e, '7': 0x1f, '/': 0x1f, '-': 0x1f, '8': 0x7f, '?': 0x7f };
  return char in alias ? String.fromCharCode(alias[char]) : undefined;
}

/**
 * What `key` (a KeyboardEvent key: one character, or Escape, Tab, Enter, Backspace, an arrow) sends with `mods`;
 * arrows without a modifier follow the application's cursor key mode. Undefined for any other key (a modifier key, a
 * function key, an IME's Process): xterm handles it.
 */
export function keyBytes(key: string, mods: Modifiers, applicationCursor: boolean): string | undefined {
  const prefix = mods.alt ? esc : '';
  if (key in arrows) {
    const modifier = 1 + (mods.alt ? 2 : 0) + (mods.ctrl ? 4 : 0);
    if (modifier > 1) return `${esc}[1;${modifier}${arrows[key]}`;
    return `${esc}${applicationCursor ? 'O' : '['}${arrows[key]}`;
  }
  switch (key) {
    case 'Escape': return prefix + esc;
    case 'Tab': return '\t';
    case 'Enter': return `${prefix}\r`;
    case 'Backspace': return prefix + (mods.ctrl ? '\b' : '\x7f');
  }
  // One character (a code point: an emoji is one key).
  if (!key || [...key].length !== 1) return undefined;
  return prefix + (mods.ctrl ? control(key) ?? key : key);
}

/** Typed text after a sticky modifier: its first character takes the modifier, the rest goes as typed. */
export function withFirstKey(text: string, mods: Modifiers): { bytes: string; key: string } {
  const [key = '', ...rest] = [...text];
  return { bytes: (keyBytes(key, mods, false) ?? key) + rest.join(''), key };
}

const keyNames: Record<string, string> = {
  Escape: 'Esc', Tab: 'Tab', Enter: 'Enter', Backspace: '退格', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
};

/** 「Ctrl+C」, 「Alt+↑」: the status line's name for what was sent. */
export function comboLabel(key: string, mods: Modifiers): string {
  return [mods.ctrl && 'Ctrl', mods.alt && 'Alt', keyNames[key] ?? key.toUpperCase()].filter(Boolean).join('+');
}
