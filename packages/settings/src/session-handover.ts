import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { handoverRanges, inRange, rangeText } from '@polyforge/contract';
import { failure, write } from '@polyforge/kernel';

/** When a session is too long; 0 leaves a line out. `since`: when the lines were last changed. */
export type HandoverSettings = { handoverThreshold: number; auto: boolean; messages: number; megabytes: number; since: number };
const defaults: HandoverSettings = { handoverThreshold: 600_000, auto: true, messages: 1800, megabytes: 300, since: 0 };
const fileOf = (state: string) => join(state, 'butler', 'settings.json');

export function readHandoverSettings(state: string): HandoverSettings {
  try { return { ...defaults, ...JSON.parse(readFileSync(fileOf(state), 'utf8')) }; }
  catch { return defaults; }
}

export function parseHandoverChange(input: Record<string, unknown>): Partial<Omit<HandoverSettings, 'since'>> {
  const [[key, value] = []] = Object.entries(input);
  const range = handoverRanges[key as keyof typeof handoverRanges];
  if (key !== 'auto' && !range) throw failure(400, '没有这个设置。');
  if (range ? !inRange(range, value) : typeof value !== 'boolean') throw failure(400, range ? rangeText(range) : '开关只能开或关。');
  return { [key!]: value };
}

export function saveHandoverSettings(state: string, change: Partial<Omit<HandoverSettings, 'since'>>): HandoverSettings {
  const next = { ...readHandoverSettings(state), ...change, ...(change.handoverThreshold === undefined && { since: Date.now() }) };
  write(fileOf(state), Buffer.from(JSON.stringify(next)), 0o600);
  return next;
}
