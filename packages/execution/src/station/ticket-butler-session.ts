import type { HubEngine } from '@polyforge/hub/host';
import type { TokenRegistry } from '@polyforge/identity';
import { errorText } from '@polyforge/kernel';
import type { ProjectSettings } from '@polyforge/settings';
import { butlerHandbookPreface, butlerSession, type Snapshot, type workflow } from '@polyforge/workflow/host';
import { ticketAddressBook } from '../addressbook.ts';
import { butlerParts, readTicketHandbook, type Guard, type TicketButlerOptions } from '../index.ts';
import { butlerPick } from './butler-pick.ts';
import type { StationWiring } from './connect.ts';

const handbookWaitMs = 20_000;
async function within<T>(ms: number, task: Promise<T>): Promise<T> {
  const { promise: late, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new Error(`AIHub 超过 ${ms / 1000} 秒没有回答`)), ms);
  try { return await Promise.race([task, late]); } finally { clearTimeout(timer); }
}

export type TicketButlerPorts = {
  c: HubEngine; station: StationWiring; guard: Guard; tokens: TokenRegistry; root: string;
  handbook: ReturnType<typeof workflow>['handbook']; park: TicketButlerOptions['park'];
  settings(project: string): Promise<Partial<ProjectSettings>>;
  ending: Set<Promise<unknown>>;
};

export function ticketButlerSession({ c, station, guard, tokens, root, handbook, park, settings, ending }: TicketButlerPorts,
  { project, wi, cwd }: { project: string; wi: string; cwd: string }, onRemoved: () => void) {
  const { bus, sessions, mailbox, log } = station;
  const { profile: hub, hub: client } = c;
  const onError = (error: unknown) => log(`${hub}/${project}/${wi}: ${errorText(error)}`);
  async function agent() {
    const { butler, workflows } = await settings(project), models = butler?.ticket?.models;
    return { ...(models && { models }), ...workflows?.[(guard.get(wi).lane as Snapshot).header.lane]?.agent };
  }
  async function readBooks() {
    let unread = false;
    const [parts, projectText] = await Promise.all([
      Promise.all(butlerHandbookPreface.map(part => handbook.read(part).catch(() => undefined))),
      within(handbookWaitMs, readTicketHandbook(client, project)).catch(error => {
        unread = true;
        onError(new Error(`项目手册没读到，下一条输入再读：${errorText(error)}`));
        return undefined;
      }),
    ]);
    const handbooks = [...parts, projectText?.text].filter((text): text is string => typeof text === 'string' && text.length > 0).join('\n\n');
    return { handbooks, unread };
  }
  return butlerSession({ hub, project, wi, cwd, bus, guard, sessions, mailbox, park, onError, ending }, {
    ...butlerParts(root), agent, books: readBooks, threshold: () => station.threshold(), addressBook: () => ticketAddressBook(guard, root, wi),
    select: (models = c.live.getDefaultModels()) => butlerPick(station, cwd, models),
    pass(_, generation) {
      const token = tokens.mint({ kind: 'butler', cell: hub, project, wi, step: '', spawnN: generation, round: 0 });
      return { env: { PF_BUTLER_TOKEN: token, PF_DAEMON_SOCKET: c.cfg.socketPath },
        bind: id => tokens.bindSession(token, id), revoke: () => tokens.revoke(token) };
    },
  }, onRemoved);
}
