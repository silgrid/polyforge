// config-helpers.ts — the hermetic environment of the config tests (the Go
// tests' testenv.Main + clearEnv): HOME, XDG_CONFIG_HOME and
// POLYFORGE_DATA_DIR point into a fresh temp dir and every PF_* override is
// cleared, so no test can read or write a real ~/.config/polyforge or
// ~/.local/share/polyforge. Import it first in every config test file.

import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';

const made: string[] = [];

/** A fresh temp dir removed when the test file ends (t.TempDir()). */
export function tempDir(prefix = 'b2-cfg-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
}

after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

/** PF_RECORD_GOLDEN=1 (a recording run), read before every PF_* goes. */
export const recordGolden = process.env.PF_RECORD_GOLDEN === '1';

const root = tempDir('b2-env-');
for (const k of Object.keys(process.env)) if (k.startsWith('PF_')) delete process.env[k];
process.env.HOME = join(root, 'home');
mkdirSync(process.env.HOME, { recursive: true });
process.env.XDG_CONFIG_HOME = '';
process.env.POLYFORGE_DATA_DIR = join(root, 'data');

/** clearEnv: the PF_* overrides cleared, XDG unset, a fresh HOME. */
export function clearEnv(): string {
  for (const k of ['PF_SERVER', 'PF_API_KEY', 'PF_DAEMON_SOCKET', 'PF_USER_ID', 'PF_CHAT_ID', 'PF_WI_ID']) delete process.env[k];
  process.env.XDG_CONFIG_HOME = '';
  delete process.env.POLYFORGE_DATA_DIR;
  const home = tempDir('b2-home-');
  process.env.HOME = home;
  return home;
}

/** writeTempConfig: content written to <fresh dir>/cli.toml. */
export function writeTempConfig(content: string | Buffer, name = 'cli.toml'): string {
  const p = join(tempDir(), name);
  writeFileSync(p, content, { mode: 0o600 });
  return p;
}

/** The message of what fn throws (fails the test when nothing is thrown). */
export function errorOf(fn: () => unknown): Error {
  try {
    fn();
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected an error, none was thrown');
}
