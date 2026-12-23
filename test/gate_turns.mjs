// A scripted ticket butler for the gate fixtures: it drives this ticket's steps and closes the run.
// The guard never interprets verdicts; read the accepted hand-off.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

export function guard() {
  process.on('uncaughtException', error => {
    appendFileSync('gate-errors.log', error.stack + '\n');
    process.exit(1);
  });
}

export function createBrain() {
  return { stop() {}, tokens: () => 100, prompt(text) {
    const lines = text.split('\n');
    const batch = JSON.parse(lines.find(line => line.startsWith('{"hub":')));
    const pf = (...args) => JSON.parse(execFileSync('pf', ['--json', ...args], { encoding: 'utf8' }));
    for (const { wi, kind } of batch.events) {
      const call = (verb, ...args) => pf('run', verb, wi, ...args);
      const start = (step, ...args) => pf('agent', 'start', '--role', 'step', wi, step, ...args);
      if (!['run.opened', 'step.ended', 'run.resumed', 'step.handed_off'].includes(kind)) continue;
      const r = call('show');
      if (r.status !== 'active' || r.awaiting !== 'butler') continue;
      if (!r.step) start(r.lane === 'release' ? 'release' : 'fix');
      else if (kind === 'step.ended' || kind === 'run.resumed') start(r.step);
      else {
        const { step, round, handoff } = r;
        const decide = (...choice) => call('decide', ...choice, '--why', step + ': ' + handoff.body, '--expect', step + '@' + round);
        if (step === 'review' && handoff.header.verdict === 'redo') {
          decide('--rework', 'fix');
          start('fix');
        } else if (handoff.status === 'fail') {
          decide('--fail');
        } else if (handoff.status === 'done' && step === 'review' && handoff.header.verdict === 'merge') {
          call('wrap');
          decide('--done');
        } else if (handoff.status === 'done' && (step === 'release' || step === 'fix')) {
          const next = step === 'release' ? 'verify' : 'review';
          decide('--next', next);
          start(next);
        } else throw Error('Unexpected gate handoff');
      }
    }
    return 'Read gate wake.';
  } };
}
