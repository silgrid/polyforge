// A scripted project session for the two gate fixtures. The guard never
// interprets verdicts; read the accepted hand-off, not the step's script.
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
    const batch = JSON.parse(text.split('\n').find(line => line.startsWith('{"hub":')));
    for (const { kind, wi } of batch.events) {
      const call = (verb, ...args) => JSON.parse(execFileSync('pf', ['--json', 'run', verb, wi, ...args], { encoding: 'utf8' }));
      const start = (step, ...args) => JSON.parse(execFileSync('pf', ['--json', 'agent', 'start', '--role', 'step', wi, step, ...args], { encoding: 'utf8' }));
      if (kind === 'wi.submitted' || kind === 'wi.ready') {
        call('start');
        const run = call('show');
        if (!run.step) start(run.lane === 'release' ? 'release' : 'fix');
      } else if (kind === 'step.ended' || kind === 'run.resumed') {
        const run = call('show');
        if (run.status === 'active' && run.awaiting === 'butler') start(run.step);
      } else if (kind === 'step.handed_off') {
        const { step, round, handoff } = call('show');
        const decide = (...choice) => call('decide', ...choice, '--why', step + ': ' + handoff.body, '--expect', step + '@' + round);
        if (step === 'review' && handoff.header.verdict === 'redo') {
          decide('--rework', 'fix');
          start('fix');
        } else if (handoff.status === 'fail') {
          decide('--fail');
        } else if (handoff.status === 'done' && step === 'review' && handoff.header.verdict === 'merge') {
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
