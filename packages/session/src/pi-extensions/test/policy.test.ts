import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  actionsVersion, compilePiSession, expandActions, normalize, piReadOnlyTools, presets, type Access, type PiPolicyConfig,
} from '../../access/index.ts';
import { isWithin } from '../common.ts';
import { parseCommandSegments } from '../policy/guard-rules.ts';
import { matchWith } from '../policy/match.ts';
import {
  BLOCKED, actingTools, bundleReadOnlyTools, commandTools, fileTools, judge, parsePolicy, realTarget, reasons, toolPath,
  type PolicyConfig, type Verdict,
} from '../policy/policy.ts';
import { BG_TOOL_NAMES } from '../bg-tasks/protocol.ts';
import { SUBAGENT_TOOLS } from '../subagents/index.ts';

const T = { timeout: 10_000 };

const fromHarness = (config: PiPolicyConfig): PolicyConfig => config;
type SameKeys = [keyof PolicyConfig] extends [keyof PiPolicyConfig] ? [keyof PiPolicyConfig] extends [keyof PolicyConfig] ? true : false : false;
const sameKeys: SameKeys = true;
void fromHarness; void sameKeys;

const cwd = '/work/repo';
const where = { cwd, home: '/home/u', realpath: (path: string) => path, lstat: () => { throw Object.assign(new Error('none'), { code: 'ENOENT' }); } };

function policyOf(access: Partial<Access>, root = cwd): PolicyConfig {
  const compiled = compilePiSession(normalize({ ...presets['allow-all'], ...access }), { cwd: root });
  assert.ok(compiled.policy, 'a point other than allow-all compiles to a policy');
  return parsePolicy(JSON.stringify(compiled.policy));
}

const blocked = (verdict: Verdict): string => {
  assert.equal(verdict.kind, 'block', JSON.stringify(verdict));
  return (verdict as { reason: string }).reason;
};

test('parsePolicy reads every soft point harness compiles, presets and the single dimensions', T, () => {
  const points: Partial<Access>[] = [
    presets.ask, presets.guard, { autonomy: 'edits' }, { files: 'workspace' }, { files: 'read-only' }, { network: 'off' },
    { deny: ['push', 'cmd:make deploy'] }, { confirm: ['install'], deny: ['destructive'] },
  ];
  for (const point of points) {
    const compiled = compilePiSession(normalize({ ...presets['allow-all'], ...point }), { cwd, readOnlyTools: ['bg_status'] });
    assert.ok(compiled.policy, JSON.stringify(point));
    assert.deepEqual(parsePolicy(JSON.stringify(compiled.policy)), compiled.policy, JSON.stringify(point));
  }
  assert.equal(compilePiSession(presets['allow-all'], { cwd }).policy, undefined);
});

test('parsePolicy refuses anything else: Pi then does not start', T, () => {
  const good = compilePiSession(presets.guard, { cwd }).policy!;
  const bad: [string, unknown][] = [
    ['not JSON', '{'],
    ['an array', []],
    ['an unknown key', { ...good, extra: 1 }],
    ['a missing key', (({ deny: _deny, ...rest }) => rest)(good)],
    ['a later version', { ...good, version: 2 }],
    ['an invalid autonomy', { ...good, autonomy: 'auto' }],
    ['unknown tools allowed', { ...good, unknownTools: 'allow' }],
    ['workspace without a root', { ...good, writeRoots: [] }],
    ['a relative root', { ...good, writeRoots: ['repo'] }],
    ['any with roots', { ...good, files: 'any', writeRoots: [cwd] }],
    ['read-only with a root', { ...good, files: 'read-only', writeRoots: [cwd] }],
    ['an action without globs', { ...good, confirm: [{ action: 'push', globs: [] }] }],
    ['a non-string read-only tool', { ...good, readOnlyTools: ['read', 3] }],
  ];
  assert.throws(() => parsePolicy(undefined), /Invalid PF_PI_POLICY: missing/);
  assert.throws(() => parsePolicy(''), /Invalid PF_PI_POLICY: missing/);
  for (const [what, value] of bad) {
    assert.throws(() => parsePolicy(typeof value === 'string' ? value : JSON.stringify(value)), /Invalid PF_PI_POLICY/, what);
  }
});

