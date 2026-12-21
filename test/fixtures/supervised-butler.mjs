// A scripted project session. The step harness, Guard and hub never read this script.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

function play(message) {
  const lines = message.split('\n');
  const batch = JSON.parse(lines.find(line => line.startsWith('{') && line.includes('"events"')));
  if (batch.project !== process.env.PF_BUTLER_PROJECT) throw Error('wrong project');
  for (const { wi, kind } of batch.events) {
    const run = (verb, ...args) => JSON.parse(execFileSync('pf', ['run', verb, wi, ...args], { encoding: 'utf8' }));
    if (kind === 'wi.ready' || kind === 'wi.submitted') run('start');
    else if (!['step.handed_off', 'step.overtime', 'step.ended'].includes(kind)) continue;
    const r = run('show');
    if (r.status !== 'active' || r.awaiting !== 'butler') continue;
    const step = (name, ...args) => {
      const flags = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '--model') { const [h, ...m] = args[i + 1].split(':'); flags.push('--harness', h, '--model', m.join(':')); i++; }
        else if (args[i] === '--note') flags.push('--context', args[++i]);
        else flags.push(args[i]);
      }
      return JSON.parse(execFileSync('pf', ['agent', 'start', '--role', 'step', wi, name, ...flags], { encoding: 'utf8' }));
    };
    const decide = (why, ...args) => run('decide', ...args, '--why', why, '--expect', `${r.step}@${r.round}`);
    if (!r.step) step('fix');
    else if (r.handoff?.round === r.round) {
      if (r.handoff.status === 'fail') {
        decide(`${r.step}: ${r.handoff.body}`, '--rework', 'fix');
        if (run('show').status === 'active') step('fix');
      } else if (r.handoff.status !== 'done') decide(r.handoff.body, '--park', '--question', r.handoff.body);
      else if (r.step === 'fix') {
        decide('Fix handed off', '--next', 'review');
        step('review');
      } else decide('Review passed', '--done');
    } else {
      const prefix = `# ${wi} — `;
      const lane = lines.find(line => line.startsWith(prefix)).slice(prefix.length);
      const ledger = join(dirname(dirname(lane)), 'ledger.jsonl');
      const changes = readFileSync(ledger, 'utf8').trim().split('\n').map(line => JSON.parse(line).change);
      const last = changes.at(-1);
      if (last.kind === 'step.overtime') {
        if (changes.filter(c => c.kind === last.kind).length > 1) decide(`${r.step} timed out again`, '--park', '--question', `How should ${r.step} proceed after timing out again?`);
        else step(r.step, '--resume');
      } else if (last.cause === 'model_hung') {
        const models = r.settings.step?.[r.step]?.models ?? r.settings.models;
        const model = changes.findLast(c => c.kind === 'step.started').model;
        step(r.step, '--model', models[models.indexOf(model) + 1]);
      } else if (last.cause === 'ended_without_result') {
        step(r.step, '--resume', '--note', 'The turn ended without `pf step handoff`. Please hand off.');
      } else step(r.step, '--resume');
    }
  }
}

const arg = key => process.argv[process.argv.indexOf(key) + 1];
const sessionId = arg('--session-id');
const state = { sessionId, sessionFile: join(arg('--session-dir'), sessionId + '.jsonl') };
const emit = event => process.stdout.write(JSON.stringify(event) + '\n');
for await (const line of createInterface({ input: process.stdin })) {
  const cmd = JSON.parse(line);
  const respond = data => emit({ type: 'response', id: cmd.id, command: cmd.type, success: true, data });
  if (cmd.type === 'set_model') state.model = { provider: cmd.provider, id: cmd.modelId };
  if (cmd.type === 'set_thinking_level') state.thinkingLevel = cmd.level;
  if (cmd.type === 'get_available_thinking_levels') respond({ levels: ['off', 'minimal', 'low', 'medium', 'high'] });
  else if (cmd.type === 'prompt' || cmd.type === 'follow_up') {
    respond({ disposition: 'started' });
    emit({ type: 'agent_start' });
    const message = { role: 'user', content: cmd.message };
    emit({ type: 'message_start', message });
    emit({ type: 'message_end', message });
    play(cmd.message);
    emit({ type: 'agent_end' });
    emit({ type: 'agent_settled', aborted: false });
  } else respond(state);
}
