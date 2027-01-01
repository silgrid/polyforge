import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hubReadIssue } from '@polyforge/hub';

test('an AIHub without the route is old, and its refusal is never described as a failure', () => {
  for (const code of ['HTTP-404', 'HTTP-405']) {
    assert.deepEqual(hubReadIssue(code, () => assert.fail('described')), { reason: 'old' });
  }
});

test('hubReadIssue maps *-401 codes to keyRejected with fixed message', () => {
  assert.deepEqual(
    hubReadIssue('AUTH-401', () => ({ unavailable: '无法读取。', detail: 'AUTH-401: invalid key' })),
    {
      reason: 'keyRejected',
      error: 'AIHub 拒绝了此主机保存的密钥。',
      code: 'AUTH-401',
      detail: 'AUTH-401: invalid key',
    },
  );
  assert.deepEqual(
    hubReadIssue('HTTP-401', () => ({ unavailable: '无法读取。' })),
    {
      reason: 'keyRejected',
      error: 'AIHub 拒绝了此主机保存的密钥。',
      code: 'HTTP-401',
    },
  );
});

test('hubReadIssue maps other failures to unavailable and omits empty code or detail', () => {
  assert.deepEqual(
    hubReadIssue('HTTP-503', () => ({ unavailable: '无法读取此 AIHub 的工单。', detail: 'down' })),
    {
      reason: 'unavailable',
      error: '无法读取此 AIHub 的工单。',
      code: 'HTTP-503',
      detail: 'down',
    },
  );
  assert.deepEqual(
    hubReadIssue('', () => ({ unavailable: '无法读取此 AIHub 的全队协作数据。', detail: 'connection refused' })),
    {
      reason: 'unavailable',
      error: '无法读取此 AIHub 的全队协作数据。',
      detail: 'connection refused',
    },
  );
  assert.deepEqual(
    hubReadIssue(undefined, () => ({ unavailable: '无法读取。', detail: '' })),
    {
      reason: 'unavailable',
      error: '无法读取。',
    },
  );
});
