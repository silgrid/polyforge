// Antigravity's side of its account: `agy login`, its `--status` and `agy logout`.
import { spawn } from 'node:child_process';
import type { AccountEntry } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import { agyCommandEnv } from '../../runtime/proc/env.ts';
import { antigravityQuota } from '../quota/antigravity.ts';
import { commandSignIn, notStarted, runCommand } from './command-sign-in.ts';
import { notFound, unavailable, type AccountProvider } from './sign-in.ts';

const name = 'Antigravity';
const loginHostRe = /(?:^|\.)(?:antigravity\.google|google\.com)$/;
const sensitiveParamRe = /token|secret|password|credential|api_?key/i;

function official({ hostname, searchParams }: URL): boolean {
  return loginHostRe.test(hostname) &&
    [...searchParams.keys()].every(key => !sensitiveParamRe.test(key) && searchParams.getAll(key).length === 1) &&
    searchParams.get('response_type') === 'code' && Boolean(searchParams.get('redirect_uri')) && Boolean(searchParams.get('state'));
}

const unknown: AccountEntry[] = [{ id: 'default', state: 'unknown', reason: '无法读取 Antigravity 账号状态。' }];

/** The status command's exit code says it (0 signed in, 1 signed out); its output is ignored. */
function fromCode(code: unknown): AccountEntry[] {
  if (code === 0) return [{ id: 'default', state: 'signed-in' }];
  if (code === 1) return [{ id: 'default', state: 'signed-out' }];
  return notStarted(code) ? unavailable(name) : unknown;
}

type Reading = { kill(): void; stale: boolean; result: Promise<AccountEntry[]> };

/** `select`: the Antigravity command to run; none when it answers undefined. */
export function antigravityProvider(select: () => string | undefined): AccountProvider {
  let reading: Reading | undefined;
  let signingOut: Promise<void> | undefined;

  function read(signal: AbortSignal): Promise<AccountEntry[]> {
    // One asked for during a sign-out reads the state after it.
    if (signingOut) return signingOut.catch(() => {}).then(() => read(signal));
    if (reading) return reading.result;
    const binary = select();
    if (!binary || signal.aborted) return Promise.resolve(unavailable(name));
    const { kill, result } = runCommand(binary, ['login', '--status'], { env: agyCommandEnv(), timeout: 5000, signal });
    const run: Reading = { kill, stale: false, result: result.then(({ code }) => {
      if (reading === run) reading = undefined;
      return run.stale ? unknown : fromCode(code);
    }) };
    reading = run;
    return run.result;
  }

  return {
    name, read,
    signIn(report) {
      const binary = select();
      if (!binary) throw failure(503, notFound(name));
      const child = spawn(binary, ['login', '--no-browser'], {
        env: { ...agyCommandEnv(), BROWSER: '/bin/false', TERM: 'dumb', NO_COLOR: '1' }, stdio: ['pipe', 'pipe', 'ignore'],
      });
      return commandSignIn(report, { name, child, official, force: 'SIGKILL', stop: () => { child.stdin.end(); child.kill('SIGTERM'); } });
    },
    async signOut(signal) {
      const binary = select();
      if (!binary) throw failure(503, notFound(name));
      // A status read before the sign-out must not answer with the account just signed out.
      if (reading) {
        reading.stale = true;
        reading.kill();
        reading = undefined;
      }
      signingOut = runCommand(binary, ['logout'], { env: agyCommandEnv(), timeout: 10_000, signal }).result.then(({ code }) => {
        signingOut = undefined;
        if (code !== 0) throw failure(502, `无法退出 ${name} 登录。`);
      });
      return signingOut;
    },
    quota: antigravityQuota(select),
  };
}
