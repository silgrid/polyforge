import assert from 'node:assert/strict';
import { test } from 'node:test';
import { comboLabel, keyBytes, withFirstKey } from '../src/renderer/terminal-keys.ts';

const none = { ctrl: false, alt: false };
const ctrl = { ctrl: true, alt: false };
const alt = { ctrl: false, alt: true };
const both = { ctrl: true, alt: true };

test('the key bar\'s keys send what xterm sends for the key, arrows by the cursor key mode', () => {
  assert.deepEqual(['Escape', 'Tab', 'Enter', 'Backspace', '|', '~', '/', '-'].map(key => keyBytes(key, none, false)),
    ['\x1b', '\t', '\r', '\x7f', '|', '~', '/', '-']);
  assert.deepEqual(['ArrowUp', 'ArrowDown', 'ArrowRight', 'ArrowLeft'].map(key => keyBytes(key, none, false)),
    ['\x1b[A', '\x1b[B', '\x1b[C', '\x1b[D']);
  // An application in cursor key mode (less, vim) takes SS3 arrows.
  assert.deepEqual(['ArrowUp', 'ArrowDown', 'ArrowRight', 'ArrowLeft'].map(key => keyBytes(key, none, true)),
    ['\x1bOA', '\x1bOB', '\x1bOC', '\x1bOD']);
});

test('a sticky Ctrl makes the next character a control character, as a held Ctrl does', () => {
  assert.deepEqual(['c', 'C', 'd', 'l', 'u', 'z', 'a'].map(key => keyBytes(key, ctrl, false)),
    ['\x03', '\x03', '\x04', '\x0c', '\x15', '\x1a', '\x01']);
  assert.deepEqual([' ', '@', '2', '[', '3', '\\', '|', ']', '^', '~', '_', '/', '-', '?', '8'].map(key => keyBytes(key, ctrl, false)),
    ['\0', '\0', '\0', '\x1b', '\x1b', '\x1c', '\x1c', '\x1d', '\x1e', '\x1e', '\x1f', '\x1f', '\x1f', '\x7f', '\x7f']);
  // A character without a control code goes as it is.
  assert.deepEqual(['1', '.', '中'].map(key => keyBytes(key, ctrl, false)), ['1', '.', '中']);
  assert.equal(keyBytes('Backspace', ctrl, false), '\b');
  assert.equal(keyBytes('Tab', ctrl, false), '\t');
  // Modified arrows carry the xterm modifier parameter, also in cursor key mode.
  assert.deepEqual(['ArrowUp', 'ArrowLeft'].map(key => keyBytes(key, ctrl, true)), ['\x1b[1;5A', '\x1b[1;5D']);
});

test('a sticky Alt prefixes ESC; Ctrl and Alt together prefix the control character', () => {
  assert.deepEqual(['b', 'f', '.', 'Escape', 'Enter', 'Backspace'].map(key => keyBytes(key, alt, false)),
    ['\x1bb', '\x1bf', '\x1b.', '\x1b\x1b', '\x1b\r', '\x1b\x7f']);
  assert.equal(keyBytes('ArrowRight', alt, false), '\x1b[1;3C');
  assert.equal(keyBytes('x', both, false), '\x1b\x18');
  assert.equal(keyBytes('ArrowDown', both, false), '\x1b[1;7B');
});

test('a key the bar does not take over is left to xterm', () => {
  for (const key of ['Shift', 'Control', 'Alt', 'Meta', 'F1', 'PageUp', 'Unidentified', 'Process', '']) {
    assert.equal(keyBytes(key, ctrl, false), undefined, key);
  }
});

test('typed text with a sticky modifier: only its first character takes it', () => {
  assert.deepEqual(withFirstKey('c', ctrl), { bytes: '\x03', key: 'c' });
  assert.deepEqual(withFirstKey('ls', alt), { bytes: '\x1bls', key: 'l' });
  // A character outside the BMP is one key.
  assert.deepEqual(withFirstKey('🙂x', alt), { bytes: '\x1b🙂x', key: '🙂' });
});

test('the status line names the combination sent', () => {
  assert.equal(comboLabel('c', ctrl), 'Ctrl+C');
  assert.equal(comboLabel('ArrowUp', alt), 'Alt+↑');
  assert.equal(comboLabel('x', both), 'Ctrl+Alt+X');
  assert.equal(comboLabel('Escape', alt), 'Alt+Esc');
  assert.equal(comboLabel('Backspace', ctrl), 'Ctrl+退格');
});
