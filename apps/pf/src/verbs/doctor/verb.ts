// verb.ts — `pf doctor`, the station's single health face
// (Go: internal/polyforge/cli/verbs_doctor.go cmdDoctor,
// countFails).
//
// Exit codes: 0 every check passes, 1 any check fails, 2 usage errors.
// --json emits doctorReport (report.ts). --page is the health page's: the
// checks it shows, a JSON line each as it ends, then a line with the
// cells. The human output is the default
// Cell's full report, then one section per named Cell under a header
// naming the Cell and its file. `--profile` narrows nothing: the doctor
// always examines every Cell. The verb loads the config
// itself (NoConfigLoad): an unloadable config is the subject of the
// report, not an early exit. Credential values are never shown.
//
// Removed flags: --harness (§9.1 K-1: no row of that projection is left),
// --prune-chat-state (D7), --fix-harness-prompts (Y3) and
// --fix-install-layout (plan-arch: doctor_layout goes with the bare-metal
// install); their rows are gone with them.

import { cli as wire, encodeDocument, marshal, OrderedObject } from '@polyforge/contract/host';
import { GoRawJSON } from '@polyforge/kernel';
import { extensionsPointer, type Verb } from '../../kernel/command.ts';
import { stationToken } from '@polyforge/execution';
import { newProxyClient, udsTransport } from '../../transport/index.ts';
import { callEngine } from '@polyforge/execution';
import { inspectLanes, laneHeaders, missingLanes, missingLanesText } from '@polyforge/workflow';
import { workItems } from '../../shared/response.ts';
import type { CliContext } from '../../kernel/context.ts';
import { type FlagSet } from '../../kernel/flag.ts';
import { out, padRunes } from '../../render/index.ts';
import { runDoctorChecks, type DoctorReport, type DoctorCheck, type DoctorSection } from '@polyforge/host';

const checkObject = (check: DoctorCheck) => new OrderedObject([
  ['name', check.name], ['status', check.status], ['detail', check.detail], ['cell', check.cell || undefined],
  ['items', check.items?.length ? check.items.map(item => new OrderedObject([
    ['subject', item.subject || undefined], ['name', item.name], ['status', item.status],
    ['detail', item.detail || undefined], ['hint', item.hint || undefined],
  ])) : undefined],
]);

function cellsObject(report: DoctorReport['cells']) {
  const cells = Object.entries(report ?? {}).map(([name, cell]) => {
    const harnesses = Object.entries(cell.harnesses ?? {}).map(([id, status]) =>
      [id, new GoRawJSON(marshal(wire.HarnessStatus, status))]);
    return [name, new OrderedObject([
      ['harnesses', harnesses.length ? Object.fromEntries(harnesses) : undefined],
      ['execution_disabled', cell.execution_disabled || undefined], ['probe_error', cell.probe_error || undefined],
    ])];
  });
  return cells.length ? Object.fromEntries(cells) : undefined;
}

/** Check and item order follows the report; profile and harness maps use sorted keys. */
export function reportJSON(report: DoctorReport): string {
  return encodeDocument(new OrderedObject([
    ['ok', report.ok], ['checks', report.checks?.map(checkObject) ?? null], ['cells', cellsObject(report.cells)],
  ]));
}

/** Go countFails. */
export function countFails(checks: readonly DoctorCheck[]): number {
  return checks.filter((c) => c.status === 'fail').length;
}

/** The human report: a named Cell's rows under a header naming the Cell and its file; the default Cell's carry none. */
export function renderHuman(checks: readonly DoctorCheck[], sections: readonly DoctorSection[], ok: boolean): string {
  const files = new Map<string, string>();
  for (const s of sections) files.set(s.profile, s.path);
  const headed = new Set<string>();
  let b = '';
  for (const c of checks) {
    const cell = c.cell ?? '';
    const path = files.get(cell);
    if (path !== undefined && !headed.has(cell)) {
      headed.add(cell);
      b += `== Cell ${cell}: ${path} ==\n`;
    }
    b += `${padRunes(c.status, 6)} ${c.name}  ${c.detail}\n`;
  }
  b += `\nok: ${ok}\n`;
  return b;
}

