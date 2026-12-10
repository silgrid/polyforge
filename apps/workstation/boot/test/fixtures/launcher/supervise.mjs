// Fake stage 1 (bootloader.test.mjs). Copied into every test release as station/launcher/supervise.mjs, so it is
// part of the signed tree. It records how stage 0 started it and then follows a plan:
//   $FAKE_DIR/plan-<PF_BOOT_VERSION>-<PF_BOOT_MODE>.json, else plan-<PF_BOOT_VERSION>.json, else the default plan.
// A plan is {"steps":[[op, arg], …], "onTerm":"exit"|"ignore"}. Ops:
//   alive MS        ALIVE now and every MS (real) milliseconds      stop-alive        stop the heartbeat
//   send TEXT       write TEXT + "\n" on fd 3                        raw B64           write raw bytes on fd 3
//   sleep MS        wait (real)                                      wait              stay until signalled
//   exit CODE       exit with CODE                                   kill SIGNAL       signal itself
//   request SPEC    write transition.json {kind,to,payload} with phase requested, from = this release, then exit 75;
//                   SPEC.to is a name in $FAKE_DIR/refs.json or "$seed" (PF_BOOT_SEED_RELEASE). Once per version+kind,
//                   a no-op afterwards (the release then carries on with the next step). A candidate kept in
//                   $FAKE_DIR/stash/<id> is first renamed into releases/ (stage 1 installs after stage 0's prune).
//   cleanup         stage 1 obligations: delete transition.json when committed/rolled-back/rejected concerns us
//   child MODE      start a grandchild ("group" stays in our process group, "setsid" leaves it) and wait until it
//                   ignores SIGTERM; pid → children.jsonl, each SIGTERM it gets → child-signals.jsonl
// Default plan: cleanup, alive 20, send READY, wait.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, fstatSync, readFileSync, readlinkSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { join } from 'node:path';

const env = process.env;
const dir = env.FAKE_DIR;
const record = (file, value) => appendFileSync(join(dir, file), `${JSON.stringify(value)}\n`);
const stat = readFileSync('/proc/self/stat', 'utf8').split(') ')[1].split(' ');
const self = { version: env.PF_BOOT_VERSION, id: env.PF_BOOT_RELEASE };

// Overlap check: no other fake stage 1 may still be alive when this one starts (invariant 2).
const live = join(dir, 'live');
for (const line of existsSync(live) ? readFileSync(live, 'utf8').trim().split('\n').filter(Boolean) : []) {
  const pid = Number(line);
  try { process.kill(pid, 0); if (readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('supervise.mjs')) record('overlap.jsonl', { pid, by: process.pid }); }
  catch { /* gone */ }
}
appendFileSync(live, `${process.pid}\n`);

record('runs.jsonl', {
  node: env.FAKE_NODE ?? null, pid: process.pid, pgid: Number(stat[2]), sid: Number(stat[3]), uid: process.getuid(), umask: /^Umask:\s*(\d+)$/m.exec(readFileSync('/proc/self/status', 'utf8'))[1], argv: process.argv,
  execArgv: process.execArgv, cwd: process.cwd(), fd0: readlinkSync('/proc/self/fd/0'), fd3socket: fstatSync(3).isSocket(),
  env: Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith('PF_BOOT_') || /^PF_\w*TEST/.test(k) || k === 'PF_STATION_LAUNCHER' || k === 'PF_STATION_PASSWORD')),
});

const fd3 = new Socket({ fd: 3, readable: true, writable: true });
fd3.on('error', () => {});
const transitionFile = join(env.PF_BOOT_STATE_DIR, 'transition.json');
const readTransition = () => { try { return JSON.parse(readFileSync(transitionFile, 'utf8')); } catch { return null; } };
function cleanup() {
  const t = readTransition();
  if (!t || t.id !== env.PF_BOOT_TRANSITION) return;
  if (t.phase === 'committed' && t.to.id === self.id || ['rolled-back', 'rejected'].includes(t.phase) && t.from.id === self.id) {
    unlinkSync(transitionFile);
    record('cleanup.jsonl', { pid: process.pid, id: t.id, phase: t.phase });
  }
}
let rest = '';
fd3.on('data', chunk => {
  const lines = (rest + chunk).split('\n');
  rest = lines.pop();
  for (const line of lines) {
    record('recv.jsonl', { pid: process.pid, line });
    if (line.startsWith('COMMITTED ')) cleanup();
  }
});

