import { redactedTail, runFile, spawnGrouped, urlCredentials } from '@polyforge/kernel';
import { keptAliveSsh, runGit, stallLimits } from '../taskrepo/index.ts';
import type { Repo } from './snapshot.ts';

const ANSWER_MS = 60_000;
const MAX_OUTPUT = 1024 * 1024;
const GAVE_UP = /^(fatal: unable to access .*(too slow|timed out|connection timeout|after \d{5,} ms)|error: RPC failed; curl 28 |ssh: connect to .* timed out|Connection (to .* )?timed out|Timeout, server .* not responding)/m;
const DOING: Record<string, string> = { 'ls-remote': '查远端', fetch: '拉代码', push: '推送' };

const answerLimit = (command: string, [first]: string[]) => command === 'gh' || first === 'ls-remote' ? ANSWER_MS : undefined;

function failure(repo: Repo, command: string, args: string[], began: number, late: boolean, stderr: string, end: string) {
  const detail = redactedTail(stderr, [urlCredentials]) || (late ? '' : end);
  const silent = late || GAVE_UP.test(stderr);
  const doing = command === 'gh' ? '访问 GitHub ' : DOING[args[0]!];
  const waited = silent ? `时对方没有回应，等了 ${Math.round((Date.now() - began) / 1000)} 秒，已停下，可以重跑` : '失败';
  return new Error(`仓库 ${repo.name} ${doing}${waited}（${command} ${args.slice(0, args[0] === 'pr' ? 2 : 1).join(' ')}）${detail && `：${detail}`}`);
}

async function userEnv(repo: Repo, signal: AbortSignal) {
  const { env } = process;
  if (env.GIT_SSH_COMMAND || env.GIT_SSH) return env;
  const own = await runFile('git', ['-C', repo.dir, 'config', '--get', 'core.sshCommand'], { timeoutMs: 10_000, env, signal });
  return own.stdout ? env : { ...env, GIT_SSH_COMMAND: keptAliveSsh };
}

export async function hardenedRemote(repo: Repo, signal: AbortSignal | undefined, ...args: string[]) {
  const began = Date.now(), limit = answerLimit('git', args);
  const late = limit === undefined ? undefined : AbortSignal.timeout(limit);
  const result = await runGit(repo.dir, { signal: AbortSignal.any([signal, late].filter(s => s !== undefined)) }, ...args);
  if (!result.err) return;
  signal?.throwIfAborted();
  throw failure(repo, 'git', args, began, !!late?.aborted, result.stderr, result.err.message);
}

export async function userRemote(repo: Repo, command: 'git' | 'gh', args: string[], signal: AbortSignal) {
  const env = command === 'git' ? await userEnv(repo, signal) : process.env;
  signal.throwIfAborted();
  const began = Date.now();
  const run = spawnGrouped(command, command === 'git' ? [...stallLimits, ...args] : args,
    { cwd: repo.dir, env, stdio: ['ignore', 'pipe', 'pipe'], timeoutMs: answerLimit(command, args), killMs: 2000 });
  let overflow = false;
  const [out, err] = [run.child.stdout!, run.child.stderr!].map(stream => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_OUTPUT) return void chunks.push(chunk);
      overflow = true;
      run.stop();
    });
    return () => Buffer.concat(chunks).toString();
  });
  signal.addEventListener('abort', run.stop, { once: true });
  const { code, signal: killed, error } = await run.ended;
  signal.removeEventListener('abort', run.stop);
  const stdout = out!(), stderr = err!();
  if (code === 0 && !overflow) return stdout.trim();
  signal.throwIfAborted();
  throw Object.assign(failure(repo, command, args, began, run.timedOut, overflow ? '输出超过 1 MiB，已停下' : stderr, error?.message ?? `exit ${code ?? killed}`), { code, stdout, stderr });
}
