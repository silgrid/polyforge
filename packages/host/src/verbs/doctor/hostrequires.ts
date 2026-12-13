// hostrequires.ts — `pf doctor`'s "host prerequisites" row (polyforge#286
// dev.29 C8; Go: internal/polyforge/cli/doctor_host_requires.go). A
// repository declares the host tools its fast gate needs in its
// .polyforge/verify-scope.conf (`host_requires=<name>|<probe>|<hint>`); the
// scope engine of the station's lane set lists them (`--json`,
// `host_requires`), and this row runs each probe with `bash -c` from the
// clone's root, stdin closed, under the step PATH. A probe exiting 0 passes
// (its first output line shown); a non-zero exit or a timeout fails the row
// with the install hint. The doctor installs nothing and names no
// prerequisite of its own. Skipped while the station does not answer or
// reports no workflows dir or step PATH. Each probed declaration is also one
// of the row's items: its repo, the tool, its verdict and the install hint.

import { statSync } from 'node:fs';
import { join } from 'node:path';
import { environ, errorText } from '@polyforge/kernel';
import { GeneratedDir, isRepoClone, repoCloneDir, ReposDir } from '../../../../workspace/src/index.ts';
import { readDir } from './gofs.ts';
import type { DoctorRun } from './ladder.ts';
import { runBounded } from './proc.ts';
import { row, type DoctorCheck, type DoctorCheckItem, type Row } from './report.ts';

/** one probe's and one engine call's bound (a test seam) */
export const hostRequiresSeams = { timeoutMs: 30_000 };

/** Go hostRequiresCheck: the skip judgement and the row's arguments from the station's status. */
export async function hostRequiresCheck(r: DoctorRun): Promise<Row> {
  if (!r.sockOK) {
    return ['skip', 'not run: the daemon is unreachable, so the scope engine its lane set ships and the PATH its steps run under are unknown (start the station — the host\'s service manager runs it — then re-run the doctor)'];
  }
  if (r.status.workflows_dir === '') return ['skip', 'not run: the daemon reports no workflows dir, so its scope engine is unknown'];
  if (r.status.step_path === '') return ['skip', 'not run: the daemon reports no step PATH, so the PATH a probe must run under is unknown'];
  const engine = join(r.status.workflows_dir, '_shared', 'scripts', 'verify-scope');
  return row(await hostRequiresRow(r.present, engine, r.status.step_path, hostRequiresSeams.timeoutMs, r.env));
}

/** One declaration as the engine lists it. */
interface HostRequire {
  name: string;
  probe: string;
  hint: string;
}

/** Go hostRequiresRow: probes every host prerequisite the .repo clones of the workspaces declare. */
export async function hostRequiresRow(workspaces: readonly string[], engine: string, stepPath: string, timeoutMs: number, env: Readonly<Record<string, string | undefined>>): Promise<DoctorCheck> {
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
      try {
        if (!statSync(join(clone, GeneratedDir, 'verify-scope.conf')).isFile()) continue;
      } catch {
        continue;
      }
      const who = `\`${e.name}\` (${ws})`;
      const reqs = await hostRequiresOf(engine, clone, env);
      if (reqs instanceof Error) {
        notes.push(`${who}: the scope engine could not list its host prerequisites: ${reqs.message}`);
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

/** Go's runBounded error text: a deadline wraps context.DeadlineExceeded. */
function boundedErr(r: { err: string; timedOut: boolean }): string {
  return r.timedOut ? `context deadline exceeded: ${r.err}` : r.err;
}

/** Go hostRequiresOf: asks the engine for the clone's declarations (`--base HEAD` leaves the diff empty). */
async function hostRequiresOf(engine: string, clone: string, env: Readonly<Record<string, string | undefined>>): Promise<HostRequire[] | Error> {
  const r = await runBounded(['python3', engine, '--json', '--base', 'HEAD'], { dir: clone, env: environ(env), timeoutMs: hostRequiresSeams.timeoutMs, selfPath: env.PATH ?? '', merged: false });
  if (r.err !== '') {
    const msg = lastLine(r.errOut);
    return new Error(msg !== '' ? `${boundedErr(r)}: ${msg}` : boundedErr(r));
  }
  let doc: unknown;
  try {
    doc = JSON.parse(r.out);
  } catch (e) {
    return new Error(`its --json report does not decode: ${goJSONSyntax(r.out, e)}`);
  }
  const list = typeof doc === 'object' && doc !== null ? (doc as { host_requires?: unknown }).host_requires : undefined;
  if (!Array.isArray(list)) return [];
  return list.map((q) => {
    const o = (typeof q === 'object' && q !== null ? q : {}) as Record<string, unknown>;
    const s = (k: string) => (typeof o[k] === 'string' ? (o[k] as string) : '');
    return { name: s('name'), probe: s('probe'), hint: s('hint') };
  });
}

/** encoding/json's syntax error text for the common cases (empty input, trailing garbage). */
function goJSONSyntax(text: string, e: unknown): string {
  if (text.trim() === '') return 'unexpected end of JSON input';
  return errorText(e);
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

/** lastLine: s's last line holding more than blanks. */
export function lastLine(s: string): string {
  const lines = s.trim().split('\n');
  return lines[lines.length - 1]!.trim();
}
