// commandpath.ts — `pf doctor`'s "daemon command path" row (polyforge#286
// dev.29 C8; Go: internal/polyforge/cli/doctor_command_path.go). Every
// step process runs under the step PATH the station composes; the row
// shows it as the station reports it (GET /status step_path) and resolves
// under it `pf` and the engine's tools: git always, go when a mapped
// workspace's .repo clone is a Go repo for the engine that runs on the host
// (a clone carrying .polyforge/Dockerfile.verify verifies in its container,
// whose image provides go). A tool that does not resolve warns; the row
// never fails and is skipped while the station does not answer. A missing
// tool mise has installed is named as mise's, with the fix that keeps
// working across mise's versions: its shims directory first on the PATH.
// Each tool is also one of the row's items: where it resolves, or why not
// and the fix the row names for it.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { lookPathSync } from '@polyforge/pf-core/exec';
import { GeneratedDir, isRepoClone, repoCloneDir, ReposDir } from '@polyforge/pf-core/layout';
import { goQuote } from '@polyforge/pf-core/gostd';
import { readDir } from './gofs.ts';
import type { DoctorRun } from './ladder.ts';
import { capRows, docChCommandPath, row, type DoctorCheck, type DoctorCheckItem, type Row } from './report.ts';

/** the file a repo's verification container is built from */
export const dockerfileVerify = '.polyforge/Dockerfile.verify';

/** Go commandPathCheck: the row body. */
export function commandPathCheck(r: DoctorRun): Row {
  const host: string[] = [];
  const boxed: string[] = [];
  for (const clone of goEngineClones(r.present)) (carriesVerifyDockerfile(clone) ? boxed : host).push(clone);
  return row(daemonCommandPathCheck(r.sockOK, r.status.step_path, host, boxed, miseOf(r.env), r.cfg.daemon.commandPath));
}

/**
 * mise as the doctor's environment places it (the workstation's terminals carry MISE_DATA_DIR; else HOME's XDG
 * place, as mise itself): `has` answers where it keeps a tool — its installs directory or its shim — or "".
 */
export interface MiseFacts {
  shims: string;
  has(tool: string): string;
}

/** The mise of env; null when neither MISE_DATA_DIR nor HOME places it. */
export function miseOf(env: Readonly<Record<string, string | undefined>>): MiseFacts | null {
  const set = env.MISE_DATA_DIR ?? '';
  const home = env.HOME ?? '';
  const data = set !== '' && isAbsolute(set) ? set : home !== '' && isAbsolute(home) ? join(home, '.local', 'share', 'mise') : '';
  if (data === '') return null;
  const shims = join(data, 'shims');
  return {
    shims,
    has: (tool) => [join(data, 'installs', tool), join(shims, tool)].find((p) => existsSync(p)) ?? '',
  };
}

/** Go goEngineClones: the .repo clones the engine analyzes as Go (a `stack=go` pin, or no pin and go.mod the one manifest). */
export function goEngineClones(workspaces: readonly string[]): string[] {
  const out: string[] = [];
  for (const ws of workspaces) {
    let entries;
    try {
      entries = readDir(join(ws, ReposDir));
    } catch {
      continue;
    }
    for (const e of entries) {
      const clone = repoCloneDir(ws, e.name);
      if (!e.isDir || !isRepoClone(clone)) continue;
      const pin = confStackPin(join(clone, GeneratedDir, 'verify-scope.conf'));
      const stacks = manifestStacks(clone);
      if (pin === 'go' || (pin === '' && stacks.length === 1 && stacks[0] === 'go')) out.push(clone);
    }
  }
  return out;
}

/**
 * Go daemonCommandPathCheck: pf and every engine tool resolve under the step PATH. `mise` and `commandPath` (the
 * configured `[daemon] command_path`, "" = unset) shape the fix for a missing tool mise has installed.
 */
