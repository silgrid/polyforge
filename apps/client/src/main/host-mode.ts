// How this Mac's host runs (LocalHostMode): the mode saved in userData for its next start, and what the settings page
// reads. The file only says 'background': no file, or anything else there, is the foreground mode, so an older app (which
// does not read it) and a damaged file both run the host in the foreground. Whether Polyforge opens at login is macOS's
// own login item, never kept here. Loads without Electron, for the unit tests.
import * as fsPromises from 'node:fs/promises';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { LocalHostMode, LocalHostModeState } from '../shared/local-workstation-bridge.ts';
import { readPrivateFile, writePrivateAtomic } from './private-file.ts';

/** `{"schema":1,"mode":"background"}`, mode 0600; absent means the foreground mode. */
export const HOST_MODE_FILE = 'local-mode.json';

/** The mode the next start of this Mac's host runs with. */
export async function readHostMode(userData: string): Promise<LocalHostMode> {
  try {
    const value = JSON.parse((await readPrivateFile(fsPromises, join(userData, HOST_MODE_FILE), 1024)).toString('utf8'));
    return value && typeof value === 'object' && Object.keys(value).sort().join() === 'mode,schema' && value.schema === 1 &&
      value.mode === 'background' ? 'background' : 'foreground';
  } catch { return 'foreground'; }
}

/** Saves `mode` for the next start: the background mode as the file, the foreground mode by removing it. */
export async function saveHostMode(userData: string, mode: LocalHostMode): Promise<void> {
  const path = join(userData, HOST_MODE_FILE);
  if (mode === 'foreground') {
    await rm(path, { force: true });
    return;
  }
  await writePrivateAtomic(fsPromises, path, Buffer.from(`${JSON.stringify({ schema: 1, mode })}\n`, 'utf8'));
}

/** Why the page's change cannot be saved, in one sentence; undefined when it can. */
export function hostModeIssue(value: unknown): string | undefined {
  const change = value as Record<string, unknown>;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(change).sort().join() !== 'mode,openAtLogin' ||
      (change.mode !== 'foreground' && change.mode !== 'background') || typeof change.openAtLogin !== 'boolean') {
    return '运行方式的格式不对。';
  }
  // Opening at login starts the host into the menu bar: without the background mode the app would only show a window.
  if (change.mode === 'foreground' && change.openAtLogin) return '只有后台持续运行时才能登录时自动打开。';
  return undefined;
}

/** What macOS says of the app's login item (Electron's app.getLoginItemSettings); undefined off the Mac. */
export type LoginItem = { openAtLogin: boolean; status?: string } | undefined;

export function describeHostMode(saved: LocalHostMode, effective: LocalHostMode | null, login: LoginItem): LocalHostModeState {
  return { saved, effective, openAtLogin: !!login?.openAtLogin, loginApproval: login?.status === 'requires-approval' };
}
