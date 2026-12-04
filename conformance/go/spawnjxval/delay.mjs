// delay.mjs — the SPAWNJ timing hook (polyforge#286 dev.29; not product code): `node --import` it into the station
// under test to widen the dispatch window between a step's step_start (execution.json says in_progress) and its
// spawn-journal line, deterministically. Inert unless SPAWNJ_DELAY is set.
//
//   SPAWNJ_DELAY=pre:<nth>:<ms>   block the event loop <ms> BEFORE the nth step derivation of this process is born
//                                 (the step is in_progress, no process, no journal line yet)
//   SPAWNJ_DELAY=post:<nth>:<ms>  block it <ms> right AFTER that derivation is born (a live step process, no journal
//                                 line yet)
//   SPAWNJ_DELAY_LOG=<file>       optional: one line per delay, "<epoch ms> <pre|post> <pid|-> <phase>"
//
// A step derivation is a child_process.spawn whose argv carries `--mode rpc` (the pi harness, runtime/spawn); the
// count is per process, so a restarted station starts at 1 again. The block is synchronous (Atomics.wait): nothing
// of the station runs meanwhile, exactly like a stalled host.
import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const spec = process.env.SPAWNJ_DELAY ?? '';
const m = /^(pre|post):(\d+):(\d+)$/.exec(spec);
if (spec !== '' && m === null) throw new Error(`delay.mjs: SPAWNJ_DELAY ${JSON.stringify(spec)} is not pre|post:<nth>:<ms>`);
if (m !== null) {
  const [, mode, nth, ms] = m;
  const log = process.env.SPAWNJ_DELAY_LOG ?? '';
  const note = (pid, phase) => {
    if (log !== '') appendFileSync(log, `${Date.now()} ${mode} ${pid} ${phase}\n`);
  };
  const block = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(ms));
  const real = childProcess.spawn;
  let n = 0;
  childProcess.spawn = function spawn(cmd, args, ...rest) {
    const step = Array.isArray(args) && args.some((a, i) => a === '--mode' && args[i + 1] === 'rpc');
    if (!step || ++n !== Number(nth)) return real.call(this, cmd, args, ...rest);
    if (mode === 'pre') {
      note('-', 'block');
      block();
      note('-', 'unblock');
      return real.call(this, cmd, args, ...rest);
    }
    const child = real.call(this, cmd, args, ...rest);
    note(child.pid ?? '-', 'born');
    block();
    note(child.pid ?? '-', 'unblock');
    return child;
  };
  syncBuiltinESMExports();
}
