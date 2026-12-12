// crash-child.ts — the process crash.test.ts kills (polyforge#286 dev.29 D2d, gate G3): one driver life over a
// capsule the parent seeded, doing what a (re)started driver does at the interaction lane's four crash points.
// PF_CRASH_AT, set by the parent, SIGKILLs it at the named point; without it the same run is the restart.
//
//   node --conditions=source crash-child.ts <mode> <capsuleDir>
//
// Every event goes to <capsuleDir>/events.jsonl (one {kind, body} per line, appended before the next step), every
// hub write the sink makes to <capsuleDir>/hub-writes.jsonl, so the parent counts what the dead life left behind.

import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import * as capsule from '../../../execution/src/capsule/index.ts';
import type { driver } from '../../src/seams/index.ts';
import type { Sink } from '../../src/pendingwrites/index.ts';
import { handoffOf, read as readLedger } from '../../src/stepcall/index.ts';
import { stepOf } from '../../src/driver/state/index.ts';
import {
  newRelayState,
  ownerMessage,
  relayConfirm,
  settleHandoff,
  undeliveredMessages,
} from '../../src/driver/interact/index.ts';
import { FixedClock, spec, testEnv } from './helpers.ts';

const [mode, dir] = process.argv.slice(2) as [string, string];
const events = join(dir, 'events.jsonl');
const log: driver.EventLogger = {
  append: (_wi, kind, body) => appendFile(events, JSON.stringify({ kind, body }) + '\n'),
};
const noT = undefined as unknown as TestContext;
const signal = AbortSignal.timeout(20_000);

switch (mode) {
  case 'owner': {
    // the owner's message to a step in progress between dispatches, no live process
    const { d } = await testEnv(noT, [spec('fix'), spec('review')], { log }, { dir, wiID: 'wi_run' });
    await ownerMessage(d, signal, 'take A', 'alice');
    break;
  }
  case 'owner-resume': {
    // the restarted driver's next dispatch of the step carries the undelivered messages; its first turn confirms them
    const { d } = await testEnv(noT, [spec('fix'), spec('review')], { log }, { dir, wiID: 'wi_run' });
    const carried = (await undeliveredMessages(d, 'fix')) ?? [];
    const watch = { turnStarted: () => true, confirmed: () => null, notify: null };
    const run = {
      wait: () => new Promise<never>(() => {}),
      terminate: async () => {},
      sendMessage: () => Promise.reject(new Error('unused')),
      deliveryWatch: () => watch,
      carriedMessages: () => carried,
    } as unknown as driver.StepRun;
    await relayConfirm(d, newRelayState(d, run, 'fix', 2));
    break;
  }
  case 'settle': {
    // a driver whose current step's dispatch 1 handed off done: settle it unless the record moved on
    const sink: Sink = {
      file: async (_s, op) => {
        await appendFile(join(dir, 'hub-writes.jsonl'), JSON.stringify({ verb: 'file', key: op.key }) + '\n');
        return 'wi_filed';
      },
      attrs: async (_s, op) => {
        await appendFile(join(dir, 'hub-writes.jsonl'), JSON.stringify({ verb: 'attrs', name: op.name }) + '\n');
      },
    };
    const { d } = await testEnv(noT, [spec('build'), spec('review')], { log, hubWrites: sink }, { dir });
    const st = stepOf(d.exec, d.exec.current_step ?? '');
    if (d.exec.current_step !== 'build' || st?.status !== capsule.StepInProgress || Number(st.dispatch ?? 0) !== 1) break;
    const l = handoffOf(await readLedger(dir), 'build', 1);
    if (l === null) throw new Error('the seeded hand-off is missing');
    await settleHandoff(d, signal, 'build', 1, {
      wiID: 'wi_t1',
      stepID: 'build',
      spawnN: 1,
      outcome: 'completed',
      output: null,
      blocker: null,
      intent: null,
      submittedAt: null,
      handoff: l.handoff ?? null,
      handoffCall: Number(l.call ?? 0),
    });
    break;
  }
  default:
    throw new Error(`crash-child: unknown mode ${mode}`);
}
