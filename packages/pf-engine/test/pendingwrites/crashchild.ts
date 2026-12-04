// crashchild.ts — a station stand-in the crash-window test kills
// (polyforge#286 dev.29 D3a): it writes the ledger the way the station's
// /step/call route and the pending-writes executor do, and dies by SIGKILL
// at the crash point PF_CRASH_AT names (pf-core crashpoint.at, read once at
// start). Usage: node --conditions=source crashchild.ts <mode> <capsuleDir> <hubFile>
//
//   call    — append the hand-off's call line, crash at d3a.call (before the
//             call runs: no result line);
//   result  — append the call line and the accepted result line, crash at
//             d3a.result (before the answer reaches the step);
//   write   — run the round's pending writes through a sink that persists
//             each filed key to hubFile (the hub), crash at d3a.write:<key>
//             after the hub write and before its exec line.

import { readFileSync, writeFileSync } from 'node:fs';
import { at } from '@polyforge/pf-core/crashpoint';
import { KindCall, KindResult, OutcomeOK, StatusDone, VerbHandoff, append, type Op } from '@polyforge/pf-engine/stepcall';
import { execute } from '@polyforge/pf-engine/pendingwrites';

const [mode, dir, hubFile] = process.argv.slice(2) as [string, string, string];
// a pinned clock: the ledger a crash leaves is the same bytes every run (the frozen Go answers read it)
const opts = { now: () => new Date(Date.UTC(2026, 11, 4, 12)) };

function hub(): Record<string, string> {
  try {
    return JSON.parse(readFileSync(hubFile, 'utf8'));
  } catch {
    return {};
  }
}

const sink = {
  async file(_signal: AbortSignal | null, op: Op): Promise<string> {
    const h = hub();
    const key = op.key ?? '';
    if (!(key in h)) {
      h[key] = `proj#${10 + Object.keys(h).length}`;
      writeFileSync(hubFile, JSON.stringify(h));
    }
    at('d3a.write:' + key);
    return h[key]!;
  },
  async attrs(): Promise<void> {},
};

switch (mode) {
  case 'call': {
    await append(dir, { kind: KindCall, step: 'build', round: 1, spawn: 1, verb: VerbHandoff, args: undefined }, opts);
    at('d3a.call');
    break;
  }
  case 'result': {
    const call = await append(dir, { kind: KindCall, step: 'build', round: 1, spawn: 1, verb: VerbHandoff }, opts);
    await append(dir, { kind: KindResult, step: 'build', round: 1, spawn: 1, verb: VerbHandoff, call: call.seq, outcome: OutcomeOK, handoff: { status: StatusDone } }, opts);
    at('d3a.result');
    break;
  }
  case 'write':
    await execute(null, dir, 'close', 2, sink, opts);
    break;
}
process.stdout.write('survived\n');
