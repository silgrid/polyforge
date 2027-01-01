// carries: skills/agent-authoring/SKILL.md, skills/polyforge/verbs/agent-format.md
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fakeStation, repoRoot, runPf } from './helpers.ts';

const skill = readFileSync(join(repoRoot, 'skills/agent-authoring/SKILL.md'), 'utf8');
const format = readFileSync(join(repoRoot, 'skills/polyforge/verbs/agent-format.md'), 'utf8');
const commands = [...new Set(Array.from((skill + '\n' + format).matchAll(/(?:^|`)(pf [^`\n]+)/gm), ([, command]) => command!.trim()))];
const helpCommands = commands.filter((command) => command.startsWith('pf help') && !command.startsWith('pf help here'));
const asks: Record<string, string> = {
  'pf help here': 'GET /host/here',
  'pf agent start': 'POST /agent/open', 'pf agent stop': 'POST /agent/stop', 'pf agent draft': 'POST /agent/draft', 'pf agent list': 'GET /agent/list',
  'pf agent templates': 'GET /agent/templates',
  'pf msg send': 'POST /msg/local/send', 'pf msg reply': 'POST /msg/local/reply', 'pf msg done': 'POST /msg/local/done',
  'pf queue': 'GET /aihub/api/v1/work-items', 'pf file create': 'POST /aihub/api/v1/work-items', 'pf ops exclusive': 'POST /ops/exclusive',
  'pf recall': 'GET /aihub/api/v1/memories/search', 'pf remember': 'POST /aihub/api/v1/memories', 'pf step plan': 'git rev-parse',
};

const emptyHere = JSON.stringify({
  projects: { items: [] },
  harnesses: { items: [] },
  agents: { items: [{ id: 'x', name: 'x', note: '', source: 'custom', callable: false, onDuty: false, models: [], timers: [], topics: [] }] },
  skills: { items: [] },
  workflows: { items: [] },
  automations: { items: [] },
  topics: { items: [] },
});

test('every command of the authoring skill is one pf reads and carries out, and its static help commands ask nobody', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'skill-')), seen = new Set<string>();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['x', 'prompt.md', 'agent.json']) writeFileSync(join(dir, name), '{}');
  for (const command of commands.filter((command) => !helpCommands.includes(command))) {
    const action = Object.keys(asks).find(name => command.startsWith(name));
    assert.ok(action, command);
    seen.add(action);
    const station = await fakeStation(({ path }) => ({ body: path.startsWith('/host/here') ? emptyHere : '{}' }));
    const line = command.replace('<种类>', 'agent').replace('<目录>', '.').replace(/<[^>]*地址>/g, 'agent:x@localhost').replace(/<[^>]*>/g, 'x').replace(/-- x$/, '-- true');
    const argv = execFileSync('bash', ['-c', `printf '%s\\0' ${line.slice(3)}`], { cwd: dir, encoding: 'utf8' }).split('\0').slice(0, -1);
    const { stderr } = await runPf(argv, { PF_DAEMON_SOCKET: station.socket }, { cwd: dir });
    await station.close();
    if (action === 'pf step plan') assert.ok(stderr.startsWith(`pf: ${asks[action]}`), stderr);
    else assert.ok(station.seen.some(({ method, path }) => `${method} ${path.split('?')[0]}` === asks[action]), `${command}\n${stderr}`);
  }
  assert.ok(helpCommands.length > 0, 'the authoring skill runs pf help to find the host capabilities it needs');
  const helpStation = await fakeStation(() => ({ body: '{}' }));
  t.after(() => helpStation.close());
  for (const command of helpCommands) {
    const argv = command.split(' ').slice(1);
    const result = await runPf(argv, { PF_DAEMON_SOCKET: helpStation.socket }, { cwd: dir });
    assert.equal(result.code, 0, `${command}\n${result.stderr}`);
    assert.equal(result.stderr, '', command);
  }
  assert.deepEqual(helpStation.seen, []);
  assert.deepEqual(Object.keys(asks).filter(action => !seen.has(action)), []);
});
