// The compilers' goldens (polyforge#286 dev.31 AUTH-CORE; auth-model §2.1–§2.3, §4.2): every preset on both
// harnesses (argv, --settings JSON, the Pi policy extension's input), the step compilers on both harnesses, and the
// byte-for-byte promise — allow-all and an undeclared step leave today's argv exactly as it is.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AccessError, actionGlobs, applyClaudeStep, compileClaudeSession, compileClaudeStep, compilePiSession, compilePiStep,
  normalize, piSessionTools, presets,
  type Access, type ClaudeSessionCompiled, type PiSessionCompiled, type PresetId,
} from '../../src/access/index.ts';
import { ClaudeStepTools, claudeIsolationSettings, claudeToolArgs } from '../../src/runtime/spawn/index.ts';

const T = { timeout: 30_000 };
const bash = (globs: readonly string[]) => globs.map(g => `Bash(${g})`);
const prompts = ['--permission-prompts', 'host', '--permission-prompt-tool', 'stdio'];

// Claude's permission prompts stay on stdio without --settings.
const dev30ClaudeNoProfile = ['--permission-mode', 'bypassPermissions', ...prompts];
const dev30ClaudeProfile = ['--permission-mode', 'default', ...prompts];
// Must agree with nativeTools in src/adapters/pi.ts.
const dev30PiNativeTools = ['read', 'bash', 'grep', 'find', 'ls', 'edit', 'write', 'ask_question'];

const guardAsk = bash([...actionGlobs.push, ...actionGlobs.destructive]);
const guardSettings = JSON.stringify({ permissions: { blockWritesOutsideWorkingDirectories: true, ask: guardAsk } });

