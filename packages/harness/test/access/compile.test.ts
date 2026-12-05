// The compilers' goldens (polyforge#286 dev.31 AUTH-CORE; auth-model §2.1–§2.3, §4.2): every preset on both
// harnesses (argv, --settings JSON, the Pi policy extension's input), the step compiler on both harnesses, and the
// byte-for-byte promise — allow-all and an undeclared step leave today's argv exactly as it is.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AccessError, actionGlobs, applyClaudeStep, claudeEchoMismatches, compileClaudeSession, compilePiSession, compileStep,
  normalize, piSessionTools, presets,
  type Access, type ClaudeSessionCompiled, type PiSessionCompiled, type PresetId,
} from '@polyforge/harness/access';
import { ClaudeStepTools, claudeIsolationSettings, claudeToolArgs } from '@polyforge/pf-engine/runtime/spawn';

const T = { timeout: 30_000 };
const bash = (globs: readonly string[]) => globs.map(g => `Bash(${g})`);
const prompts = ['--permission-prompts', 'host', '--permission-prompt-tool', 'stdio'];

// dev.30's Claude session argv: apps/workstation/service/adapters/claude.ts:240-242 (dev.30 b655eeda) —
// `'--permission-mode', profile ? 'default' : 'bypassPermissions', '--permission-prompts', 'host',
// '--permission-prompt-tool', 'stdio'`, no --settings.
const dev30ClaudeNoProfile = ['--permission-mode', 'bypassPermissions', ...prompts];
const dev30ClaudeProfile = ['--permission-mode', 'default', ...prompts];
// dev.30's Pi native tool list: apps/workstation/service/adapters/pi.ts:50 (nativeTools).
const dev30PiNativeTools = ['read', 'bash', 'grep', 'find', 'ls', 'edit', 'write', 'ask_question'];

const guardAsk = bash([...actionGlobs.push, ...actionGlobs.destructive]);
const guardSettings = JSON.stringify({ permissions: { blockWritesOutsideWorkingDirectories: true, ask: guardAsk } });

test('Claude session goldens: the five presets', T, () => {
  const want: Record<PresetId, ClaudeSessionCompiled> = {
    'allow-all': { permissionMode: 'bypassPermissions', args: dev30ClaudeNoProfile,
      expect: { permissionMode: 'bypassPermissions', absentTools: [] } },
    ask: { permissionMode: 'default', args: dev30ClaudeProfile, expect: { permissionMode: 'default', absentTools: [] } },
    guard: { permissionMode: 'bypassPermissions',
      permissions: { blockWritesOutsideWorkingDirectories: true, ask: guardAsk },
      args: [...dev30ClaudeNoProfile, '--settings', guardSettings],
      expect: { permissionMode: 'bypassPermissions', absentTools: [] } },
    workspace: { restricted: 'workspace', permissionMode: 'default', args: dev30ClaudeProfile,
      expect: { permissionMode: 'default', absentTools: [] } },
    'read-only': { restricted: 'read-only', permissionMode: 'default', args: dev30ClaudeProfile,
      expect: { permissionMode: 'default', absentTools: [] } },
  };
  for (const [id, golden] of Object.entries(want)) assert.deepEqual(compileClaudeSession(presets[id as PresetId]), golden, id);
});

test('Claude session: allow-all and dev.30 confirm keep dev.30\'s argv byte for byte', T, () => {
  assert.deepEqual(compileClaudeSession(presets['allow-all']).args, dev30ClaudeNoProfile);
  // dev.30 Claude confirm migrates to the ask preset (auth-model §3.2 T1)
  assert.deepEqual(compileClaudeSession(presets.ask).args, dev30ClaudeProfile);
});

