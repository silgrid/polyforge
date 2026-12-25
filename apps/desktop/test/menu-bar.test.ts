// The menu bar item's icon (main/menu-bar.ts).
import assert from 'node:assert/strict';
import test from 'node:test';
import { menuBarIcon } from '../src/main/menu-bar.ts';

test('the icon is a 16 pt template image at 1× and 2×: black with alpha only', () => {
  for (const scale of [1, 2]) {
    const { width, height, bitmap } = menuBarIcon(scale);
    assert.deepEqual([width, height, bitmap.length], [16 * scale, 16 * scale, 16 * scale * 16 * scale * 4]);
    let opaque = 0;
    for (let at = 0; at < bitmap.length; at += 4) {
      // BGRA, premultiplied: a template image's colour is black, its shape the alpha.
      assert.deepEqual([bitmap[at], bitmap[at + 1], bitmap[at + 2]], [0, 0, 0]);
      if (bitmap[at + 3] > 200) opaque++;
    }
    assert.ok(opaque > 0 && opaque < width * height / 2, `${opaque}`);
  }
});

test('the icon is Polyforge\'s P: a stem down the left, a ring at its top, nothing at the lower right', () => {
  for (const scale of [1, 2]) {
    const { width, bitmap } = menuBarIcon(scale);
    const alpha = (x: number, y: number) => bitmap[(Math.floor(y * scale) * width + Math.floor(x * scale)) * 4 + 3];
    for (let y = 2.5; y < 14; y++) assert.ok(alpha(4, y) > 200, `stem ${scale}× at ${y}`);
    assert.ok(alpha(9, 2) > 100 && alpha(12.5, 5.5) > 100, `ring ${scale}×`);
    assert.equal(alpha(8.8, 5.7), 0, `the ring's hole ${scale}×`);
    for (let y = 11.5; y < 16; y++) for (let x = 7.5; x < 16; x++) assert.equal(alpha(x, y), 0, `lower right ${scale}× at ${x},${y}`);
  }
});
