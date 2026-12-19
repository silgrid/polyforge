import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { MailDispatch } from '@polyforge/messaging';

export type OwnerAnswer = {
  id: string;
  wi: string;
  project: string;
  text: string;
  by?: string;
  at: string;
  step?: string;
  round?: number;
  session?: string;
  dispatch?: MailDispatch;
  reason?: string;
  frozenLane?: unknown;
};
export type PendingOwnerAnswer = OwnerAnswer & { state: 'pending' | 'consumed' };
type ConsumedRow = { consumed: string; at: string };

export function ownerAnswerPath(root: string, wi: string) {
  return join(root, wi, 'owner-answers.jsonl');
}

export function ownerAnswers(root: string, wi: string): PendingOwnerAnswer[] {
  const file = ownerAnswerPath(root, wi);
  if (!existsSync(file)) return [];
  const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as OwnerAnswer | ConsumedRow);
  const answers = new Map<string, OwnerAnswer>();
  const consumed = new Set<string>();
  for (const row of rows) {
    if ('consumed' in row) consumed.add(row.consumed);
    else if (row.id) answers.set(row.id, row);
  }
  return [...answers.values()].map(answer => ({ ...answer, state: consumed.has(answer.id) ? 'consumed' : 'pending' }));
}

export function pendingOwnerAnswers(root: string, wi: string): PendingOwnerAnswer[] {
  return ownerAnswers(root, wi).filter(answer => answer.state === 'pending');
}

export function recordOwnerAnswer(root: string, wi: string, answer: OwnerAnswer): boolean {
  const file = ownerAnswerPath(root, wi);
  if (ownerAnswers(root, wi).some(existing => existing.id === answer.id)) return false;
  mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
  appendFileSync(file, JSON.stringify(answer) + '\n', { mode: 0o600, flush: true });
  return true;
}

export function consumeOwnerAnswer(root: string, wi: string, id: string, at = new Date().toISOString()): boolean {
  const file = ownerAnswerPath(root, wi);
  if (!pendingOwnerAnswers(root, wi).some(answer => answer.id === id)) return false;
  appendFileSync(file, JSON.stringify({ consumed: id, at } satisfies ConsumedRow) + '\n', { mode: 0o600, flush: true });
  return true;
}