test('Claude session goldens: the presets', T, () => {
  const want: Record<PresetId, ClaudeSessionCompiled> = {
    'allow-all': { permissionMode: 'bypassPermissions', args: dev30ClaudeNoProfile },
    ask: { permissionMode: 'default', args: dev30ClaudeProfile },
    guard: { permissionMode: 'bypassPermissions',
      permissions: { blockWritesOutsideWorkingDirectories: true, ask: guardAsk },
      args: [...dev30ClaudeNoProfile, '--settings', guardSettings] },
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
    ['edits', normalize({ autonomy: 'edits' }), { permissionMode: 'acceptEdits' }],
    ['read-only, network off, deny and confirm', normalize({
      autonomy: 'ask', files: 'read-only', network: 'off', confirm: ['install', 'cmd:make deploy *'], deny: ['push'],
    }), {
      permissionMode: 'default',
      permissions: {
        deny: ['Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'mcp__*', ...bash(actionGlobs.push)],
        ask: [...bash(actionGlobs.install), 'Bash(make deploy *)'],
      },
    }],
    ['an action both confirmed and denied is denied only', normalize({ confirm: ['push', 'install'], deny: ['push'] }), {
      permissionMode: 'bypassPermissions',
      permissions: { deny: bash(actionGlobs.push), ask: bash(actionGlobs.install) },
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

test('Pi session goldens: the presets', T, () => {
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
  };
  for (const [id, golden] of Object.entries(want)) assert.deepEqual(compilePiSession(presets[id as PresetId], { cwd }), golden, id);
  assert.deepEqual(piSessionTools, dev30PiNativeTools);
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
  assert.throws(() => compileClaudeStep({ files: 'read-only' }, { capsuleDir: '/data/caps/a(b)' }), AccessError);
});

test('compileClaudeStep(undefined) and an all-default declaration leave today\'s step argv byte for byte (claudespawn.ts)', T, () => {
  const base = { settings: claudeIsolationSettings, tools: ClaudeStepTools };
  for (const access of [undefined, {}, { files: 'any', network: 'off', deny: [] }] as const) {
    const claude = compileClaudeStep(access, { capsuleDir: '/data/caps/wi-1' });
    assert.deepEqual(claude, { harness: 'claude', addTools: [] }, JSON.stringify(access));
    const applied = applyClaudeStep(base, claude);
    assert.equal(applied.settings, claudeIsolationSettings);
    assert.equal(applied.tools, ClaudeStepTools);
    assert.deepEqual(claudeToolArgs(applied.tools), claudeToolArgs(ClaudeStepTools));
    assert.deepEqual(compilePiStep(access, { capsuleDir: '/data/caps/wi-1' }), { harness: 'pi' }, JSON.stringify(access));
  }
});

test('compileClaudeStep: read-only, workspace, network open and deny (auth-model §2.3)', T, () => {
  const ctx = { capsuleDir: '/data/caps/wi-1/' };
  const base = { settings: claudeIsolationSettings, tools: ClaudeStepTools };
  const ro = compileClaudeStep({ files: 'read-only', deny: ['push'] }, ctx);
  assert.deepEqual(ro, { harness: 'claude', addTools: [],
    permissions: { deny: ['Edit(//data/caps/wi-1/repos/**)', ...bash(actionGlobs.push)] } });
  assert.deepEqual(applyClaudeStep(base, ro), {
    tools: ClaudeStepTools,
    settings: JSON.stringify({ enabledPlugins: { 'cc-plugin-agents-md@builtin': false },
      permissions: { deny: ['Edit(//data/caps/wi-1/repos/**)', ...bash(actionGlobs.push)] } }),
  });
  const ws = compileClaudeStep({ files: 'workspace', network: 'open' }, ctx);
  assert.deepEqual(ws, { harness: 'claude', addTools: ['WebFetch', 'WebSearch'],
    permissions: { blockWritesOutsideWorkingDirectories: true } });
  assert.deepEqual(applyClaudeStep(base, ws), {
    tools: 'Bash,Read,Edit,Write,Glob,Grep,TodoWrite,Agent,WebFetch,WebSearch',
    settings: '{"enabledPlugins":{"cc-plugin-agents-md@builtin":false},"permissions":{"blockWritesOutsideWorkingDirectories":true}}',
  });
  // merged into a settings JSON that already carries permissions: lists joined without repeats
  assert.deepEqual(applyClaudeStep({ settings: '{"permissions":{"deny":["Bash(x)"]}}', tools: 'Bash' },
    compileClaudeStep({ deny: ['cmd:x', 'cmd:y'] }, ctx)),
  { settings: '{"permissions":{"deny":["Bash(x)","Bash(y)"]}}', tools: 'Bash' });
  for (const capsuleDir of ['data/caps/wi-1', '/data/caps/*', '/data/caps/a(b)']) {
    assert.throws(() => compileClaudeStep({ files: 'read-only' }, { capsuleDir }), AccessError, capsuleDir);
  }
});

test('compilePiStep: PF_STEP_ACCESS for files and deny; network open changes nothing (no web tool, the shell reaches out)', T, () => {
  const ctx = { capsuleDir: '/data/caps/wi-1' };
  assert.deepEqual(compilePiStep({ network: 'open' }, ctx), { harness: 'pi' });
  const ro = compilePiStep({ files: 'read-only', network: 'open', deny: ['push'] }, ctx);
  const roPolicy = { version: 1, actionsVersion: 1, files: 'read-only', writeRoots: null, readOnlyRoots: ['/data/caps/wi-1/repos'],
    deny: [{ action: 'push', globs: actionGlobs.push }] };
  assert.deepEqual(ro, { harness: 'pi', policy: roPolicy, env: JSON.stringify(roPolicy) });
  const ws = compilePiStep({ files: 'workspace' }, ctx);
  const wsPolicy = { version: 1, actionsVersion: 1, files: 'workspace', writeRoots: ['/data/caps/wi-1'], readOnlyRoots: [], deny: [] };
  assert.deepEqual(ws, { harness: 'pi', policy: wsPolicy, env: JSON.stringify(wsPolicy) });
  const deny = compilePiStep({ deny: ['cmd:docker push *'] }, ctx);
  assert.equal(deny.env, JSON.stringify({ version: 1, actionsVersion: 1, files: 'any', writeRoots: null, readOnlyRoots: [],
    deny: [{ action: 'cmd:docker push *', globs: ['docker push *'] }] }));
  assert.throws(() => compilePiStep({ files: 'workspace' }, { capsuleDir: 'rel' }), AccessError);
});