test('a tool the policy does not know is blocked; read-only tools pass; a writing tool cannot be declared read-only', T, () => {
  const policy = policyOf(presets.guard);
  for (const tool of ['web_fetch', 'powershell', 'workspace_write', 'wf_apply_patch']) {
    assert.equal(blocked(judge(policy, tool, {}, where)), reasons.unknown(tool));
  }
  for (const tool of [...piReadOnlyTools, ...bundleReadOnlyTools]) assert.deepEqual(judge(policy, tool, {}, where), { kind: 'allow' }, tool);
  const lax = { ...policy, readOnlyTools: [...policy.readOnlyTools, 'bash', 'write'], confirm: [], deny: expandActions(['push']) };
  assert.match(blocked(judge(lax, 'bash', { command: 'git push' }, where)), /denied action push/);
  assert.match(blocked(judge(lax, 'write', { path: '/etc/x', content: '' }, where)), /outside/);
});

test('every Bundle tool is classified: none falls to the unknown-tool block', T, () => {
  const known = new Set([...Object.keys(commandTools), ...Object.keys(fileTools), ...actingTools, ...bundleReadOnlyTools]);
  for (const tool of [...BG_TOOL_NAMES, ...SUBAGENT_TOOLS]) assert.ok(known.has(tool), tool);
  assert.deepEqual([...known].filter(tool => !['bash', 'edit', 'write'].includes(tool)).sort(), [...BG_TOOL_NAMES, ...SUBAGENT_TOOLS].sort());
});

