// The policy extension as Pi drives it (polyforge#286 dev.31 AUTH-PI; design auth-model §2.2), with a fake `pi`: the
// load refuses a missing or invalid policy, a confirmation goes through ctx.ui.confirm (RPC: extension_ui_request),
// no UI or a subagent blocks instead of asking, the startup proof carries the nonce, the digest and the tools, and a
// subagent loads the same policy (its own worktree as its write root).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compilePiSession, normalize, presets, type Access } from '@polyforge/harness/access';
import { POLICY_EXTENSION, registerPolicy, type PolicyBlock, type PolicyContext, type PolicyPi } from '../policy/index.ts';
import { POLICY_ENV, POLICY_NONCE_ENV, SUBAGENT_ENV, reasons } from '../policy/policy.ts';
import { POLICY_EXTENSION_PATH, childArgs, childEnv } from '../subagents/runtime.ts';
import { BUILTIN_PROFILES } from '../subagents/profiles.ts';

const T = { timeout: 10_000 };
const cwd = '/work/repo';
const nonce = 'nonce-0123456789abcdef';

type Handler = (event: any, ctx: PolicyContext) => unknown;

function policyText(access: Partial<Access>): string {
  return JSON.stringify(compilePiSession(normalize({ ...presets['allow-all'], ...access }), { cwd }).policy);
}

function load(env: NodeJS.ProcessEnv, tools = ['read', 'bash', 'edit', 'write']) {
  const handlers = new Map<string, Handler>();
  const pi: PolicyPi = {
    on: ((event: string, handler: Handler) => { handlers.set(event, handler); }) as PolicyPi['on'],
    getActiveTools: () => [...tools],
  };
  registerPolicy(pi, env, '/home/u');
  const asked: { title: string; message: string; signal?: AbortSignal }[] = [];
  const notes: string[] = [];
  const ctx = (answer: boolean, extra: Partial<PolicyContext> = {}): PolicyContext => ({
    cwd, mode: 'rpc', hasUI: true,
    ui: {
      notify: message => { notes.push(message); },
      confirm: async (title, message, opts) => { asked.push({ title, message, signal: opts?.signal }); return answer; },
    },
    ...extra,
  });
  const call = (toolName: string, input: unknown, context: PolicyContext) =>
    handlers.get('tool_call')!({ type: 'tool_call', toolCallId: 'call-1', toolName, input }, context) as Promise<PolicyBlock | undefined>;
  return { handlers, asked, notes, ctx, call };
}

test('the load throws without a valid policy or nonce, so Pi refuses to start', T, () => {
  const text = policyText(presets.guard);
  assert.throws(() => load({ [POLICY_NONCE_ENV]: nonce }), /Invalid PF_PI_POLICY: missing/);
  assert.throws(() => load({ [POLICY_ENV]: text }), /Invalid PF_PI_POLICY_NONCE: missing/);
  assert.throws(() => load({ [POLICY_ENV]: '{"version":1}', [POLICY_NONCE_ENV]: nonce }), /Invalid PF_PI_POLICY/);
  assert.doesNotThrow(() => load({ [POLICY_ENV]: text, [POLICY_NONCE_ENV]: nonce }));
});

test('a confirmation goes to ctx.ui.confirm with the run\'s signal: allowed runs, declined is blocked', T, async () => {
  const { asked, ctx, call } = load({ [POLICY_ENV]: policyText(presets.guard), [POLICY_NONCE_ENV]: nonce });
  const signal = new AbortController().signal;
  assert.equal(await call('bash', { command: 'git push' }, ctx(true, { signal })), undefined);
  assert.deepEqual(asked, [{ title: 'pi 请求使用 bash', message: 'git push\n需确认的动作：push（git push）', signal }]);
  assert.deepEqual(await call('bg_run', { command: 'rm -rf out' }, ctx(false)), { block: true, reason: reasons.declined('bg_run') });
  assert.equal(asked.length, 2);
  // nothing to confirm: no dialog; a block: no dialog either
  assert.equal(await call('bash', { command: 'git status' }, ctx(true)), undefined);
  assert.deepEqual(await call('write', { path: '/etc/x', content: '' }, ctx(true)), { block: true, reason: reasons.outside('/etc/x') });
  assert.deepEqual(await call('web_fetch', { url: 'x' }, ctx(true)), { block: true, reason: reasons.unknown('web_fetch') });
  assert.equal(asked.length, 2);
});

