// overrides.ts — the work item's step-overlay record (polyforge#286 dev.29
// B3; Go: internal/common/capsule/overrides.go): per step of this one work
// item, the model chain, the capability tier, the skip switch and the
// params' values, each aspect with the operator and time of its last change.
// Written only through the station (never by a step agent), it travels with
// the capsule chain and outranks every other candidate source at dispatch.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decode, go, marshalIndent, type GoType } from '../contract/index.ts';
import { compareGo } from '../gostd/text.ts';
import { WrappedError } from '../errors/index.ts';
import { writeAsync as atomicWrite } from '../atomicfile/index.ts';

/** The capsule-relative path of the step-overlay record (absent = no overlay). */
export const StepOverridesJSON = 'runtime-state/step-overrides.json';

/** One step param's overlay record; a clear keeps its operator and time with `cleared`. */
export interface ParamOverride {
  value?: string;
  by?: string;
  at?: string;
  cleared?: boolean;
}
export const ParamOverride: GoType<ParamOverride> = go.struct('capsule.ParamOverride', () => [
  go.field('value', go.string),
  go.field('by', go.string, 'omitempty'),
  go.field('at', go.string, 'omitempty'),
  go.field('cleared', go.bool, 'omitempty'),
]);

/** One step's overlay aspects, each with its own operator and time. */
export interface StepOverride {
  models?: string[] | null;
  models_by?: string;
  models_at?: string;
  models_cleared?: boolean;
  tier?: string;
  tier_by?: string;
  tier_at?: string;
  tier_cleared?: boolean;
  /** tri-state: null/absent = no skip aspect set */
  skip?: boolean | null;
  skip_by?: string;
  skip_at?: string;
  params?: Record<string, ParamOverride | null> | null;
}
export const StepOverride: GoType<StepOverride> = go.struct('capsule.StepOverride', () => [
  go.field('models', go.slice(go.string), 'omitempty'),
  go.field('models_by', go.string, 'omitempty'),
  go.field('models_at', go.string, 'omitempty'),
  go.field('models_cleared', go.bool, 'omitempty'),
  go.field('tier', go.string, 'omitempty'),
  go.field('tier_by', go.string, 'omitempty'),
  go.field('tier_at', go.string, 'omitempty'),
  go.field('tier_cleared', go.bool, 'omitempty'),
  go.field('skip', go.ptr(go.bool), 'omitempty'),
  go.field('skip_by', go.string, 'omitempty'),
  go.field('skip_at', go.string, 'omitempty'),
  go.field('params', go.map(go.ptr(ParamOverride)), 'omitempty'),
]);

/** The overlay record: every step carrying at least one aspect. */
export interface StepOverrides {
  steps?: Record<string, StepOverride | null> | null;
}
export const StepOverrides: GoType<StepOverrides> = go.struct('capsule.StepOverrides', () => [
  go.field('steps', go.map(go.ptr(StepOverride))),
]);

/**
 * The capsule's overlay record; a capsule without one answers an empty
 * record, a torn or unreadable one is an error — the write path must not
 * overwrite state it could not read.
 */
export async function readStepOverrides(capsuleDir: string): Promise<StepOverrides> {
  let raw: string;
  try {
    raw = await readFile(join(capsuleDir, StepOverridesJSON), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { steps: {} };
    throw new WrappedError(`read ${StepOverridesJSON}: `, e);
  }
  let ov: StepOverrides | undefined;
  try {
    ov = decode(StepOverrides, raw);
  } catch (e) {
    throw new WrappedError(`${StepOverridesJSON} does not parse (not overwriting it; fix or remove the file, then retry): `, e);
  }
  return { ...ov, steps: ov?.steps ?? {} };
}

/** Whether an entry carries no aspect (it is dropped before a write). */
function empty(e: StepOverride | null | undefined): boolean {
  return (
    !e ||
    (!e.models?.length && !e.models_by && !e.models_at && !e.tier && !e.tier_by && !e.tier_at &&
      (e.skip === undefined || e.skip === null) && !e.skip_by && !e.skip_at && !(e.params && Object.keys(e.params).length))
  );
}

/**
 * Writes the overlay record to capsuleDir atomically (0644, indented, a
 * trailing newline). An entry that carries no aspect is dropped first; the
 * steps map stays an object, never null. ov itself is not modified.
 */
export async function writeStepOverrides(capsuleDir: string, ov: StepOverrides): Promise<void> {
  const steps: Record<string, StepOverride | null> = {};
  for (const [id, e] of Object.entries(ov.steps ?? {})) if (!empty(e)) steps[id] = e;
  const blob = marshalIndent(StepOverrides, { ...ov, steps }, '', '  ');
  await atomicWrite(join(capsuleDir, StepOverridesJSON), Buffer.from(blob + '\n'), 0o644);
}

/** The ids of the steps whose overlay sets the skip switch, sorted as Go sorts strings. */
export function overlaySkips(ov: StepOverrides): string[] {
  const out: string[] = [];
  for (const [id, e] of Object.entries(ov.steps ?? {})) if (e?.skip === true) out.push(id);
  return out.sort(compareGo);
}
