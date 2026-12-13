import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

// The host side only carries Pi RPC bytes. The CLI and its dispatch environment never leave the station.
export async function relay(dir, binary = 'pi') {
  const path = join(dir, 'rpc.sock');
  const active = new Set();
  const server = createServer({ allowHalfOpen: true }, socket => {
    socket.on('error', () => socket.destroy());
    let header = '';
    function launch(chunk) {
      const end = chunk.indexOf(10);
      if (end === -1) { header += chunk; return; }
      socket.off('data', launch);
      const { home, id, state, cli } = JSON.parse(header + chunk.subarray(0, end));
      const args = ['--mode', 'rpc', '--session-id', id, '--session-dir', state,
        '--offline', '--no-approve', '--no-mcp', '--no-skills', '--no-extensions', '--no-themes',
        '--no-context-files', '--no-prompt-templates', '--no-tools', '--tools', 'pf',
        '-e', join(import.meta.dirname, 'butler.mjs')];
      const child = spawn(binary, args, { cwd: home, stdio: ['pipe', 'pipe', 'ignore'],
        env: { PATH: process.env.PATH, HOME: home, SC_CLI: cli,
          PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi/agent') } });
      active.add(child);
      child.on('error', error => { console.error(`Pi launch failed: ${error.code}`); socket.destroy(); });
      child.on('close', code => {
        active.delete(child);
        if (code) console.error(`Pi exited ${code}`);
        socket.end();
      });
      child.stdin.on('error', () => socket.destroy());
      socket.once('close', () => child.kill());
      socket.once('end', () => setTimeout(() => child.kill('SIGKILL'), 3000).unref());
      child.stdin.write(chunk.subarray(end + 1));
      socket.pipe(child.stdin);
      child.stdout.pipe(socket, { end: false });
    }
    socket.on('data', launch);
  }).listen(path);
  await once(server, 'listening');
  return { path, close: async () => {
    const closed = new Promise(resolve => server.close(resolve));
    for (const child of active) child.kill('SIGKILL');
    await closed;
  } };
}

export async function isolated(args) {
  const home = mkdtempSync(join(tmpdir(), 'scenario-runtime-'));
  let server;
  try {
    server = await relay(home);
    const { PATH, GOMODCACHE, GOCACHE, GOPATH } = process.env;
    const child = spawn('bash', ['tools/netns-run.sh', process.execPath, '--conditions=source',
      join(import.meta.dirname, 'isolated.mjs'), ...args], {
      env: { PATH, GOMODCACHE, GOCACHE, GOPATH, HOME: home, SC_RELAY: server.path }, stdio: 'inherit',
    });
    const [code] = await once(child, 'exit');
    return code ?? 1;
  } finally {
    await server?.close();
    rmSync(home, { recursive: true, force: true });
  }
}
