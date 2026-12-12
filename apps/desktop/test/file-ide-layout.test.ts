// carries: apps/desktop/src/renderer/sidebar-width.ts, apps/desktop/src/renderer/file-ide-layout.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileIdeLayout, fileSplitMin, fileTreeMin, fileViewMin } from '../src/renderer/file-ide-layout.ts';
import { rightSidebarMax, shownRightSidebarWidth } from '../src/renderer/sidebar-width.ts';

test('the right panel reaches 60% of the viewport while the center keeps 340px beside the rail and its handle', () => {
  // 1440 with the default rail (224): 60% (864) binds; 1440 − 224 − 5 − 340 = 871.
  assert.equal(rightSidebarMax(1440, 224), 864);
  // 2560: 60% = 1536, far below 2560 − 224 − 345.
  assert.equal(rightSidebarMax(2560, 224), 1536);
  // 1280 with the rail at 205: 60% = 768, but the center's 340px binds: 1280 − 205 − 5 − 340 = 730.
  assert.equal(rightSidebarMax(1280, 205), 730);
  // The old hard cap (720) is gone.
  assert.ok(rightSidebarMax(1920, 224) > 720);
  // Never below the 280px floor, even when the center's room runs out.
  assert.equal(rightSidebarMax(800, 224), 280);
  assert.equal(rightSidebarMax(400, 176), 280);
});

test('the right panel opens wide enough for the files panel\'s two columns where the window allows it (owner 12-04)', () => {
  // Default: 36% of the viewport, at least 560px (the 520px split plus room), never past the maximum.
  assert.equal(shownRightSidebarWidth(1440, 224, undefined), 560);
  assert.equal(shownRightSidebarWidth(1280, 205, undefined), 560);
  assert.equal(shownRightSidebarWidth(1920, 224, undefined), 691);
  assert.equal(shownRightSidebarWidth(2560, 224, undefined), 922);
  // Where the center's 340px leaves less, the maximum: one column at 1024.
  assert.equal(shownRightSidebarWidth(1024, 184, undefined), 495);
  assert.equal(fileIdeLayout(shownRightSidebarWidth(1024, 184, undefined), 1024).split, false);
  // Every window whose maximum fits the two columns opens with them; the others open at their maximum.
  for (let viewport = 1001; viewport <= 3840; viewport++) {
    const left = Math.round(Math.max(184, Math.min(viewport * .16, 224)));
    const width = shownRightSidebarWidth(viewport, left, undefined);
    const max = rightSidebarMax(viewport, left);
    assert.ok(width <= max && width >= 280, `${viewport}: ${width} within 280–${max}`);
    assert.equal(fileIdeLayout(width, viewport).split, max >= fileSplitMin, `${viewport}: ${width} of ${max}`);
  }
});

test('a saved (dragged) width comes first, clamped by the bounds', () => {
  assert.equal(shownRightSidebarWidth(1440, 224, 389), 389);
  assert.equal(shownRightSidebarWidth(1440, 224, 2000), 864);
  assert.equal(shownRightSidebarWidth(1440, 224, 100), 280);
  assert.equal(shownRightSidebarWidth(1440, 224, 800), 800);
});

test('the files panel splits into tree and file only where both keep their minimum width', () => {
  assert.equal(fileSplitMin, fileTreeMin + fileViewMin);
  // Too narrow for two columns: one column (the tree is a tab).
  assert.deepEqual(fileIdeLayout(fileSplitMin - 1, 1440), { split: false });
  assert.deepEqual(fileIdeLayout(389, 1440), { split: false });
  // A phone-width viewport never splits, even when its full-width panel would be wide enough.
  assert.deepEqual(fileIdeLayout(690, 690), { split: false });
  // Wide enough: the tree gets 30% of the panel within 160–280, the file the rest.
  assert.deepEqual(fileIdeLayout(fileSplitMin, 1440), { split: true, treeWidth: fileTreeMin, treeMin: fileTreeMin, treeMax: fileTreeMin });
  assert.deepEqual(fileIdeLayout(800, 1440), { split: true, treeWidth: 240, treeMin: fileTreeMin, treeMax: 800 - fileViewMin });
  assert.deepEqual(fileIdeLayout(1536, 2560), { split: true, treeWidth: 280, treeMin: fileTreeMin, treeMax: 1536 - fileViewMin });
});

test('a dragged tree width is kept within the panel and never squeezes the file under its minimum', () => {
  assert.deepEqual(fileIdeLayout(800, 1440, 300), { split: true, treeWidth: 300, treeMin: fileTreeMin, treeMax: 800 - fileViewMin });
  const wide = fileIdeLayout(800, 1440, 600);
  assert.ok(wide.split);
  assert.equal(wide.treeWidth, 800 - fileViewMin);
  const narrow = fileIdeLayout(800, 1440, 20);
  assert.ok(narrow.split);
  assert.equal(narrow.treeWidth, fileTreeMin);
  // Fractions are rounded to whole pixels.
  const fraction = fileIdeLayout(800.4, 1440, 250.6);
  assert.ok(fraction.split);
  assert.equal(fraction.treeWidth, 251);
});
