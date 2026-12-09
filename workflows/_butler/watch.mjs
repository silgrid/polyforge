#!/usr/bin/env node
// The butler's event watcher, run by its session in the background. It does the mechanical work without the model:
// pulls ready work (`pf ops pull`), reads how the project's work runs, files the tickets its rules name, and exits only
// when something needs judging — printing the handbooks, the events and a short snapshot. The harness wakes the
// session when a background command ends; the session handles the events and starts this script again.
//
//   node watch.mjs --dir <state dir> --project <project> --handbook <general handbook> [--profile <Cell>] [--max-minutes N]
//
// Every pf call goes to the project's Cell: --profile, else the `cell` the butler program records in <dir>/butler.json;
// with neither, pf resolves the Cell itself.
//
// While <dir>/hub-gate.json says {"waiting": true} — the butler program writes it when the Cell's AIHub is too old and
// removes it once the AIHub is upgraded — the watcher neither pulls nor files tickets; it still reads how the work runs.
//
// Exit 0: events to judge. Exit 75: the run limit came with nothing to judge — just start it again. Exit 2: bad use.
// Thresholds, rules and periods come from <dir>/watch.json (every key optional, see `defaults`); what it already woke
// for is kept in <dir>/watch-state.json, so a restart does not wake for it again. This file is a factory copy: it may
// be edited, and restored.

import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const defaults = {
  /** 0 (or less) turns pulling off: the project's ready work is pulled by hand or by another host. */
  pullSeconds: 5,
  statusSeconds: 15,
  heartbeatSeconds: 30,
  /** Events within this many seconds of the first one go out together. */
  settleSeconds: 20,
  stallMinutes: 30,
  modelWaitMinutes: 60,
  heldMinutes: 30,
  /** Consecutive failed pf reads before the script asks for help. */
  failuresToWake: 10,
  /**
   * Tickets filed when a count says so, only on the user's primary host:
   * {lane, goal, count: [argv printing {"count", "key"} or a number], min, everyMinutes}. The idempotency key
   * `butler:<lane>:<key>` makes a rerun or a second host file it once.
   */
  file: [],
  /** Checks run every everyMinutes: {name, run: [argv], everyMinutes}; a non-zero exit wakes the butler. */
  checks: [],
};

const stoppedStatuses = new Set(['parked', 'failed', 'blocked']);
const snapshotChars = 12_000;
const week = 7 * 86_400_000;

function parse(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) usage(`unexpected ${arg}`);
    const value = argv[++i];
    if (value === undefined) usage(`${arg} needs a value`);
    flags[arg.slice(2)] = value;
  }
  if (!flags.dir || !flags.project) usage('--dir and --project are required');
  return flags;
}

function usage(message) {
  process.stderr.write(`watch.mjs: ${message}\n`);
  process.exit(2);
}

const flags = parse(process.argv.slice(2));
const dir = flags.dir;
const project = flags.project;
const pfBin = process.env.PF_BIN || 'pf';
mkdirSync(dir, { recursive: true, mode: 0o700 });

function readJson(name, fallback) {
  try { return JSON.parse(readFileSync(join(dir, name), 'utf8')); }
  catch { return fallback; }
}

function writeJson(name, value) {
  const temp = join(dir, `.${name}.${process.pid}.tmp`);
  writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(temp, join(dir, name));
}

const config = { ...defaults, ...readJson('watch.json', {}) };
const cell = [flags.profile, readJson('butler.json', {})?.cell].find(value => typeof value === 'string' && value !== '');
// --profile, like --json, is pf's global flag: it goes before the verb.
const pfArgv = args => [pfBin, ...(cell ? ['--profile', cell] : []), ...args];
const maxMinutes = Number(flags['max-minutes'] ?? config.maxMinutes ?? 0);
const logFile = join(dir, 'watch.log');

function log(line) {
  try {
    if (statSync(logFile).size > 4 * 1024 * 1024) renameSync(logFile, `${logFile}.1`);
  } catch { /* none yet */ }
  appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
}

/** One command: its exit code and output, never a throw. */
function run(argv, timeoutMs = 60_000) {
  return new Promise(resolve => {
    let out = '';
    let err = '';
    let child;
    try { child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (error) { resolve({ code: -1, out: '', err: String(error) }); return; }
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', chunk => { if (out.length < 4_000_000) out += chunk; });
    child.stderr.on('data', chunk => { if (err.length < 100_000) err += chunk; });
    child.on('error', error => { clearTimeout(timer); resolve({ code: -1, out, err: err || String(error) }); });
    child.on('close', code => { clearTimeout(timer); resolve({ code: code ?? -1, out, err }); });
  });
}

async function pfJson(args) {
  const result = await run(pfArgv(['--json', ...args]));
  if (result.code !== 0) throw new Error(`pf ${args.join(' ')}: exit ${result.code}: ${result.err.trim().split('\n').at(-1) ?? ''}`);
  return JSON.parse(result.out);
}

// One watcher per project: a second one started by mistake leaves at once.
const lockFile = join(dir, 'watch.pid');
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}
{
  const other = Number(readFileSync(lockFile, { encoding: 'utf8', flag: 'a+' }).trim());
  if (Number.isSafeInteger(other) && other > 0 && other !== process.pid && alive(other)) {
    process.stdout.write(`已有一个盯事件脚本在跑（pid ${other}），不用再起。\n`);
    process.exit(0);
  }
  writeFileSync(lockFile, `${process.pid}\n`, { mode: 0o600 });
}
const unlock = () => { try { if (Number(readFileSync(lockFile, 'utf8').trim()) === process.pid) unlinkSync(lockFile); } catch { /* gone */ } };

