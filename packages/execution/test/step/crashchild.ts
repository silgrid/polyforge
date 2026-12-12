// crashchild.ts — a station step face in its own process (gates.test.ts kills it -9 mid-call): serves one
// hand-off of (argv[3] step, argv[4] spawn) for the work item whose capsule is argv[2], and stops inside the verb —
// after the call line is on the ledger, before the section and the result line — printing "in-verb" there.
import { DEFAULT_PROFILE } from '../../../../apps/station/src/routes/index.ts';
import { stepCallHandler } from '../../src/step/index.ts';
import { testDriver } from './driver.ts';
import { c4Body, stepRequest } from './fixtures.ts';

const [capDir, step, spawn] = [process.argv[2]!, process.argv[3]!, Number(process.argv[4])];
const handler = stepCallHandler({
  cell: () => ({
    info: (wi) => ({ workItem: wi, slug: 'proj#1', project: 'proj', capsuleDir: capDir }),
    hub: null,
    checkLease: async () => {},
    apiKey: () => '',
    // the hand-off's usage stamp asks for the live transcript: the crash window
    locateTranscript: () => {
      process.stdout.write('in-verb\n');
      return new Promise<string>(() => {});
    },
  }),
  tokens: { revokeDispatch: () => 0 },
  driver: testDriver(),
});
await handler(stepRequest({ cell: DEFAULT_PROFILE, wi: 'wi_g3', step, round: 1, spawnN: spawn, kind: 'step' }, JSON.stringify({ args: { status: 'done', body: c4Body() }, verb: 'handoff' })));
process.stdout.write('answered\n');
