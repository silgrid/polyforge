// carries: apps/desktop/src/renderer/image-zoom.ts
// The image zoom's arithmetic (ImageZoom.tsx): the fit (a vector picture's too), zoom around a point, the pan clamp,
// the double-click toggle, pinch, wheel, the double tap, the download name and which Markdown image sources the page
// shows.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clampView, dataImage, fitView, imageFileName, isDoubleTap, isZoomed, markdownImage, pinchView, toggleView, wheelView, zoomLimits,
  zoomView,
} from '../src/renderer/image-zoom.ts';
import type { Frame, Size, View } from '../src/renderer/image-zoom.ts';

/** The stage's frame under the toolbar: 1200 × 700 at (16, 56). */
const frame: Frame = { left: 16, top: 56, width: 1200, height: 700 };
const photo: Size = { width: 2400, height: 1600 };
const icon: Size = { width: 120, height: 80 };
const near = (actual: number, expected: number, label = '') => assert.ok(Math.abs(actual - expected) < 1e-6, `${label} ${actual} ≠ ${expected}`);
/** The image point (in its own pixels) under the stage point `at`. */
const under = (view: View, at: { x: number; y: number }) => ({ x: (at.x - view.x) / view.scale, y: (at.y - view.y) / view.scale });

test('the open image fits the frame whole, keeps its proportions, sits centred, and a small one is not blown up', () => {
  const fit = fitView(photo, frame);
  // 2400 × 1600 in 1200 × 700: the height decides, 700 / 1600.
  near(fit.scale, 700 / 1600, 'scale');
  near(fit.y, frame.top, 'top');
  near(fit.x, frame.left + (frame.width - photo.width * fit.scale) / 2, 'left');
  assert.ok(photo.width * fit.scale <= frame.width && photo.height * fit.scale <= frame.height);
  const small = fitView(icon, frame);
  assert.equal(small.scale, 1);
  near(small.x, frame.left + (1200 - 120) / 2);
  near(small.y, frame.top + (700 - 80) / 2);
  // A frame of nothing (a hidden stage) leaves the image at its own size rather than dividing by zero.
  assert.equal(fitView(photo, { left: 0, top: 0, width: 0, height: 0 }).scale, 1);
  assert.equal(fitView({ width: 0, height: 0 }, frame).scale, 1);
});

test('a vector picture (a diagram, an SVG file) fits the frame whole however small it is: it stays sharp when larger', () => {
  const diagram = { ...icon, vector: true };
  const fit = fitView(diagram, frame);
  // 120 × 80 in 1200 × 700: blown up until the height meets the frame's, 700 / 80.
  near(fit.scale, 700 / 80, 'scale');
  near(fit.y, frame.top, 'top');
  near(fit.x, frame.left + (frame.width - 120 * fit.scale) / 2, 'left');
  assert.equal(isZoomed(fit, diagram, frame), false);
  // A large one fits as an image does; the zoom goes from the fit to eight times it, a double click to twice it.
  near(fitView({ ...photo, vector: true }, frame).scale, 700 / 1600);
  near(zoomLimits(diagram, frame).max, fit.scale * 8);
  near(toggleView(fit, { x: 600, y: 400 }, diagram, frame).scale, fit.scale * 2);
});

test('zooming keeps the image point under the pointer in place, within the fit and the limit', () => {
  const fit = fitView(photo, frame);
  const { min, max } = zoomLimits(photo, frame);
  near(min, fit.scale);
  assert.equal(max, 4);
  assert.equal(zoomLimits(icon, frame).max, 8);
  const at = { x: 400, y: 300 };
  const zoomed = zoomView(fit, fit.scale * 2, at, photo, frame);
  near(zoomed.scale, fit.scale * 2);
  const before = under(fit, at);
  const after = under(zoomed, at);
  near(after.x, before.x, 'x');
  near(after.y, before.y, 'y');
  // Never past the limit, never smaller than the fit.
  near(zoomView(fit, 100, at, photo, frame).scale, max);
  assert.deepEqual(zoomView(zoomed, 0.01, at, photo, frame), fit);
});

