import { spawn } from 'node:child_process';
import { closeSync, linkSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { Evidence, VersionMark } from './records.ts';

export type ScriptInput = {
  params: Record<string, string>;
  inputs?: Record<string, string>;
  dir: string;
  workspace: string;
  last?: { step: string; status: string; text: string; fields: Record<string, string> };
  context?: string;
};
export type ScriptLaunch = { scripts: string; script: string; result: string; input: ScriptInput };
export type RecordOptions = {
  cwd?: string;
  unit?: string;
  expect?: 'pass' | 'fail';
  heavy?: boolean;
  exclusive?: boolean;
  repo?: string;
};
export type RecordResult = { id: string; exit: number; log: string };
export type ScriptRequestBody =
  | ({ op: 'record.begin'; label: string; argv: string[] } & RecordOptions)
  | { op: 'record.end'; commandId: string; exit: number }
  | { op: 'records' }
  | { op: 'call'; action: string; input?: unknown }
  | { op: 'stamp' };
export type ScriptRequest = ScriptRequestBody & { id: number };
export type ScriptHostMessage =
  | { op: 'start' }
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; error: string };
export type ScriptResponse = Exclude<ScriptHostMessage, { op: 'start' }>;

const { scripts, script, result, input }: ScriptLaunch = JSON.parse(readFileSync(process.argv[2]!, 'utf8'));

let nextReq = 1;
let concluding = false;
let written = false;
let disconnected = false;
const inflight = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
const ready = Promise.withResolvers<void>();

function request<T>(payload: ScriptRequestBody): Promise<T> {
  if (!process.send || !process.connected) {
    return Promise.reject(new Error('主机通道不可用'));
  }
  const id = nextReq++;
  return new Promise<T>((resolve, reject) => {
    inflight.set(id, { resolve: value => resolve(value as T), reject });
    process.send!({ ...payload, id } as ScriptRequest, error => {
      if (!error) return;
      inflight.delete(id);
      reject(error);
    });
  });
}

function onDisconnect() {
  if (disconnected) return;
  disconnected = true;
  for (const wait of inflight.values()) wait.reject(new Error('主机通道已断开'));
  inflight.clear();
  if (written) return;
  process.on('SIGTERM', () => {});
  try { process.kill(-process.pid, 'SIGTERM'); } catch {}
  setTimeout(() => {
    try { process.kill(-process.pid, 'SIGKILL'); } catch {}
    process.exit(1);
  }, 200);
}

if (process.send) {
  process.on('message', (message: ScriptHostMessage) => {
    if ('op' in message && message.op === 'start') {
      ready.resolve();
      return;
    }
    const response = message as ScriptResponse;
    const wait = inflight.get(response.id);
    if (!wait) return;
    inflight.delete(response.id);
    if (response.ok) wait.resolve(response.value);
    else wait.reject(new Error(response.error));
  });
  process.on('disconnect', onDisconnect);
  if (!process.connected) onDisconnect();
} else {
  ready.resolve();
}

function writeResult(payload: unknown): void {
  if (disconnected) return;
  const raw = JSON.stringify(payload);
  writeFileSync(`${result}.tmp`, raw, { flush: true });
  try { linkSync(`${result}.tmp`, result); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  finally { rmSync(`${result}.tmp`); }
}

async function conclude(payload: Record<string, unknown>, exitCode: number): Promise<never> {
  if (disconnected || concluding) return new Promise<never>(() => {});
  concluding = true;
  let mark: VersionMark | undefined;
  if (process.connected) {
    try { mark = await request<VersionMark>({ op: 'stamp' }); } catch {}
  }
  if (disconnected) return new Promise<never>(() => {});
  const body = mark ? { ...payload, mark } : payload;
  try {
    writeResult(body);
    written = true;
  } catch (error) {
    console.error(error);
    const text = (error as Error)?.message || String(error);
    const fallback = { cause: 'script_error', text, ...(mark && { mark }) };
    try {
      writeResult(fallback);
      written = true;
    } catch {}
    process.exit(1);
  }
  process.exit(exitCode);
}

function failed(error: unknown): void {
  if (disconnected) return;
  console.error(error);
  const text = (error as Error)?.message || String(error);
  void conclude({ cause: 'script_error', text }, 1);
}

function run(program: string, args: readonly string[] = [], { cwd = input.dir }: { cwd?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) resolve(out);
      else reject(new Error(`${[program, ...args].join(' ')} 没有成功：${signal ?? `退出码 ${code}`}`));
    });
  });
}

async function record(label: string, argv: readonly string[], opts: RecordOptions = {}): Promise<RecordResult> {
  if (typeof label !== 'string' || !label.trim()) throw new Error('record 需要非空标签');
  if (!Array.isArray(argv) || !argv[0] || !argv.every(arg => typeof arg === 'string')) throw new Error('record 需要命令数组');
  const lease = await request<{ id: string; log: string; cwd: string; path: string }>({
    op: 'record.begin',
    label: label.trim(),
    argv: [...argv],
    ...opts,
  });
  let exit = 127;
  let fd: number | undefined;
  try {
    fd = openSync(lease.path, 'w');
    const child = spawn(argv[0], argv.slice(1), { cwd: lease.cwd, stdio: ['ignore', fd, fd] });
    exit = await new Promise<number>(resolve => {
      child.once('error', error => {
        try { writeSync(fd!, `${error.message}\n`); } catch {}
        resolve(127);
      });
      child.once('close', code => resolve(code ?? 128));
    });
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (!disconnected) await request<Evidence>({ op: 'record.end', commandId: lease.id, exit });
  }
  return { id: lease.id, exit, log: lease.log };
}

function records(): Promise<Evidence[]> {
  return request<Evidence[]>({ op: 'records' });
}

function call<T = unknown>(action: string, payload?: unknown): Promise<T> {
  if (typeof action !== 'string' || !action.trim()) return Promise.reject(new Error('call 需要非空动作名'));
  return request<T>({ op: 'call', action: action.trim(), ...(payload !== undefined && { input: payload }) });
}

process.on('uncaughtException', failed);
const own = `${pathToFileURL(scripts).href}/`;
// Without this a workspace whose package.json says "type": "commonjs" makes node read the scripts as CommonJS.
registerHooks({
  load: (url, context, next) => next(url, url.startsWith(own) && url.endsWith('.ts') ? { ...context, format: 'module-typescript' } : context),
});
await ready.promise;
if (!disconnected) {
  try {
    const { default: start } = await import(pathToFileURL(script).href);
    if (typeof start !== 'function') throw new Error('脚本要用 export default 交出一个函数');
    const value = await start({ ...input, inputs: input.inputs ?? {}, run, record, records, call, log: console.log });
    await conclude({ value }, value?.status === 'done' ? 0 : 1);
  } catch (error) {
    failed(error);
  }
}