const state = readJson('watch-state.json', {});
state.woken ??= {};
state.held ??= {};
state.ran ??= {};
// What it woke for more than a week ago is forgotten.
for (const [key, at] of Object.entries(state.woken)) if (Date.now() - at > week) delete state.woken[key];

const started = Date.now();
const events = [];
let firstEventAt;
let failures = 0;
let snapshot = { jobs: [], items: [] };

function event(key, text) {
  if (state.woken[key] || events.some(item => item.key === key)) return;
  events.push({ key, text });
  firstEventAt ??= Date.now();
  log(`event ${key}: ${text}`);
}

function beat() {
  writeJson('heartbeat.json', { at: new Date().toISOString(), pid: process.pid });
}

function failed(error) {
  failures++;
  log(`pf failed (${failures}): ${error.message}`);
  if (failures >= config.failuresToWake) event(`pf-failing:${Math.floor(Date.now() / 3_600_000)}`, `pf 连续 ${failures} 次调用失败，最近一次：${error.message}`);
}

let gateUnreadable = false;
/** Whether hub-gate.json holds pulling and filing back, read afresh each time so its removal resumes them. */
function hubGated() {
  let body;
  try { body = readFileSync(join(dir, 'hub-gate.json'), 'utf8'); }
  catch { return false; }
  try { return JSON.parse(body)?.waiting === true; }
  catch (error) {
    // An unreadable gate holds nothing back: stopping all pulls on a broken file would be worse than one pull too many.
    if (!gateUnreadable) log(`hub-gate.json is not JSON, treated as no gate: ${error.message}`);
    gateUnreadable = true;
    return false;
  }
}

const mine = slug => typeof slug === 'string' && slug.startsWith(`${project}#`);

async function pull() {
  if (hubGated()) return;
  try {
    const answer = await pfJson(['ops', 'pull', '--project', project]);
    failures = 0;
    for (const wi of answer.enqueued ?? []) log(`pulled ${wi}`);
    const now = Date.now();
    const held = new Set();
    for (const { work_item: wi, reason } of answer.held ?? []) {
      held.add(wi);
      state.held[wi] ??= now;
      if (now - state.held[wi] >= config.heldMinutes * 60_000) event(`held:${wi}:${state.held[wi]}`, `就绪票 ${wi} 被挡住超过 ${config.heldMinutes} 分钟：${reason}`);
    }
    for (const wi of Object.keys(state.held)) if (!held.has(wi)) delete state.held[wi];
  } catch (error) { failed(error); }
}

async function look() {
  try {
    const status = await pfJson(['ops', 'status']);
    const queue = await pfJson(['queue', '--project', project]);
    failures = 0;
    const jobs = (status.jobs ?? []).filter(job => mine(job.slug));
    const items = Array.isArray(queue) ? queue : queue.items ?? [];
    snapshot = { jobs, items };
    for (const job of jobs) {
      const name = job.slug ?? job.work_item_id;
      if (stoppedStatuses.has(job.status)) event(`job:${job.work_item_id}:${job.status}:${job.spawn_n ?? 0}`, `${name} 停了：${job.status}`);
      if (job.status === 'running' && (job.last_work_ago_sec ?? 0) >= config.stallMinutes * 60) {
        event(`stall:${job.work_item_id}:${job.spawn_n ?? 0}`, `${name} 在跑但 ${Math.floor(job.last_work_ago_sec / 60)} 分钟没有动静`);
      }
      if ((job.wait_seconds ?? 0) >= config.modelWaitMinutes * 60) {
        event(`model-wait:${job.work_item_id}:${job.spawn_n ?? 0}`, `${name} 等模型额度已 ${Math.floor(job.wait_seconds / 60)} 分钟（${job.candidate ?? ''}）`);
      }
    }
    for (const item of items) {
      if (!item || typeof item.id !== 'string') continue;
      // Preparation (analysis, its questions, approval) is the work item page's, not the butler's.
      // One that stopped over a week ago is old news; one whose age cannot be read still wakes, rather once too often.
      const stoppedAt = Date.parse(item.updated_at ?? '');
      if (Number.isFinite(stoppedAt) && Date.now() - stoppedAt > week) continue;
      if (item.status === 'parked' || item.status === 'failed') {
        event(`item:${item.id}:${item.status}:${item.updated_at ?? ''}`, `${item.slug ?? item.id} 处于 ${item.status}${item.waiting_on ? `，在等：${item.waiting_on}` : ''}`);
      }
    }
  } catch (error) { failed(error); }
}

