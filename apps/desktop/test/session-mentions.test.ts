// carries: packages/ui/src/session/session-mentions.ts apps/pf/src/kernel/** apps/pf/src/verbs/msg/**
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { LocalAgent } from '@polyforge/contract/host';
import { agentMentions, aihubWord, localMentions, mentionBlock, mentionMatches, visibleLocalMentions } from '@polyforge/ui/session/model';

const pf = new URL('../../pf/src/main.ts', import.meta.url).href;

test('pf takes the command a message names for each chosen session and agent, with and without an AIHub\'s name', { timeout: 60_000 }, t => {
  const home = mkdtempSync(join(tmpdir(), 'mention-pf-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = '00000000-0000-4000-8000-000000000001';
  const block = mentionBlock([{ name: 'a', place: '本机', address: `agent:${id}@localhost` },
    { name: 'b', place: '我的 dev', address: `agent:${id}@aihub`, profile: 'work' }, { agent: 'review', name: '代码审查' }]);
  const commands = [...block.matchAll(/`pf ([^`]+)`/g)].map(([, words]) => words.split(' '));
  assert.deepEqual(commands.map(words => words.at(-2)), ['--text', '--text', '--text']);
  const sentTo = [/msg\/local\/send.*daemon\.sock/, /msg\/local\/send.*daemon\.sock/, /agent\/open.*daemon\.sock/];
  for (const [at, words] of commands.entries()) {
    const { stderr } = spawnSync(process.execPath, ['--conditions=source', '--input-type=module', '-e',
      `const { main } = await import(${JSON.stringify(pf)}); await main(process.argv.slice(1));`, '--', ...words.slice(0, -1), 'hi'],
    { encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH } });
    assert.match(stderr, sentTo[at], words.join(' '));
  }
});

test('a local mention marks started sessions so an empty search leaves them out until its name is typed', () => {
  const agents: LocalAgent[] = [
    { address: 'agent:old@localhost', role: 'session', session: 'old', name: '旧会话', projects: [], lastMessageAt: 10 },
    { address: 'agent:started@localhost', role: 'session', session: 'started', name: '派出去的排查', projects: [], lastMessageAt: 30, startedBy: 'self' },
    { address: 'agent:self@localhost', role: 'session', session: 'self', name: '自己', projects: [], lastMessageAt: 20 },
    { address: 'agent:new@localhost', role: 'session', session: 'new', name: '新会话', projects: [], lastMessageAt: 40 },
  ];
  const rows = localMentions(agents, 'self');
  assert.deepEqual(rows.map(({ name, started }) => ({ name, started })), [
    { name: '新会话', started: undefined },
    { name: '派出去的排查', started: true },
    { name: '旧会话', started: undefined },
  ]);
  const names = (query: string) => visibleLocalMentions(rows, query).map(row => row.name);
  assert.deepEqual(names(''), ['新会话', '旧会话']);
  assert.deepEqual(names('   '), ['新会话', '旧会话']);
  assert.deepEqual(names('派出去'), ['派出去的排查']);
  assert.deepEqual(names(''), ['新会话', '旧会话']);
});

test('an agent is found by its name, its id and its note, in the host\'s order', () => {
  const agents = [{ id: 'coder', name: '写代码', note: '在单独的工作副本里做' }, { id: 'review', name: '代码审查', note: '只看不改' },
    { id: 'plan-review', name: '审方案', note: '对照最新代码挑漏洞' }];
  const found = (query: string) => agentMentions(agents, query).map(({ agent }) => agent);
  assert.deepEqual(found(''), ['coder', 'review', 'plan-review']);
  assert.deepEqual(found('代码'), ['coder', 'review', 'plan-review']);
  assert.deepEqual(found('REVIEW'), ['review', 'plan-review']);
  assert.deepEqual(found('不改'), ['review']);
  assert.deepEqual(found('没有'), []);
});

test('a butler mention is found by both its new name and the old butler name', () => {
  assert.equal(aihubWord('启动智能体'), '#');
  assert.equal(aihubWord('#12 的启动智能体'), '#12');
  assert.equal(aihubWord('票管家'), '#');
  assert.equal(aihubWord('#12 的票管家'), '#12');
  const [row] = localMentions([
    { address: 'agent:b1@localhost', role: 'butler', session: 'b1', name: 'b1', workItem: 'demo#12', projects: ['demo'], lastMessageAt: 10 },
  ], 'self');
  assert.equal(row!.name, '#12 的启动智能体');
  for (const query of ['启动智能体', '#12 的启动智能体', '票管家', '#12 的票管家']) {
    assert.equal(mentionMatches(row!, query), true, query);
  }
});
