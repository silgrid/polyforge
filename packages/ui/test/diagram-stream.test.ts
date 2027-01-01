import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPictureCache, isFenceClosed, pictureKey } from '../src/kit/diagram-stream.ts';

test('isFenceClosed detects closed fences across backticks, tildes, blockquotes and trailing text', () => {
  const openCases = [
    'a\n\n```svg\n<svg/>\n',
    'a\n\n```svg\n<svg/>\n``',
    'a\n\n```svg',
    'a\n\n````visual\n<div/>\n```\n',
    'a\n\n~~~visual\n<div/>\n',
    '> ```svg\n> <svg/>\n',
  ];
  for (const text of openCases) {
    const start = text.indexOf('`') >= 0 ? text.indexOf('`') : text.indexOf('~');
    assert.equal(isFenceClosed(text, start, text.length), false, JSON.stringify(text));
  }

  const closedCases: [string, number, number][] = [
    ['a\n\n```svg\n<svg/>\n```', 3, 20],
    ['a\n\n```svg\n<svg/>\n```\n', 3, 20],
    ['a\n\n```svg\n<svg/>\n```\r\nmore', 3, 20],
    ['a\n\n````visual\n<div/>\n````', 3, 25],
    ['a\n\n~~~visual\n<div/>\n~~~', 3, 23],
    ['> ```svg\n> <svg/>\n> ```', 2, 23],
  ];
  for (const [text, start, end] of closedCases) {
    assert.equal(isFenceClosed(text, start, end), true, JSON.stringify(text));
  }

  assert.equal(isFenceClosed('    indented code\n', 0, 18), false);
  assert.equal(isFenceClosed('```svg\n<svg/>\n```', undefined, 17), false);
});

test('createPictureCache keys by language, theme and code and evicts least recently used entries', () => {
  const cache = createPictureCache<string>(2);
  const k1 = pictureKey('visual', false, '<div>1</div>');
  const k2 = pictureKey('mermaid', false, 'graph TD; A-->B');
  const k3 = pictureKey('mermaid', true, 'graph TD; A-->B');
  assert.notEqual(k2, k3);

  cache.set(k1, 'p1');
  cache.set(k2, 'p2');
  assert.equal(cache.get(k1), 'p1');
  cache.set(k3, 'p3');
  assert.equal(cache.get(k1), 'p1');
  assert.equal(cache.get(k2), undefined);
  assert.equal(cache.get(k3), 'p3');
});
