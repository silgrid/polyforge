// carries: apps/desktop/src/renderer/sidebar-width.ts, packages/ui/src/files/file-ide-layout.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileIdeLayout, fileSplitMin, fileTreeMin, fileViewMin } from '@polyforge/ui/files/model';
import { rightSidebarMax, shownRightSidebarWidth } from '../src/renderer/sidebar-width.ts';

test('the right panel reaches 60% of the viewport while the center keeps 340px beside the rail and its handle', () => {
  assert.equal(rightSidebarMax(1440, 224), 864);
  assert.equal(rightSidebarMax(2560, 224), 1536);
  assert.equal(rightSidebarMax(1280, 205), 730);
  assert.ok(rightSidebarMax(1920, 224) > 720);
  assert.equal(rightSidebarMax(800, 224), 280);
  assert.equal(rightSidebarMax(400, 176), 280);
});

test('the right panel opens wide enough for the files panel\'s two columns where the window allows it (owner 12-04)', () => {
  assert.equal(shownRightSidebarWidth(1440, 224, undefined), 560);
  assert.equal(shownRightSidebarWidth(1280, 205, undefined), 560);
  assert.equal(shownRightSidebarWidth(1920, 224, undefined), 691);
  assert.equal(shownRightSidebarWidth(2560, 224, undefined), 922);
  assert.equal(shownRightSidebarWidth(1024, 184, undefined), 495);
  assert.equal(fileIdeLayout(shownRightSidebarWidth(1024, 184, undefined), 1024).split, false);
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
  assert.deepEqual(fileIdeLayout(fileSplitMin - 1, 1440), { split: false });
  assert.deepEqual(fileIdeLayout(389, 1440), { split: false });
  assert.deepEqual(fileIdeLayout(690, 690), { split: false });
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
  const fraction = fileIdeLayout(800.4, 1440, 250.6);
  assert.ok(fraction.split);
  assert.equal(fraction.treeWidth, 251);
});
