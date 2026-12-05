// crashchild.ts — the G3 crash child (polyforge#286 dev.29 D1d): one station process that runs a start, then a
// close or a pause, of one work item against the fake hub, logging every hub call and capsule commit to a file
// synchronously (the parent reads it after the SIGKILL). PF_CRASH_AT names the point it dies at.
//
// argv: <dir> <scenario: claim|seal|pause>

import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { FinishPaused, FinishWrapped, coreSeams, start, stop } from '@polyforge/pf-engine/runtime/core';
import { FakeHub, newTestRuntime } from '../helpers.ts';

const [dir, scenario] = process.argv.slice(2) as [string, string];
mkdirSync(dir, { recursive: true });
// the rig's own temp dir goes under the parent's: the SIGKILL skips every cleanup, the parent removes dir
process.env['TMPDIR'] = dir;
const logPath = join(dir, 'calls.log');
const log = (line: string): void => appendFileSync(logPath, line + '\n');

class LoggingHub extends FakeHub {
  override async sessionClaim(req: Parameters<FakeHub['sessionClaim']>[0]) {
    const resp = await super.sessionClaim(req);
    log(`claim ${req.work_item_id} ${req.session_id}`);
    return resp;
  }
  override async sessionEnd(wi: string, req: Parameters<FakeHub['sessionEnd']>[1]) {
    await super.sessionEnd(wi, req);
    log(`end ${wi} ${req.status}`);
  }
}

const rig = await newTestRuntime({ dataDir: join(dir, 'data') }, new LoggingHub());
const fakeCommit = coreSeams.commitPush;
coreSeams.commitPush = async (signal, o, message) => {
  const res = await fakeCommit(signal, o, message);
  log(`commit ${o.workItemID} ${message}`);
  return res;
};
const wi = 'wi_crash';
await start(rig.r, null, wi, {});
log('started');
if (scenario === 'seal') await stop(rig.r, null, wi, FinishWrapped);
if (scenario === 'pause') await stop(rig.r, null, wi, FinishPaused);
log('done');
process.exit(0);