test('panning stops where the image would leave the frame: a larger image always covers it, a smaller one stays centred', () => {
  const view = zoomView(fitView(photo, frame), 1, { x: 616, y: 406 }, photo, frame);
  // Dragged far right and down: the image's top-left corner stops at the frame's.
  const far = clampView({ ...view, x: 5_000, y: 5_000 }, photo, frame);
  assert.equal(far.x, frame.left);
  assert.equal(far.y, frame.top);
  // Far left and up: its bottom-right corner stops at the frame's.
  const back = clampView({ ...view, x: -9_000, y: -9_000 }, photo, frame);
  assert.equal(back.x + photo.width, frame.left + frame.width);
  assert.equal(back.y + photo.height, frame.top + frame.height);
  // At the fit the width is smaller than the frame's: that axis stays centred whatever the drag.
  const fit = fitView(photo, frame);
  assert.deepEqual(clampView({ ...fit, x: 900, y: -300 }, photo, frame), fit);
  // In between, a drag moves the image as far as it can go.
  const moved = clampView({ ...view, x: view.x + 10, y: view.y - 10 }, photo, frame);
  assert.equal(moved.x, view.x + 10);
  assert.equal(moved.y, view.y - 10);
});

test('a double click zooms in at the pointer, the next one goes back to the fit', () => {
  const fit = fitView(photo, frame);
  assert.equal(isZoomed(fit, photo, frame), false);
  const at = { x: 300, y: 200 };
  const zoomed = toggleView(fit, at, photo, frame);
  // Twice the fit is smaller than its own pixels here: those; the point clicked stays under the pointer.
  assert.equal(zoomed.scale, 1);
  assert.equal(isZoomed(zoomed, photo, frame), true);
  const point = under(zoomed, at);
  const before = under(fit, at);
  assert.ok(Math.abs(point.x - before.x) < 1 && Math.abs(point.y - before.y) < 1, JSON.stringify({ point, before }));
  assert.deepEqual(toggleView(zoomed, at, photo, frame), fit);
  // An image that fits at its own size doubles.
  assert.equal(toggleView(fitView(icon, frame), at, icon, frame).scale, 2);
  // Zoomed by the wheel or a pinch counts as zoomed too: the next double click fits.
  const wheeled = zoomView(fit, fit.scale * 1.2, at, photo, frame);
  assert.deepEqual(toggleView(wheeled, at, photo, frame), fit);
});

test('the wheel zooms in for a turn away, out for a turn back; a trackpad pinch (ctrl + wheel) faster', () => {
  const fit = fitView(photo, frame);
  const at = { x: 616, y: 406 };
  const inView = wheelView(fit, { deltaY: -100, deltaMode: 0, ctrlKey: false }, at, photo, frame);
  assert.ok(inView.scale > fit.scale);
  const outView = wheelView(inView, { deltaY: 100, deltaMode: 0, ctrlKey: false }, at, photo, frame);
  near(outView.scale, fit.scale);
  const pinched = wheelView(fit, { deltaY: -10, deltaMode: 0, ctrlKey: true }, at, photo, frame);
  const wheeled = wheelView(fit, { deltaY: -10, deltaMode: 0, ctrlKey: false }, at, photo, frame);
  assert.ok(pinched.scale > wheeled.scale);
  // Lines count as 16 pixels each; one event never more than doubles.
  near(wheelView(fit, { deltaY: -3, deltaMode: 1, ctrlKey: false }, at, photo, frame).scale,
    wheelView(fit, { deltaY: -48, deltaMode: 0, ctrlKey: false }, at, photo, frame).scale);
  near(wheelView(fit, { deltaY: -100_000, deltaMode: 0, ctrlKey: false }, at, photo, frame).scale, fit.scale * 2);
});

