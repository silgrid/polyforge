// Scripted model for the Pi and Claude wire fixtures. Only the station can issue a butler identity.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';

// Pi asks for the effort catalog when the project selects a model. The plan driver
// speaks the step protocol; forward every step frame and answer that catalog query.
if (process.env.PF_STEP) {
  const step = spawn(process.argv[2], process.argv.slice(3), { stdio: ['pipe', 'inherit', 'inherit'] });
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => step.kill(signal));
  step.on('exit', code => process.exit(code ?? 1));
  for await (const line of createInterface({ input: process.stdin })) {
    const { type, id } = JSON.parse(line);
    if (type === 'get_available_thinking_levels') {
      console.log(JSON.stringify({ type: 'response', command: type, id, success: true, data: { levels: ['medium'] } }));
    } else step.stdin.write(line + '\n');
  }
  step.kill();
  process.exit(0);
}

export const control = process.env.FAKE_BUTLER_CONTROL;
const path = name => join(control, name);
const read = name => readFileSync(path(name), 'utf8');
const exists = name => existsSync(path(name));
const wait = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
export function guard() {
  process.on('uncaughtException', error => {
    appendFileSync(path('errors.log'), error.stack + '\n');
    process.exit(1);
  });
}

function cli(args) {
  const { status, stdout, stderr } = spawnSync('pf', args, { encoding: 'utf8' });
  if (status === null) throw Error('pf did not exit');
  return { code: status, out: stdout, err: stderr };
}
function pf(...args) {
  const r = cli(['--json', ...args]);
  if (r.code) throw Error(args.join(' ') + ': ' + r.err + r.out);
  return JSON.parse(r.out);
}

export function createBrain({ sessionId: session, harness }) {
  mkdirSync(path('pids'), { recursive: true });
  const resumed = exists('pids/' + session);
  writeFileSync(path('pids/' + session), String(process.pid));
  const record = (kind, data = {}) => appendFileSync(path('turns.jsonl'), JSON.stringify({
    session, harness, pid: process.pid, at: new Date(), actor: process.env.PF_ACTOR, kind, ...data,
  }) + '\n');
  if (resumed) record('restart');
  let memory = '', used = 100;
  return { stop() {}, tokens: () => used,
    prompt(text) {
      if (text.startsWith('请简要记录')) {
        record('handover', { text: memory });
        return memory;
      }
      if (text.startsWith('上一代管家交接：')) {
        record('inherit', { text });
        memory = text;
        return '已接手';
      }
      const line = text.split('\n').find(l => l.startsWith('{"hub":'));
      const { hub, project, events, auto_start } = JSON.parse(line);
      record('prompt', { hub, project, events, auto_start, text });
      // Pi reports usage after the turn, Claude within it. Cross the threshold
      // before the question wake for Pi, in the answer turn for Claude.
      if (harness === 'pi' && events.some(e => e.kind === 'wi.ready')) used = 52000;
      if (exists('filing')) {
        // Keep the commands inside this real turn, without exporting its station token.
        for (let i = 0; !exists('stop'); i++) {
          while (!exists('request' + i) && !exists('stop')) wait();
          if (exists('stop')) break;
          writeFileSync(path('result' + i), JSON.stringify(cli(JSON.parse(read('request' + i)))));
        }
        return 'filed';
      }
      for (const { kind, wi, data } of events) {
        if (kind === 'wi.ready') {
          pf('run', 'start', wi);
          pf('run', 'step', wi, 'fix');
          record('started', { wi });
        } else if (kind === 'step.handed_off') {
          const run = pf('run', 'show', wi);
          const { status, body } = run.handoff;
          const decide = (why, ...choice) => pf('run', 'decide', wi, ...choice, '--expect', run.step + '@' + run.round, '--why', why);
          if (status === 'ask') {
            const question = body.split('\n')[0];
            const slug = pf('file', 'show', wi).slug;
            decide(question, '--park');
            const { id } = pf('msg', 'send', '--to', 'owner', '--about-wi', wi, '--title', slug + ' ' + question,
              '--option', '照步骤的建议继续', '--option', '停止');
            memory = [id, slug, question].join(' ');
            record('wake', { id, slug, wi, text: question });
            if (exists('hold')) {
              record('holding');
              while (exists('hold')) wait();
            }
          } else if (status === 'done' && run.step === 'fix') {
            decide('fix completed', '--next', 'review');
            pf('run', 'step', wi, 'review');
          } else if (status === 'done' && run.step === 'review') {
            decide('review completed', '--done');
          } else throw Error('unexpected handoff');
        } else if (kind === 'msg.to.butler' && data.from === 'owner' && wi) {
          const slug = pf('file', 'show', wi).slug;
          if (harness === 'claude') used = 52000;
          const id = data.id.slice('reply:'.length);
          memory = [id, slug, data.text].join(' ');
          pf('run', 'step', wi, 'fix', '--note', data.text);
          record('answer', { wi, id, slug, text: data.text });
        }
      }
      return '已处理';
    },
  };
}