export const doctorVerb: Verb = {
  usage: 'pf doctor [--prune-scratch] [--prune-repos] [--prune-capsules] [--prune-rebuildables] [--page] [--json]',
  setup(fs: FlagSet) {
    fs.bool('page', false, "for the host's health page: run only the checks it shows and print each as one JSON line when it ends, then a line with the cells");
    fs.bool(
      'prune-scratch',
      false,
      "remove the mapped workspaces' stale scratch batches (raw/ past 3 days, tasks/ and sessions/ past 14 days); entries outside the categories are only ever reported (default: report only)",
    );
    fs.bool(
      'prune-repos',
      false,
      "remove only repos/ from the capsules, live or set aside, of wrapped, failed or canceled work items untouched for more than 14 days, unless a clone holds unpushed work; the records stay (default: remove nothing; never while the daemon is down)",
    );
    fs.bool(
      'prune-capsules',
      false,
      "slim wrapped work items' capsules (live or set aside) to artifacts/ + capsule.json, and remove the external git dirs and set-aside scenes of failed/canceled ones, untouched for more than 14 days (default: report them only; never while the daemon is down)",
    );
    fs.bool(
      'prune-rebuildables',
      false,
      'remove the rebuildable build products the mapped repositories declare (.polyforge/capsule-gc.conf) from the capsules of terminal work items (wrapped, failed or canceled, live or set aside) no daemon job holds, without waiting for the 14-day retention — only all-ignored directories with no tracked or untracked-not-ignored content and no nested repository; artifacts/, capsule.json, git state and local commits are never touched (default: report them only; never while the daemon is down)',
    );
  },
  async run(cli: CliContext, fs: FlagSet, pos: string[]) {
    if (pos.length !== 0) throw new Error(`doctor: unexpected arguments [${pos.join(' ')}]`);
    const flag = (name: string) => fs.lookup(name)?.value.string() === 'true';
    const page = flag('page');
    const token = stationToken(cli.env);
    const { checks, sections, cells } = await runDoctorChecks({
      configPath: cli.configPath, env: cli.env, extensionsPointer,
      laneInspect: inspectLanes,
      laneHeaders,
      laneMissingText: async (roots, items) => {
        const rows = await missingLanes(roots, items);
        return rows === null ? null : missingLanesText(rows);
      },
      workItems,
      proxy: (socket, profile, timeoutMs) => newProxyClient(socket, profile, { token, timeoutMs }),
      status: (socket, profile, timeoutMs, harnesses) => callEngine(
        udsTransport({ socket, profile, token, timeoutMs }), 'GET', '/status', harnesses ? { query: 'harnesses=1' } : {}),
    }, {
      scratch: flag('prune-scratch'),
      repos: flag('prune-repos'),
      capsules: flag('prune-capsules'),
      rebuildables: flag('prune-rebuildables'),
    }, page ? check => out(cli, encodeDocument(checkObject(check))) : undefined);
    const all = [...checks];
    for (const s of sections) all.push(...s.checks);
    const fails = countFails(all);
    const ok = fails === 0;
    if (page) {
      out(cli, encodeDocument({ cells: cells && cellsObject(cells) }));
    } else if (cli.json) {
      const doc: DoctorReport = { ok, checks: all };
      if (cells !== null) doc.cells = cells;
      out(cli, reportJSON(doc));
    } else {
      cli.stdout.write(renderHuman(all, sections, ok));
    }
    // the report's exit-code semantics: 0 all-pass, 1 any-fail (the kernel prints the one-line verdict)
    if (fails > 0) throw new Error(`doctor: ${fails} check(s) failed — see the report above`);
  },
};
