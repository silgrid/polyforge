// The scripted butler's "model", shared by the fake Pi and the fake Claude (pf479_butler_e2e_test.go): a fixed rule
// set acting as the handbook asks. It starts the watcher the opening prompt names in the background and takes the
// watcher's exit as the harness's background-task wake (a turn of its own): exit 75 is only started again, a parked
// work item in a wake becomes a 「待你确认」 entry; a relayed answer becomes `pf answer`; a handover request is written
// in the six sections. No model and no network: every turn is canned.
//
// FAKE_BUTLER_CONTROL (inherited from the station) is the test's directory: pids/<session>, memory/<session>.json
// (what the session learned, so a restarted process resumes it), tokens (the context the session reports),
// turns.jsonl (one line per turn: its kind and what it did), errors.log (a fault of the fake itself), hold (while it
// exists, a run-limit turn stays open: a test answers into a running turn).
// FAKE_BUTLER_MINUTES, when set, runs the watcher with that run limit in place of the opening's --max-minutes, so a
// test sees the limit's exit in seconds; the opening's own command is what the turn records.

import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const control = process.env.FAKE_BUTLER_CONTROL ?? '';

/** A fault of the fake is the test's to read, not a session that merely died. */
export function guard() {
  process.on('uncaughtException', error => {
    if (control) appendFileSync(join(control, 'errors.log'), `${error.stack ?? error}\n`);
    process.exit(70);
  });
}

function sh(command) {
  const result = spawnSync('sh', ['-c', command], { encoding: 'utf8' });
  return { code: result.status, out: (result.stdout ?? '').trim(), err: (result.stderr ?? '').trim() };
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Ends a watcher and the pf it may be running: it leads a process group of its own. */
function end(pid) {
  try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
}

/**
 * One session's model. `selfTurn(work)` is the front end's turn of its own (the harness's wake): it runs `work`, which
 * answers the reply text (or a promise of it), inside a turn.
 */
export function createBrain({ sessionId, harness, selfTurn }) {
  const memoryFile = control ? join(control, 'memory', `${sessionId}.json`) : '';
  const record = line => {
    if (control) appendFileSync(join(control, 'turns.jsonl'), `${JSON.stringify({ session: sessionId, harness, pid: process.pid, at: new Date().toISOString(), ...line })}\n`);
  };
  if (control) {
    mkdirSync(join(control, 'pids'), { recursive: true });
    mkdirSync(join(control, 'memory'), { recursive: true });
    writeFileSync(join(control, 'pids', sessionId), `${process.pid}\n`);
  }
  const memory = (() => { try { return JSON.parse(readFileSync(memoryFile, 'utf8')); } catch { return { decisions: [], asked: {} }; } })();
  const remember = () => { if (memoryFile) writeFileSync(memoryFile, JSON.stringify(memory)); };
  let watcher;

  function readOpening(text) {
    const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
    memory.watch = lines.at(-1);
    const note = /记一件「待你确认」：(node '[^']+pending\.mjs') add --dir '([^']+)'/.exec(text);
    if (note) { memory.pending = note[1]; memory.dir = note[2]; }
    const generation = /这是第 (\d+) 代会话/.exec(text);
    memory.generation = generation ? Number(generation[1]) : 1;
    const handover = /# 上一代的交接[^\n]*\n\n([\s\S]*?)\n\n# 待你确认清单/.exec(text);
    memory.inherited = handover && handover[1].trim() !== '无' ? handover[1].trim() : '';
    // the items the last generation left open: their tickets, from the titles this rule set writes
    const open = /# 待你确认清单\n\n([\s\S]*?)\n\n/.exec(text)?.[1] ?? '';
    for (const [, item, slug] of open.matchAll(/^- (q\d+)：(\S+) 的步骤在等人回答/gm)) memory.asked[item] = slug;
    remember();
  }

  /** Starts the watcher; one left by this session's previous process ends first, as a harness's background task ends with it. */
  function startWatch() {
    if (!memory.watch || watcher) return;
    const lock = memory.dir ? join(memory.dir, 'watch.pid') : '';
    const old = lock && existsSync(lock) ? Number(readFileSync(lock, 'utf8').trim()) : 0;
    if (old > 0 && old !== process.pid && alive(old)) end(old);
    for (let i = 0; i < 50 && old > 0 && alive(old); i++) spawnSync('sleep', ['0.1']);
    const minutes = process.env.FAKE_BUTLER_MINUTES;
    const command = minutes ? memory.watch.replace(/--max-minutes \d+/, `--max-minutes ${minutes}`) : memory.watch;
    // exec: the watcher is the group's leader, so its pid in watch.pid names the group
    const child = spawn('sh', ['-c', `exec ${command}`], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    watcher = child;
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.resume();
    child.on('close', code => {
      if (watcher === child) watcher = undefined;
      selfTurn(() => woken(code ?? -1, out));
    });
  }

  /** The watcher's exit, read as the handbook says: the run limit is only started again; events are judged. */
  function woken(code, out) {
    if (code === 75) {
      const renew = () => {
        record({ kind: 'renew', code, out: out.trim().split('\n')[0] ?? '' });
        startWatch();
        return '按手册只重起了盯事件脚本。';
      };
      const hold = control ? join(control, 'hold') : '';
      if (!hold || !existsSync(hold)) return renew();
      record({ kind: 'holding' });
      return (async () => {
        while (existsSync(hold)) await new Promise(resolve => setTimeout(resolve, 100));
        return renew();
      })();
    }
    if (!out.includes('# 本次事件')) {
      record({ kind: 'watch-exit', code });
      startWatch();
      return '盯事件脚本已重起。';
    }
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
    record({ kind: 'wake', code, events, added, handbook: out.includes('# 通用手册') });
    startWatch();
    return added.length ? `记了待你确认 ${added.join('、')}，盯事件脚本已重起。` : '看过了，没有要你定的；盯事件脚本已重起。';
  }

  /** One prompt from the host: what the handbook says to do with it; answers the reply text. */
  function prompt(text) {
    if (text.includes('按手册起盯事件脚本')) {
      readOpening(text);
      record({ kind: 'opening', generation: memory.generation, inherited: memory.inherited, actor: process.env.PF_ACTOR ?? '',
        watch: memory.watch, background: text.includes('run_in_background') ? 'run_in_background' : text.includes('bg_run') ? 'bg_run' : '',
        timeout: /timeout 填 (\d+)/.exec(text)?.[1] ?? '' });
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
      record({ kind: 'restart', running: Boolean(watcher) });
      startWatch();
      return '盯事件脚本在跑。';
    }
    record({ kind: 'other', text: text.slice(0, 200) });
    return '收到。';
  }

  // A harness's background task ends with its process; a kill -9 of this one leaves it to the next process (startWatch).
  process.on('exit', () => { if (watcher?.pid) end(watcher.pid); });
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(signal, () => process.exit(143));
  return {
    prompt,
    tokens() {
      try { return Number(readFileSync(join(control, 'tokens'), 'utf8').trim()) || 10_000; } catch { return 10_000; }
    },
    stop() { if (watcher?.pid) end(watcher.pid); },
  };
}
