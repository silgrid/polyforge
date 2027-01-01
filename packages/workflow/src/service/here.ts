import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  scriptOf,
  type HereSource,
  type HereWorkflow,
  type HereWorkflowStep,
  type LaneEntry,
  type LaneHeader,
  type LaneStep,
} from '@polyforge/contract';
import { oweKey } from '../model/header.ts';
import { workflow, type LaneRoots } from './index.ts';

function stepOf(step: LaneStep): HereWorkflowStep {
  if (step.run === 'session') return { id: step.id, kind: 'session' };
  if (scriptOf(step)) return { id: step.id, kind: 'script' };
  const tool = step.run.startsWith('tool:') ? step.run.slice('tool:'.length) : step.run;
  return { id: step.id, kind: 'tool', tool };
}

function sourceOf(entry: LaneEntry): HereSource {
  if (entry.builtin || entry.customized) return 'builtin';
  if (entry.origin) return 'aihub';
  return 'custom';
}

export async function hereWorkflows(
  roots: LaneRoots,
  needsTicket: (header: LaneHeader) => boolean,
): Promise<HereWorkflow[]> {
  const entries = await workflow(roots).lanes.list();
  const out: HereWorkflow[] = [];
  for (const entry of entries) {
    if (entry.pending && !existsSync(join(roots.custom, entry.name))) continue;
    const header = entry.header;
    out.push({
      name: entry.name,
      summary: header?.summary ?? '',
      source: sourceOf(entry),
      params: header?.params ? { ...header.params } : {},
      steps: (header?.steps ?? []).map(stepOf),
      done: (header?.done ?? []).map(oweKey),
      ticketOnly: header ? needsTicket(header) : false,
    });
  }
  return out;
}
