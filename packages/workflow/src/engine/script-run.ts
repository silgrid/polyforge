import { spawn } from 'node:child_process';
import { linkSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

export type ScriptInput = {
  params: Record<string, string>;
  dir: string;
  workspace: string;
  last?: { step: string; status: string; text: string; fields: Record<string, string> };
  context?: string;
};
export type ScriptLaunch = { scripts: string; script: string; result: string; input: ScriptInput };

const { scripts, script, result, input }: ScriptLaunch = JSON.parse(readFileSync(process.argv[2]!, 'utf8'));

function finish(value: any): never {
  writeFileSync(`${result}.tmp`, JSON.stringify({ value }), { flush: true });
  try { linkSync(`${result}.tmp`, result); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  finally { rmSync(`${result}.tmp`); }
  process.exit(value?.status === 'done' ? 0 : 1);
}

function failed(error: unknown): never {
  console.error(error);
  finish({ status: 'fail', text: (error as Error)?.message || String(error) });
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

process.on('uncaughtException', failed);
const own = `${pathToFileURL(scripts).href}/`;
// Without this a workspace whose package.json says "type": "commonjs" makes node read the scripts as CommonJS.
registerHooks({ load: (url, context, next) => next(url, url.startsWith(own) && url.endsWith('.ts') ? { ...context, format: 'module-typescript' } : context) });
try {
  const { default: start } = await import(pathToFileURL(script).href);
  if (typeof start !== 'function') throw new Error('脚本要用 export default 交出一个函数');
  finish(await start({ ...input, run, log: console.log }));
} catch (error) { failed(error); }
