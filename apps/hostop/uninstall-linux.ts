import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { adminHelper } from './admin-uninstall.ts';
import { command, node, stationUnit, sudo, sync, systemctl, units, versionName, type Account, type Command } from './linux.ts';
import { OpError } from './operations.ts';
import type { UninstallPlatform } from './uninstall.ts';

const fail = (code: string): never => { throw new OpError(code); };
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const parse = (value: string): unknown => { try { return JSON.parse(value); } catch { return null; } };

interface Layout { install: string; state: string; entry: string }
type System = { cmd: Command; unitsDir: string; helper: string };
const linux: System = { cmd: command, unitsDir: '/etc/systemd/system', helper: adminHelper };

export function uninstallPlatform(account: Account, layout: Layout, version: string, system: System = linux): UninstallPlatform {
  if (!versionName(version)) fail('hostop-version-invalid');
  const { install, state, entry } = layout;
  const host = join(state, 'host');
  const exec = (file: string, args: string[], timeout?: number) => system.cmd(file, args, account.home, timeout);
  const present = (unit: string) => !!node(join(system.unitsDir, unit));
  const stationActive = async () => (await exec(systemctl, ['is-active', stationUnit])).stdout.trim() === 'active';
  const pf = async (action: 'pause' | 'resume') => {
    const r = await exec(join(install, 'releases', version, 'bin/pf'), ['--json', action, '--host']);
    const reply = object(parse(r.stdout));
    if (r.code || reply.paused !== (action === 'pause')) fail(`hostop-${action}-failed`);
    return reply;
  };
  return {
    sleep,
    async pause() {
      if (!await stationActive()) return true;
      const { idle } = await pf('pause');
      return typeof idle === 'boolean' ? idle : fail('hostop-pause-failed');
    },
    async resume() { if (await stationActive()) await pf('resume'); },
    async stop() {
      writeFileSync(join(host, 'hold'), '', { flag: 'a', mode: 0o600 });
      sync(host);
      for (const unit of [...units].reverse()) {
        if (!present(unit)) continue;
        const args = ['stop', unit];
        const r = account.uid === 0 ? await exec(systemctl, args, 120_000) : await exec(sudo, ['-n', '--', systemctl, ...args], 120_000);
        if (r.code) fail('hostop-systemctl-stop-failed');
      }
    },
    async logout() {
      // The embedded node's own CLI; a stopped node or a missing binary only makes this a harmless failure.
      await exec(join(install, 'current/tailscale/tailscale'),
        ['--socket', join(state, 'tailscale/tailscaled.sock'), 'logout'], 20_000);
    },
    async removeSystem() {
      if (account.uid !== 0) return !units.some(present);
      if ((await exec(system.helper, ['apply'], 300_000)).code) fail('hostop-uninstall-system-failed');
      return true;
    },
    async removeFiles() {
      rmSync(entry, { force: true });
      rmSync(install, { recursive: true, force: true });
    },
    async removeState() { rmSync(state, { recursive: true, force: true }); },
  };
}
