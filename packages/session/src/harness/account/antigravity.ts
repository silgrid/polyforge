// Antigravity's side of its accounts: `agy login`, its `--status` and `agy logout`, each run on one account's own login
// (agy-account.ts).
import { spawn } from 'node:child_process';
import type { AccountEntry } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import { agyAccountArgs, createAgyAccountDir } from '../../agy-account.ts';
import { agyCommandEnv } from '../../runtime/proc/env.ts';
import { antigravityQuota } from '../quota/antigravity.ts';
import { commandSignIn, notStarted, runCommand } from './command-sign-in.ts';
import { savedAccounts, saveAccounts } from './saved.ts';
import { notFound, type AccountProvider } from './sign-in.ts';

const name = 'Antigravity';
const loginHostRe = /(?:^|\.)(?:antigravity\.google|google\.com)$/;
const sensitiveParamRe = /token|secret|password|credential|api_?key/i;

function official({ hostname, searchParams }: URL): boolean {
  return loginHostRe.test(hostname) &&
    [...searchParams.keys()].every(key => !sensitiveParamRe.test(key) && searchParams.getAll(key).length === 1) &&
    searchParams.get('response_type') === 'code' && Boolean(searchParams.get('redirect_uri')) && Boolean(searchParams.get('state'));
}

type Status = Omit<AccountEntry, 'id'>;
const unknown: Status = { state: 'unknown', reason: '无法读取 Antigravity 账号状态。' };
const unavailable: Status = { state: 'unavailable', reason: notFound(name) };

/** The status command's exit code says it (0 signed in, 1 signed out); its output is ignored. */
function fromCode(code: unknown): Status {
  if (code === 0) return { state: 'signed-in' };
  if (code === 1) return { state: 'signed-out' };
  return notStarted(code) ? unavailable : unknown;
}

type Reading = { kill(): void; stale: boolean; result: Promise<Status> };

/** `select`: the Antigravity command to run; none when it answers undefined. `state`: the host's state directory. */
export function antigravityProvider(select: () => string | undefined, state: string): AccountProvider {
  const readings = new Map<string, Reading>();
  let signingOut: Promise<void> | undefined;

  function status(account: string, signal: AbortSignal): Promise<Status> {
    // One asked for during a sign-out reads the state after it.
    if (signingOut) return signingOut.catch(() => {}).then(() => status(account, signal));
    const reading = readings.get(account);
    if (reading) return reading.result;
    const binary = select();
    if (!binary || signal.aborted) return Promise.resolve(unavailable);
    const { kill, result } = runCommand(binary, [...agyAccountArgs(account), 'login', '--status'],
      { env: agyCommandEnv(), timeout: 5000, signal });
    const run: Reading = { kill, stale: false, result: result.then(({ code }) => {
      if (readings.get(account) === run) readings.delete(account);
      return run.stale ? unknown : fromCode(code);
    }) };
    readings.set(account, run);
    return run.result;
  }

  return {
    name,
    read: (signal, ids) => Promise.all(ids.map(async id => ({ id, ...await status(id, signal) }))),
    signIn(report, account) {
      const binary = select();
      if (!binary) throw failure(503, notFound(name));
      const child = spawn(binary, [...agyAccountArgs(account), 'login', '--no-browser'], {
        env: { ...agyCommandEnv(), BROWSER: '/bin/false', TERM: 'dumb', NO_COLOR: '1' }, stdio: ['pipe', 'pipe', 'ignore'],
      });
      return commandSignIn(report, { name, child, official, force: 'SIGKILL', stop: () => { child.stdin.end(); child.kill('SIGTERM'); } });
    },
    async signOut(signal, account) {
      const binary = select();
      if (!binary) throw failure(503, notFound(name));
      // A status read before the sign-out must not answer with the account just signed out.
      const reading = readings.get(account);
      if (reading) {
        reading.stale = true;
        reading.kill();
        readings.delete(account);
      }
      const { result } = runCommand(binary, [...agyAccountArgs(account), 'logout'], { env: agyCommandEnv(), timeout: 10_000, signal });
      signingOut = result.then(({ code }) => {
        signingOut = undefined;
        if (code !== 0) throw failure(502, `无法退出 ${name} 登录。`);
      });
      return signingOut;
    },
    several: {
      load: () => savedAccounts(state, 'antigravity'),
      save: accounts => saveAccounts(state, 'antigravity', accounts),
      create: createAgyAccountDir,
    },
    quota: antigravityQuota(select),
  };
}
