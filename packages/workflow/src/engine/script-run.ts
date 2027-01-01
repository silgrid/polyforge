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
  | { op: 'stamp' };
export type ScriptRequest = ScriptRequestBody & { id: number };
export type ScriptResponse =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; error: string };

const { scripts, script, result, input }: ScriptLaunch = JSON.parse(readFileSync(process.argv[2]!, 'utf8'));

let nextReq = 1;
let finishing = false;
let disconnected = false;
const inflight = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();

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

if (process.send) {
  process.on('message', (message: ScriptResponse) => {
    const wait = inflight.get(message.id);
    if (!wait) return;
    inflight.delete(message.id);
    if (message.ok) wait.resolve(message.value);
    else wait.reject(new Error(message.error));
  });
  process.on('disconnect', () => {
    disconnected = true;
    for (const wait of inflight.values()) wait.reject(new Error('主机通道已断开'));
    inflight.clear();
    if (finishing) return;
    process.on('SIGTERM', () => {});
    try { process.kill(-process.pid, 'SIGTERM'); } catch {}
    setTimeout(() => {
      try { process.kill(-process.pid, 'SIGKILL'); } catch {}
      process.exit(1);
    }, 200);
  });
}

function writeResult(payload: unknown): void {
  if (disconnected) return;
  writeFileSync(`${result}.tmp`, JSON.stringify(payload), { flush: true });
  try { linkSync(`${result}.tmp`, result); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  finally { rmSync(`${result}.tmp`); }
}

async function finish(value: any): Promise<never> {
  if (disconnected) process.exit(1);
  finishing = true;
  let mark: VersionMark | undefined;
  if (process.connected) {
    try { mark = await request<VersionMark>({ op: 'stamp' }); } catch {}
  }
  if (disconnected) process.exit(1);
  writeResult(mark ? { value, mark } : { value });
  process.exit(value?.status === 'done' ? 0 : 1);
}

function failed(error: unknown): never {
  if (disconnected) process.exit(1);
  finishing = true;
  console.error(error);
  writeResult({ cause: 'script_error', text: (error as Error)?.message || String(error) });
  process.exit(1);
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
    await request<Evidence>({ op: 'record.end', commandId: lease.id, exit });
  }
  return { id: lease.id, exit, log: lease.log };
}

function records(): Promise<Evidence[]> {
  return request<Evidence[]>({ op: 'records' });
}

process.on('uncaughtException', failed);
const own = `${pathToFileURL(scripts).href}/`;
// Without this a workspace whose package.json says "type": "commonjs" makes node read the scripts as CommonJS.
registerHooks({
  load: (url, context, next) => next(url, url.startsWith(own) && url.endsWith('.ts') ? { ...context, format: 'module-typescript' } : context),
});
try {
  const { default: start } = await import(pathToFileURL(script).href);
  if (typeof start !== 'function') throw new Error('脚本要用 export default 交出一个函数');
  await finish(await start({ ...input, inputs: input.inputs ?? {}, run, record, records, log: console.log }));
} catch (error) {
  failed(error);
}
