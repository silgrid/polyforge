// capabilities.ts — the capabilities this host has, per mapped workspace: each repository clone of the workspace
// (`.repo/<name>/`) may declare capabilities in `.polyforge/capabilities.json` (pf-capabilities/1, ids with a check
// command); the host runs each check in its clone (under /bin/sh, its own process group, 30 s at most, only an
// allowlist of the station's environment) and has the capability when it exits 0. The answers are kept 10 minutes and
// read again in the background, so the pull wave never waits on a check; until a workspace's first round finished,
// `have` is null and a work item needing capabilities is not claimed here.

import { spawn } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { errorText } from '@polyforge/kernel';
import { CapabilitiesFile, parseCapabilities, type Capability } from '../../../contract/index.ts';

/** The variables a capability or deploy check inherits from the station (no AIHub key, no step or task token). */
export const CheckEnvAllowlist: readonly string[] = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'USER', 'TZ'];
/** The bytes of a check's stdout read; more ends the check. */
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

  /** facts: what the workspace declares and what this host has (null: not checked yet); a stale entry is refreshed in the background. */
  facts(ws: string): CapabilityFacts {
    let e = this.#byWs.get(ws);
    if (e === undefined) {
      e = { at: 0, declared: new Set(), have: null, running: null };
      this.#byWs.set(ws, e);
    }
    if (e.running === null && this.#now() - e.at >= CapabilitiesEveryMs) void this.refresh(ws);
    return { declared: e.declared, have: e.have };
  }

  /** all: the capabilities this host has in any workspace (the heartbeat's). */
  all(): string[] {
    const out = new Set<string>();
    for (const e of this.#byWs.values()) for (const c of e.have ?? []) out.add(c);
    return [...out].sort();
  }

  /** refresh: one round over the workspace's declarations and checks (a round under way is awaited, not doubled). */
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

/** The check's answer: its exit code (null: killed by its timeout), its stdout and the tail of its stderr. */
interface CheckAnswer {
  code: number | null;
  stdout: string;
  stderr: string;
  overflow: boolean;
}

/** runCheck: the command under /bin/sh in its own process group, killed whole past the timeout. */
export function runCheck(cmd: string, cwd: string, env: Record<string, string>, timeoutMs: number): Promise<CheckAnswer> {
  return new Promise((resolve) => {
    const p = spawn('/bin/sh', ['-c', cmd], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let outBytes = 0;
    let overflow = false;
    let err = '';
    let timedOut = false;
    const kill = (): void => {
      try {
        if (p.pid !== undefined) process.kill(-p.pid, 'SIGKILL');
      } catch {
        // the group already ended
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    p.stdout.on('data', (c: Buffer) => {
      if (outBytes + c.length > MaxCheckOutputBytes) {
        overflow = true;
        kill();
        return;
      }
      out.push(c);
      outBytes += c.length;
    });
    p.stderr.on('data', (c: Buffer) => {
      err = (err + c.toString('utf8')).slice(-2000);
    });
    p.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout: '', stderr: e.message, overflow: false });
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      // the group's other members end with their leader's run
      kill();
      resolve({ code: timedOut ? null : code, stdout: Buffer.concat(out).toString('utf8'), stderr: err, overflow });
    });
  });
}

/** What a claim judgement reads. */
export interface ClaimFacts {
  /** why AIHub would refuse this host's claim now (the ready row's held_by asked for this machine; '' = nothing holds it) */
  heldBy: string;
  /** the capabilities the work item needs */
  required: readonly string[];
  /** the capability ids the project's repositories declare, and those this host's checks found (null: not judged yet) */
  declared: ReadonlySet<string>;
  have: ReadonlySet<string> | null;
}

/** The judgement: claim now, or wait/skip with why. */
export interface ClaimJudgement {
  claim: boolean;
  reason: string;
}

/** claimJudgement: AIHub's hold first, then capabilities (a host without them never claims). */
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
