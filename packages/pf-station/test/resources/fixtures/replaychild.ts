// replaychild.ts — one station start's submit replay, in its own process (polyforge#286 dev.29 E4, gate G3): the
// crash test runs it under PF_CRASH_AT=queue.replay:<i> (the process dies by SIGKILL at that point) and again without
// it, and reads what the replay left on disk. argv: <dataDir> <auto: on|off> [<held wi>=<state> …]. Prints the queue
// as it stands after the replay (the take order) as one JSON line.

import { JobQueue, ModeCtl, persistQueue, replaySubmitQueue } from '@polyforge/pf-station/resources';
import type { runtime } from '@polyforge/pf-engine/seams';

const [dataDir, auto, ...heldArgs] = process.argv.slice(2);
const held = new Map(heldArgs.map((a) => a.split('=') as [string, string]));
const modes = new ModeCtl();
modes.setAuto(auto === 'on');
const q = new JobQueue(64, () => new Set());
q.persist = (es) => persistQueue(dataDir!, es);
const events: string[] = [];
await replaySubmitQueue({
  dataDir: dataDir!,
  modes,
  q,
  rt: { info: (wi) => (held.has(wi) ? ({ workItem: wi, state: held.get(wi) } as unknown as runtime.JobInfo) : null) },
  obs: { events: () => ({ append: async (wi, kind) => void events.push(`${kind}:${wi}`) }) },
  log: () => {},
});
const order: string[] = [];
for (let e = q.take(); e !== null; e = q.take()) order.push(e.workItemID);
process.stdout.write(JSON.stringify({ order, events }) + '\n');