test('two fingers zoom by their spread around their midpoint and pan as it moves', () => {
  const fit = fitView(photo, frame);
  const start = [{ x: 500, y: 400 }, { x: 700, y: 400 }] as const;
  // Spread to twice the distance around the same midpoint.
  const spread = pinchView(fit, start, [{ x: 400, y: 400 }, { x: 800, y: 400 }], photo, frame);
  near(spread.scale, fit.scale * 2);
  const mid = { x: 600, y: 400 };
  near(under(spread, mid).x, under(fit, mid).x);
  near(under(spread, mid).y, under(fit, mid).y);
  // The same spread with the midpoint moved 30 px left: the image follows.
  const moved = pinchView(fit, start, [{ x: 370, y: 400 }, { x: 770, y: 400 }], photo, frame);
  near(moved.x, spread.x - 30);
  // Fingers on one spot: nothing to divide by, nothing changes.
  assert.deepEqual(pinchView(fit, [mid, mid], [mid, mid], photo, frame), fit);
});

test('a double tap is a second tap soon after and close to the first', () => {
  const first = { time: 1_000, point: { x: 100, y: 100 } };
  assert.equal(isDoubleTap(undefined, 1_100, { x: 100, y: 100 }), false);
  assert.equal(isDoubleTap(first, 1_250, { x: 110, y: 92 }), true);
  assert.equal(isDoubleTap(first, 1_400, { x: 100, y: 100 }), false);
  assert.equal(isDoubleTap(first, 1_100, { x: 160, y: 100 }), false);
});

test('a download is named after the attachment, with the extension its type needs, else a plain default', () => {
  assert.equal(imageFileName('diagram.png', 'image/png'), 'diagram.png');
  assert.equal(imageFileName('照片.JPG', 'image/jpeg'), '照片.JPG');
  assert.equal(imageFileName('照片.jpeg', 'image/jpeg'), '照片.jpeg');
  assert.equal(imageFileName('粘贴的图片', 'image/png'), '粘贴的图片.png');
  assert.equal(imageFileName('scan.png', 'image/webp'), 'scan.png.webp');
  assert.equal(imageFileName('', 'image/gif'), '图片.gif');
  assert.equal(imageFileName(undefined, 'image/jpeg'), '图片.jpg');
  assert.equal(imageFileName('  ', undefined), '图片');
  // A name never brings a folder or a control character along.
  assert.equal(imageFileName('../a/b\\c\u0007.png', 'image/png'), 'c.png');
});

test('a data URL is an image only for the four types the host takes, in base64', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jTaUAAAAASUVORK5CYII=';
  assert.deepEqual(dataImage(`data:image/png;base64,${png}`), { mime: 'image/png', base64: png });
  assert.equal(dataImage('data:image/svg+xml;base64,PHN2Zz4='), undefined);
  assert.equal(dataImage('data:text/html;base64,PGI+'), undefined);
  assert.equal(dataImage('data:image/png,raw'), undefined);
  assert.equal(dataImage('/api/sessions/x/file-download?path=a.png'), undefined);
});

test('a reply\'s Markdown image shows when it is a data image or a picture in the session\'s directory', () => {
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  assert.deepEqual(markdownImage(png), { kind: 'data', src: png, mime: 'image/png' });
  assert.deepEqual(markdownImage('out/chart.png'), { kind: 'file', path: 'out/chart.png', mime: 'image/png' });
  assert.deepEqual(markdownImage('./shots/a%20b.JPG'), { kind: 'file', path: 'shots/a b.JPG', mime: 'image/jpeg' });
  // micromark percent-encodes a name outside ASCII.
  assert.deepEqual(markdownImage(encodeURI('结果/图表.webp')), { kind: 'file', path: '结果/图表.webp', mime: 'image/webp' });
  for (const url of [
    'https://example.test/a.png', 'http://127.0.0.1/a.png', '//cdn.test/a.png', 'file:///etc/a.png', 'javascript:alert(1)',
    '/abs/a.png', '../up.png', 'a/../../up.png', 'a\\b.png', 'a.png?x=1', 'a.png#top', 'notes.txt', 'a.svg', '', '%E0%A4%A.png',
    'data:image/svg+xml;base64,PHN2Zz4=', '~/a.png',
  ]) assert.equal(markdownImage(url), undefined, url);
});