test('MCP: codemode itself passes and each tool its script calls is judged; an MCP tool asks unless full, reading resources never does', T, () => {
  const ask = policyOf(presets.ask);
  const readOnly = policyOf({ files: 'read-only' });
  const lookup = 'mcp__good__lookup';
  assert.deepEqual(judge(ask, lookup, { q: 'x' }, where), { kind: 'confirm', title: `pi 请求使用 ${lookup}`, message: '{"q":"x"}' });
  assert.equal(judge(policyOf({ autonomy: 'edits' }), lookup, {}, where).kind, 'confirm');
  assert.deepEqual(judge(policyOf(presets.guard), lookup, {}, where), { kind: 'allow' });
  assert.deepEqual(judge(readOnly, lookup, {}, where), { kind: 'allow' });
  for (const policy of [ask, policyOf(presets.guard), readOnly]) {
    for (const tool of ['codemode', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']) {
      assert.deepEqual(judge(policy, tool, {}, where), { kind: 'allow' }, tool);
    }
  }
  for (const tool of ['edit', 'write']) assert.equal(blocked(judge(readOnly, tool, { path: 'a.ts' }, where)), reasons.readOnly());
});

test('deny blocks a command with the fixed reason; confirm asks first and names what it hit (bash and bg_run alike)', T, () => {
  const policy = policyOf({ confirm: ['push'], deny: ['destructive', 'cmd:make deploy'] });
  for (const tool of ['bash', 'bg_run']) {
    const reason = blocked(judge(policy, tool, { command: 'cd out && rm -rf build' }, where));
    assert.equal(reason, reasons.denied('destructive', 'rm -rf build'));
    assert.ok(reason.startsWith(`${BLOCKED}: `));
    assert.equal(blocked(judge(policy, tool, { command: 'make deploy' }, where)), reasons.denied('cmd:make deploy', 'make deploy'));
    assert.match(blocked(judge(policy, tool, { command: 'git push; git clean -fdx' }, where)), /denied action destructive/);
    assert.deepEqual(judge(policy, tool, { command: 'git push origin main' }, where), {
      kind: 'confirm', title: `pi 请求使用 ${tool}`, message: 'git push origin main\n需确认的动作：push（git push origin main）',
    });
    assert.deepEqual(judge(policy, tool, { command: 'git status && make' }, where), { kind: 'allow' });
    assert.equal(blocked(judge(policy, tool, {}, where)), reasons.input(tool, 'command'));
  }
});

test('an approval carries the whole command, path or arguments', T, () => {
  const ask = policyOf({ autonomy: 'ask', confirm: ['push'] });
  const command = `git push\n${'echo a line of the script\n'.repeat(130)}`, path = `src/${'deep/'.repeat(100)}a.ts`, q = 'x'.repeat(3000);
  assert.deepEqual(judge(ask, 'bash', { command: command.slice(9) }, where), { kind: 'confirm', title: 'pi 请求使用 bash', message: command.slice(9) });
  assert.ok((judge(ask, 'bash', { command }, where) as { message: string }).message.startsWith(`${command}\n需确认的动作：push`));
  assert.deepEqual(judge(ask, 'write', { path, content: '' }, where), { kind: 'confirm', title: 'pi 请求使用 write', message: path });
  const lookup = 'mcp__docs__lookup';
  assert.deepEqual(judge(ask, lookup, { q }, where), { kind: 'confirm', title: `pi 请求使用 ${lookup}`, message: JSON.stringify({ q }) });
});

test('autonomy: edits asks before a command and an acting tool, ask before an edit too; full asks for neither', T, () => {
  const edits = policyOf({ autonomy: 'edits' });
  const ask = policyOf({ autonomy: 'ask' });
  const full = policyOf({ network: 'off' });
  const write = { path: 'src/a.ts', content: 'x' };
  assert.equal(judge(edits, 'bash', { command: 'ls' }, where).kind, 'confirm');
  assert.equal(judge(edits, 'bg_run', { command: 'sleep 1' }, where).kind, 'confirm');
  assert.equal(judge(edits, 'write', write, where).kind, 'allow');
  assert.equal(judge(edits, 'edit', { path: 'src/a.ts', edits: [] }, where).kind, 'allow');
  assert.deepEqual(judge(ask, 'write', write, where), { kind: 'confirm', title: 'pi 请求使用 write', message: 'src/a.ts' });
  assert.equal(judge(ask, 'bash', { command: 'ls' }, where).kind, 'confirm');
  for (const tool of actingTools) {
    assert.equal(judge(edits, tool, { agent_id: 'a' }, where).kind, 'confirm', tool);
    assert.equal(judge(ask, tool, { agent_id: 'a' }, where).kind, 'confirm', tool);
    assert.deepEqual(judge(full, tool, { agent_id: 'a' }, where), { kind: 'allow' }, tool);
  }
  assert.deepEqual(judge(full, 'bash', { command: 'git push' }, where), { kind: 'allow' });
  assert.deepEqual(judge(full, 'write', { path: '/anywhere/x', content: '' }, where), { kind: 'allow' });
});

test('files workspace: a write whose real target is outside the cwd is blocked, before any confirmation', T, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'policy-files-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const outside = join(root, 'outside');
  await mkdir(join(repo, 'src'), { recursive: true });
  await mkdir(outside);
  await writeFile(join(outside, 'target.txt'), 'x');
  await symlink(outside, join(repo, 'escape'));
  await symlink(join(outside, 'target.txt'), join(repo, 'link.txt'));
  await symlink(join(outside, 'missing.txt'), join(repo, 'dangling.txt'));
  const home = join(root, 'home');
  const here = { cwd: repo, home };
  const policy = policyOf({ autonomy: 'ask', files: 'workspace' }, repo);
  for (const path of ['src/a.ts', join(repo, 'new/dir/b.ts'), '@src/c.ts', `file://${repo}/d.ts`]) {
    assert.equal(judge(policy, 'write', { path, content: '' }, here).kind, 'confirm', path);
  }
  for (const path of ['../outside/x', join(outside, 'y'), 'escape/z', 'link.txt', '~/notes.txt', '/etc/passwd']) {
    assert.equal(blocked(judge(policy, 'write', { path, content: '' }, here)), reasons.outside(path), path);
    assert.equal(blocked(judge(policy, 'edit', { path, edits: [] }, here)), reasons.outside(path), path);
  }
  assert.equal(blocked(judge(policy, 'write', { path: 'dangling.txt', content: '' }, here)), reasons.unresolved('dangling.txt'));
  assert.equal(blocked(judge(policy, 'write', { content: '' }, here)), reasons.input('write', 'path'));
  await symlink(repo, join(root, 'repo-link'));
  const viaLink = policyOf({ files: 'workspace' }, join(root, 'repo-link'));
  assert.equal(judge(viaLink, 'write', { path: 'src/e.ts', content: '' }, { cwd: join(root, 'repo-link'), home }).kind, 'allow');
});

