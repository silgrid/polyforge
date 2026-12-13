import { spawn } from 'node:child_process';
import { object as record } from '@polyforge/contract';

const maxBytes = 4 * 1024 * 1024;

// Queries only the native Pi catalog and startup state. This probe does not
// load project extensions, create a session, send a prompt or test providers.
export function readPi(cwd: string, piBin: string | undefined) {
  if (!piBin) return Promise.resolve(undefined);
  return new Promise<{ models: unknown; state: unknown } | undefined>(resolveResult => {
    const env = { ...process.env };
    delete env.PF_STATION_PASSWORD;
    delete env.PI_WEB_PASSWORD;
    const child = spawn(piBin, ['--mode', 'rpc', '--no-session', '--offline', '--no-extensions',
      '--no-approve', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-tools'], { cwd, env, windowsHide: true });
    let remaining = maxBytes;
    let pending = '';
    const data = new Map<string, unknown>();
    let done = false;
    const finish = (result?: { models: unknown; state: unknown }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      resolveResult(result);
    };
    const timer = setTimeout(finish, 5000);
    child.on('error', () => finish());
    child.on('close', () => finish());
    child.stdin.on('error', () => finish());
    child.stdout.on('error', () => finish());
    child.stderr.on('error', () => finish());
    child.stderr.resume();
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (done) return;
      remaining -= Buffer.byteLength(chunk);
      if (remaining < 0) return finish();
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let row: ReturnType<typeof record>;
        try { row = record(JSON.parse(line)); } catch { return finish(); }
        const command = row?.command;
        if (!row || row.type !== 'response' || (command !== 'get_state' && command !== 'get_available_models')) continue;
        if (row.id !== command || row.success !== true || data.has(command)) return finish();
        data.set(command, row.data);
      }
      if (data.size === 2) finish({ models: record(data.get('get_available_models'))?.models, state: data.get('get_state') });
    });
    for (const command of ['get_state', 'get_available_models']) child.stdin.write(`${JSON.stringify({ type: command, id: command })}\n`);
  });
}
