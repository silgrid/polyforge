// mutants.ts — the red half of the supervise tests, reproducible (polyforge#286 dev.29 D3c). Each mutant is a
// plausible wrong port of one Go rule; it is applied to the source in place, the supervise tests run, and at
// least one must fail on an assertion. The unmutated source must pass. The file is restored after every
// mutant (and refused if it has uncommitted changes, so an interrupted run is undone by
// `git checkout -- packages/pf-engine/src/supervise`).
//
//   env -u NODE_ENV node packages/pf-engine/test/supervise/mutants.ts     exit 0 = every mutant killed
//
// A mutant whose source text is no longer found is an error (update it with the code it breaks).

import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

interface Mutant {
  id: string;
  file: string;
  from: string;
  to: string;
}

const MUTANTS: readonly Mutant[] = [
  { id: 'p90-floor-rank', file: 'rules.ts', from: 'Math.floor((s.length * 9 + 9) / 10) - 1', to: 'Math.floor(s.length * 0.9)' },
  { id: 'slow-half-excluded', file: 'rules.ts', from: '2 * ageMs < th0(th.stepTimeoutMs)', to: '2 * ageMs <= th0(th.stepTimeoutMs)' },
  { id: 'round-half-down', file: 'rules.ts', from: '  if (r + r < m) return d - r;', to: '  if (r + r <= m) return d - r;' },
  { id: 'tool-hung-quotes-js', file: 'rules.ts', from: '`tool ${gotext.goQuote(tool.name)} still running', to: '`tool ${JSON.stringify(tool.name)} still running' },
  { id: 'model-wait-ignores-tools', file: 'tracker.ts', from: 'if (!this.#waiting && this.#tools.size === 0) {', to: 'if (!this.#waiting) {' },
  { id: 'tool-active-any-tool', file: 'tracker.ts', from: 'if (run !== undefined && subagentTools.has(run.name)) run.lastActive = now;', to: 'if (run !== undefined) run.lastActive = now;' },
  { id: 'evidence-cut-utf16', file: 'tracker.ts', from: 'if (raw.length > maxArgsEvidenceBytes) {\n      evidence = gotext.decodeGoString(raw.subarray(0, maxArgsEvidenceBytes)) + \'...\';', to: 'if (args.length > maxArgsEvidenceBytes) {\n      evidence = args.slice(0, maxArgsEvidenceBytes) + \'...\';' },
  { id: 'gap-keeps-latency', file: 'tracker.ts', from: 'this.#callLatencies[p.latIdx] = Math.max(this.#callLatencies[p.latIdx]! - shiftMs, 0);', to: 'void p;' },
  { id: 'stalest-by-start', file: 'tracker.ts', from: 'if (clockStart(r).getTime() < clockStart(best).getTime()) best = r;', to: 'if (r.since.getTime() < best.since.getTime()) best = r;' },
  { id: 'sleep-trim-js', file: 'wait.ts', from: '  cmd = gotext.trimSpace(cmd);\n  if (!cmd.startsWith', to: '  cmd = cmd.trim();\n  if (!cmd.startsWith' },
  { id: 'reset-keeps-verdicts', file: 'contract.ts', from: '    this.#endedMax = 0;\n    this.verdicts.drain();', to: '    this.#endedMax = 0;' },
  { id: 'fill-keeps-negative', file: 'defaults.ts', from: '(v !== undefined && v > 0 ? v : def)', to: '(v !== undefined && v !== 0 ? v : def)' },
  // the transient backoff is capped (moved from driver/state with the ladder, G9FIX)
  { id: 'backoff-uncapped', file: 'failover.ts', from: 'return Math.min(d, TransientBackoffMax);', to: 'return d;' },
  // the third transient death in a row switches, not the fourth (G9FIX)
  { id: 'switch-one-late', file: 'failover.ts', from: 'if (streak + 1 >= TransientSwitchStreak && hasNext)', to: 'if (streak >= TransientSwitchStreak && hasNext)' },
];

const pkg = fileURLToPath(new URL('../../', import.meta.url));
const src = fileURLToPath(new URL('../../src/supervise/', import.meta.url));

const dirty = spawnSync('git', ['status', '--porcelain', '--', src], { encoding: 'utf8' });
if (dirty.status !== 0 || dirty.stdout.trim() !== '') {
  console.error(`mutants: ${src} has uncommitted changes (or git failed); commit them first`);
  process.exit(2);
}

/** The supervise suite's exit code; a red that is not an assertion (a crash, a syntax error) counts as 99. */
function run(): number {
  const r = spawnSync(process.execPath, ['--conditions=source', '--test', 'test/supervise/*.test.ts'], { cwd: pkg, encoding: 'utf8' });
  const code = r.status ?? 1;
  return code !== 0 && !`${r.stdout}${r.stderr}`.includes('ERR_ASSERTION') ? 99 : code;
}

let failed = false;
const base = run();
console.log(`unmutated: exit ${base}`);
if (base !== 0) process.exit(1);
for (const m of MUTANTS) {
  const path = src + m.file;
  const pristine = readFileSync(path, 'utf8');
  const n = pristine.split(m.from).length - 1;
  if (n !== 1) {
    console.log(`${m.id}: source text found ${n} times in ${m.file}`);
    failed = true;
    continue;
  }
  writeFileSync(path, pristine.replace(m.from, m.to));
  let code: number;
  try {
    code = run();
  } finally {
    writeFileSync(path, pristine);
  }
  const killed = code === 1;
  console.log(`${m.id} (${m.file}): exit ${code} ${killed ? 'killed' : 'SURVIVED'}`);
  if (!killed) failed = true;
}
process.exit(failed ? 1 : 0);
