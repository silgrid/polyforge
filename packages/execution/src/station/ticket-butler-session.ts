import { createHash } from 'node:crypto';
import { candidatePicks, type Catalog } from '@polyforge/contract';
import type { HubEngine } from '@polyforge/hub/host';
import type { TokenRegistry } from '@polyforge/identity';
import { errorText } from '@polyforge/kernel';
import type { Harness } from '@polyforge/session/host';
import type { ProjectSettings } from '@polyforge/settings';
import { ticketButlerModels } from '@polyforge/workspace';
import { butlerHandbookPreface, butlerSession, type workflow } from '@polyforge/workflow/host';
import { ticketPreface } from '../addressbook.ts';
import { butlerParts, readTicketHandbook, type Guard, type TicketButlerOptions } from '../index.ts';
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
  settingsNow(project: string): Partial<ProjectSettings> | undefined;
  ending: Set<Promise<unknown>>;
};

/** A ticket's butler: the engine's session, with the project handbook, the project's models and a butler's token. */
export function ticketButlerSession({ c, station, guard, tokens, root, handbook, park, settingsNow, ending }: TicketButlerPorts,
  { project, wi, cwd, config }: { project: string; wi: string; cwd: string; config: Partial<ProjectSettings> }, onRemoved: () => void) {
  const { bus, sessions, mailbox, log } = station;
  const { profile: hub, hub: client } = c;
  const onError = (error: unknown) => log(`${hub}/${project}/${wi}: ${errorText(error)}`);
  async function select() {
    const chain = ticketButlerModels(config, c.live.getDefaultModels());
    if (!chain?.length) return await station.available('pi', 'butler') ? { harness: 'pi' as const, requested: undefined } : undefined;
    const catalogs: Partial<Record<Harness, Catalog | null>> = {};
    const readCatalog = async (harness: Harness) => station.catalog ? await station.catalog(harness, cwd).catch(() => null) : null;
    for (const candidate of chain) {
      const pick = candidatePicks(candidate);
      if (!pick || !await station.available(pick.harness, 'butler').catch(() => false)) continue;
      if (pick.harness !== 'claude') {
        if (catalogs[pick.harness] === undefined) catalogs[pick.harness] = await readCatalog(pick.harness);
        const model = pick.requested.model!;
        if (catalogs[pick.harness]?.models.every(m => m.id !== model.id || (model.provider && m.provider !== model.provider))) continue;
      }
      return pick;
    }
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
    const book = unread ? undefined : createHash('sha256').update(handbooks).digest('hex');
    return { handbooks, book };
  }
  return butlerSession({ hub, project, wi, cwd, root, bus, guard, sessions, mailbox, park, onError, ending }, {
    ...butlerParts(root), select, books: readBooks, threshold: () => station.threshold(),
    reread() { config = settingsNow(project) ?? config; },
    preface: handbooks => ticketPreface({ handbooks, guard, root, wi }),
    pass(generation) {
      const token = tokens.mint({ kind: 'butler', cell: hub, project, wi, step: '', spawnN: generation, round: 0 });
      return { env: { PF_BUTLER_TOKEN: token, PF_DAEMON_SOCKET: c.cfg.socketPath },
        bind: id => tokens.bindSession(token, id), revoke: () => tokens.revoke(token) };
    },
  }, onRemoved);
}
