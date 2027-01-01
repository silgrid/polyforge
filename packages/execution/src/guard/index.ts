import { join } from 'node:path';
import { TICKET_ACTIONS } from '@polyforge/contract';
import { Guard as Engine, type GuardOptions as EngineOptions, type LedgerEntry, type Run } from '@polyforge/workflow/host';
import { unreachable } from '../station/starts.ts';
import { Capsule, type CapsuleOptions } from './capsule.ts';
import { Landing, type LandingOptions } from './landing.ts';
import { capsuleDir, reopenRepos } from './store.ts';

export * from '../model/index.ts';
export {
  Gate, Slots, memberSteps, MemberStore, ledgerTakesOver, previousSession, recoverWoken, locateSession, memberIndex,
  notTurnMessage, type SlotKind, type GuardBus, type GateRow, type Woken, type Members, type LocatedView,
  type SessionPlace, type FixedPlace, type MemberIndex, type InterruptedMember, type MemberCrashpoint,
  type Crashpoint, type CrashpointKind, type InterruptedRecovery,
} from '@polyforge/workflow/host';
export { capsuleDir, placeCapsule, quarantineCapsule } from './store.ts';
export { Landing, type LandingOptions } from './landing.ts';

export type GuardOptions = EngineOptions & { landing?: LandingOptions; capsule?: CapsuleOptions };

const apart = (run: Run, other: Run) => other.lane.project === run.lane.project &&
  (run.lane.header.exclusive || other.lane.header.exclusive) ? '同项目有一张独占的工单在跑，等它跑完再答一次' : undefined;

function leaves({ lane: { header: { steps } }, step }: Run, change: LedgerEntry['change']) {
  const nearest = steps.slice(0, steps.findIndex(s => s.id === step) + 1).findLast(s => s.run === 'tool:sync' || s.run === 'tool:merge');
  const unmerged = nearest?.id === step && (change.kind !== 'tool.done' || change.cause !== undefined);
  return !(nearest?.run === 'tool:sync' || unmerged);
}

export class Guard extends Engine<Landing, Capsule> {
  constructor(options: GuardOptions) {
    const { root, landing, capsule } = options;
    super(options, {
      dir: wi => capsuleDir(root, wi), reopen: reopenRepos, apart, leaves, unreachable, actions: TICKET_ACTIONS,
      landing: tell => new Landing(join(root, 'landing-leases.json'), landing, (wi, event) => tell(wi, event, { wi })),
      copy: (wi, tell) => capsule && new Capsule(root, capsuleDir(root, wi), wi, capsule, (kind, body) => tell(wi, kind, body)),
      history: id => capsule?.history(id) ?? [],
      log: capsule && (line => capsule.log(line)),
    });
  }

  checkout(wi: string, signal?: AbortSignal) {
    return this.copy(wi)?.checkout(signal);
  }
}
