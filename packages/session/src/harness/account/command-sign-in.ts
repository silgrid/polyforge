import { execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import type { SignInReport, SignInRun } from './sign-in.ts';

const maxOutputBytes = 32 * 1024;
const forceStopMs = 2000;
const linkMs = 5000;

const linksIn = (output: string) => stripVTControlCharacters(output).match(/https:\/\/[^\s<>"'\x00-\x1f\x7f]{1,2048}(?=\s)/g) ?? [];

export function officialLink(output: string, official: (url: URL) => boolean): string | undefined {
  for (const candidate of linksIn(output)) {
    const url = URL.parse(candidate);
    if (url && !url.username && !url.password && !url.hash && official(url)) return candidate;
  }
}

export function commandSignIn(report: SignInReport, { name, child, official, advice, encode = line => line, stop, force }: {
  name: string;
  child: ChildProcess;
  official: (url: URL) => boolean;
  advice?: string;
  encode?: (line: string) => string;
  stop: () => void;
  force: NodeJS.Signals;
}): SignInRun {
  let bytes = 0;
  let output = '';
  let linked = false;
  let forced: NodeJS.Timeout | undefined;
  let unknown: NodeJS.Timeout | undefined;
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > maxOutputBytes) return report.fail(`${name} 登录输出超出上限。`);
    if (linked) return;
    output += chunk;
    const link = officialLink(output, official);
    if (!link) {
      if (advice !== undefined && !unknown && linksIn(output).length) unknown = setTimeout(() =>
        report.fail(`不认识 ${name} 给出的登录链接。${advice}`), linkMs).unref();
      return;
    }
    clearTimeout(unknown);
    linked = true;
    output = '';
    report.prompt({ link, input: true });
  });
  child.stdin!.on('error', () => report.fail(`${name} 无法接收登录输入。`));
  child.on('error', () => report.fail(`无法启动 ${name} 登录。`));
  child.once('close', code => {
    clearTimeout(forced);
    clearTimeout(unknown);
    report.ended(code === 0);
  });
  return {
    input(text) {
      if (!child.stdin?.writable) return false;
      child.stdin.write(encode(`${text}\n`));
      return true;
    },
    stop() {
      stop();
      forced = setTimeout(() => child.kill(force), forceStopMs).unref();
    },
  };
}

export function runCommand(binary: string, args: string[], { env, cwd, timeout, maxBuffer = maxOutputBytes, signal }: {
  env: NodeJS.ProcessEnv; cwd?: string; timeout?: number; maxBuffer?: number; signal: AbortSignal;
}): { kill(): void; result: Promise<{ code: unknown; stdout: string }> } {
  let child!: ChildProcess;
  const kill = () => {
    child.kill('SIGKILL');
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  const result = new Promise<{ code: unknown; stdout: string }>(resolve => {
    child = execFile(binary, args, { env, cwd, timeout, maxBuffer, killSignal: 'SIGKILL' }, (error, stdout) => {
      signal.removeEventListener('abort', kill);
      resolve({ code: error ? error.code : 0, stdout });
    });
  });
  child.stdin?.end();
  signal.addEventListener('abort', kill, { once: true });
  return { kill, result };
}

export const notStarted = (code: unknown) => code === 'ENOENT' || code === 'EACCES';
