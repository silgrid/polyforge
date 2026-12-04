// Playwright's global setup for panel.spec.ts, inside ../browser.sh's namespace (loopback only; root's home is
// PF_MIGX_MACHINE through a bound /etc/passwd; docker hidden): the machine (sshd on 127.0.0.1:22, root, an export
// package in its home), the model stand-in, and the target host — the station from this tree's source on
// 127.0.0.1:30141 serving PF_MIGX_WEB, its workspace w1, Pi as its harness. Returns the teardown.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { makePackage, piAgent } from '../package.mjs';

const repo = join(import.meta.dirname, '..', '..', '..', '..', '..', '..');
const open = port => new Promise(done => {
  const socket = connect(port, '127.0.0.1', () => { socket.destroy(); done(true); });
  socket.on('error', () => done(false));
});
async function until(what, ready, seconds) {
  for (const end = Date.now() + seconds * 1000; !(await ready());) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await delay(250);
  }
}

export default async function setup() {
  const work = process.env.PF_MIGX_WORK;
  const machine = process.env.PF_MIGX_MACHINE;
  // Nothing here may reach the real root's .ssh: the namespace's passwd must name the throwaway home.
  if (!work || !machine || userInfo().homedir !== machine) throw new Error(`root's home is ${userInfo().homedir}, not PF_MIGX_MACHINE (run browser.sh)`);
  const log = name => openSync(join(work, `${name}.log`), 'a');
  const children = [];
  const run = (name, command, args, env) => {
    const fd = log(name);
    const child = spawn(command, args, { env, stdio: ['ignore', fd, fd] });
    closeSync(fd);
    children.push(child);
    return child;
  };

  // The machine: what the old environment's export left in its home, and its sshd.
  const pkg = makePackage(join(machine, 'pf-v02-export', '20261204T010203Z-1a2b3c4d'), 8 * 1024 * 1024, 'pf-v02-export-20261204T010203Z-1a2b3c4d.tar.gz');
  const sshd = join(work, 'sshd');
  mkdirSync(sshd, { recursive: true, mode: 0o700 });
  const made = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'migx-machine', '-f', join(sshd, 'host_ed25519')], { encoding: 'utf8' });
  if (made.status !== 0) throw new Error(`ssh-keygen: ${made.stderr}`);
  writeFileSync(join(sshd, 'sshd_config'), ['Port 22', 'ListenAddress 127.0.0.1', `HostKey ${join(sshd, 'host_ed25519')}`, `PidFile ${join(sshd, 'pid')}`,
    'PermitRootLogin prohibit-password', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'AuthorizedKeysFile .ssh/authorized_keys',
    'StrictModes no', 'UsePAM no', ''].join('\n'));
  const sshdBin = ['/usr/sbin/sshd', '/usr/local/sbin/sshd'].find(path => existsSync(path));
  if (!sshdBin) throw new Error('no sshd on this machine (openssh-server)');
  run('sshd', sshdBin, ['-D', '-e', '-f', join(sshd, 'sshd_config')], process.env);

  // The target host: Pi on the stand-in, one workspace, the station from source serving the built page — with
  // --conditions=source, as the service's own start script runs it (the workspace packages it imports export their
  // unbuilt src/ only under that condition); a flag of this node only, so Pi's children never see it.
  const home = join(work, 'home');
  const state = join(work, 'state');
  const root = join(work, 'ws');
  for (const dir of [join(home, '.pi', 'agent'), state, join(root, 'w1')]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(home, '.pi', 'agent', 'models.json'), JSON.stringify(piAgent.models));
  writeFileSync(join(home, '.pi', 'agent', 'settings.json'), JSON.stringify(piAgent.settings));
  writeFileSync(join(state, 'workspaces.json'), JSON.stringify({ version: 1, workspaces: [{ path: join(root, 'w1'), name: 'w1', addedAt: '2026-12-04T00:00:00.000Z' }] }));
  const base = { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', HOME: home };
  run('models', process.execPath, [join(import.meta.dirname, '..', '..', 'models.mjs'), '--port', '8080', '--host', '127.0.0.1', '--log', join(work, 'models.jsonl')], base);
  const password = randomBytes(18).toString('base64url');
  run('station', process.execPath, ['--conditions=source', '--disable-warning=ExperimentalWarning', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
    join(repo, 'apps', 'workstation', 'service', 'src.ts')], { ...base, PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: 'http://127.0.0.1:30141',
    PF_STATION_STATE: state, PF_STATION_WORKSPACE: root, PF_STATION_WORKSPACE_HOST: root, PF_STATION_WEB: process.env.PF_MIGX_WEB,
    PF_STATION_PI: process.env.PF_MIGX_PI_BIN, PF_STATION_PF: join(work, 'no-pf') });
  await until('the machine\'s sshd', () => open(22), 30);
  await until('the model stand-in', () => open(8080), 30);
  await until('the station', () => open(30141), 60);
  // What the spec needs (Playwright's workers start after this and inherit it).
  process.env.PF_MIGX_PASSWORD = password;
  process.env.PF_MIGX_PACKAGE = JSON.stringify(pkg);
  return async () => {
    for (const child of children) if (child.exitCode === null) child.kill('SIGTERM');
  };
}
