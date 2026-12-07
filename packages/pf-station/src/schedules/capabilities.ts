// capabilities.ts — the capabilities this host has, per mapped workspace: each repository clone of the workspace
// (`.repo/<name>/`) may declare capabilities in `.polyforge/capabilities.json` (pf-capabilities/1, ids with a check
// command); the host runs each check in its clone (under /bin/sh, its own process group, 30 s at most, only an
// allowlist of the station's environment) and has the capability when it exits 0. The answers are kept 10 minutes and
// read again in the background, so the pull wave never waits on a check; until a workspace's first round finished,
// `have` is null and a work item needing capabilities is not claimed here.

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { errorText } from '@polyforge/pf-core/errors';
import { CapabilitiesFile, parseCapabilities, type Capability } from '@polyforge/pf-core/workflow';
import { CheckEnvAllowlist, runCheck } from './runner.ts';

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
