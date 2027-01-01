import { TICKET_ACTIONS } from '@polyforge/contract';
import { Guard as Engine, type GuardOptions as EngineOptions, type Run } from '@polyforge/workflow/host';
import type { DecisionComment } from '../model/index.ts';
import type { CapsuleOptions } from './capsule.ts';
import { createTicketFollow, type TicketFollow } from './follow.ts';
import type { Landing, LandingOptions } from './landing.ts';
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

export type GuardOptions = EngineOptions & {
  landing?: LandingOptions;
  capsule?: CapsuleOptions;
  pendingwrites?: { enqueue(comment: DecisionComment): Promise<void> };
};

const apart = (run: Run, other: Run) => other.lane.project === run.lane.project &&
  (run.lane.header.exclusive || other.lane.header.exclusive) ? '同项目有一张独占的工单在跑，等它跑完再答一次' : undefined;

export class Guard extends Engine {
  readonly landing: Landing;
  readonly #ticket: TicketFollow;

  constructor(options: GuardOptions) {
    const { root, capsule } = options;
    let self: Guard | undefined;
    let ticket!: TicketFollow;
    super(options, {
      dir: wi => capsuleDir(root, wi),
      reopen: reopenRepos,
      apart,
      actions: TICKET_ACTIONS,
      follow: tell => {
        ticket = createTicketFollow(options, tell, wi => self?.placeOf(wi) !== undefined);
        return ticket.hooks;
      },
      history: id => capsule?.history(id) ?? [],
      log: capsule && (line => capsule.log(line)),
    });
    self = this;
    this.#ticket = ticket;
    this.landing = ticket.landing;
  }

  onProgress(write: (run: Run) => Promise<void> | void) {
    this.#ticket.onProgress(write);
  }

  checkout(wi: string, signal?: AbortSignal) {
    return this.#ticket.copy(wi)?.checkout(signal);
  }
}
