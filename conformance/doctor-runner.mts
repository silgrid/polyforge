import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../apps/pf/src/kernel/index.ts';
import { assertIsolated } from '../apps/pf/test/isolation.ts';

/** A string sink (a Writer). */
class Sink {
  chunks: Buffer[] = [];
  readonly wrote?: (text: string) => void;
  constructor(wrote?: (text: string) => void) {
    this.wrote = wrote;
  }
  write(c: string | Uint8Array): boolean {
    this.chunks.push(typeof c === 'string' ? Buffer.from(c, 'utf8') : Buffer.from(c));
    this.wrote?.(this.text());
    return true;
  }
  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}
/**
 * One in-process pf run (Go runPf): env over a fresh temp HOME, XDG_CONFIG_HOME and data dir (a caller's env
 * that names none still never derives a path from the machine's home); process.env is swapped for the run.
 * opts.printed gets the stdout so far at each write.
 */
export async function runPf(argv: string[], env: Record<string, string>, opts: { cwd?: string; printed?: (text: string) => void } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const root = mkdtempSync(join(tmpdir(), 'c8-run-'));
  const full: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'xdg'), POLYFORGE_DATA_DIR: join(root, 'data'), ...env };
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, full);
  const out = new Sink(opts.printed);
  const err = new Sink();
  try {
    assertIsolated(full, 'verbs-doctor/helpers.ts runPf');
    const code = await run(argv, { stdin: { readAll: () => Buffer.alloc(0) }, stdout: out, stderr: err, env: full, cwd: opts.cwd ?? '/' });
    return { code, stdout: out.text(), stderr: err.text() };
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  }
}
