import { join } from 'node:path';
import { Guard as Engine, type GuardOptions as EngineOptions, type Run } from '@polyforge/workflow/host';
import { unreachable } from '../station/starts.ts';
import { Capsule, type CapsuleOptions } from './capsule.ts';
import { Landing, type LandingOptions } from './landing.ts';
import { capsuleDir } from './store.ts';

export * from './model.ts';
export * from './slots.ts';
export * from './members.ts';
export { capsuleDir, placeCapsule, quarantineCapsule } from './store.ts';
export { Landing, type LandingOptions } from './landing.ts';
export { notTurnMessage, type Crashpoint, type CrashpointKind, type InterruptedRecovery } from '@polyforge/workflow/host';

export type GuardOptions = EngineOptions & { landing?: LandingOptions; capsule?: CapsuleOptions };

const apart = (run: Run, other: Run) => other.lane.project === run.lane.project &&
  (run.lane.header.exclusive || other.lane.header.exclusive) ? '同项目有一张独占的票在跑，等它跑完再答一次' : undefined;

/** The engine's guard over tickets: it lands behind AIHub's lock and keeps each ticket's capsule repository. */
export class Guard extends Engine<Landing, Capsule> {
  constructor(options: GuardOptions) {
    const { root, landing, capsule } = options;
    super(options, {
      dir: wi => capsuleDir(root, wi), apart, unreachable,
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
