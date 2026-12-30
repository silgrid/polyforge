import { runFile, spawnGrouped } from '@polyforge/kernel';
import { ExitError, keptAliveSsh, runGit, stallLimits } from '../taskrepo/index.ts';
import type { Repo } from './snapshot.ts';

const ANSWER_MS = 60_000;
const DOING: Record<string, string> = { 'ls-remote': '查远端', fetch: '拉代码', push: '推送' };

const answerLimit = (command: string, [first]: string[]) => command === 'gh' || first === 'ls-remote' ? ANSWER_MS : undefined;

function failure(repo: Repo, command: string, args: string[], began: number, late: boolean, stderr: string, end: string) {
  const detail = stderr.trim() || (late ? '' : end);
  const silent = late || /too slow|timed out|timeout|not responding/i.test(detail);
  const doing = command === 'gh' ? '访问 GitHub ' : DOING[args[0]!];
  const waited = silent ? `时对方没有回应，等了 ${Math.round((Date.now() - began) / 1000)} 秒，已停下，可以重跑` : '失败';
  return new Error(`仓库 ${repo.name} ${doing}${waited}（${command} ${args.slice(0, args[0] === 'pr' ? 2 : 1).join(' ')}）${detail && `：${detail}`}`);
}

async function userEnv(repo: Repo) {
  const { env } = process;
  if (env.GIT_SSH_COMMAND || env.GIT_SSH) return env;
  const own = await runFile('git', ['-C', repo.dir, 'config', '--get', 'core.sshCommand'], { timeoutMs: 10_000, env });
  return own.stdout ? env : { ...env, GIT_SSH_COMMAND: keptAliveSsh };
}

export async function hardenedRemote(repo: Repo, signal: AbortSignal | undefined, ...args: string[]) {
  const began = Date.now();
  const result = await runGit(repo.dir, { signal, timeoutMs: answerLimit('git', args) }, ...args);
  if (!result.err) return;
  signal?.throwIfAborted();
  throw failure(repo, 'git', args, began, result.err instanceof ExitError && result.err.signalCode !== null, result.stderr, result.err.message);
}

export async function userRemote(repo: Repo, command: 'git' | 'gh', args: string[], signal: AbortSignal) {
  const env = command === 'git' ? await userEnv(repo) : process.env;
  signal.throwIfAborted();
  const began = Date.now();
  const run = spawnGrouped(command, command === 'git' ? [...stallLimits, ...args] : args,
    { cwd: repo.dir, env, stdio: ['ignore', 'pipe', 'pipe'], timeoutMs: answerLimit(command, args), killMs: 2000 });
  let stdout = '', stderr = '';
  run.child.stdout!.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  run.child.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  signal.addEventListener('abort', run.stop, { once: true });
  const { code, error } = await run.ended;
  signal.removeEventListener('abort', run.stop);
  if (code === 0) return stdout.trim();
  signal.throwIfAborted();
  throw Object.assign(failure(repo, command, args, began, run.timedOut, stderr, error?.message ?? `exit ${code}`), { code, stdout, stderr });
}
