import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { IpcMain } from 'electron';
import { LINUX_SANDBOX_IPC, LINUX_SANDBOX_PROFILE, LINUX_SANDBOX_SYSCTL } from '../shared/linux-sandbox.ts';
import type { LinuxSandbox } from '../shared/linux-sandbox.ts';

function restricted(): boolean {
  try { return readFileSync(LINUX_SANDBOX_SYSCTL, 'utf8').trim() === '1'; } catch { return false; }
}

/** Read-only facts of this computer for this app's own pages; Electron IPC, so a step agent cannot reach it. */
export function registerLinuxSandbox(ipc: IpcMain): void {
  if (process.platform !== 'linux') return;
  ipc.handle(LINUX_SANDBOX_IPC, (): LinuxSandbox => ({
    restricted: restricted(), profile: existsSync(LINUX_SANDBOX_PROFILE),
    template: join(dirname(process.execPath), 'polyforge-client.apparmor'),
  }));
}