test('a directory is not within itself, yet a write root itself may be written', T, () => {
  for (const [path, within] of [[cwd, false], [`${cwd}/`, false], [`${cwd}/a`, true], [`${cwd}/..a`, true], ['/work', false], [`${cwd}-2`, false]] as const) {
    assert.equal(isWithin(cwd, path), within, path);
  }
  const policy = policyOf({ files: 'workspace' });
  assert.deepEqual(judge(policy, 'write', { path: cwd }, where), { kind: 'allow' });
  assert.deepEqual(judge(policy, 'write', { path: '/work' }, where), { kind: 'block', reason: reasons.outside('/work') });
});

test('files read-only: every file write is blocked; commands stay (soft)', T, () => {
  const policy = policyOf({ files: 'read-only' });
  assert.equal(blocked(judge(policy, 'write', { path: 'a', content: '' }, where)), reasons.readOnly());
  assert.equal(blocked(judge(policy, 'edit', { path: 'a', edits: [] }, where)), reasons.readOnly());
  assert.deepEqual(judge(policy, 'bash', { command: 'touch a' }, where), { kind: 'allow' });
});

test('toolPath resolves as Pi\'s edit and write do: @, ~, file://, unicode spaces, relative to the cwd', T, () => {
  assert.equal(toolPath('a/b.ts', '/w', '/h'), '/w/a/b.ts');
  assert.equal(toolPath('@a.ts', '/w', '/h'), '/w/a.ts');
  assert.equal(toolPath('~', '/w', '/h'), '/h');
  assert.equal(toolPath('~/x', '/w', '/h'), '/h/x');
  assert.equal(toolPath('~x', '/w', '/h'), '/w/~x');
  assert.equal(toolPath('file:///tmp/x', '/w', '/h'), '/tmp/x');
  assert.equal(toolPath('a b', '/w', '/h'), '/w/a b');
  assert.equal(toolPath('../../etc', '/w/r', '/h'), '/etc');
});

test('realTarget: an existing path\'s real path, else the nearest existing ancestor\'s plus the rest', T, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'policy-real-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'a'));
  await symlink(join(root, 'a'), join(root, 'l'));
  await writeFile(join(root, 'f'), '');
  assert.equal(realTarget(join(root, 'a')), join(root, 'a'));
  assert.equal(realTarget(join(root, 'l', 'x', 'y')), join(root, 'a', 'x', 'y'));
  assert.equal(realTarget(join(root, 'f', 'x')), undefined);
  await symlink(join(root, 'loop'), join(root, 'loop'));
  assert.equal(realTarget(join(root, 'loop')), undefined);
});

test('the shared command fixture: the extension\'s copies hit exactly the fixture\'s classes, and deny blocks exactly those', T, () => {
  const fixture = JSON.parse(readFileSync(new URL('../../../test/fixtures/access-commands.json', import.meta.url), 'utf8')) as {
    actionsVersion: number; cases: { command: string; hits: string[] }[];
  };
  assert.equal(fixture.actionsVersion, actionsVersion);
  const all = expandActions(['push', 'destructive', 'install']);
  const policy = policyOf({ deny: ['push', 'destructive', 'install'] });
  for (const { command, hits } of fixture.cases) {
    assert.deepEqual(matchWith(parseCommandSegments, command, all).map(hit => hit.action), hits, JSON.stringify(command));
    const verdict = judge(policy, 'bash', { command }, where);
    if (hits.length) assert.match(blocked(verdict), new RegExp(`denied action ${hits[0]} `), JSON.stringify(command));
    else assert.deepEqual(verdict, { kind: 'allow' }, JSON.stringify(command));
  }
});
