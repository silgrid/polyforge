import { realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { OpError } from './operations.ts';
import { accountPaths, command, node, type Account, type AppServices, type Command } from './linux.ts';

export function darwinAccount(uid: number): Account {
  const { username: name, homedir: home } = userInfo();
  const account = { name, home, uid };
  accountPaths(account);
  const dir = node(home);
  if (realpathSync(home) !== home || !dir?.isDirectory() || dir.uid !== uid || (dir.mode & 0o022)) throw new OpError('hostop-home-invalid');
  return account;
}

/** The Mac app stops both services while the hold file exists and starts them once it is gone; this only watches. */
export function darwinServices(home: string, cmd: Command = command, wait = sleep): AppServices {
  const listener = async (port: number) => {
    const r = await cmd('/usr/sbin/lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], home);
    // lsof exits 1 when nothing listens.
    if (r.code === 1 && r.stdout === '') return '';
    if (r.code || !/^(?:\d+\n)+$/.test(r.stdout)) throw new OpError('hostop-listener-unknown');
    return r.stdout.trim().split('\n').join(',');
  };
  const listeners = (port: number) => Promise.all([listener(8420), listener(port)]);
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
