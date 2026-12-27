// carries: apps/desktop/src/renderer/settings/NativeManageWindow.tsx, apps/desktop/src/main/remote-install.ts, apps/desktop/src/main/remote-install-native.ts, apps/desktop/src/main/hostop-transport.ts, apps/desktop/src/shared/native-remote.ts, apps/hostop/**
// 对外访问 › 保存地址 of the manage window, for real: the page's action reaches the app's SSH code, a fake SSH server
// runs the host's own hostop in a temporary home, and the saved record ends with the new address and certificate.
import { X509Certificate } from 'node:crypto';
import { constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { build } from 'esbuild';

type AppSide = typeof import('./remote-install-fixture.ts') & typeof import('../src/main/ssh-identity.ts');

const version = '0.3.0-rc.5';
const id = 'r-0123456789abcdef';

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise(done => server.once('listening', done));
  const { port } = server.address() as AddressInfo;
  await new Promise(done => server.close(done));
  return port;
}

/**
 * The app's SSH code with its fake SSH server, in one file: src/main is CommonJS to Node, whose require of a workspace
 * package fails in a process where another spec imported that package.
 */
async function appSide(root: string): Promise<AppSide> {
  const ssh2 = createRequire(join(process.cwd(), 'package.json')).resolve('ssh2'), outfile = join(root, 'app-side.mjs');
  await build({ bundle: true, platform: 'node', format: 'esm', conditions: ['source'], alias: { ssh2 }, external: [ssh2], outfile,
    stdin: { resolveDir: join(process.cwd(), 'test'), contents: `export * from './remote-install-fixture.ts'; export * from '../src/main/ssh-identity.ts';` } });
  return import(outfile);
}

/** An installed host in a temporary home: the real hostop, with a station and an AIHub that only answer. */
async function makeHost() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pf-readdress-'))), home = join(root, 'home');
  const install = join(home, '.local/lib/polyforge'), state = join(home, '.local/state/polyforge/station');
  const release = join(install, 'releases', version), hostDir = join(state, 'host'), bin = join(root, 'bin');
  const port = await freePort(), aihubPort = await freePort();
  for (const dir of [bin, ...['bin', 'runtime/bin', 'station', 'hostop'].map(part => join(release, part))]) mkdirSync(dir, { recursive: true });
  mkdirSync(hostDir, { recursive: true, mode: 0o700 });
  copyFileSync(process.execPath, join(release, 'runtime/bin/node'), constants.COPYFILE_FICLONE);
  const { buildHostop } = await import(resolve('../hostop/build.mjs'));
  await buildHostop(join(release, 'hostop/hostop.mjs'), [{ name: 'fixture-account', setup(builder: any) {
    builder.onResolve({ filter: /^\.\/linux\.ts$/ }, () => ({ path: 'fixture', namespace: 'fixture' }));
    builder.onLoad({ filter: /./, namespace: 'fixture' }, () => ({ resolveDir: root, contents: `
      export * from ${JSON.stringify(resolve('../hostop/linux.ts'))};
      export const nssAccount = async () => ({ name: 'fixture', uid: 1000, home: ${JSON.stringify(home)} });` }));
  } }]);
  writeFileSync(join(release, 'station/station.mjs'), `import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as secure } from 'node:https';
const { PF_STATION_STATE: state, PF_STATION_PORT: port } = process.env, tls = state + '/host/tls/server.';
const answer = (req, res) => { const up = !existsSync(state + '/not-ready'); res.writeHead(up ? 200 : 503, { 'content-length': 4 }).end(req.method === 'HEAD' ? '' : 'page'); };
(existsSync(tls + 'crt') ? secure({ cert: readFileSync(tls + 'crt'), key: readFileSync(tls + 'key') }, answer) : createServer(answer)).listen(Number(port), '127.0.0.1');
`);
  writeFileSync(join(release, 'bin/pf'), '#!/bin/sh\nexec "$(dirname "$0")/../runtime/bin/node" "$(dirname "$0")/aihub.mjs"\n', { mode: 0o755 });
  writeFileSync(join(release, 'bin/aihub.mjs'), `import { createServer } from 'node:http';
createServer((req, res) => res.writeHead(401, { 'content-type': 'application/json' }).end('{"code":"AUTH-401"}')).listen(${aihubPort}, '127.0.0.1');
`);
  writeFileSync(join(release, '.release.json'), JSON.stringify({ version, platform: 'linux/amd64', minClient: version, source: { type: 'channel', sha256: 'a'.repeat(64) } }));
  symlinkSync(`releases/${version}`, join(install, 'current'));
  writeFileSync(join(hostDir, 'host.json'), JSON.stringify({ port, aihubPort, origin: `https://old.example:${port}`, preview: `https://old.example:${port + 1}` }));
  writeFileSync(join(hostDir, 'station.env'), `PF_STATION_STATE=${state}\nPF_STATION_PORT=${port}\n`);
  writeFileSync(join(hostDir, 'aihub.env'), `PF_AIHUB_LISTEN=127.0.0.1:${aihubPort}\n`);
  writeFileSync(join(bin, 'getent'), `#!/bin/sh\necho 'fixture:x:1000:1000::${home}:/bin/sh'\n`, { mode: 0o755 });
  const read = (name: string) => JSON.parse(readFileSync(join(hostDir, name), 'utf8'));
  return { root, hostDir, state, port, bin, read,
    close() {
      try { process.kill(read('host-op.json').pid, 'SIGKILL'); } catch { /* it ended */ }
      const { pid, services = {} } = (() => { try { return read('supervisor.json'); } catch { return {}; } })() as { pid?: number; services?: Record<string, { pid: number }> };
      for (const one of [pid, ...Object.values(services).map(entry => entry.pid)]) if (one) try { process.kill(one, 'SIGKILL'); } catch { /* it ended */ }
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    } };
}

