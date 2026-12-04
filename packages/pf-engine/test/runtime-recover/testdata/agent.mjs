// agent.mjs — the G3 crash tests' step agent (polyforge#286 dev.29 D1e): one dispatch of the fake driver. It runs in
// its own session (setsid), carries the station's env markers (PF_WI_ID, PF_DAEMON_ID) like every step process,
// writes its work into the capsule, then hands off: it writes the request file and waits for the station's
// acceptance. A station killed under it leaves it an orphan, waiting — exactly what the restart's reap must find.
// It ends by itself after 60 s whatever happens (test hygiene).
//
// env: D1E_HOLD (a file that must exist before the hand-off; unset = none), D1E_REQ, D1E_OK, D1E_WORK, D1E_DELAY_MS

import { existsSync, renameSync, writeFileSync } from 'node:fs';

const deadline = Date.now() + 60_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFile(p, code) {
  while (!existsSync(p)) {
    if (Date.now() > deadline) process.exit(code);
    await sleep(20);
  }
}

const hold = process.env.D1E_HOLD ?? '';
if (hold !== '') await waitFile(hold, 3);
await sleep(Number(process.env.D1E_DELAY_MS ?? '0'));
writeFileSync(process.env.D1E_WORK, `work of ${process.env.PF_STEP} at spawn ${process.env.PF_SPAWN}\n`);
const req = process.env.D1E_REQ;
writeFileSync(req + '.tmp', JSON.stringify({ step: process.env.PF_STEP, spawn_n: Number(process.env.PF_SPAWN) }));
renameSync(req + '.tmp', req);
await waitFile(process.env.D1E_OK, 4);
process.exit(0);
