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
