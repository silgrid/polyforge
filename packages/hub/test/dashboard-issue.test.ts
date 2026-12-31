import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hubReadIssue } from '@polyforge/hub';

test('hubReadIssue maps 404 and 405 to old without error fields', () => {
  assert.deepEqual(hubReadIssue({ code: 'HTTP-404', unavailable: '无法读取。', detail: '404 not found' }), {
    reason: 'old',
  });
  assert.deepEqual(hubReadIssue({ code: 'HTTP-405', unavailable: '无法读取。', detail: 'method not allowed' }), {
    reason: 'old',
  });
});

test('hubReadIssue maps *-401 codes to keyRejected with fixed message', () => {
  assert.deepEqual(
    hubReadIssue({ code: 'AUTH-401', unavailable: '无法读取。', detail: 'AUTH-401: invalid key' }),
    {
      reason: 'keyRejected',
      error: 'AIHub 拒绝了此主机保存的密钥。',
      code: 'AUTH-401',
      detail: 'AUTH-401: invalid key',
    },
  );
  assert.deepEqual(
    hubReadIssue({ code: 'HTTP-401', unavailable: '无法读取。' }),
    {
      reason: 'keyRejected',
      error: 'AIHub 拒绝了此主机保存的密钥。',
      code: 'HTTP-401',
    },
  );
});

test('hubReadIssue maps other failures to unavailable and omits empty code or detail', () => {
  assert.deepEqual(
    hubReadIssue({ code: 'HTTP-503', unavailable: '无法读取此 AIHub 的工单。', detail: 'down' }),
    {
      reason: 'unavailable',
      error: '无法读取此 AIHub 的工单。',
      code: 'HTTP-503',
      detail: 'down',
    },
  );
  assert.deepEqual(
    hubReadIssue({ code: '', unavailable: '无法读取此 AIHub 的全队协作数据。', detail: 'connection refused' }),
    {
      reason: 'unavailable',
      error: '无法读取此 AIHub 的全队协作数据。',
      detail: 'connection refused',
    },
  );
  assert.deepEqual(
    hubReadIssue({ unavailable: '无法读取。', detail: '' }),
    {
      reason: 'unavailable',
      error: '无法读取。',
    },
  );
});