test('保存地址 runs on the host, goes on after being cut off midway, and the saved host has the new address and certificate', async ({ page }) => {
  test.setTimeout(120_000);
  const host = await makeHost();
  const { installer, session, SshStore, sshServer } = await appSide(host.root);
  const server = await sshServer({ env: { PATH: `${host.bin}:/usr/bin:/bin` } });
  const target = { ...server.target, user: 'fixture' };
  const saved: unknown[] = [];
  const unused = async () => { throw Error('not in this test'); };
  const { core, userData } = installer({
    saved: () => [{ id, name: 'box', origin: `https://old.example:${host.port}` }],
    readdressed: async (row, record) => { saved.push([row, record]); },
    native: { clientVersion: version, version: unused, confirm: unused, confirmRequest: unused, catalogue: async () => null },
  });
  try {
    await new SshStore(userData).saveTarget(id, target);
    const login = await session(core, { ...server, target } as never);
    await page.exposeFunction('nativeAction', (input: unknown) => core.nativeAction(1, login, input));
    await page.addInitScript(({ id, target, login }) => {
      const action = (_session: string, input: unknown) => (window as unknown as { nativeAction(input: unknown): Promise<unknown> }).nativeAction(input);
      const rows = [{ id, local: false, name: 'box', origin: 'https://old.example', current: false, status: 'online' }];
      Object.assign(window, { polyforgeClient: {
        workstations: { list: async () => rows, refresh: async () => rows, onChange() {}, generateKey() {}, test() {}, add() {}, open() {}, update() {}, remove() {}, signInAgain() {} },
        remoteInstall: { identity: async () => ({ publicKey: 'ssh-ed25519 fixture' }), targets: async () => ({ [id]: target }),
          connect: async () => ({ ok: true, session: login, keyAdded: false }), close: async () => {} },
        nativeRemote: { available: async () => true, action, check: async () => ({ ok: false, code: 'not-found', message: '找不到。' }) },
      } });
    }, { id, target, login });
    expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
    expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
    await page.goto('/');
    await page.locator('.shell-station-menu > summary').click();
    await page.getByRole('button', { name: '管理 box…' }).click();
    const dialog = page.getByRole('dialog', { name: '管理 box' });
    await dialog.getByRole('button', { name: '对外访问' }).click();
    const access = dialog.getByRole('region', { name: '对外访问' });
    await expect(access.getByLabel('对外地址（可含端口）')).toHaveValue(`old.example:${host.port}`);
    await access.getByLabel('对外地址（可含端口）').fill(`new.example:${host.port}`);
    await access.getByRole('checkbox', { name: /同时更换证书/ }).check();
    // The station does not answer yet: the operation is still waiting for it when its process and the connection die.
    writeFileSync(join(host.state, 'not-ready'), '');
    await access.getByRole('button', { name: '保存地址' }).click();
    await expect.poll(() => { try { return host.read('host-op.json').step; } catch { return ''; } }, { timeout: 30_000 }).toBe('readdress-ready');
    process.kill(host.read('host-op.json').pid, 'SIGKILL');
    server.drop();
    rmSync(join(host.state, 'not-ready'));
    await expect.poll(() => saved.length, { timeout: 60_000 }).toBe(1);
    const cert = readFileSync(join(host.hostDir, 'tls/server.crt'), 'utf8');
    expect(saved).toEqual([[id, { origin: `https://new.example:${host.port}`, cert }]]);
    expect(new X509Certificate(cert).subjectAltName).toContain('DNS:new.example');
    expect(host.read('host.json').origin).toBe(`https://new.example:${host.port}`);
  } finally {
    await server.close();
    host.close();
  }
});
