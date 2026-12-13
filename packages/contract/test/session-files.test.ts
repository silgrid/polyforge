import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesMime, sessionMarker, type Mime } from '@polyforge/contract/host';

test('native sessions and terminals use the same preview owner key', () => {
  assert.equal(sessionMarker, 'PF_STATION_SESSION');
});

test('image signatures match only their declared type, including both GIF versions', () => {
  const vectors: [Mime, Buffer][] = [
    ['image/png', Buffer.from('89504e470d0a1a0a', 'hex')],
    ['image/jpeg', Buffer.from('ffd8ff', 'hex')],
    ['image/gif', Buffer.from('GIF87a')],
    ['image/gif', Buffer.from('GIF89a')],
    ['image/webp', Buffer.from('RIFF1234WEBP')],
  ];
  for (const [type, bytes] of vectors) {
    for (const [mime] of vectors) assert.equal(matchesMime(bytes, mime), type === mime);
    assert.equal(matchesMime(bytes.subarray(0, -1), type), false);
  }
  assert.equal(matchesMime(Buffer.from('xxxx1234WEBP'), 'image/webp'), false);
});
