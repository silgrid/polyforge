// carries: apps/desktop/src/renderer/session-time.ts, apps/desktop/src/shared/pi-web.ts, apps/desktop/src/shared/workstation.ts
// The sidebar's session list: its time line (pi-web's relative time) and the transport's rename, archive, seen and delete.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Connection } from '../../../packages/contract/src/index.ts';
import { PiWeb } from '../src/shared/pi-web.ts';
import { Workstation } from '../src/shared/workstation.ts';
import { absoluteTime, relativeTime } from '../src/renderer/session-time.ts';

test('the time line reads as pi-web\'s relative time, 刚刚 under a minute or ahead of this clock', () => {
  const now = Date.parse('2026-12-02T12:00:00Z');
  const ago = (ms: number) => relativeTime(now - ms, now);
  assert.deepEqual([ago(0), ago(59_000), ago(-30_000), ago(60_000), ago(5 * 60_000), ago(59 * 60_000)],
    ['刚刚', '刚刚', '刚刚', '1分钟前', '5分钟前', '59分钟前']);
  assert.deepEqual([ago(3_600_000), ago(23 * 3_600_000), ago(24 * 3_600_000), ago(45 * 86_400_000)], ['1小时前', '23小时前', '1天前', '45天前']);
  const at = new Date(2026, 0, 2, 3, 4, 5).getTime();
  assert.equal(absoluteTime(at), '2026-01-02 03:04:05');
});

test('the transport lists names, archive marks and message times, and renames, archives, marks seen and deletes for good', async () => {
  const requests: { method: string; url: string; body?: unknown }[] = [];
  const replies: [number, unknown][] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ method: init?.method ?? 'GET', url: String(url), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    const [status, body] = replies.shift() ?? [200, {}];
    return Response.json(body, { status });
  };
  const workstation = new Workstation(origin => new PiWeb(origin, true, fetch as typeof globalThis.fetch), () => {});
  replies.push([200, { enabled: false, authenticated: true }], [200, { sessions: [
    { id: 's1', cwd: '/workspace', harness: 'pi', general: true, name: '发布检查', archived: false, lastMessageAt: 1_000, seenAt: 900 },
    { id: 's2', cwd: '/workspace', harness: 'pi', general: true, name: '旧会话', archived: true, lastMessageAt: 'soon', seenAt: -1 },
  ], defaultCwd: '/workspace' }], [200, { harnesses: [{ id: 'pi', state: 'ready' }, { id: 'claude', state: 'ready' }] }]);
  const connected = await workstation.call('connect', { address: 'https://station.test', auth: 'none', password: '' });
  assert.ok(connected.ok);
  const { key, list } = connected.value as Connection;
  assert.deepEqual(list.sessions.map(row => [row.title, row.archived, row.lastMessageAt, row.seenAt]),
    [['发布检查', false, 1_000, 900], ['旧会话', true, undefined, undefined]], 'a time that is no epoch ms is left out');

  replies.push([200, { ok: true, sessionId: 's1', name: '改名', archived: false }]);
  assert.deepEqual(await workstation.call('renameSession', { key, id: 's1', name: ' 改名 ' }), { ok: true, value: '改名' });
  assert.deepEqual(requests.at(-1), { method: 'PATCH', url: 'https://station.test/api/sessions/s1', body: { name: ' 改名 ' } });
  replies.push([409, { error: '会话正在运行，不能归档。', ok: false, outcome: 'refused' }]);
  assert.deepEqual(await workstation.call('archiveSession', { key, id: 's1', archived: true }),
    { ok: false, error: '会话正在运行，不能归档。', outcome: 'refused' });
  replies.push([200, { ok: true, sessionId: 's1', name: '改名', archived: true }]);
  assert.deepEqual(await workstation.call('archiveSession', { key, id: 's1', archived: true }), { ok: true, value: undefined });
  assert.deepEqual(requests.at(-1), { method: 'PATCH', url: 'https://station.test/api/sessions/s1', body: { archived: true } });
  // The transport holds it archived at once: it is read only, with no request to the host.
  const sent = requests.length;
  assert.deepEqual(await workstation.call('harnessOptions', { key, id: 's1' }), { ok: false, error: '归档会话无法调整模型与 Effort。' });
  assert.equal(requests.length, sent);

  assert.deepEqual(await workstation.call('markSessionSeen', { key, id: 's1', at: 0 }), { ok: false, error: '已读位置无效。' });
  replies.push([200, { ok: true, sessionId: 's1', name: '改名', archived: true, seenAt: 1_000 }]);
  assert.deepEqual(await workstation.call('markSessionSeen', { key, id: 's1', at: 1_000 }), { ok: true, value: undefined });
  assert.deepEqual(requests.at(-1), { method: 'PATCH', url: 'https://station.test/api/sessions/s1', body: { seenAt: 1_000 } });

  replies.push([200, { ok: true, sessionId: 's2' }]);
  assert.deepEqual(await workstation.call('deleteSessionWithHistory', { key, id: 's2' }), { ok: true, value: undefined });
  assert.deepEqual(requests.at(-1), { method: 'POST', url: 'https://station.test/api/sessions/s2/delete' });
  assert.deepEqual(await workstation.call('renameSession', { key, id: 's2', name: 'x' }), { ok: false, error: '会话不在当前主机的列表中。' });
});
