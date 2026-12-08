#!/usr/bin/env node
// A scripted stand-in for the butler's Pi session (the e2e test pf479_butler_e2e_test.go): it speaks the Pi RPC the
// host's adapter reads, and its "model" is a fixed rule set acting as the handbook asks. It starts the watcher the
// opening prompt names in the background and takes the watcher's exit as Pi's bg-tasks wake (a turn of its own); a
// parked work item in the wake becomes a 「待你确认」 entry; a relayed answer becomes `pf answer`; a handover request is
// written in the six sections. No model and no network: every turn is canned.
//
// FAKE_BUTLER_CONTROL (inherited from the station) is the test's directory: pids/<session>, tokens (the context the
// session reports), turns.jsonl (one line per turn: its kind and what it did).

import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('1.4.0\n');
  process.exit(0);
}
// The extension self-check: this Pi loads none, so the host goes without them.
if (args.includes('-e')) process.exit(1);
const flag = name => args[args.indexOf(name) + 1];
const catalog = args.includes('--no-session');
const control = process.env.FAKE_BUTLER_CONTROL ?? '';
const models = [{ provider: 'fixture', id: 'butler-model', name: 'Butler Fixture', reasoning: true, contextWindow: 1_000_000 }];
let model = models[0];
let thinkingLevel = 'medium';
const stateDir = catalog ? process.cwd() : flag('--session-dir');
const sessionId = catalog ? undefined : flag('--session-id');
const sessionFile = catalog ? '' : join(stateDir, `${sessionId}.jsonl`);
const memoryFile = catalog ? '' : join(stateDir, 'fake-butler.json');

// A fault of this fake is the test's to read, not a session that merely died.
process.on('uncaughtException', error => {
  if (control) appendFileSync(join(control, 'errors.log'), `${error.stack ?? error}\n`);
  process.exit(70);
});

const send = event => process.stdout.write(`${JSON.stringify(event)}\n`);
const record = line => { if (control) appendFileSync(join(control, 'turns.jsonl'), `${JSON.stringify({ session: sessionId, at: new Date().toISOString(), ...line })}\n`); };

if (!catalog && control) {
  mkdirSync(join(control, 'pids'), { recursive: true });
  writeFileSync(join(control, 'pids', sessionId), `${process.pid}\n`);
}
if (!catalog && !existsSync(sessionFile)) {
  writeFileSync(sessionFile, `${JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: process.cwd() })}\n`);
}

/** What this session learned from its opening (the commands) and did since; kept beside its transcript, so a restart resumes it. */
const memory = (() => { try { return JSON.parse(readFileSync(memoryFile, 'utf8')); } catch { return { decisions: [], asked: {} }; } })();
const remember = () => { if (memoryFile) writeFileSync(memoryFile, JSON.stringify(memory)); };

