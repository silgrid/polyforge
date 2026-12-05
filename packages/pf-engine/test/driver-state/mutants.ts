// mutants.ts — the red half of the driver-state tests, reproducible (polyforge#286 dev.29 D2a). Each mutant is a
// plausible wrong port of one Go rule; it is applied to the source in place, the driver-state tests run, and at
// least one must fail on an assertion. The unmutated source must pass. The file is restored after every mutant
// (and refused if it has uncommitted changes, so an interrupted run is undone by
// `git checkout -- packages/pf-engine/src/driver/state`).
//
//   env -u NODE_ENV node packages/pf-engine/test/driver-state/mutants.ts     exit 0 = every mutant killed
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
  // the fence: step_start carries the NEXT ordinal
  { id: 'fence-start-current', file: 'transition.ts', from: "if (req.kind === TransStepStart) want++;", to: 'void TransStepStart;' },
  // the ledger's next ordinal is one past the highest seq, never len+1 (gaps)
  { id: 'attempt-seq-len', file: 'transition.ts', from: '  return seq + 1;\n}', to: '  return (st.attempts ?? []).length + 1;\n}' },
  // a rewound target that resumes keeps its candidate; a gate target does not
  { id: 'rewind-target-keeps-gate-candidate', file: 'transition.ts', from: "if (i !== from || !rewindResumes(d, sid)) st.candidate = '';", to: "if (i !== from) st.candidate = '';" },
  // the lane-declared uncounted class is its own ledger class
  { id: 'uncounted-charged', file: 'transition.ts', from: 'else if (uncountedFail(d.workflow, v.failReason)) klass = capsule.RewindUncounted;', to: 'else if (uncountedFail(d.workflow, v.failReason)) klass = capsule.RewindCharged;' },
  // runes, not UTF-16 code units
  { id: 'clip-utf16', file: 'transition.ts', from: 'const rs = [...s];', to: "const rs = s.split('');" },
  // Go passes the request by value: the result's step id never reaches the caller's request (nor the event)
  {
    id: 'request-by-reference',
    file: 'transition.ts',
    from: "const id = (req.stepID ?? '') === '' ? res.stepID : req.stepID!;",
    to: "if ((req.stepID ?? '') === '') req.stepID = res.stepID;\n  const id = req.stepID!;",
  },
  // a second relaunch books only the time since the last archived interruption
  { id: 'relaunch-rebooks', file: 'transition.ts', from: 'if (at !== null && at > from) from = at;', to: 'void at;' },
  // the owner's resume drops an unlanded cancel
  { id: 'unblock-keeps-cancel', file: 'transition.ts', from: "  d.exec.blocked_reason = '';\n  d.exec.cancel_requested = null;\n  const st = stepOf(d.exec, d.exec.current_step", to: "  d.exec.blocked_reason = '';\n  const st = stepOf(d.exec, d.exec.current_step" },
  // execution.json's bytes are Go's MarshalIndent (field order, omitempty, escaping)
  { id: 'json-stringify', file: 'transition.ts', from: "return marshalIndent(capsule.Execution, exec, '', '  ');", to: 'void marshalIndent; return JSON.stringify(exec, null, 2);' },
  // the transient backoff is capped
  { id: 'backoff-uncapped', file: 'supervision.ts', from: 'return Math.min(d, TransientBackoffMax);', to: 'return d;' },
  // S3: a second slow-model timeout since the ledger reset is archived as a long task
  { id: 'slow-model-twice', file: 'supervision.ts', from: 'Number(st.supervision.slow_model_timeouts ?? 0) >= 1)', to: 'Number(st.supervision.slow_model_timeouts ?? 0) >= 2)' },
  // the pending advance is owed only while the anchor is the model that died
  { id: 'pending-ignores-anchor', file: 'candidates.ts', from: "if (a.cause !== CauseInfraFailure || (a.candidate ?? '') !== anchor) return [0, ''];", to: "if (a.cause !== CauseInfraFailure) return [0, ''];" },
  // an open ask of the current dispatch settles it (no interruption archive)
  { id: 'parked-any-spawn', file: 'ask.ts', from: '&& BigInt(p.spawn ?? 0) === BigInt(st.dispatch ?? 0)', to: '' },
];

const pkg = fileURLToPath(new URL('../../', import.meta.url));
const src = fileURLToPath(new URL('../../src/driver/state/', import.meta.url));

const dirty = spawnSync('git', ['status', '--porcelain', '--', src], { encoding: 'utf8' });
if (dirty.status !== 0 || dirty.stdout.trim() !== '') {
  console.error(`mutants: ${src} has uncommitted changes (or git failed); commit them first`);
  process.exit(2);
}

/** The driver-state suite's exit code; a red that is not an assertion (a crash, a syntax error) counts as 99. */
function run(): number {
  const r = spawnSync(process.execPath, ['--conditions=source', '--test', 'test/driver-state/*.test.ts'], { cwd: pkg, encoding: 'utf8' });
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
