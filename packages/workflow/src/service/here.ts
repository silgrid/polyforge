import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  scriptOf,
  type HereAction,
  type HereSource,
  type HereWorkflow,
  type HereWorkflowStep,
  type LaneActionMeta,
  type LaneEntry,
  type LaneFields,
  type LaneHeader,
  type LaneStep,
} from '@polyforge/contract';
import { mask } from '@polyforge/kernel';
import { oweKey } from '../model/header.ts';
import { workflow, type LaneRoots } from './index.ts';

function stepOf(step: LaneStep): HereWorkflowStep {
  const inputs = step.inputs && Object.keys(step.inputs).length > 0
    ? Object.fromEntries(Object.entries(step.inputs).map(([key, value]) => [key, mask(value)]))
    : undefined;
  const owes = step.owes?.length ? step.owes.map(oweKey) : undefined;
  const actions = step.actions?.length ? [...step.actions] : undefined;
  const details = {
    ...(inputs && { inputs }),
    ...(owes && { owes }),
    ...(actions && { actions }),
  };
  if (step.run === 'session') return { id: step.id, kind: 'session', ...details };
  if (scriptOf(step)) return { id: step.id, kind: 'script', ...details };
  const tool = step.run.startsWith('tool:') ? step.run.slice('tool:'.length) : step.run;
  return { id: step.id, kind: 'tool', tool, ...details };
}

export function hereActions(
  groups: readonly { scope: HereAction['scope']; actions: Readonly<Record<string, LaneActionMeta>> }[],
): HereAction[] {
  const rows: HereAction[] = [];
  const seen = new Set<string>();
  for (const { scope, actions } of groups) {
    for (const [name, meta] of Object.entries(actions)) {
      if (name === 'script' || seen.has(name)) continue;
      seen.add(name);
      rows.push({ name, label: mask(meta.label), ...(meta.alone && { alone: true }), scope });
    }
  }
  return rows;
}

function sourceOf(entry: LaneEntry): HereSource {
  if (entry.builtin || entry.customized) return 'builtin';
  if (entry.origin) return 'aihub';
  return 'custom';
}

function maskParamValue(key: string, value: string): string {
  if (value !== '' && mask(`${key}=x`) === `${key}=***`) return '***';
  return mask(value);
}

function maskedParams(params: Record<string, string> | undefined): Record<string, string> {
  if (!params) return {};
  return Object.fromEntries(Object.entries(params).map(([key, value]) => [key, maskParamValue(key, value)]));
}

export async function hereWorkflows(
  roots: LaneRoots,
  needsTicket: (header: LaneHeader) => boolean,
  fields?: LaneFields,
): Promise<HereWorkflow[]> {
  const entries = await workflow({ ...roots, fields }).lanes.list();
  const out: HereWorkflow[] = [];
  for (const entry of entries) {
    if (entry.pending && !existsSync(join(roots.custom, entry.name))) continue;
    const header = entry.header;
    if (entry.error || !header) {
      out.push({
        name: entry.name,
        summary: '',
        source: sourceOf(entry),
        params: {},
        steps: [],
        done: [],
        ticketOnly: false,
        error: mask(entry.error ?? 'workflow could not be loaded'),
      });
      continue;
    }
    out.push({
      name: entry.name,
      summary: mask(header.summary),
      source: sourceOf(entry),
      params: maskedParams(header.params),
      steps: header.steps.map(stepOf),
      done: (header.done ?? []).map(oweKey),
      ticketOnly: needsTicket(header),
    });
  }
  return out;
}
