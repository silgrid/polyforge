import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readlink, rename, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { groupStopper, writeAsync } from '@polyforge/kernel';
import { codexAccount, codexHome } from './codex-account.ts';
import { launchEnvironment } from './driver.ts';
import { MAX_FRAME_BYTES } from './adapters/shared.ts';
import { attachAcp, type AcpRequestOptions, type HarnessProcess, type Stdio, type StdioOptions } from './frame/index.ts';

export type CodexParams = Record<string, unknown>;
export type CodexFileChange = { path: string; kind: { type: string; move_path?: string | null }; diff: string };
export type CodexLimitWindow = { usedPercent: number; windowDurationMins: number | null; resetsAt: number | null };
export type CodexLimits = { primary: CodexLimitWindow | null; secondary: CodexLimitWindow | null };
export type CodexItem = { type: string; id: string; changes?: CodexFileChange[]; [field: string]: unknown };

export class CodexError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export interface CodexHandlers {
  onNotify?(method: string, params: CodexParams): void;
  /** Codex waits for the promise; undefined says the host does not know the request. */
  onRequest?(method: string, params: CodexParams): Promise<unknown> | undefined;
  onLine?(line: string): void;
}

export interface CodexRpc extends Stdio {
  call<T = CodexParams>(method: string, params?: CodexParams, options?: AcpRequestOptions): Promise<T>;
  notify(method: string, params?: CodexParams): Promise<void>;
}

const exitMs = 2000;
const setting = (key: string, value: string) => ['-c', `${key}=${value}`];
export const codexNoWebSearch = setting('web_search', '"disabled"');
/** The most any model of Codex's own list takes; Codex cuts it to what the model of the session takes. */
export const codexLargestContext = setting('model_context_window', '872000');

const stepConfig = `project_doc_max_bytes = 0

[skills]
include_instructions = false

[skills.bundled]
enabled = false
`;

async function link(target: string, path: string): Promise<void> {
  if (await readlink(path).catch(() => undefined) === target) return;
  const next = `${path}.${randomUUID()}`;
  await symlink(target, next);
  await rename(next, path);
}

/** Steps and tasks share the sign-in of the account in use and nothing else; Codex writes and locks through the two links. */
export async function codexStepHome(state: string): Promise<string> {
  const dir = join(state, 'codex-step'), { home } = codexAccount(state);
  for (const path of [dir, codexHome()]) await mkdir(path, { recursive: true, mode: 0o700 });
  await writeAsync(join(dir, 'config.toml'), Buffer.from(stepConfig), 0o600);
  for (const name of ['auth.json', 'auth.lock']) await link(join(home, name), join(dir, name));
  return dir;
}

export function codexArgs(step?: { network: 'open' | 'off' }): string[] {
  return ['app-server', ...setting('cli_auth_credentials_store', '"file"'),
    ...(step ? step.network === 'off' ? codexNoWebSearch : [] : setting('features.omit_skill_descriptions', 'false'))];
}

export function attachCodex(child: HarnessProcess, { onNotify, onRequest, onLine }: CodexHandlers, o: StdioOptions = {}): CodexRpc {
  const frames = attachAcp(child, (message, line) => {
    onLine?.(line);
    if (message.kind === 'notification') onNotify?.(message.method, message.params as CodexParams);
    if (message.kind !== 'request') return;
    const answer = onRequest?.(message.method, message.params as CodexParams);
    const answered = answer ? answer.then(result => frames.respond(message.id, result))
      : frames.fail(message.id, { code: -32601, message: `Unsupported request: ${message.method}` });
    answered.catch(() => {});
  }, { maxLineBytes: MAX_FRAME_BYTES, ...o });
  return {
    ...frames,
    notify: (method, params) => frames.notify(method, params),
    async call<T>(method: string, params: CodexParams = {}, options?: AcpRequestOptions) {
      const { error, result } = await frames.request(method, params, options).response;
      if (error) throw new CodexError(error.code, error.message);
      return result as T;
    },
  };
}

export async function codexHandshake(rpc: CodexRpc, options?: AcpRequestOptions): Promise<void> {
  await rpc.call('initialize', { clientInfo: { name: 'polyforge', title: 'Polyforge', version: '0.0.0' },
    capabilities: { experimentalApi: true } }, options);
  await rpc.notify('initialized');
}

export async function codexCall<T>(binary: string, run: (rpc: CodexRpc) => Promise<T>, { signal, timeoutMs, env, onNotify }: {
  signal?: AbortSignal; timeoutMs: number; env?: Record<string, string>; onNotify?: CodexHandlers['onNotify'];
}): Promise<T> {
  signal?.throwIfAborted();
  const child = spawn(binary, codexArgs(), { detached: true, stdio: 'pipe',
    env: launchEnvironment('codex', { kind: 'interactive', ...(env && { env }) }, process.env) });
  const stop = groupStopper(child);
  const rpc = attachCodex(child, { onNotify });
  const ended = rpc.exited.then(({ code, stderrTail }) => { throw new Error(`Codex exited (${code})${stderrTail && `: ${stderrTail}`}`); });
  const over = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  over.addEventListener('abort', () => { stop(); reject(over.reason); }, { once: true });
  try {
    return await Promise.race([ended, aborted, codexHandshake(rpc).then(() => run(rpc))]);
  } finally {
    rpc.closeInput();
    const late = setTimeout(stop, exitMs);
    await rpc.exited;
    clearTimeout(late);
  }
}
