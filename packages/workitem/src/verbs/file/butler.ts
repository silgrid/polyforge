// butler.ts — what `pf file create` does when the butler files (PF_ACTOR=butler): the source it stamps, and the
// rules a ticket filed straight to ready keeps. AIHub admits a ready create from the butler on any lane; the lane
// list, the idempotency key and the primary-host check live here, as a guard against the butler's own slips: a
// batch filed twice, or filed by two hosts of one person.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { api, decode } from '../../../../contract/index.ts';
import { ReposDir } from '../../../../workspace/src/index.ts';
import type { CliContext } from '../../../../../apps/pf/src/kernel/context.ts';
import type { OpContext } from '../../../../../apps/pf/src/kernel/op.ts';
import * as d from '../../../../../apps/pf/src/verbs/exec/daemon.ts';

/** The repository file that names the lanes the butler may file ready, one `ready_lanes=a,b` line. */
export const ButlerConf = '.polyforge/butler.conf';

/** The `ready_lanes=` of one butler.conf text (null = the file declares none). */
export function readyLanesOf(text: string): string[] | null {
  let out: string[] | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const m = /^ready_lanes\s*=\s*(.*)$/.exec(line);
    if (m === null) continue;
    out = [...(out ?? []), ...m[1]!.split(',').map((s) => s.trim()).filter((s) => s !== '')];
  }
  return out;
}

/** The lanes the butler may file ready in the workspace at ws: what its clones declare (none declared: none). */
export function readyLanes(ws: string): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(join(ws, ReposDir)).sort();
  } catch {
    names = [];
  }
  const declared: string[] = [];
  for (const n of names) {
    let text: string;
    try {
      text = readFileSync(join(ws, ReposDir, n, ButlerConf), 'utf8');
    } catch {
      continue;
    }
    declared.push(...(readyLanesOf(text) ?? []));
  }
  return declared;
}

/**
 * Refuses the butler's ready create that breaks a rule: a lane off the list, no idempotency key, or a host that is not
 * its user's primary (another host of the same person files it).
 */
export async function checkButlerReady(cli: CliContext, ctx: OpContext, project: string, lane: string, key: string): Promise<void> {
  if (lane === '') throw new Error('file create --ready: name the lane with --bundle');
  if (key === '') throw new Error('file create --ready: the butler files a ready ticket with --idem <key>, so a rerun or another host files it once');
  const routed = await cli.routedCellMapping();
  let ws = '';
  try {
    ws = routed.plan.workspaceFor(project);
  } catch {
    ws = '';
  }
  const lanes = ws === '' ? [] : readyLanes(ws);
  if (!lanes.includes(lane)) {
    const listed = lanes.length === 0 ? `no lane: no repository of ${project} declares ready_lanes= in ${ButlerConf}` : `only on ${lanes.join(', ')} (${ButlerConf} ready_lanes=)`;
    throw new Error(`file create --ready: the butler files ready ${listed}; file ${lane} as a draft for a person to approve`);
  }
  const me = decode(api.Me, ((await ctx.hub.me()) ?? Buffer.from('{}')).toString('utf8')) ?? {};
  const status = JSON.parse((await d.status(ctx.engine)).toString('utf8')) as { machine_id?: string };
  const primary = me.primary_machine_id ?? '';
  const here = status.machine_id ?? '';
  if (primary !== here) {
    throw new Error(`file create --ready: this host (${here || 'unknown'}) is not the primary host of ${me.display_name ?? me.id ?? 'this user'} (${primary || 'none'}): the primary host files the butler's tickets`);
  }
}
