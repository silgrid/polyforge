// carries: apps/desktop/src/renderer/terminal-height.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { terminalHeight, terminalMax, terminalMin, terminalShareOf } from '../src/renderer/terminal-height.ts';

test('the terminal opens at 30% of the screen, 60% on a phone, and keeps a dragged share', () => {
  assert.equal(terminalHeight(800, 42, undefined, false), 240);
  assert.equal(terminalHeight(800, 41, undefined, true), 480);

  const deskShare = terminalShareOf(360, 800, 42, false);
  assert.equal(deskShare, 0.45);
  assert.equal(terminalHeight(800, 42, deskShare, false), 360);
  assert.equal(terminalHeight(1000, 42, deskShare, false), 450);

  const phoneShare = terminalShareOf(320, 800, 41, true);
  assert.equal(phoneShare, 0.4);
  assert.equal(terminalHeight(800, 41, phoneShare, true), 320);
});

test('the terminal stays between its lowest height and the top bar, also above a keyboard', () => {
  assert.equal(terminalMin(false), 110);
  assert.equal(terminalMin(true), 200);
  assert.equal(terminalMax(800, 42), 758);
  assert.equal(terminalMax(440, 41), 399);

  assert.equal(terminalHeight(800, 42, 0.05, false), 110);
  assert.equal(terminalHeight(800, 41, 0.1, true), 200);
  assert.equal(terminalHeight(800, 42, 0.99, false), 758);
  assert.equal(terminalHeight(800, 41, 0.99, true), 759);

  assert.equal(terminalHeight(440, 41, 0.95, true), 399);
  assert.equal(terminalHeight(440, 41, 0.2, true), 200);
  assert.equal(terminalHeight(200, 41, 0.6, true), 159);

  const maxShare = terminalShareOf(900, 800, 42, false);
  assert.ok(maxShare !== undefined && maxShare > 0 && maxShare < 1);
  assert.equal(terminalHeight(800, 42, maxShare, false), 758);
  const minShare = terminalShareOf(20, 800, 42, false);
  assert.ok(minShare !== undefined && minShare > 0 && minShare < 1);
  assert.equal(terminalHeight(800, 42, minShare, false), 110);
});
