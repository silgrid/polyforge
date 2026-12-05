import assert from 'node:assert/strict';
import { test } from 'node:test';
import { phoneHosts } from '../src/renderer/app-hosts.ts';
import type { AppHost, AppHostSwitchResult } from '../src/shared/client-app-bridge.ts';

const rows: AppHost[] = [
  { id: 'aaaaaaaaaaaaaaaa', name: '家里', origin: 'http://192.168.1.5:30190', current: true, status: 'online' },
  { id: 'bbbbbbbbbbbbbbbb', name: 'pf.tail1.ts.net', origin: 'https://pf.tail1.ts.net', current: false, status: 'offline', detail: '连不上主机（超时）。' },
];

test('a browser, a Mac app and an older phone app offer no phone host switcher', () => {
  assert.equal(phoneHosts({}), undefined);
  // The Mac app's bridge has workstations, not these members.
  assert.equal(phoneHosts({ workstations: {} } as never), undefined);
  // All three or none: an app with only part of them is treated as older.
  assert.equal(phoneHosts({ listHosts: async () => rows }), undefined);
  assert.equal(phoneHosts({ listHosts: async () => rows, switchHost: async () => ({ ok: true }) }), undefined);
});

test('a phone app\'s list, switch and host list go to the app as they are', async () => {
  const calls: string[] = [];
  let answer: AppHostSwitchResult = { ok: true };
  const bridge = {
    listHosts: async () => { calls.push('list'); return rows; },
    switchHost: async (id: string) => { calls.push(`switch ${id}`); return answer; },
    openHostList: () => { calls.push('open list'); },
  };
  const hosts = phoneHosts(bridge)!;
  assert.deepEqual(await hosts.list(), rows);
  assert.deepEqual(await hosts.switchTo('aaaaaaaaaaaaaaaa'), { ok: true });
  answer = { ok: false, code: 'unreachable', message: '连不上主机（连接被拒绝）。请检查网络，或确认主机正在运行。' };
  assert.deepEqual(await hosts.switchTo('bbbbbbbbbbbbbbbb'), answer);
  hosts.openList();
  assert.deepEqual(calls, ['list', 'switch aaaaaaaaaaaaaaaa', 'switch bbbbbbbbbbbbbbbb', 'open list']);
});