test('without a dialog-capable UI, a call that needs a confirmation is blocked and nothing is asked', T, async () => {
  const { asked, ctx, call } = load({ [POLICY_ENV]: policyText(presets.ask), [POLICY_NONCE_ENV]: nonce });
  assert.deepEqual(await call('bash', { command: 'ls' }, ctx(true, { hasUI: false })), { block: true, reason: reasons.noUi('bash') });
  assert.deepEqual(await call('edit', { path: 'a', edits: [] }, ctx(true, { hasUI: false })), { block: true, reason: reasons.noUi('edit') });
  assert.equal(await call('read', { path: 'a' }, ctx(true, { hasUI: false })), undefined);
  assert.deepEqual(asked, []);
});

test('in a subagent no one answers a dialog: a call that needs one is blocked with the go-back reason', T, async () => {
  const { asked, ctx, call } = load({ [POLICY_ENV]: policyText(presets.guard), [POLICY_NONCE_ENV]: nonce, [SUBAGENT_ENV]: '1' });
  const result = await call('bash', { command: 'git push origin main' }, ctx(true));
  assert.deepEqual(result, { block: true, reason: reasons.subagent('bash') });
  assert.match(result!.reason, /subagent cannot ask for/);
  assert.match(result!.reason, /main session/);
  assert.equal(await call('bash', { command: 'npm test' }, ctx(true)), undefined);
  assert.deepEqual(asked, []);
});

test('the startup proof: one notify in RPC mode with the nonce, the policy\'s SHA-256, the active tools and hasUI', T, async () => {
  const text = policyText({ autonomy: 'edits', deny: ['push'] });
  const tools = ['read', 'bash', 'grep', 'find', 'ls', 'edit', 'write', 'ask_question', 'bg_run'];
  const { handlers, notes, ctx } = load({ [POLICY_ENV]: text, [POLICY_NONCE_ENV]: nonce }, tools);
  await handlers.get('session_start')!({ type: 'session_start' }, ctx(true));
  assert.equal(notes.length, 1);
  assert.deepEqual(JSON.parse(notes[0]!), {
    polyforgeExtension: POLICY_EXTENSION, nonce, digest: createHash('sha256').update(text).digest('hex'), tools, hasUI: true,
  });
  // outside RPC (a terminal pi) nothing is announced
  await handlers.get('session_start')!({ type: 'session_start' }, ctx(true, { mode: 'tui' }));
  assert.equal(notes.length, 1);
});

test('a subagent of a session under a policy loads it too (-e) with the same policy; without one its argv stays as it was', T, () => {
  const profile = BUILTIN_PROFILES.get('explore')!;
  const base = { sessionDir: '/d/s/a', agentId: 'a', profile, model: 'p/m', thinking: 'off' };
  const plain = childArgs(base);
  assert.equal(plain.includes('-e'), false);
  const governed = childArgs({ ...base, policy: POLICY_EXTENSION_PATH });
  assert.deepEqual(governed.filter(arg => !plain.includes(arg)), ['-e', POLICY_EXTENSION_PATH]);
  assert.ok(governed.includes('--no-extensions'), 'an explicit -e still loads under --no-extensions');
  assert.equal(POLICY_EXTENSION_PATH, fileURLToPath(new URL('../policy/index.ts', import.meta.url)));
  const text = policyText(presets.guard);
  assert.deepEqual(childEnv({ PATH: '/bin', [POLICY_ENV]: text, [POLICY_NONCE_ENV]: nonce }),
    { PATH: '/bin', [POLICY_ENV]: text, [POLICY_NONCE_ENV]: nonce, [SUBAGENT_ENV]: '1' });
});

test('a subagent in its own worktree may write there instead of the parent\'s directory; read-only and anywhere stay as they are', T, () => {
  const worktree = '/station/.polyforge-worktrees/repo-12345678/sub';
  const workspace = JSON.parse(childEnv({ [POLICY_ENV]: policyText(presets.guard) }, worktree)[POLICY_ENV]!);
  assert.deepEqual(workspace, { ...JSON.parse(policyText(presets.guard)), writeRoots: [worktree] });
  for (const access of [{ files: 'read-only' as const }, { autonomy: 'ask' as const }]) {
    const text = policyText(access);
    assert.equal(childEnv({ [POLICY_ENV]: text }, worktree)[POLICY_ENV], text, JSON.stringify(access));
  }
  // a policy that does not read goes on unchanged: the child then refuses to load it
  assert.equal(childEnv({ [POLICY_ENV]: '{' }, worktree)[POLICY_ENV], '{');
  assert.equal(childEnv({}, worktree)[POLICY_ENV], undefined);
});
