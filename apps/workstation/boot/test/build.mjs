// The Go stage 0 for the tests that drive it (boot/, launcher/, kiri/): PF_BOOTLOADER_BIN when set (a prebuilt or
// mutated binary), otherwise built once per process from this checkout with its Go toolchain.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
let built;

export function bootloaderBinary() {
  if (process.env.PF_BOOTLOADER_BIN) return process.env.PF_BOOTLOADER_BIN;
  if (built) return built;
  const out = join(mkdtempSync(join(tmpdir(), 'pf-bootloader-bin-')), 'bootloader');
  const r = spawnSync('go', ['build', '-o', out, './cmd/bootloader'], { cwd: REPO, encoding: 'utf8',
    env: { ...process.env, GOWORK: 'off', CGO_ENABLED: '0' } });
  if (r.status !== 0) throw new Error(`go build ./cmd/bootloader failed: ${r.stderr ?? r.error}`);
  process.on('exit', () => rmSync(dirname(out), { recursive: true, force: true }));
  built = out;
  return out;
}
