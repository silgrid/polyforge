// Run repository probes under the step PATH, never the install hints.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { environ, errorText } from '@polyforge/kernel';
import { GeneratedDir, isRepoClone, repoCloneDir, ReposDir } from '../../../../workspace/src/index.ts';
import { readDir } from './gofs.ts';
import type { DoctorRun } from './ladder.ts';
import { runBounded } from './proc.ts';
import { row, type DoctorCheck, type DoctorCheckItem, type Row } from './report.ts';

/** Wall clock bound for each individual probe. */
export const hostRequiresSeams = { timeoutMs: 30_000 };

/** Go hostRequiresCheck: the skip judgement and the row's arguments from the station's status. */
export async function hostRequiresCheck(r: DoctorRun): Promise<Row> {
  if (!r.sockOK) {
    return ['skip', 'not run: the daemon is unreachable, so the PATH its steps run under is unknown (start the station — the host\'s service manager runs it — then re-run the doctor)'];
  }
  if (r.status.step_path === '') return ['skip', 'not run: the daemon reports no step PATH, so the PATH a probe must run under is unknown'];
  return row(await hostRequiresRow(r.present, r.status.step_path, hostRequiresSeams.timeoutMs, r.env));
}

interface HostRequire {
  name: string;
  probe: string;
  hint: string;
}

/** Go hostRequiresRow: probes every host prerequisite the .repo clones of the workspaces declare. */
export async function hostRequiresRow(workspaces: readonly string[], stepPath: string, timeoutMs: number, env: Readonly<Record<string, string | undefined>>): Promise<DoctorCheck> {
  const c: DoctorCheck = { name: 'host prerequisites', status: '', detail: '' };
  const met: string[] = [];
  const unmet: string[] = [];
  const notes: string[] = [];
  const items: DoctorCheckItem[] = [];
  let declared = 0;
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
      const who = `\`${e.name}\` (${ws})`;
      let reqs;
      try {
        reqs = hostRequiresOf(readFileSync(join(clone, GeneratedDir, 'verify-scope.conf'), 'utf8'));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') notes.push(`${who}: cannot read host prerequisites: ${errorText(err)}`);
        continue;
      }
      for (const q of reqs) {
        declared++;
        const [line, verdict] = await probeHostRequire(clone, stepPath, q.probe, timeoutMs, env);
        const hint = q.hint !== '' ? { hint: q.hint } : {};
        if (verdict === '') {
          met.push(`${who}: ${q.name} — ${line}`);
          items.push({ subject: `${e.name} (${ws})`, name: q.name, status: 'pass', detail: line, ...hint });
          continue;
        }
        items.push({ subject: `${e.name} (${ws})`, name: q.name, status: 'fail', detail: `probe \`${q.probe}\` ${verdict}`, ...hint });
        unmet.push(`${who}: ${q.name} — probe \`${q.probe}\` ${verdict} — install: ${q.hint}`);
      }
    }
  }
  const satisfied = met.length > 0 ? '; satisfied: ' + met.join('; ') : '';
  if (unmet.length > 0) {
    c.status = 'fail';
    c.detail =
      "unmet under the step PATH, probed from each clone's root: " +
      unmet.join('; ') +
      " — the doctor installs nothing: install each by hand (the repository's fast gate fails on this host until then), then re-run the doctor";
    if (notes.length > 0) c.detail += '; also: ' + notes.join('; ');
    c.detail += satisfied;
  } else if (notes.length > 0) {
    c.status = 'warn';
    c.detail = notes.join('; ') + ' — those prerequisites are unknown' + satisfied;
  } else if (declared === 0) {
    c.status = 'pass';
    c.detail = 'no mapped repo declares a host prerequisite (`host_requires=` in its .polyforge/verify-scope.conf)';
  } else {
    c.status = 'pass';
    c.detail = "probed under the step PATH from each clone's root: " + met.join('; ');
  }
  if (items.length > 0) c.items = items;
  return c;
}

function hostRequiresOf(conf: string): HostRequire[] {
  const tools = new Map<string, HostRequire>();
  for (const line of conf.split(/\r?\n/)) {
    const fields = /^host_requires=([A-Za-z0-9][A-Za-z0-9._-]*)\|([^|]+)\|(.+)$/.exec(line.trim());
    if (!fields) continue;
    const [, name, probe, hint] = fields;
    if (!probe!.trim() || /^(?:\$\(|`)/.test(probe!) || tools.has(name!)) continue;
    tools.set(name!, { name: name!, probe: probe!, hint: hint! });
  }
  return [...tools.values()];
}

/**
 * Go probeHostRequire: one probe from the clone's root under stepPath — a
 * met probe answers its first non-empty output line and an empty verdict;
 * an unmet one answers the verdict.
 */
export async function probeHostRequire(clone: string, stepPath: string, probe: string, timeoutMs: number, env: Readonly<Record<string, string | undefined>>): Promise<[string, string]> {
  const r = await runBounded(['bash', '-c', probe], { dir: clone, env: [...environ(env), 'PATH=' + stepPath], timeoutMs, selfPath: env.PATH ?? '', merged: true });
  let line = firstNonEmptyLine(r.out);
  if (r.err === '') {
    if (line === '') line = '(no output)';
    return [line, ''];
  }
  if (r.timedOut) {
    const h = Math.floor(timeoutMs / 3600000), m = Math.floor(timeoutMs / 60000) % 60;
    const duration = timeoutMs > 0 && timeoutMs < 1000 ? `${timeoutMs}ms`
      : (h ? `${h}h` : '') + (h || m ? `${m}m` : '') + `${timeoutMs % 60000 / 1000}s`;
    return [line, `timed out after ${duration}`];
  }
  if (r.exited) {
    let v = `exited ${r.exitCode}`;
    if (line !== '') v += ': ' + line;
    return [line, v];
  }
  return [line, `could not run: ${r.err}`];
}

/** firstNonEmptyLine: s's first line holding more than blanks. */
export function firstNonEmptyLine(s: string): string {
  for (const l of s.split('\n')) {
    const t = l.trim();
    if (t !== '') return t;
  }
  return '';
}