const pick = name => { try { return JSON.parse(readFileSync(join(dir, name), 'utf8')); } catch { return null; } };
const plan = pick(`plan-${self.version}-${env.PF_BOOT_MODE}.json`) ?? pick(`plan-${self.version}.json`) ??
  { steps: [['cleanup'], ['alive', 20], ['send', 'READY'], ['wait']] };
process.on('SIGTERM', () => {
  record('signals.jsonl', { pid: process.pid, signal: 'SIGTERM' });
  if (plan.onTerm !== 'ignore') process.exit(0);
});

const grandchild = `process.on('SIGTERM', () => require('node:fs').appendFileSync(process.argv[1],
  JSON.stringify({ pid: process.pid, signal: 'SIGTERM' }) + '\\n'));
process.stdout.write('ready\\n');
setInterval(() => {}, 1e9);`;
let heartbeat;
const keep = setInterval(() => {}, 1 << 30);
const write = text => fd3.write(text);
for (const [op, arg] of plan.steps) {
  if (op === 'alive') { write('ALIVE\n'); heartbeat = setInterval(() => write('ALIVE\n'), arg); }
  else if (op === 'stop-alive') clearInterval(heartbeat);
  else if (op === 'send') write(`${arg}\n`);
  else if (op === 'raw') write(Buffer.from(arg, 'base64'));
  else if (op === 'sleep') await new Promise(resolve => setTimeout(resolve, arg));
  else if (op === 'wait') await new Promise(() => {});
  else if (op === 'exit') { await new Promise(resolve => fd3.write('', resolve)); process.exit(arg); }
  else if (op === 'kill') process.kill(process.pid, arg);
  else if (op === 'cleanup') cleanup();
  else if (op === 'child') {
    // The grandchild ignores SIGTERM, noting each one in child-signals.jsonl, and says "ready" on its stdout once that
    // handler is in place. Only then is it recorded and the plan goes on, so a stop never meets it without the handler.
    const child = spawn(process.execPath, ['-e', grandchild, join(dir, 'child-signals.jsonl')],
      { detached: arg === 'setsid', stdio: ['ignore', 'pipe', 'ignore'] });
    const ready = await new Promise(resolve => { child.stdout.once('data', () => resolve(true)); child.stdout.once('close', () => resolve(false)); });
    child.stdout.destroy();
    if (!ready) throw new Error(`grandchild ${child.pid} ended before it was ready`);
    record('children.jsonl', { parent: process.pid, pid: child.pid, mode: arg });
    child.unref();
  } else if (op === 'request') {
    const marker = join(dir, `requested-${self.version}-${arg.marker ?? arg.kind}`);
    if (existsSync(marker)) continue;
    writeFileSync(marker, '');
    const refs = pick('refs.json') ?? {};
    const to = arg.to === '$seed' ? { version: env.PF_BOOT_SEED_VERSION, id: env.PF_BOOT_SEED_RELEASE } : refs[arg.to];
    // Like stage 1 installing a download: the candidate appears under releases/ only now (after stage 0's prune).
    if (existsSync(join(dir, 'stash', to.id))) renameSync(join(dir, 'stash', to.id), join(env.PF_BOOT_STATE_DIR, 'releases', to.id));
    const now = new Date().toISOString();
    const t = { schema: 1, id: crypto.randomUUID(), kind: arg.kind, from: self, to, phase: 'requested', reason: null,
      createdAt: now, updatedAt: now, trialStartedAt: null, payload: arg.payload ?? { by: 'fake' } };
    writeFileSync(`${transitionFile}.fake`, `${JSON.stringify(t)}\n`);
    renameSync(`${transitionFile}.fake`, transitionFile);
    await new Promise(resolve => fd3.write('', resolve));
    process.exit(75);
  } else throw new Error(`unknown op ${op}`);
}
clearInterval(keep);
