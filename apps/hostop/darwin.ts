import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { userInfo } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { tailscaleCliPath, tailscaleSocket } from '@polyforge/host';
import { OpError } from './operations.ts';
import { accountPaths, command, node, sync, type Account, type Command } from './linux.ts';
import type { SupervisedServices } from './supervisor.ts';
import type { UninstallPlatform } from './uninstall.ts';

export function darwinAccount(uid: number): Account {
  const { username: name, homedir: home } = userInfo();
  const account = { name, home, uid };
  accountPaths(account);
  const dir = node(home);
  if (realpathSync(home) !== home || !dir?.isDirectory() || dir.uid !== uid || (dir.mode & 0o022)) throw new OpError('hostop-home-invalid');
  return account;
}

/** The Mac app stops both services while the hold file exists and starts them once it is gone; this only watches. */
export function darwinServices(state: string, cmd: Command = command, wait = sleep): SupervisedServices {
  const listener = async (port: number) => {
    const r = await cmd('/usr/sbin/lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], state);
    // lsof exits 1 when nothing listens.
    if (r.code === 1 && r.stdout === '') return '';
    if (r.code || !/^(?:\d+\n)+$/.test(r.stdout)) throw new OpError('hostop-listener-unknown');
    return r.stdout.trim().split('\n').join(',');
  };
  // The AIHub listener's port lives in the host configuration; installs before it existed used the default.
  const aihubPort = () => {
    try {
      const value = (JSON.parse(readFileSync(join(state, 'host/host.json'), 'utf8')) ?? {}).aihubPort;
      return typeof value === 'number' ? value : 8420;
    } catch { return 8420; }
  };
  const listeners = (port: number) => Promise.all([listener(aihubPort()), listener(port)]);
  return {
    lang: 'en_US.UTF-8',
    async stop(port) {
      for (let i = 0; i < 120; i++) {
        if ((await listeners(port)).every(pid => !pid)) return;
        await wait(1_000);
      }
      throw new OpError('hostop-app-stop-timeout');
    },
    // Readiness is the verify step's to wait for.
    async start() {},
    async isActive(port) { return !!await listener(port); },
    // The app restarts a crashed service as a new process, so a changed listener resets the stability window.
    async restartIdentity(port) {
      const [hub, station] = await listeners(port);
      return hub && station ? `${hub}/${station}` : null;
    },
  };
}

/** The Mac uninstall: no system files to remove. */
export function darwinUninstallPlatform(account: Account, layout: ReturnType<typeof accountPaths>, version: string,
  cmd: Command = command, services = darwinServices(layout.state, cmd)): UninstallPlatform {
  const host = join(layout.state, 'host');
  const port = () => { try { return JSON.parse(readFileSync(join(host, 'host.json'), 'utf8')).port as number; } catch { return 30143; } };
  const pf = async (action: 'pause' | 'resume') => {
    // The host's own engine answers on the state directory's socket with the state directory's config (linux.ts).
    const flags = ['--config', join(layout.state, 'config', 'config.toml'), '--socket', join(layout.state, 'engine', 'daemon.sock')];
    const r = await cmd(join(layout.install, 'releases', version, 'bin/pf'), [...flags, '--json', action, '--host'], account.home);
    const reply = (() => { try { return JSON.parse(r.stdout); } catch { return {}; } })();
    if (r.code || reply?.paused !== (action === 'pause')) throw new OpError(`hostop-${action}-failed`);
    return reply;
  };
  return {
    sleep,
    async pause() {
      if (!await services.isActive(port())) return true;
      const { idle } = await pf('pause');
      if (typeof idle !== 'boolean') throw new OpError('hostop-pause-failed');
      return idle;
    },
    async resume() { if (await services.isActive(port())) await pf('resume'); },
    async stop() {
      writeFileSync(join(host, 'hold'), '', { flag: 'a', mode: 0o600 });
      sync(host);
      await services.stop(port());
    },
    async logout() {
      // The built-in node's own CLI over its socket; a stopped node or a missing binary only makes this a harmless failure.
      await cmd(tailscaleCliPath(layout.install), ['--socket', tailscaleSocket(layout.state), 'logout'], account.home);
    },
    async removeFiles() {
      rmSync(layout.entry, { force: true });
      rmSync(layout.install, { recursive: true, force: true });
    },
    async removeState() { rmSync(layout.state, { recursive: true, force: true }); },
  };
}
