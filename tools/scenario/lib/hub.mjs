import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';

// The binary logs its requested address, not the bound port for :0.
async function loopback() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return `127.0.0.1:${port}`;
}

export async function startHub(binary) {
  if (Object.keys(networkInterfaces()).some(name => name !== 'lo')) {
    throw new Error('run the scenario in tools/netns-run.sh with loopback only');
  }
  const address = await loopback();
  const home = await mkdtemp(join(tmpdir(), 'scenario-hub-'));
  const keyFile = join(home, 'owner.key');
  const dataDir = join(home, 'data');
  const env = { PATH: process.env.PATH, HOME: home, PF_AIHUB_BUILTIN: '1', GIT_CONFIG_NOSYSTEM: '1' };
  const remove = () => rm(home, { recursive: true, force: true });
  let child;
  let closed;
  let stderr = '';
  try {
    execFileSync(binary, ['init', '--data-dir', dataDir, '--key-out', keyFile, '--project', 'scenario'],
      { env, cwd: home, stdio: 'pipe' });
    child = spawn(binary, ['--data-dir', dataDir, '--listen', address],
      { env, cwd: home, stdio: ['ignore', 'ignore', 'pipe'] });
    closed = new Promise(resolve => child.once('close', resolve));
    const ready = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.stderr.setEncoding('utf8').on('data', chunk => {
        stderr += chunk;
        if (stderr.includes(`aihub: listening on ${address} `)) resolve();
      });
      closed.then(code => reject(new Error(`AIHub exited before listening (${code}): ${stderr}`)));
      AbortSignal.timeout(30000).addEventListener('abort', () => reject(new Error('AIHub startup timed out')));
    });
    await ready;
  } catch (error) {
    child?.kill('SIGKILL');
    await closed;
    await remove();
    throw error;
  }
  async function shutdown() {
    child.kill('SIGTERM');
    const code = await closed;
    await remove();
    if (code !== 0) throw new Error(`AIHub shutdown failed (${code}): ${stderr}`);
  }
  let stopping;
  return { url: `http://${address}`, keyFile, dataDir, stop: () => stopping ??= shutdown() };
}
