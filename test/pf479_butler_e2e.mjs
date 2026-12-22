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
  const ticket = Boolean(process.env.PF_BUTLER_WI);
  const record = (kind, data = {}) => appendFileSync(path('turns.jsonl'), JSON.stringify({
    session, harness, pid: process.pid, at: new Date(), actor: process.env.PF_ACTOR, role: ticket ? 'ticket' : 'project', kind, ...data,
  }) + '\n');
  if (resumed) record('restart');
  let memory = '', used = 100;
  return { stop() {}, tokens: () => used,
    prompt(text) {
      if (text.startsWith('请简要记录')) {
        record('handover', { text: memory });
        return memory;
      }
      if (text.includes('上一代管家交接：')) {
        record('inherit', { text });
        memory = text;
      }
      const lines = text.split('\n');
      const line = lines.find(l => l.startsWith('{"hub":'));
      if (!line) {
        record('prompt', { text });
        return '已处理';
      }
      const { hub, project, events, auto_run } = JSON.parse(line);
      record('prompt', { hub, project, events, auto_run, text });
      if (!ticket) {
        if (exists('filing')) {
          // Keep the commands inside this real turn, without exporting its station token.
          for (let i = 0; !exists('stop'); i++) {
            while (!exists('request' + i) && !exists('stop')) wait();
            if (exists('stop')) break;
            writeFileSync(path('result' + i), JSON.stringify(cli(JSON.parse(read('request' + i)))));
          }
          return 'filed';
        }
        for (const { kind, wi } of events) {
          if (kind === 'wi.ready' || kind === 'wi.submitted') {
            pf('agent', 'start', '--role', 'ticket-butler', wi);
            record('delegated', { wi });
            used = 52000;
          } else if (kind === 'ticket.accept_requested') {
            const run = pf('run', 'show', wi);
            if (run.status === 'active' && run.awaiting === 'acceptance') {
              pf('run', 'wrap', wi);
              pf('run', 'decide', wi, '--done', '--why', '验收通过', '--expect', run.step + '@' + run.round);
              record('accepted', { wi });
            }
          }
        }
        return '已处理';
      }
      for (const { kind, wi } of events) {
        if (kind === 'run.opened') {
          const run = pf('run', 'show', wi);
          if (run.status === 'active' && run.awaiting === 'butler' && !run.step) {
            pf('agent', 'start', '--role', 'step', wi, 'fix');
            record('started', { wi });
          }
        } else if (kind === 'step.handed_off') {
          const run = pf('run', 'show', wi);
          const { status, body } = run.handoff;
          const decide = (why, ...choice) => pf('run', 'decide', wi, ...choice, '--expect', run.step + '@' + run.round, '--why', why);
          if (status === 'ask') {
            const question = body.split('\n')[0];
            const slug = pf('file', 'show', wi).slug;
            decide(question, '--park', '--question', question);
            const id = pf('run', 'show', wi).questions.at(-1).id;
            memory = [id, slug, question].join(' ');
            record('wake', { id, slug, wi, text: question });
            if (harness === 'pi') used = 52000;
            if (exists('hold')) {
              record('holding');
              while (exists('hold')) wait();
            }
          } else if (status === 'done' && run.step === 'fix') {
            decide('fix completed', '--next', 'review');
            pf('agent', 'start', '--role', 'step', wi, 'review');
          } else if (status === 'done' && run.step === 'review') {
            decide('review completed', '--accept');
          } else throw Error('unexpected handoff');
        }
      }
      const answers = [];
      for (let i = 0; i < lines.length; i++) {
        const head = /^# 正式答复 (\S+) — (\S+)$/.exec(lines[i]);
        if (!head) continue;
        const body = [];
        while (i + 1 < lines.length && !lines[i + 1].startsWith('冻结车道：') && !lines[i + 1].startsWith('# 正式答复 ')) body.push(lines[++i]);
        answers.push({ wi: head[1], id: head[2], text: body.join('\n').trim() });
      }
      for (const a of answers) {
        const slug = pf('file', 'show', a.wi).slug;
        if (harness === 'claude') used = 52000;
        const id = a.id.startsWith('reply:') ? a.id.slice('reply:'.length) : a.id;
        memory = [id, slug, a.text].join(' ');
        const run = pf('run', 'show', a.wi);
        pf('agent', 'start', '--role', 'step', a.wi, run.step, '--context', a.text);
        record('answer', { wi: a.wi, id, slug, text: a.text });
      }
      return '已处理';
    },
  };
}
