// The G3 crash child (polyforge#286 dev.29 D2c): runs a one-step lane over the capsule argv[2] names, with a
// spawner whose dispatch records its accepted hand-off on the call ledger (as the station's `pf step handoff`
// route does) before its wait answers it. Run under PF_CRASH_AT=driver.collected:s it is SIGKILLed after the
// hand-off is collected and before it is settled; crash.test.ts then restarts the driver over the same capsule.
import * as capsule from '../../../execution/src/capsule/index.ts';
import { join } from 'node:path';
import type { driver } from '../../src/seams/index.ts';
import { append, KindResult, OutcomeOK, StatusDone, VerbHandoff } from '../../src/stepcall/index.ts';
import { newDriver, run } from '../../src/driver/loop/driver.ts';
import { testLane } from './helpers.ts';

const dir = process.argv[2]!;

const spawner: driver.StepSpawner = {
  async spawnStep(_signal, sp) {
    return {
      async wait(): Promise<driver.StepResult> {
        const line = await append(dir, {
          kind: KindResult,
          step: sp.stepID ?? '',
          spawn: sp.spawnN ?? 0,
          verb: VerbHandoff,
          outcome: OutcomeOK,
          handoff: { status: StatusDone },
        });
        return {
          wiID: sp.wiID ?? '',
          stepID: sp.stepID ?? '',
          spawnN: sp.spawnN ?? 0,
          outcome: '' as driver.Outcome,
          output: null,
          blocker: null,
          intent: null,
          submittedAt: null,
          handoff: line.handoff ?? null,
          handoffCall: Number(line.seq),
        };
      },
      async terminate() {},
    };
  },
};

const d = await newDriver({
  wi: { id: 'wi_crash', capsuleDir: dir, bundleName: 'b' },
  execPath: join(dir, capsule.ExecutionJSON),
  workflow: testLane(4, { id: 's' }),
  spawner,
  sleep: async () => undefined,
});
await run(d, AbortSignal.timeout(20_000));
process.stdout.write('run returned without the crash point\n');
