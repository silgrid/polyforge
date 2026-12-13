// Keep port discovery inside the test workspace even when other services share the machine.
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

let table: string;
export function useTable(root: string, t?: TestContext) {
  table = root;
  const restore: (() => void)[] = [];
  for (const method of ['readdir', 'readFile', 'readlink'] as const) {
    const original = fs[method];
    const replacement = (path: unknown, ...args: unknown[]) => {
      if (typeof path === 'string' && /^\/proc(?:$|\/(?:net|\d+|self\/fd)\b)/.test(path)) path = join(root, 'proc') + path.slice(5);
      return Reflect.apply(original, fs, [path, ...args]);
    };
    Object.assign(fs, { [method]: replacement });
    restore.push(() => Object.assign(fs, { [method]: original }));
  }
  syncBuiltinESMExports();
  t?.after(() => { for (const undo of restore) undo(); syncBuiltinESMExports(); });
}

export async function listener(port: number, cwd?: string, args: string[] = [], address = '127.0.0.1', root = table) {
  const proc = join(root, 'proc');
  const dir = join(proc, cwd ? String(port) : 'self');
  await fs.mkdir(join(dir, 'fd'), { recursive: true });
  await fs.symlink(`socket:[${port}]`, join(dir, 'fd', String(port)));
  if (cwd) {
    await fs.symlink(cwd, join(dir, 'cwd'));
    await fs.writeFile(join(dir, 'cmdline'), [process.execPath, ...args].join('\0'));
  }
  const host = address === '::1' ? '00000000000000000000000001000000' : '0100007F';
  await fs.mkdir(join(proc, 'net'), { recursive: true });
  await fs.appendFile(join(proc, 'net', 'tcp'), `0: ${host}:${port.toString(16).toUpperCase().padStart(4, '0')} 0 0A 0 0 0 ${process.getuid!()} 0 ${port} 1\n`);
}

if (process.env.PREVIEW_TEST_ROOT) useTable(process.env.PREVIEW_TEST_ROOT);
