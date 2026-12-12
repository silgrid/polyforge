import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NativeIntent } from '../src/shared/native-remote.ts';
import { buildHostOpArgv } from '../src/main/hostop-transport.ts';
import { ordinaryUninstallFlow } from '../src/main/native-ordinary-uninstall.ts';
import type { PromptScope } from '../src/main/native-sudo-prompt.ts';
import type { SetupChannel } from '../src/main/native-sudo-approval.ts';
import type { NativeApprovalPlan } from '../src/main/root-setup-staging.ts';
import type { ExecEnd, SshConnection } from '../src/main/ssh-session.ts';

const version = '0.3.0-rc.5', home = '/home/fixture', uid = '1000';
const target = { user: 'fixture', host: 'fixture.invalid', port: 22 };
const key = { fingerprint: 'SHA256:fixture', algorithm: 'ssh-ed25519' };
const source = { type: 'dev', sha256: 'a'.repeat(64) };
const bootId = '10000000-2000-3000-4000-500000000000';

test('ordinary uninstall sends only a separate helper exit, retries the same operation, and handles missing runtime', async () => {
  let saved: NativeIntent | null = null;
  let cursor = '', archived = false, exit: number | null = 1, approvals = 0, cleanup = 0, loseCleanup = false;
  const inputs: string[][] = [];
  const account = async () => ({ home, uid });
  const state = () => {
    const op = saved!.op;
    return JSON.stringify({ ...op, v: 1, cmd: buildHostOpArgv(op, true), phase: 'running', step: cursor, attempt: 1,
      pid: 42, pidStart: '10', bootId, source });
  };
  const ok = (stdout: string, code = 0) => ({ stdout, code, stderr: '' });
  const open: SetupChannel<NativeApprovalPlan> = async (request, argv, output) => {
    approvals++;
    assert.equal(request.target.user, target.user);
    assert.deepEqual(argv, ['/usr/bin/sudo', '-k', '-S', '-p', '', '--', '/var/lib/polyforge/host-admin/uninstall', 'apply', saved!.op.id]);
    return { async end(line) {
      assert.equal(line?.toString(), 'synthetic-input\n');
      if (exit === 0) output('stdout', Buffer.from(`polyforge-root-uninstall-completed:${saved!.op.id}:443=preserved,8443=absent\n`));
      else output('stderr', Buffer.from('discard this'));
    },
      done: Promise.resolve(exit), close() {} };
  };
  const connection = { matchesRememberedLogin: () => true, nativeSetupChannel: () => open,
    async execArgv(argv: string[], stdin: unknown) {
      assert.equal(stdin, null);
      if (argv[0] === 'readlink') return ok(`releases/${version}\n`);
      if (argv[0] === 'grep') return ok('');
      if (argv[3] === 'hostop-release') return ok(JSON.stringify({ version, source }));
      if (argv[3] === 'ordinary-cleanup') return ok('', 1);
      if (argv[3] === 'hostop-pid') return ok(`${bootId}\nabsent\n`);
      if (argv[3] === 'hostop-read') {
        const path = argv[4]!;
        if (archived && path.endsWith('.jsonl')) return ok('{"ev":"committed","step":"ordinary-cleanup","attempt":1,"t":"fixture"}\n');
        if (archived ? path.endsWith('host-op.last.json') : cursor && path.endsWith('host-op.json')) return ok(state());
        return ok('', 44);
      }
      assert.equal(argv[0], '/usr/bin/python3');
      assert.deepEqual(argv.slice(-3), [uid, home, saved!.op.id]);
      cleanup++; archived = true;
      return ok('');
    },
    async ordinaryUninstall(_home: string, _uid: string, from: string, id: string, resume: boolean, ready: () => void) {
      assert.equal(from, version); assert.equal(id, saved!.op.id); assert.equal(resume, !!cursor);
      cursor = 'ordinary-system';
      const ended = Promise.withResolvers<ExecEnd>();
      const lines: string[] = [];
      inputs.push(lines);
      ready();
      return { done: ended.promise, close() {}, write: (line: string) => lines.push(line), end() {
        if (lines[0]?.startsWith('{"code":0,')) { cursor = 'ordinary-cleanup'; archived = !loseCleanup; }
        ended.resolve({ code: archived ? 0 : 1 });
      } };
    },
  } as unknown as SshConnection;
  const flow = ordinaryUninstallFlow(connection, target, key, account, async () => saved, async intent => { saved = intent; });
  const scope = { live: () => true, signal: new AbortController().signal } as PromptScope;
  const prompt = async () => ({ kind: 'password' as const, bytes: Buffer.from('synthetic-input') });
  assert.equal(await flow.uninstall(version, scope, prompt, async () => false), false);
  assert.equal(saved, null);
  await assert.rejects(flow.uninstall(version, scope, prompt, async () => true), /重试/);
  const intent = () => saved!;
  const id = intent().op.id;
  assert.equal(intent().ordinaryUninstallUid, uid);
  assert.deepEqual(inputs, [['{"code":1,"stdout":""}\n']]);
  assert.equal((await flow.poll(intent().op as Extract<NativeIntent['op'], { kind: 'uninstall' }>, uid)).retryOperation, true);
  exit = null;
  await assert.rejects(flow.uninstall(undefined, scope, prompt, async () => true), /重试/);
  assert.deepEqual(inputs[1], []);
  assert.equal(intent().op.id, id);
  exit = 0;
  loseCleanup = true;
  await assert.rejects(flow.uninstall(undefined, scope, prompt, async () => true), /重试/);
  assert.deepEqual(inputs[2], [JSON.stringify({ code: 0, stdout: `polyforge-root-uninstall-completed:${id}:443=preserved,8443=absent\n` }) + '\n']);
  assert.equal(await flow.uninstall(undefined, scope, prompt, async () => true), true);
  assert.equal(approvals, 3);
  assert.equal(cleanup, 1);
  assert.equal(await flow.uninstall(undefined, scope, prompt, async () => true), false);
});
