// The model's decisions only. The station starts this Pi in the project's or step's ordinary dispatch environment;
// every action, including the handoff and owner question, goes through the source checkout's pf. provenance-ok: handoff names the product's agent-to-agent delegation, not a lane's handover.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

export function projectTurn(main, trace, wi, question, prompt) {
  const record = event => appendFileSync(trace, JSON.stringify(event) + '\n');
  function pf(...args) {
    const script = `import { main } from ${JSON.stringify(main)}; await main(process.argv.slice(1));`;
    const raw = execFileSync(process.execPath, ['--conditions=source', '--disable-warning=ExperimentalWarning',
      '--input-type=module', '-e', script, '--', '--json', ...args], { encoding: 'utf8', input: args[0] === 'step' ? question : undefined });
    return JSON.parse(raw);
  }
  const run = (verb, ...args) => pf('run', verb, wi, ...args);
  const start = (step, ...args) => pf('agent', 'start', '--role', 'step', wi, step, ...args);
  try {
    if (process.env.PF_STEP === 'fix' && process.env.PF_WI_ID === wi) {
      const opening = prompt.split('\n\n', process.env.PF_ROUND === '1' ? 2 : 1).join('\n\n');
      record({ step: 'fix', opening, note: prompt.split('\n').at(-1) });
      if (process.env.PF_ROUND !== '1') return 'hold';
      pf('step', 'handoff', '--status', 'ask', '--body', '-');
      return;
    }
    if (process.env.PF_ACTOR !== 'butler' || process.env.PF_BUTLER_PROJECT !== 'polyforge') return;
    const batch = prompt.split('\n').find(line => line.startsWith('{') && line.includes('"events":'));
    if (!batch) return;
    const events = JSON.parse(batch).events.filter(e => e.wi === wi).map(e => e.kind);
    if (!process.env.PF_BUTLER_WI) {
      if (events.includes('wi.submitted') || events.includes('wi.ready')) {
        pf('agent', 'start', '--role', 'ticket-butler', wi);
        record({ delegated: wi, events });
      }
      return;
    }
    if (events.includes('run.opened')) {
      const run = pf('run', 'show', wi);
      record({ started: run.wi ?? wi, events });
      start('fix');
    } else if (events.includes('run.resumed')) {
      const reply = pf('msg', 'inbox', '--agent').find(m => m.from === 'owner' && m.ref?.wi === wi)
        ?? pf('msg', 'inbox').find(m => m.from === 'owner' && m.ref?.wi === wi);
      if (!reply) throw new Error('missing owner reply');
      record({ reply });
      start('fix', '--resume', '--context', reply.text);
    } else if (events.includes('step.handed_off')) {
      const { step, round, handoff } = run('show');
      if (handoff?.status !== 'ask') throw new Error('missing question');
      run('decide', '--park', '--question', handoff.body, '--expect', `${step}@${round}`, '--why', handoff.body);
      const sent = run('show').questions.at(-1).id;
      record({ sent, question: handoff.body });
    }
  } catch (error) {
    record({ error: error.stderr?.toString() || error.message });
    throw error;
  }
}
