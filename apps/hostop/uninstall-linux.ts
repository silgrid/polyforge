import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { command, sync, versionName, type Account, type Command } from './linux.ts';
import { OpError } from './operations.ts';
import { createSupervisedServices, readHostSettings, type SupervisedServices } from './supervisor.ts';
import type { UninstallPlatform } from './uninstall.ts';

const fail = (code: string): never => { throw new OpError(code); };
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const parse = (value: string): unknown => { try { return JSON.parse(value); } catch { return null; } };

interface Layout { install: string; state: string; entry: string }
export function uninstallPlatform(account: Account, layout: Layout, version: string,
  cmd: Command = command, services: SupervisedServices = createSupervisedServices(account, layout)): UninstallPlatform {
  if (!versionName(version)) fail('hostop-version-invalid');
  const { install, state, entry } = layout;
  const host = join(state, 'host');
  const port = () => readHostSettings(state).port;
  const pfFlags = ['--config', join(state, 'config', 'config.toml'), '--socket', join(state, 'engine', 'daemon.sock')];
  const pf = async (action: 'pause' | 'resume') => {
    const r = await cmd(join(install, 'releases', version, 'bin/pf'), [...pfFlags, '--json', action, '--host'], account.home);
    const reply = object(parse(r.stdout));
    if (r.code || reply.paused !== (action === 'pause')) fail(`hostop-${action}-failed`);
    return reply;
  };
  return {
    sleep,
    async pause() {
      if (!await services.isActive(port())) return true;
      const { idle } = await pf('pause');
      return typeof idle === 'boolean' ? idle : fail('hostop-pause-failed');
    },
    async resume() { if (await services.isActive(port())) await pf('resume'); },
    async stop() {
      writeFileSync(join(host, 'hold'), '', { flag: 'a', mode: 0o600 });
      sync(host);
      await services.stop(port());
    },
    async removeFiles() {
      rmSync(entry, { force: true });
      rmSync(install, { recursive: true, force: true });
    },
    async removeState() { rmSync(state, { recursive: true, force: true }); },
  };
}
