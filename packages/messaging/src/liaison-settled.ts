import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentRound } from '@polyforge/contract';
import { write } from '@polyforge/kernel';

type Which = Pick<AgentRound, 'id' | 'profile'>;
type Settled = { round: AgentRound; at: string; undone?: true };

const keptMs = 7 * 24 * 60 * 60_000;

export function createSettled(state: string) {
  const file = join(state, 'liaison-settled.json');
  let rows: Settled[] = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];

  const find = ({ id, profile }: Which) => rows.find(({ round }) => round.id === id && round.profile === profile);

  function save(next: Settled[]): void {
    write(file, Buffer.from(JSON.stringify(next)), 0o600);
    rows = next;
  }
  function keep(wanted: (row: Settled) => boolean): void {
    const next = rows.filter(wanted);
    if (next.length < rows.length) save(next);
  }

  return {
    rounds: () => rows.map(({ round }) => round),
    lastId: (which: Which) => find(which)?.round.lastId,
    undone(round: Which & Pick<AgentRound, 'lastId'>): boolean {
      const row = find(round);
      return row?.undone === true && row.round.lastId === round.lastId;
    },
    add(round: AgentRound): void {
      const before = find(round);
      save([{ round, at: new Date().toISOString() }, ...rows.filter(row => row !== before)]);
    },
    takeBack(which: Which): void {
      const taken = find(which);
      if (taken) save(rows.map(row => row === taken ? { ...row, undone: true } : row));
    },
    drop(which: Which): void {
      const dropped = find(which);
      keep(row => row !== dropped);
    },
    dropWhere(gone: (round: AgentRound, at: string) => boolean): void {
      keep(({ round, at }) => !gone(round, at));
    },
    prune(profile: string | undefined, open: AgentRound[]): void {
      keep(({ round, at, undone }) => {
        if (round.profile !== profile) return true;
        const now = open.find(row => row.id === round.id);
        if (now) return undone === true && now.lastId === round.lastId;
        return Date.now() - Date.parse(at) < keptMs;
      });
    },
  };
}