function readOpening(text) {
  const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
  memory.watch = lines.at(-1);
  const note = /记一件「待你确认」：(node '[^']+pending\.mjs') add --dir '([^']+)'/.exec(text);
  if (note) { memory.pending = note[1]; memory.dir = note[2]; }
  const generation = /这是第 (\d+) 代会话/.exec(text);
  memory.generation = generation ? Number(generation[1]) : 1;
  const handover = /# 上一代的交接[^\n]*\n\n([\s\S]*?)\n\n# 待你确认清单/.exec(text);
  memory.inherited = handover && handover[1].trim() !== '无' ? handover[1].trim() : '';
  remember();
}

let watcher;

function sh(command) {
  const result = spawnSync('sh', ['-c', command], { encoding: 'utf8' });
  return { code: result.status, out: (result.stdout ?? '').trim(), err: (result.stderr ?? '').trim() };
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Starts the watcher in the background; a watcher left by this session's previous process ends with it first, as a harness's background task does. */
function startWatch() {
  if (!memory.watch || watcher) return;
  const lock = memory.dir ? join(memory.dir, 'watch.pid') : '';
  const old = lock && existsSync(lock) ? Number(readFileSync(lock, 'utf8').trim()) : 0;
  if (old > 0 && alive(old)) { try { process.kill(old, 'SIGTERM'); } catch { /* gone */ } }
  for (let i = 0; i < 50 && old > 0 && alive(old); i++) spawnSync('sleep', ['0.1']);
  const child = spawn('sh', ['-c', memory.watch], { stdio: ['ignore', 'pipe', 'pipe'] });
  watcher = child;
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.resume();
  child.on('close', code => {
    if (watcher === child) watcher = undefined;
    void wake(code ?? -1, out);
  });
}

let turn = Promise.resolve();
const queue = job => { turn = turn.then(job, job); return turn; };

function begin(user) {
  send({ type: 'agent_start' });
  if (user !== undefined) {
    send({ type: 'message_start', message: { role: 'user', content: user } });
    send({ type: 'message_end', message: { role: 'user', content: user } });
  }
}

function end(text) {
  const reply = { role: 'assistant', content: [{ type: 'text', text }], api: 'openai-completions', provider: model.provider, model: model.id,
    usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20 }, stopReason: 'stop', timestamp: Date.now() };
  send({ type: 'message_start', message: reply });
  send({ type: 'message_end', message: reply });
  send({ type: 'agent_end' });
  send({ type: 'agent_settled', aborted: false });
}

/** The watcher's exit: 75 restarts it; an exit with events is the wake the handbook describes. */
function wake(code, out) {
  return queue(async () => {
    if (code === 75 || !out.includes('# 本次事件')) {
      record({ kind: 'watch-exit', code });
      startWatch();
      return;
    }
    begin(undefined);
    const events = (/# 本次事件\n\n([\s\S]*?)\n\n# 现状快照/.exec(out)?.[1] ?? '').split('\n').filter(line => line.startsWith('- '));
    const added = [];
    for (const line of events) {
      const parked = /^- (\S+) 处于 parked/.exec(line);
      if (!parked || !memory.pending) continue;
      const slug = parked[1];
      if (Object.values(memory.asked).includes(slug)) continue;
      const result = sh(`${memory.pending} add --dir '${memory.dir}' --title '${slug} 的步骤在等人回答' --slug '${slug}' --body '步骤搁置并写明了问题；我不能替你定。' --option 'go*=照步骤的建议继续' --option 'stop=取消这张票'`);
      if (result.code === 0 && /^q\d+$/.test(result.out)) {
        memory.asked[result.out] = slug;
        added.push(result.out);
      }
    }
    remember();
    record({ kind: 'wake', events, added, handbook: out.includes('# 通用手册') });
    startWatch();
    end(added.length ? `记了待你确认 ${added.join('、')}，盯事件脚本已重起。` : '看过了，没有要你定的；盯事件脚本已重起。');
  });
}

/** One prompt from the host: what the handbook says to do with it. */
function handle(text) {
  if (text.includes('按手册起盯事件脚本')) {
    readOpening(text);
    record({ kind: 'opening', pid: process.pid, generation: memory.generation, inherited: memory.inherited, actor: process.env.PF_ACTOR ?? '' });
    startWatch();
    return '已按手册起盯事件脚本。';
  }
  const answered = /待你确认 (q\d+)「[^」]*」：(?:选项 (\S+)「([^」]*)」|「([\s\S]*)」)。/.exec(text);
  if (answered) {
    const slug = memory.asked[answered[1]];
    const words = answered[3] ?? answered[4];
    const reply = sh(`pf answer '${slug}' --text '用户答复：${words.replaceAll("'", '')}'`);
    memory.decisions.push(`- ${answered[1]}：用户选「${words}」，已用 pf answer 送到 ${slug}（exit ${reply.code}）`);
    delete memory.asked[answered[1]];
    remember();
    record({ kind: 'answer', id: answered[1], slug, code: reply.code, out: reply.out, err: reply.err });
    startWatch();
    return `已把答复送到 ${slug}。`;
  }
  const handover = /请按手册写交接：写到 (\S+?\.md)，/.exec(text);
  if (handover) {
    const pending = memory.dir ? sh(`${memory.pending} list --dir '${memory.dir}'`).out : '无';
    const body = [`# 交接 ${memory.generation}`, '', '## 现状', '盯事件脚本在跑。', '', '## 做过的决定',
      ...(memory.decisions.length ? memory.decisions : ['无']), '', '## 待你确认', pending || '无', '', '## 在跑与等待的票', '见 pf queue。', '',
      '## 脚本与环境', '盯事件脚本照开场输入的命令运行。', '', '## 下一步', '1. 按手册起盯事件脚本。', ''].join('\n');
    mkdirSync(dirname(handover[1]), { recursive: true });
    writeFileSync(handover[1], body);
    // The next generation starts with a fresh context.
    if (control) writeFileSync(join(control, 'tokens'), '10000\n');
    record({ kind: 'handover', path: handover[1] });
    return '交接已写好。';
  }
  if (text.includes('重新拉起') || text.includes('盯事件脚本没在跑')) {
    record({ kind: 'restart', pid: process.pid, running: Boolean(watcher) });
    startWatch();
    return '盯事件脚本在跑。';
  }
  record({ kind: 'other', text: text.slice(0, 200) });
  return '收到。';
}

function tokens() {
  try { return Number(readFileSync(join(control, 'tokens'), 'utf8').trim()) || 10_000; } catch { return 10_000; }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('end', () => { watcher?.kill('SIGTERM'); process.exit(0); });
process.stdin.on('data', chunk => {
  const lines = (buffer + chunk).split('\n');
  buffer = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    const command = JSON.parse(line);
    const respond = (data, error) => send({ id: command.id, type: 'response', command: command.type, success: error === undefined, data, error });
    switch (command.type) {
      case 'get_state':
        respond({ sessionId, sessionFile, model, thinkingLevel, isStreaming: false, isCompacting: false });
        break;
      case 'get_available_models': respond({ models }); break;
      case 'set_model': {
        const next = models.find(item => item.provider === command.provider && item.id === command.modelId);
        if (!next) { respond(undefined, 'Model refused'); break; }
        model = next;
        respond(model);
        break;
      }
      case 'get_available_thinking_levels': respond({ levels: ['off', 'minimal', 'low', 'medium', 'high'] }); break;
      case 'set_thinking_level': thinkingLevel = command.level; respond(); break;
      case 'get_commands': respond({ commands: [] }); break;
      case 'get_session_stats':
        respond({ sessionId, sessionFile, totalMessages: 0, contextUsage: { tokens: tokens(), contextWindow: model.contextWindow, percent: 1 } });
        break;
      case 'prompt':
      case 'follow_up':
        void queue(async () => {
          if (command.type === 'prompt') respond({ disposition: 'started' });
          begin(command.message);
          const text = handle(command.message);
          if (command.type === 'follow_up') respond({ disposition: 'queued' });
          end(text);
        });
        break;
      case 'steer': respond({ disposition: 'queued' }); break;
      case 'clear_queue': respond({ steering: [], followUp: [] }); break;
      case 'abort': respond(); break;
      default: respond(undefined, `fake butler: unexpected ${command.type}`);
    }
  }
});
