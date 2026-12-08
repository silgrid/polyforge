// butler.ts — what `pf file create` does when the butler files (PF_ACTOR=butler): the source it stamps, and the
// rules a ticket filed straight to ready keeps. AIHub admits a ready create from the butler on any lane; the lane
// list, the idempotency key and the primary-host check live here, as a guard against the butler's own slips: a
// batch filed twice, or filed by two hosts of one person.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { api, decode } from '@polyforge/pf-core/contract';
import { ReposDir } from '@polyforge/pf-core/layout';
import type { CliContext } from '../../kernel/context.ts';
import type { OpContext } from '../../kernel/op.ts';
import * as d from '../exec/daemon.ts';

/** The repository file that names the lanes the butler may file ready, one `ready_lanes=a,b` line. */
export const ButlerConf = '.polyforge/butler.conf';
/** The lanes when no repository of the project declares any: a batch and a rehearsal. */
export const DefaultReadyLanes: readonly string[] = ['integrate', 'rehearse'];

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

/** The lanes the butler may file ready in the workspace at ws: every clone's declaration, else the default. */
export function readyLanes(ws: string): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(join(ws, ReposDir)).sort();
  } catch {
    names = [];
  }
  let declared: string[] | null = null;
  for (const n of names) {
    let text: string;
    try {
      text = readFileSync(join(ws, ReposDir, n, ButlerConf), 'utf8');
    } catch {
      continue;
    }
    const lanes = readyLanesOf(text);
    if (lanes !== null) declared = [...(declared ?? []), ...lanes];
  }
  return declared ?? [...DefaultReadyLanes];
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
  const lanes = ws === '' ? [...DefaultReadyLanes] : readyLanes(ws);
  if (!lanes.includes(lane)) {
    throw new Error(`file create --ready: the butler files ready only on ${lanes.join(', ')} (${ButlerConf} ready_lanes=); file ${lane} as a draft for a person to approve`);
  }
  const me = decode(api.Me, ((await ctx.hub.me()) ?? Buffer.from('{}')).toString('utf8')) ?? {};
  const status = JSON.parse((await d.status(ctx.engine)).toString('utf8')) as { machine_id?: string };
  const primary = me.primary_machine_id ?? '';
  const here = status.machine_id ?? '';
  if (primary !== here) {
    throw new Error(`file create --ready: this host (${here || 'unknown'}) is not the primary host of ${me.display_name ?? me.id ?? 'this user'} (${primary || 'none'}): the primary host files the butler's tickets`);
  }
}
