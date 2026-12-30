import { spawn } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

export type ScriptInput = {
  params: Record<string, string>;
  dir: string;
  workspace: string;
  last?: { step: string; status: string; text: string; fields: Record<string, string> };
  context?: string;
};
export type ScriptResult = { status: 'done' | 'fail' | 'ask'; text: string; fields: Record<string, string> };
export type ScriptLaunch = { scripts: string; script: string; result: string; input: ScriptInput };

const { scripts, script, result, input }: ScriptLaunch = JSON.parse(readFileSync(process.argv[2]!, 'utf8'));

function finish(value: ScriptResult): never {
  writeFileSync(`${result}.tmp`, JSON.stringify(value), { flush: true });
  renameSync(`${result}.tmp`, result);
  process.exit(value.status === 'done' ? 0 : 1);
}

function failed(error: unknown): never {
  console.error(error);
  finish({ status: 'fail', text: error instanceof Error ? error.message : String(error), fields: {} });
}

function run(program: string, args: readonly string[] = [], { cwd = input.dir }: { cwd?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => code === 0 ? resolve(out) : reject(new Error(`${[program, ...args].join(' ')} 没有成功：${signal ?? `退出码 ${code}`}`)));
  });
}

function checked(value: any): ScriptResult {
  const { status, text, fields = {} } = value ?? {};
  if (!['done', 'fail', 'ask'].includes(status)) throw new Error('返回的 status 要写 done、fail 或 ask');
  if (typeof text !== 'string' || !text.trim()) throw new Error('返回的 text 要写一段话');
  const rows = Object.entries(fields).map(([key, field]): [string, string] => [key, String(field).trim()]);
  const bad = rows.find(([key, field]) => !/^[\w-]+$/.test(key) || !field || /[\r\n]/.test(field));
  if (bad) throw new Error(`返回的 fields 里 ${bad[0]} 写法不对：名字只用字母、数字、_、-，值写一行、不能空`);
  return { status, text, fields: Object.fromEntries(rows) };
}

process.on('uncaughtException', failed);
const own = `${pathToFileURL(scripts).href}/`;
// Without this a workspace whose package.json says "type": "commonjs" makes node read the scripts as CommonJS.
registerHooks({ load: (url, context, next) => next(url, url.startsWith(own) && url.endsWith('.ts') ? { ...context, format: 'module-typescript' } : context) });
try {
  const { default: start } = await import(pathToFileURL(script).href);
  if (typeof start !== 'function') throw new Error('脚本要用 export default 交出一个函数');
  finish(checked(await start({ ...input, run, log: console.log })));
} catch (error) { failed(error); }