async function primary() {
  try {
    const [me, status] = await Promise.all([pfJson(['whoami']), pfJson(['ops', 'status'])]);
    return Boolean(me.primary_machine_id) && me.primary_machine_id === status.machine_id;
  } catch { return false; }
}

async function rules() {
  const now = Date.now();
  const due = rule => now - (state.ran[`file:${rule.lane}`] ?? 0) >= (rule.everyMinutes ?? 10) * 60_000;
  for (const check of config.checks) {
    const key = `check:${check.name}`;
    if (!Array.isArray(check.run) || now - (state.ran[key] ?? 0) < (check.everyMinutes ?? 10) * 60_000) continue;
    state.ran[key] = now;
    const result = await run(check.run, 10 * 60_000);
    if (result.code !== 0) event(`${key}:${Math.floor(now / 3_600_000)}`, `检查 ${check.name} 没过（exit ${result.code}）：${(result.out + result.err).trim().split('\n').slice(-5).join(' / ')}`);
  }
  const filing = config.file.filter(rule => rule && typeof rule.lane === 'string' && Array.isArray(rule.count) && due(rule));
  if (!filing.length || hubGated() || !await primary()) return;
  for (const rule of filing) {
    state.ran[`file:${rule.lane}`] = now;
    const result = await run(rule.count);
    let count = Number(result.out.trim());
    let key = '';
    try { const doc = JSON.parse(result.out); count = Number(doc.count); key = String(doc.key ?? ''); } catch { /* a bare number */ }
    if (result.code !== 0 || !Number.isFinite(count) || count < (rule.min ?? 1)) continue;
    const idem = `butler:${rule.lane}:${key || new Date(now).toISOString().slice(0, 10)}`;
    const filed = await run(pfArgv(['file', 'create', '--project', project, '--bundle', rule.lane, '--goal', rule.goal ?? `${rule.lane}（${count}）`,
      '--ready', '--idem', idem]));
    log(`file ${rule.lane} (${count}, ${idem}): exit ${filed.code} ${filed.out.trim()} ${filed.err.trim()}`);
    if (filed.code !== 0) event(`file:${rule.lane}:${idem}`, `按规则建 ${rule.lane} 票没成功：${filed.err.trim().split('\n').at(-1) ?? ''}`);
  }
}

function text(path) {
  try { return readFileSync(path, 'utf8').trim(); } catch { return ''; }
}

function finish(code, lines) {
  for (const item of events) state.woken[item.key] = Date.now();
  writeJson('watch-state.json', state);
  unlock();
  process.stdout.write(`${lines.join('\n')}\n`);
  process.exit(code);
}

function wake() {
  const view = JSON.stringify(snapshot, null, 1);
  finish(0, [
    '# 通用手册', '', flags.handbook ? text(flags.handbook) || '（读不到）' : '（未给出）', '',
    '# 项目手册', '', text(join(dir, 'project-handbook.md')) || '无（以开场输入里的为准）', '',
    '# 本次事件', '', ...events.map(item => `- ${item.text}`), '',
    '# 现状快照', '', view.length > snapshotChars ? `${view.slice(0, snapshotChars)}\n…（已截断）` : view, '',
    '处理完按手册重起本脚本。',
  ]);
}

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { stopping = true; unlock(); process.exit(143); });

log(`start pid ${process.pid}`);
beat();
let nextPull = 0;
let nextLook = 0;
let nextBeat = Date.now() + config.heartbeatSeconds * 1000;
let nextRules = Date.now();
while (!stopping) {
  const now = Date.now();
  if (config.pullSeconds > 0 && now >= nextPull) { nextPull = now + config.pullSeconds * 1000; await pull(); }
  if (now >= nextLook) { nextLook = now + config.statusSeconds * 1000; await look(); }
  if (now >= nextRules) { nextRules = now + 60_000; await rules(); }
  if (Date.now() >= nextBeat) { nextBeat = Date.now() + config.heartbeatSeconds * 1000; beat(); }
  writeJson('watch-state.json', state);
  if (events.length && Date.now() - firstEventAt >= config.settleSeconds * 1000) wake();
  if (!events.length && maxMinutes > 0 && Date.now() - started >= maxMinutes * 60_000) {
    log('run limit: exit 75');
    finish(75, ['到时续起：没有需要处理的事。按手册只重起本脚本，不用分析、不用回复。']);
  }
  await new Promise(resolve => setTimeout(resolve, 1000));
}
