// A repository declares capabilities in `.polyforge/capabilities.json`, each with a check command; the host has one
// when its check exits 0 in the clone. Checks run in the background, so a claim never waits on one: until a workspace's
// first round finished, `have` is null and a work item needing capabilities is not claimed here.

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { errorText, spawnGrouped } from '@polyforge/kernel';
import { CapabilitiesFile, parseCapabilities, type Capability } from '../../../contract/index.ts';

/** What a check inherits from the station: no AIHub key, no step or task token. */
export const CheckEnvAllowlist: readonly string[] = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'USER', 'TZ'];
/** More stdout than this ends the check. */
export const MaxCheckOutputBytes = 1 << 20;

export const CapabilitiesEveryMs = 600_000;
export const CapabilityCheckTimeoutMs = 30_000;

interface Entry {
  at: number;
  declared: Set<string>;
  have: Set<string> | null;
  running: Promise<void> | null;
}

export interface CapabilityFacts {
  declared: ReadonlySet<string>;
  have: ReadonlySet<string> | null;
}

export class HostCapabilities {
  readonly #byWs = new Map<string, Entry>();
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #log: (line: string) => void;
  readonly #now: () => number;
  readonly #noted = new Map<string, string>();

  constructor(env: Readonly<Record<string, string | undefined>>, log: (line: string) => void, now: () => number) {
    this.#env = env;
    this.#log = log;
    this.#now = now;
  }

  /** A stale entry is refreshed in the background. */
  facts(ws: string): CapabilityFacts {
    let e = this.#byWs.get(ws);
    if (e === undefined) {
      e = { at: 0, declared: new Set(), have: null, running: null };
      this.#byWs.set(ws, e);
    }
    if (e.running === null && this.#now() - e.at >= CapabilitiesEveryMs) void this.refresh(ws);
    return { declared: e.declared, have: e.have };
  }

  all(): string[] {
    const out = new Set<string>();
    for (const e of this.#byWs.values()) for (const c of e.have ?? []) out.add(c);
    return [...out].sort();
  }

  /** A round under way is awaited, not doubled. */
  refresh(ws: string): Promise<void> {
    const e = this.#byWs.get(ws) ?? { at: 0, declared: new Set<string>(), have: null, running: null };
    this.#byWs.set(ws, e);
    if (e.running === null) e.running = this.#round(ws, e);
    return e.running;
  }

  async #round(ws: string, e: Entry): Promise<void> {
    try {
      const decls: { dir: string; caps: Capability[] }[] = [];
      let repos: string[] = [];
      try {
        repos = (await readdir(join(ws, '.repo'), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort();
      } catch {
        repos = [];
      }
      for (const r of repos) {
        const dir = join(ws, '.repo', r);
        let text: string;
        try {
          text = await readFile(join(dir, CapabilitiesFile), 'utf8');
        } catch {
          continue;
        }
        try {
          decls.push({ dir, caps: parseCapabilities(text) });
          this.#noted.delete(dir);
        } catch (err) {
          const line = `daemon: capabilities: ${join(dir, CapabilitiesFile)} is refused: ${errorText(err)}`;
          if (this.#noted.get(dir) !== line) this.#log(line);
          this.#noted.set(dir, line);
        }
      }
      const env: Record<string, string> = {};
      for (const k of CheckEnvAllowlist) {
        const v = this.#env[k];
        if (v !== undefined) env[k] = v;
      }
      const declared = new Set<string>();
      const have = new Set<string>();
      for (const d of decls) {
        for (const c of d.caps) {
          declared.add(c.id);
          if (have.has(c.id)) continue;
          const ans = await runCheck(c.check, d.dir, env, CapabilityCheckTimeoutMs);
          if (ans.code === 0) have.add(c.id);
        }
      }
      e.declared = declared;
      e.have = have;
    } finally {
      e.at = this.#now();
      e.running = null;
    }
  }
}

/** code null: killed by its timeout. */
interface CheckAnswer {
  code: number | null;
  stdout: string;
  stderr: string;
  overflow: boolean;
}

/** Runs in its own process group: a member that outlives the shell does not outlive the run. */
export function runCheck(cmd: string, cwd: string, env: Record<string, string>, timeoutMs: number): Promise<CheckAnswer> {
  const run = spawnGrouped('/bin/sh', ['-c', cmd], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeoutMs, reap: true });
  const out: Buffer[] = [];
  let outBytes = 0;
  let overflow = false;
  let stderr = '';
  run.child.stdout!.on('data', (chunk: Buffer) => {
    if (outBytes + chunk.length > MaxCheckOutputBytes) {
      overflow = true;
      run.stop();
      return;
    }
    out.push(chunk);
    outBytes += chunk.length;
  });
  run.child.stderr!.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-2000);
  });
  return run.ended.then(end => end.error !== undefined
    ? { code: 127, stdout: '', stderr: end.error.message, overflow: false }
    : { code: run.timedOut ? null : end.code, stdout: Buffer.concat(out).toString('utf8'), stderr, overflow });
}

export interface ClaimFacts {
  /** the ready row's held_by, asked for this machine ('' = nothing holds it) */
  heldBy: string;
  required: readonly string[];
  /** have null: not judged yet */
  declared: ReadonlySet<string>;
  have: ReadonlySet<string> | null;
}

export interface ClaimJudgement {
  claim: boolean;
  reason: string;
}

export function claimJudgement(f: ClaimFacts): ClaimJudgement {
  if (f.heldBy !== '') return { claim: false, reason: f.heldBy };
  for (const c of f.required) {
    if (!f.declared.has(c)) return { claim: false, reason: `it needs the capability ${JSON.stringify(c)}, which no repository of the project declares` };
  }
  if (f.required.length > 0) {
    if (f.have === null) return { claim: false, reason: 'this host has not checked its capabilities yet' };
    const missing = f.required.filter((c) => !f.have!.has(c));
    if (missing.length > 0) return { claim: false, reason: `this host lacks the capabilities ${missing.join(', ')}` };
  }
  return { claim: true, reason: '' };
}
