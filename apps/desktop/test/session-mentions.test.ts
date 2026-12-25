// carries: packages/ui/src/session/session-mentions.ts apps/pf/src/kernel/** apps/pf/src/verbs/msg/**
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mentionBlock } from '@polyforge/ui/session/model';

const pf = new URL('../../pf/src/main.ts', import.meta.url).href;

test('pf takes the command a message names for each chosen session, with and without an AIHub\'s name', { timeout: 60_000 }, t => {
  const home = mkdtempSync(join(tmpdir(), 'mention-pf-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = '00000000-0000-4000-8000-000000000001';
  const block = mentionBlock([{ name: 'a', place: '本机', address: `agent:${id}@localhost` },
    { name: 'b', place: '我的 dev', address: `agent:${id}@aihub`, profile: 'work' }]);
  const commands = [...block.matchAll(/`pf ([^`]+)`/g)].map(([, words]) => words.split(' '));
  // A model copies the command as it stands and leaves out what it does not name.
  assert.deepEqual(commands.map(words => words.at(-2)), ['--text', '--text']);
  assert.equal(commands.length, 2);
  for (const words of commands) {
    const { stderr } = spawnSync(process.execPath, ['--conditions=source', '--input-type=module', '-e',
      `const { main } = await import(${JSON.stringify(pf)}); await main(process.argv.slice(1));`, '--', ...words.slice(0, -1), 'hi'],
    { encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH } });
    // The arguments are read; only the host that would send it is missing.
    assert.match(stderr, /msg\/local\/send.*daemon\.sock/, words.join(' '));
  }
});