export function daemonCommandPathCheck(daemonUp: boolean, path: string, goRepos: readonly string[], boxedGoRepos: readonly string[],
  mise: MiseFacts | null = null, commandPath = ''): DoctorCheck {
  const c: DoctorCheck = { name: docChCommandPath, status: '', detail: '' };
  if (!daemonUp) {
    c.status = 'skip';
    c.detail = 'not run: the daemon is unreachable, so the PATH its steps run under is unknown (start the station — the workstation launcher runs it — then re-run the doctor)';
    return c;
  }
  const tools = ['pf', 'git'];
  const why: Record<string, string> = { pf: "a step's `pf step …`", git: "the engine's diff" };
  if (goRepos.length > 0) {
    tools.push('go');
    why.go = "the engine's `go list` for " + capRows(goRepos).join(', ');
  }
  const found: string[] = [];
  const missing: string[] = [];
  const items: (DoctorCheckItem & { fix?: 'mise' | 'others' })[] = [];
  let others = false;
  let mised = false;
  for (const tool of tools) {
    const p = lookPathSync(tool, path);
    if (p !== null) {
      found.push(`\`${tool}\` → ${p}`);
      items.push({ name: tool, status: 'pass', detail: p });
      continue;
    }
    const kept = mise?.has(tool) ?? '';
    const unresolved = `does not resolve (needed by ${why[tool]})`;
    if (kept === '') {
      others = true;
      missing.push(`\`${tool}\` ${unresolved}`);
      items.push({ name: tool, status: 'warn', detail: unresolved, fix: 'others' });
    } else {
      mised = true;
      const more = `: mise has \`${tool}\` installed (${kept}) but its shims directory ${mise!.shims} is not on that PATH`;
      missing.push(`\`${tool}\` ${unresolved}${more}`);
      items.push({ name: tool, status: 'warn', detail: unresolved + more, fix: 'mise' });
    }
  }
  let head = `the PATH a step runs under (its scripts, the verification's scope engine and its \`pf step …\`; the harness binary's directory goes in front) is ${goQuote(path)}`;
  if (boxedGoRepos.length > 0) {
    head += `; \`go\` for ${capRows(boxedGoRepos).join(', ')} is not needed on it: those repos run their engine and bar in their verification container (${dockerfileVerify}), whose image provides it`;
  }
  if (missing.length > 0) {
    c.status = 'warn';
    const fixes: string[] = [];
    const fixOf: Record<'mise' | 'others', string> = { mise: '', others: '' };
    if (mised) {
      // the shims directory survives mise's next version; a tool's own version directory does not
      let fix = `put mise's shims directory first in \`[daemon] command_path\`: \`pf config set command_path '${mise!.shims}:${commandPath !== '' ? commandPath : path}'\``;
      fix += commandPath !== ''
        ? ', or remove the key (`pf config unset command_path`): unset, a step runs under the PATH the station hands its engine, mise\'s shims first'
        : ' (unset, a step runs under the PATH the station hands its engine, which has mise\'s shims first when the workstation starts the station; this one\'s has not)';
      fixOf.mise = fix + ' — never a tool\'s own version directory, which mise\'s next version leaves behind (docs/reference/config.md)';
      fixes.push(fixOf.mise);
    }
    if (others) {
      fixOf.others = 'set `[daemon] command_path` (`pf config set command_path <dir:dir:...>`) to a PATH that holds them — the daemon puts its own pf\'s directory in front of it — or start the daemon with them on its PATH (docs/reference/config.md)';
      fixes.push(fixOf.others);
    }
    c.detail = `${head}: ${missing.join('; ')} — a step's commands exit 127 (a missing tool of the engine's makes it fall back to the full tier); ${fixes.join('; ')}`;
    if (found.length > 0) c.detail += '; resolves: ' + found.join(', ');
    c.items = items.map(({ fix, ...item }) => (fix ? { ...item, hint: fixOf[fix] } : item));
    return c;
  }
  c.status = 'pass';
  c.detail = head + '; resolves: ' + found.join(', ');
  c.items = items.map(({ fix: _fix, ...item }) => item);
  return c;
}

/** Go carriesVerifyDockerfile: the clone's working tree carries the Dockerfile. */
export function carriesVerifyDockerfile(clone: string): boolean {
  try {
    return statSync(join(clone, dockerfileVerify)).isFile();
  } catch {
    return false;
  }
}

/** Go confStackPin: a verify-scope.conf's first valid `stack=` pin; a missing or unreadable file pins nothing. */
export function confStackPin(path: string): string {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return '';
  }
  for (let line of raw.split('\n')) {
    if (line.endsWith('\r')) line = line.slice(0, -1);
    line = line.replace(/^[ \t\r\v\f]+/, '');
    if (line === '' || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i >= 0 && line.slice(0, i) === 'stack') {
      const v = line.slice(i + 1).trim();
      if (['go', 'npm', 'python', 'rust', 'none'].includes(v)) return v;
    }
  }
  return '';
}

/** Go manifestStacks: the analyzers a clone's supported manifests select, in the engine's detection order. */
export function manifestStacks(clone: string): string[] {
  const has = (name: string) => {
    try {
      statSync(join(clone, name));
      return true;
    } catch {
      return false;
    }
  };
  const stacks: string[] = [];
  if (has('go.mod')) stacks.push('go');
  if (has('package.json')) stacks.push('npm');
  if (has('pyproject.toml') || has('requirements.txt')) stacks.push('python');
  if (has('Cargo.toml')) stacks.push('rust');
  return stacks;
}
