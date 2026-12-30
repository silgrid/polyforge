import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { write } from '@polyforge/kernel';

/** When a session is too long; 0 leaves a line out. `since`: when the lines were last changed. */
export type HandoverSettings = { handoverThreshold: number; auto: boolean; messages: number; megabytes: number; since: number };
const defaults: HandoverSettings = { handoverThreshold: 600_000, auto: true, messages: 1800, megabytes: 300, since: 0 };
const fileOf = (state: string) => join(state, 'butler', 'settings.json');

export function readHandoverSettings(state: string): HandoverSettings {
  try { return { ...defaults, ...JSON.parse(readFileSync(fileOf(state), 'utf8')) }; }
  catch { return defaults; }
}

export function saveHandoverSettings(state: string, change: Partial<Omit<HandoverSettings, 'since'>>): HandoverSettings {
  const next = { ...readHandoverSettings(state), ...change, ...(change.handoverThreshold === undefined && { since: Date.now() }) };
  write(fileOf(state), Buffer.from(JSON.stringify(next)), 0o600);
  return next;
}
