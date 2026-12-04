// carries: v0.3.0/client/src/renderer/session-place.ts
// The 「工作空间 · 主机」 line over the composer (owner 2026-12-03): a tailnet name shows its first label only; the full
// name stays in the line's title.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sessionPlace, shortHostName } from '../src/renderer/session-place.ts';

test('a tailnet (ts.net) name shows its first label only, with or without a port, a trailing dot or capitals', () => {
  assert.equal(shortHostName('polyforge-gcp-dev.tailaf005a.ts.net'), 'polyforge-gcp-dev');
  assert.equal(shortHostName('polyforge-gcp-dev.tailaf005a.ts.net:8443'), 'polyforge-gcp-dev');
  assert.equal(shortHostName('polyforge-gcp-dev.tailaf005a.ts.net.'), 'polyforge-gcp-dev');
  assert.equal(shortHostName('Mac-Mini.TailAF005A.TS.NET'), 'Mac-Mini');
});

test('an IP address, a name outside ts.net and a plain label are shown as they are', () => {
  for (const name of ['100.101.102.103', '100.101.102.103:8443', '[fd7a:115c:a1e0::1]:8443', 'fd7a:115c:a1e0::1', '127.0.0.1:4624',
    'dev.example.com', 'ts.net', 'tailaf005a.ts.net.example.com', 'polyforge-gcp-dev', '本机', '开发工作机', ''])
    assert.equal(shortHostName(name), name, name);
});

test('the place line: the project (or 普通对话) and the short host; its title the full host and the working directory', () => {
  assert.deepEqual(sessionPlace({ project: 'polyforge', workstation: 'polyforge-gcp-dev.tailaf005a.ts.net' }, '/data/work', 'pi'),
    { text: 'polyforge · polyforge-gcp-dev', title: 'polyforge · polyforge-gcp-dev.tailaf005a.ts.net\n/data/work' });
  assert.deepEqual(sessionPlace({ workstation: '100.101.102.103:8443' }, '', 'pi'),
    { text: '普通对话 · 100.101.102.103:8443', title: '普通对话 · 100.101.102.103:8443' });
  // Without a location (an embedded panel's own session): the working directory, else the harness.
  assert.deepEqual(sessionPlace(undefined, '/data/work', 'pi'), { text: '/data/work', title: '/data/work' });
  assert.deepEqual(sessionPlace(undefined, '', 'Claude Code'), { text: 'Claude Code', title: 'Claude Code' });
});
