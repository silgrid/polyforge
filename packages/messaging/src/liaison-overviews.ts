import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { OwnerLocalAddress } from '@polyforge/contract';
import { errorText, write } from '@polyforge/kernel';
import type { SessionNow } from './hand-back.ts';
import type { createMailbox, LocalAddress, Project } from './mailbox/index.ts';

export type Bound = Project & { workspace: string };
export type OverviewPorts = {
  state: string;
  mailbox: Pick<ReturnType<typeof createMailbox>, 'accept' | 'pending' | 'reached'>;
  bound(): Promise<Bound[]>;
  session(): (Pick<SessionNow, 'running' | 'opener' | 'answers'> & { id: string }) | undefined;
  open(): Promise<string>;
  log(line: string): void;
  now?(): number;
};

const retryMs = 60 * 60_000;
const nameOf = ({ hub, project }: Project) => `${encodeURIComponent(hub)}__${encodeURIComponent(project)}`;
const askedFor = (project: Project) => `learn:${nameOf(project)}:`;

export function createOverviews({ state, mailbox, bound, session, open, log, now = Date.now }: OverviewPorts) {
  const dir = join(state, 'liaison'), fileOf = (project: Project) => join(dir, `${nameOf(project)}.md`);
  const failing = new Set<string>();
  let tending: Promise<unknown> = Promise.resolve();

  async function keep(letter: string, text: string): Promise<void> {
    const project = (await bound()).find(row => letter.startsWith(askedFor(row)));
    if (project) write(fileOf(project), Buffer.from(`${text}\n`), 0o600);
  }

  async function ask(hub: string): Promise<void> {
    const all = await bound(), names = new Set(all.map(row => `${nameOf(row)}.md`));
    for (const file of existsSync(dir) ? readdirSync(dir) : []) if (!names.has(file)) rmSync(join(dir, file));
    const at = session(), box: LocalAddress | undefined = at && `session:${at.id}`;
    if (at?.running || (box && mailbox.pending([box]).length)) return;
    const lately = (box ? mailbox.reached(box) : []).filter(row => now() - Date.parse(row.at) < retryMs);
    const next = all.find(row => row.hub === hub && !existsSync(fileOf(row)) && !lately.some(({ id }) => id.startsWith(askedFor(row))));
    if (!next) return;
    mailbox.accept({ id: `${askedFor(next)}${randomUUID()}`, from: OwnerLocalAddress, to: `session:${await open()}`, at: new Date(now()).toISOString(), source: 'system',
      text: `去了解一下项目 ${next.project}（AIHub ${next.hub}），目录 ${next.workspace}。\n看完后，这一轮的回答只写它的概览，40 行内。主机会存下来，以后来信时给你看。` });
  }

  return {
    path: (hub: string, project: string): string | undefined => [fileOf({ hub, project })].find(existsSync),
    tend(hub: string): Promise<void> {
      const turn = tending.then(() => ask(hub));
      tending = turn.catch(() => {});
      return turn;
    },
    async row(id: string, { type, message, aborted }: Record<string, unknown>): Promise<void> {
      if (type === 'prompt_error') failing.add(id);
      if (type === 'agent_start' || (message as { role?: string } | undefined)?.role === 'assistant') failing.delete(id);
      if (type !== 'agent_settled' && type !== 'prompt_done') return;
      const at = !failing.delete(id) && !aborted ? session() : undefined;
      if (at?.id !== id || !at.opener?.startsWith('learn:')) return;
      const { opener } = at, last = at.answers(opener).findLast(row => row.opener === opener);
      if (last && !last.aside) await keep(opener, last.text).catch(error => log(`联络员：${errorText(error)}`));
    },
  };
}
export type Overviews = ReturnType<typeof createOverviews>;