test('Claude session: each soft value lands where auth-model §2.1 puts it', T, () => {
  const cases: [string, Access, Omit<ClaudeSessionCompiled, 'args'>][] = [
    ['edits', normalize({ autonomy: 'edits' }),
      { permissionMode: 'acceptEdits', expect: { permissionMode: 'acceptEdits', absentTools: [] } }],
    ['read-only, network off, deny and confirm', normalize({
      autonomy: 'ask', files: 'read-only', network: 'off', confirm: ['install', 'cmd:make deploy *'], deny: ['push'],
    }), {
      permissionMode: 'default',
      permissions: {
        deny: ['Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'mcp__*', ...bash(actionGlobs.push)],
        ask: [...bash(actionGlobs.install), 'Bash(make deploy *)'],
      },
      expect: { permissionMode: 'default', absentTools: ['Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'mcp__*'] },
    }],
    ['an action both confirmed and denied is denied only', normalize({ confirm: ['push', 'install'], deny: ['push'] }), {
      permissionMode: 'bypassPermissions',
      permissions: { deny: bash(actionGlobs.push), ask: bash(actionGlobs.install) },
      expect: { permissionMode: 'bypassPermissions', absentTools: [] },
    }],
  ];
  for (const [name, access, want] of cases) {
    const got = compileClaudeSession(access);
    const { args, ...rest } = got;
    assert.deepEqual(rest, want, name);
    const settings = want.permissions ? ['--settings', JSON.stringify({ permissions: want.permissions })] : [];
    assert.deepEqual(args, ['--permission-mode', want.permissionMode, ...prompts, ...settings], name);
  }
});

test('Claude session: a hard point keeps the existing restricted profile and compiles no rule', T, () => {
  const got = compileClaudeSession(normalize({ autonomy: 'ask', files: 'workspace', network: 'off', enforce: 'hard', deny: ['push'] }));
  assert.deepEqual(got, { restricted: 'workspace', permissionMode: 'default', args: dev30ClaudeProfile,
    expect: { permissionMode: 'default', absentTools: [] } });
  assert.throws(() => compileClaudeSession(normalize({ enforce: 'hard' })), AccessError);
});

test('claudeEchoMismatches: the init frame must echo the mode and lack every removed tool', T, () => {
  const expect = compileClaudeSession(normalize({ autonomy: 'edits', files: 'read-only', network: 'off' })).expect;
  assert.deepEqual(claudeEchoMismatches(expect, { permissionMode: 'acceptEdits', tools: ['Bash', 'Read', 'Glob'] }), []);
  assert.deepEqual(claudeEchoMismatches(expect, { permissionMode: 'default', tools: ['Bash', 'Edit', 'mcp__srv__x', 'WebFetch'] }),
    ['permissionMode', 'Edit', 'WebFetch', 'mcp__srv__x']);
  assert.deepEqual(claudeEchoMismatches(expect, { permissionMode: 'acceptEdits' }), ['tools']);
  assert.deepEqual(claudeEchoMismatches(compileClaudeSession(presets['allow-all']).expect, { permissionMode: 'bypassPermissions' }), []);
});

test('Pi session goldens: the five presets, and dev.30 Pi confirm', T, () => {
  const cwd = '/work/proj';
  const readOnlyTools = ['read', 'grep', 'find', 'ls', 'ask_question'];
  const policy = (a: Partial<NonNullable<PiSessionCompiled['policy']>>) => ({
    version: 1 as const, actionsVersion: 1, autonomy: 'full' as const, files: 'any' as const, writeRoots: null,
    network: 'open' as const, confirm: [], deny: [], readOnlyTools, unknownTools: 'deny' as const, ...a,
  });
  const want: Record<PresetId, PiSessionCompiled> = {
    'allow-all': { tools: dev30PiNativeTools },
    ask: { tools: dev30PiNativeTools, policy: policy({ autonomy: 'ask' }) },
    guard: { tools: dev30PiNativeTools, policy: policy({
      files: 'workspace', writeRoots: [cwd],
      confirm: [{ action: 'push', globs: actionGlobs.push }, { action: 'destructive', globs: actionGlobs.destructive }],
    }) },
    workspace: { restricted: 'workspace', tools: [] },
    'read-only': { restricted: 'read-only', tools: [] },
  };
  for (const [id, golden] of Object.entries(want)) assert.deepEqual(compilePiSession(presets[id as PresetId], { cwd }), golden, id);
  assert.deepEqual(piSessionTools, dev30PiNativeTools);
  // dev.30 Pi confirm migrates to {ask, workspace, off, hard} (OD-AM4) and keeps its restricted profile
  assert.deepEqual(compilePiSession(normalize({ autonomy: 'ask', files: 'workspace', network: 'off', enforce: 'hard' }), { cwd }),
    { restricted: 'confirm', tools: [] });
  // edits has no shell to ask about under hard: the workspace profile; read-only never writes: the read-only profile
  assert.deepEqual(compilePiSession(normalize({ autonomy: 'edits', files: 'workspace', network: 'off', enforce: 'hard' }), { cwd }),
    { restricted: 'workspace', tools: [] });
  assert.deepEqual(compilePiSession(normalize({ autonomy: 'ask', files: 'read-only', network: 'off', enforce: 'hard' }), { cwd }),
    { restricted: 'read-only', tools: [] });
});

test('Pi session: read-only drops edit and write; every non-allow-all point loads the policy; the extensions\' read-only tools join', T, () => {
  const got = compilePiSession(normalize({ files: 'read-only', network: 'off', deny: ['cmd:git push *', 'push'] }),
    { cwd: '/w', readOnlyTools: ['bg_status', 'read', 'bg_output'] });
  assert.deepEqual(got, {
    tools: ['read', 'bash', 'grep', 'find', 'ls', 'ask_question'],
    policy: {
      version: 1, actionsVersion: 1, autonomy: 'full', files: 'read-only', writeRoots: [], network: 'off', confirm: [],
      deny: [{ action: 'push', globs: actionGlobs.push }, { action: 'cmd:git push *', globs: ['git push *'] }],
      readOnlyTools: ['read', 'grep', 'find', 'ls', 'ask_question', 'bg_status', 'bg_output'], unknownTools: 'deny',
    },
  });
  assert.ok(compilePiSession(normalize({ network: 'off' }), { cwd: '/w' }).policy);
  assert.throws(() => compilePiSession(presets.guard, { cwd: 'relative/dir' }), AccessError);
});

test('Pi session: the write root is the cwd as a plain absolute path, metacharacters and all (the policy compares real paths, never a glob)', T, () => {
  for (const [cwd, root] of [['/workspace/demo (2)', '/workspace/demo (2)'], ['/w/a[b]{c}*?\\d', '/w/a[b]{c}*?\\d'], ['/workspace/x/', '/workspace/x'],
    ['/workspace/./y/../z', '/workspace/z']]) {
    assert.deepEqual(compilePiSession(presets.guard, { cwd }).policy?.writeRoots, [root], cwd);
  }
  assert.throws(() => compilePiSession(presets.guard, { cwd: 'demo (2)' }), AccessError);
  assert.throws(() => compilePiSession(presets.guard, { cwd: '/w/a\u0000b' }), AccessError);
  // Claude's path rules keep refusing them: there they would read as pattern syntax
  assert.throws(() => compileStep({ files: 'read-only' }, 'claude', { capsuleDir: '/data/caps/a(b)' }), AccessError);
});

test('compileStep(undefined) and an all-default declaration leave today\'s step argv byte for byte (claudespawn.ts)', T, () => {
  const base = { settings: claudeIsolationSettings, tools: ClaudeStepTools };
  for (const access of [undefined, {}, { files: 'any', network: 'off', deny: [] }] as const) {
    const claude = compileStep(access, 'claude', { capsuleDir: '/data/caps/wi-1' });
    assert.deepEqual(claude, { harness: 'claude', addTools: [], degraded: [] }, JSON.stringify(access));
    const applied = applyClaudeStep(base, claude);
    assert.equal(applied.settings, claudeIsolationSettings);
    assert.equal(applied.tools, ClaudeStepTools);
    assert.deepEqual(claudeToolArgs(applied.tools), claudeToolArgs(ClaudeStepTools));
    assert.deepEqual(compileStep(access, 'pi', { capsuleDir: '/data/caps/wi-1' }), { harness: 'pi', degraded: [] }, JSON.stringify(access));
  }
});

test('compileStep on Claude: read-only, workspace, network open and deny (auth-model §2.3)', T, () => {
  const ctx = { capsuleDir: '/data/caps/wi-1/' };
  const base = { settings: claudeIsolationSettings, tools: ClaudeStepTools };
  const ro = compileStep({ files: 'read-only', deny: ['push'] }, 'claude', ctx);
  assert.deepEqual(ro, { harness: 'claude', addTools: [], degraded: [],
    permissions: { deny: ['Edit(//data/caps/wi-1/repos/**)', ...bash(actionGlobs.push)] } });
  assert.deepEqual(applyClaudeStep(base, ro), {
    tools: ClaudeStepTools,
    settings: JSON.stringify({ enabledPlugins: { 'cc-plugin-agents-md@builtin': false },
      permissions: { deny: ['Edit(//data/caps/wi-1/repos/**)', ...bash(actionGlobs.push)] } }),
  });
  const ws = compileStep({ files: 'workspace', network: 'open' }, 'claude', ctx);
  assert.deepEqual(ws, { harness: 'claude', addTools: ['WebFetch', 'WebSearch'], degraded: [],
    permissions: { blockWritesOutsideWorkingDirectories: true } });
  assert.deepEqual(applyClaudeStep(base, ws), {
    tools: 'Bash,Read,Edit,Write,Glob,Grep,TodoWrite,Agent,WebFetch,WebSearch',
    settings: '{"enabledPlugins":{"cc-plugin-agents-md@builtin":false},"permissions":{"blockWritesOutsideWorkingDirectories":true}}',
  });
  // merged into a settings JSON that already carries permissions: lists joined without repeats
  assert.deepEqual(applyClaudeStep({ settings: '{"permissions":{"deny":["Bash(x)"]}}', tools: 'Bash' },
    compileStep({ deny: ['cmd:x', 'cmd:y'] }, 'claude', ctx)),
  { settings: '{"permissions":{"deny":["Bash(x)","Bash(y)"]}}', tools: 'Bash' });
  for (const capsuleDir of ['data/caps/wi-1', '/data/caps/*', '/data/caps/a(b)']) {
    assert.throws(() => compileStep({ files: 'read-only' }, 'claude', { capsuleDir }), AccessError, capsuleDir);
  }
});

test('compileStep on Pi: PF_STEP_ACCESS for files and deny; network open is degraded and recorded (OD-WD10)', T, () => {
  const ctx = { capsuleDir: '/data/caps/wi-1' };
  const open = compileStep({ network: 'open' }, 'pi', ctx);
  assert.deepEqual(open, { harness: 'pi', degraded: [{ key: 'network', value: 'open', reason: 'step-pi-network-open' }] });
  const ro = compileStep({ files: 'read-only', network: 'open', deny: ['push'] }, 'pi', ctx);
  const roPolicy = { version: 1, actionsVersion: 1, files: 'read-only', writeRoots: null, readOnlyRoots: ['/data/caps/wi-1/repos'],
    deny: [{ action: 'push', globs: actionGlobs.push }] };
  assert.deepEqual(ro, { harness: 'pi', policy: roPolicy, env: JSON.stringify(roPolicy),
    degraded: [{ key: 'network', value: 'open', reason: 'step-pi-network-open' }] });
  const ws = compileStep({ files: 'workspace' }, 'pi', ctx);
  const wsPolicy = { version: 1, actionsVersion: 1, files: 'workspace', writeRoots: ['/data/caps/wi-1'], readOnlyRoots: [], deny: [] };
  assert.deepEqual(ws, { harness: 'pi', policy: wsPolicy, env: JSON.stringify(wsPolicy), degraded: [] });
  const deny = compileStep({ deny: ['cmd:docker push *'] }, 'pi', ctx);
  assert.equal(deny.env, JSON.stringify({ version: 1, actionsVersion: 1, files: 'any', writeRoots: null, readOnlyRoots: [],
    deny: [{ action: 'cmd:docker push *', globs: ['docker push *'] }] }));
  assert.throws(() => compileStep({ files: 'workspace' }, 'pi', { capsuleDir: 'rel' }), AccessError);
});
