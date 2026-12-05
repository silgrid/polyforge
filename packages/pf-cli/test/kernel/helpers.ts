// helpers.ts — shared bits of the kernel tests (polyforge#286 dev.29 C0).

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The repository root (this file is packages/pf-cli/test/kernel/helpers.ts). */
export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

/** A string sink (a Writer). */
export class Sink {
  chunks: Buffer[] = [];
  write(c: string | Uint8Array): boolean {
    this.chunks.push(typeof c === 'string' ? Buffer.from(c, 'utf8') : Buffer.from(c));
    return true;
  }
  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { run, type Command } from '../../src/kernel/index.ts';
import { assertIsolated } from '../isolation.ts';

/** One in-process pf run (Go's runPf): env is the whole environment (process.env is swapped for the run — pf-core's config reads it). */
export async function runPf(argv: string[], env: Record<string, string>, opts: { table?: readonly Command[]; stdin?: string; cwd?: string; now?: () => Date } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const home = mkdtempSync(join(tmpdir(), 'c0-home-'));
  const xdg = mkdtempSync(join(tmpdir(), 'c0-xdg-'));
  const full: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: home, XDG_CONFIG_HOME: xdg, ...env };
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, full);
  const out = new Sink();
  const err = new Sink();
  const input = Buffer.from(opts.stdin ?? '');
  try {
    assertIsolated(full, 'kernel/helpers.ts runPf');
    const code = await run(argv, { stdin: { readAll: () => input }, stdout: out, stderr: err, env: full, cwd: opts.cwd ?? process.cwd(), now: opts.now }, { commands: opts.table });
    return { code, stdout: out.text(), stderr: err.text() };
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
    rmSync(home, { recursive: true, force: true });
    rmSync(xdg, { recursive: true, force: true });
  }
}
