// A scripted model for the gate fixtures: the project role only pulls ticket butlers and accepts their work,
// the ticket role drives this ticket's steps. The guard never interprets verdicts; read the accepted hand-off.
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
    if (!process.env.PF_BUTLER_WI) {
      for (const { kind, wi } of batch.events) {
        if (kind === 'wi.submitted' || kind === 'wi.ready') pf('agent', 'start', '--role', 'ticket-butler', wi);
        else if (kind === 'ticket.accept_requested') {
          const r = pf('run', 'show', wi);
          if (r.status === 'active' && r.awaiting === 'acceptance') {
            pf('run', 'wrap', wi);
            pf('run', 'decide', wi, '--done', '--why', '验收通过', '--expect', `${r.step}@${r.round}`);
          }
        }
      }
      return 'Project wake read.';
    }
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
          decide('--accept');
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
