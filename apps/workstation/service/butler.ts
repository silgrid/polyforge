// 管家: one long-running session per project this host maps, and the host routes the 运行态 panel and 设置 › AIHub
// read it through. This module only keeps the sessions going — it starts each project's session, starts it again after
// its runtime died, and opens the next generation from a handover. Pulling ready work and watching the runs is the
// session's own background script (workflows/_butler/watch.mjs), which wakes the session's model only when something
// needs judging; the daemon keeps no schedule of its own.
//
// Reach: every /api/butler route sits behind the host login, its writes also need the host page's Origin. A step agent
// holds no host login, so it reaches none of them.

import { readdirSync, rmSync, statSync, mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { aihubTooOld, claudeEfforts, minAihubVersion, piEfforts, releaseVersion } from '@polyforge/shared';
import type { Catalog, HarnessPicks } from '@polyforge/shared';
import { HttpError, json, readJson, record } from './http.ts';
import type { Data } from './http.ts';
import { isProfile, isProject } from './data-scope.ts';
import { readSmallFile, writeFileAtomic } from './state-file.ts';
import type { SessionHost } from './host.ts';
import type { ButlerSessionKey, Harness, Session } from './store.ts';
import type { Pair, RouteHandler } from './workspace-index.ts';
import { DefaultKey, loadWorkspaceYAML } from '@polyforge/pf-core/config';
import { EditableHostTrees, installedState, isFactorySource, restoreFactory } from '@polyforge/pf-core/workflow';
import { stationWorkflowsDir } from '@polyforge/pf-cli/verbs/file';
import { readMemory, recall, remember } from '@polyforge/pf-cli/verbs/queue';
import { jsonOf } from './station-pf.ts';
import type { Pf } from './station-pf.ts';

export type ButlerState = 'running' | 'starting' | 'restarting' | 'stopped' | 'no-model';
export type ButlerOption = { id: string; label: string; recommended?: boolean };
/** `answered`: the user's answer, held until the butler's running turn ends (a Claude session takes nothing mid-turn). */
export type ButlerPending = { id: string; at: string; title: string; body?: string; slug?: string; step?: string; options: ButlerOption[];
  answered?: { reply: string; at: string } };

/** The shipped files a butler runs from (its handbook and scripts), as this host keeps them. */
export type ButlerFiles = {
  /** The directory of handbook.md, watch.mjs and pending.mjs; undefined while the station cannot say. */
  dir(pair: Pair): Promise<string | undefined>;
  /** The general handbook's copy against the shipped one; both false where the host keeps no editable copy. */
  state(dir: string): { modified: boolean; factoryUpdated: boolean };
  /** Writes the editable copy of `name`; throws an HttpError where there is none. */
  write(dir: string, name: string, text: string): void;
  /** Puts `name` back to the shipped copy. */
  restore(dir: string, name: string): void;
};

/** The project's own part of the handbook, kept in AIHub. */
export type ProjectHandbook = {
  read(pair: Pair): Promise<{ text: string; updatedAt?: string } | undefined>;
  write(pair: Pair, text: string): Promise<void>;
};

export type ButlerSessions = {
  all(): Iterable<Session>;
  get(id: string): Session | undefined;
  create(harness: Harness, cwd: string, requested: HarnessPicks, key: ButlerSessionKey): Session;
  host(session: Session): SessionHost;
  /** Stops the session's runtime; the session and its history stay. */
  stop(id: string): void;
};

export type ButlerDeps = {
  state: string;
  pairs(): Promise<readonly Pair[] | undefined>;
  disabled(workspace: string): boolean;
  /** The project's model chain, `<harness>:<model>[:<effort>]` first to last; null when none is declared. */
  chain(pair: Pair): Promise<readonly string[] | null>;
  available(harness: Harness): Promise<boolean>;
  catalog(harness: Harness, cwd: string): Promise<Catalog | null>;
  files: ButlerFiles;
  handbook: ProjectHandbook;
  sessions: ButlerSessions;
  /** The version the pair's AIHub reports; null when it reports none. */
  hubVersion(pair: Pair): Promise<string | null>;
  /** The oldest AIHub release the butler works with; minAihubVersion unless a test names its own. */
  minHub?: string;
  now?: () => number;
  /** The watchdog's period; 0 runs none (tests call tick()). */
  tickMs?: number;
  log?: (line: string) => void;
};

const defaultThreshold = 600_000;
const minThreshold = 50_000;
const maxThreshold = 2_000_000;
const maxFailures = 5;
const firstBackoffMs = 5_000;
const maxBackoffMs = 5 * 60_000;
/** A handover the model has not written by then is composed by the host. */
const handoverWaitMs = 10 * 60_000;
const handoverOverrun = 1.15;
/** A model whose window is smaller than the threshold hands over before it compacts. */
const windowShare = 0.85;
const heartbeatStaleMs = 2 * 60_000;
const guardEveryMs = 10 * 60_000;
/** How often the AIHub's version is read again, so an upgraded AIHub lifts the gate without anyone restarting the butler. */
const hubEveryMs = 5 * 60_000;
/** Claude stops a background command after 30 minutes unless the call asks for more: the script ends before that. */
const claudeScriptMinutes = 25;
const maxPendingBytes = 256 * 1024;
const maxTextBytes = 256 * 1024;

/** The host's own reminder on the pending list (pending.mjs numbers its items q<N>). */
const hubItem = 'aihub-upgrade';
const unreported = '未报告';

/** `<state>/hub-gate.json`: while it is there the watcher neither pulls nor files; the triple names the reminder it raised. */
type HubGate = { waiting: true; cell: string; current: string; required: string; acknowledged?: true };

const notRunning = '这个项目的管家没有在运行。';
const noCopy = '主机还没有可改的通用手册副本。';

type Row = {
  pair: Pair;
  state: ButlerState;
  reason?: string;
  sessionId?: string;
  failures: number;
  timer?: ReturnType<typeof setTimeout>;
  unwatch?: () => void;
  /** When the host asked for a handover; the handover file is the generation's own. */
  handoverAskedAt?: number;
  handoverDue?: boolean;
  lastPromptAt?: number;
  lastGuardAt?: number;
  hubCheckedAt?: number;
  starting?: Promise<void>;
};

const keyOf = (cell: string, project: string) => `${cell}\0${project}`;
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const iso = (ms: number) => new Date(ms).toISOString();

function textOf(path: string, max = maxTextBytes): string | undefined {
  const file = readSmallFile(path, max);
  return file.kind === 'file' ? file.bytes.toString('utf8') : undefined;
}

function mtime(path: string): number | undefined {
  try { return statSync(path).mtimeMs; } catch { return; }
}

/** A `<harness>:<model>[:<effort>]` candidate as session picks, or undefined when it does not read. */
export function candidatePicks(candidate: string): { harness: Harness; requested: HarnessPicks; model: string } | undefined {
  const colon = candidate.indexOf(':');
  if (colon < 0) return;
  const harness = candidate.slice(0, colon).trim();
  if (harness !== 'pi' && harness !== 'claude') return;
  let model = candidate.slice(colon + 1).trim();
  let effort: string | undefined;
  const last = model.lastIndexOf(':');
  const efforts: readonly string[] = harness === 'pi' ? piEfforts : claudeEfforts;
  if (last >= 0 && efforts.includes(model.slice(last + 1).trim())) {
    effort = model.slice(last + 1).trim();
    model = model.slice(0, last).trim();
  }
  if (!model) return;
  const slash = harness === 'pi' ? model.indexOf('/') : -1;
  const ref = slash > 0 ? { provider: model.slice(0, slash), id: model.slice(slash + 1) } : { id: model };
  if (!ref.id) return;
  return { harness, model, requested: { model: ref, ...(effort ? { effort } : {}) } };
}

/** The pending list the session's pending.mjs keeps: the items that read, the others left out. */
export function readPending(path: string): ButlerPending[] {
  const text = textOf(path, maxPendingBytes);
  if (text === undefined) return [];
  let doc: Data | undefined;
  try { doc = record(JSON.parse(text)); } catch { return []; }
  const items = Array.isArray(doc?.items) ? doc.items : [];
  const words = (value: unknown, max: number) => typeof value === 'string' && value.trim() && value.length <= max ? value : undefined;
  return items.flatMap((value): ButlerPending[] => {
    const item = record(value);
    const id = words(item?.id, 32);
    const title = words(item?.title, 500);
    const at = words(item?.at, 40);
    if (!item || !id || !/^[A-Za-z0-9_-]+$/.test(id) || !title || !at || Number.isNaN(Date.parse(at))) return [];
    const options = (Array.isArray(item.options) ? item.options : []).flatMap(option => {
      const row = record(option);
      const key = words(row?.id, 32);
      const label = words(row?.label, 200);
      return key && label ? [{ id: key, label, ...(row?.recommended === true ? { recommended: true } : {}) }] : [];
    });
    const body = words(item.body, 8000);
    const slug = words(item.slug, 200);
    const step = words(item.step, 64);
    const held = record(item.answered);
    const reply = words(held?.reply, 9000);
    const answeredAt = words(held?.at, 40);
    const answered = reply && answeredAt && !Number.isNaN(Date.parse(answeredAt)) ? { reply, at: answeredAt } : undefined;
    return [{ id, at, title, options, ...(body ? { body } : {}), ...(slug ? { slug } : {}), ...(step ? { step } : {}), ...(answered ? { answered } : {}) }];
  });
}

/** Rewrites item `id` of the pending list file (`change` undefined drops it); answers the item, or undefined when it is not there. */
function editPending(path: string, id: string, change?: Data): ButlerPending | undefined {
  const text = textOf(path, maxPendingBytes);
  if (text === undefined) return;
  let doc: Data | undefined;
  try { doc = record(JSON.parse(text)); } catch { return; }
  if (!doc || !Array.isArray(doc.items)) return;
  const item = readPending(path).find(row => row.id === id);
  if (!item) return;
  const items = change ? doc.items.map(row => record(row)?.id === id ? { ...record(row), ...change } : row) : doc.items.filter(row => record(row)?.id !== id);
  writeFileAtomic(path, `${JSON.stringify({ ...doc, items }, null, 2)}\n`, { mode: 0o600 });
  return item;
}

/** Appends `item` to the pending list file, in the shape pending.mjs keeps. */
function addPending(path: string, item: Data): void {
  let doc: Data | undefined;
  try { doc = record(JSON.parse(textOf(path, maxPendingBytes) ?? 'null')); } catch { /* an unreadable list starts again */ }
  const items = Array.isArray(doc?.items) ? doc.items : [];
  writeFileAtomic(path, `${JSON.stringify({ version: 1, ...doc, items: [...items, item] }, null, 2)}\n`, { mode: 0o600 });
}

/** The prompt that hands the user's answer to the session. */
const answerText = (item: ButlerPending, reply: string) =>
  `（用户在运行态里答复）待你确认 ${item.id}「${item.title}」：${reply}。照答复执行，做完说一句做了什么；这一件主机已从清单划掉。`;

export function createButler(deps: ButlerDeps) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (line => process.stderr.write(`${line}\n`));
  const root = join(deps.state, 'butler');
  const rows = new Map<string, Row>();
  let closed = false;
  let reconciling: Promise<void> | undefined;
  let again = false;

  const dirOf = (pair: Pair) => join(root, pair.profile, pair.project);
  const handoverDir = (pair: Pair) => join(dirOf(pair), 'handover');
  const settingsFile = join(root, 'settings.json');
  const minHub = deps.minHub ?? minAihubVersion;
  const gateFile = (pair: Pair) => join(dirOf(pair), 'hub-gate.json');

  function gateOf(pair: Pair): HubGate | undefined {
    let doc: Data | undefined;
    try { doc = record(JSON.parse(textOf(gateFile(pair), 4096) ?? 'null')); } catch { return; }
    if (doc?.waiting !== true || typeof doc.cell !== 'string' || typeof doc.current !== 'string' || typeof doc.required !== 'string') return;
    return { waiting: true, cell: doc.cell, current: doc.current, required: doc.required, ...(doc.acknowledged === true ? { acknowledged: true } : {}) };
  }

  function writeGate(pair: Pair, gate: HubGate) {
    mkdirSync(dirOf(pair), { recursive: true, mode: 0o700 });
    writeFileAtomic(gateFile(pair), `${JSON.stringify(gate)}\n`, { mode: 0o600 });
  }

  /**
   * Sets the gate while the project's AIHub is older than the minimum and lifts it once it is not, with the one
   * reminder for the owner. An AIHub that cannot be read leaves the gate as it was: an outage is no upgrade.
   */
  async function checkHub(row: Row): Promise<void> {
    const { pair } = row;
    row.hubCheckedAt = now();
    let reported: string | null;
    try { reported = await deps.hubVersion(pair); }
    catch (error) { log(`butler ${pair.profile}/${pair.project}: could not read the AIHub's version: ${String(error)}`); return; }
    const pending = join(dirOf(pair), 'pending.json');
    if (!aihubTooOld(reported, minHub)) {
      if (reported !== null && !releaseVersion.test(reported.replace(/^v/, ''))) log(`butler ${pair.profile}/${pair.project}: AIHub reports ${reported || '(empty)'}, no release: not gated`);
      rmSync(gateFile(pair), { force: true });
      editPending(pending, hubItem);
      return;
    }
    const current = reported === null ? unreported : reported.replace(/^v/, '');
    // Built before the gate and list are read: a check running beside this one must not slip in between read and write.
    const reminder = await hubReminder(pair, current);
    const before = gateOf(pair);
    const same = before?.cell === pair.profile && before.current === current && before.required === minHub;
    const acknowledged = same && before?.acknowledged === true;
    writeGate(pair, { waiting: true, cell: pair.profile, current, required: minHub, ...(acknowledged ? { acknowledged: true } : {}) });
    if (acknowledged || (same && readPending(pending).some(item => item.id === hubItem))) return;
    editPending(pending, hubItem);
    addPending(pending, reminder);
  }

  /** checkHub whose failure to write is logged: the butler runs on without the gate it could not keep. */
  const keepHub = (row: Row) => checkHub(row).catch(error => log(`butler ${row.pair.profile}/${row.pair.project}: could not keep the AIHub gate: ${String(error)}`));

  async function hubReminder(pair: Pair, current: string): Promise<Data> {
    const dir = await deps.files.dir(pair);
    const behind = dir !== undefined && deps.files.state(dir).factoryUpdated;
    const shown = current === unreported ? `${unreported}（早于 ${minHub}）` : current;
    return {
      id: hubItem, at: iso(now()),
      title: `等待 AIHub 升级：AIHub ${pair.profile} 的版本 ${shown} 低于所需的 ${minHub}`,
      body: [
        `管家暂停拉票和按规则建票，照常看现状。请在 设置 › AIHub › 版本与升级 把 AIHub ${pair.profile} 升级到 ${minHub} 或更新；`,
        '升级后管家在 5 分钟内自行恢复，在运行态重启管家则立即重查。',
        // A copy edited before this release does not know the gate file; only the shipped one stops at it.
        ...behind ? ['本机的管家脚本副本改过，出厂版已更新：恢复出厂后闸门才生效。'] : [],
      ].join(''),
      options: [{ id: 'ok', label: '知道了' }],
    };
  }

  function threshold(): number {
    const doc = record((() => { try { return JSON.parse(textOf(settingsFile, 4096) ?? '{}'); } catch { return {}; } })());
    const value = doc?.handoverThreshold;
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= minThreshold && value <= maxThreshold ? value : defaultThreshold;
  }

  /** The project's butler sessions, newest generation first. */
  function sessionsOf(pair: Pair): Session[] {
    return [...deps.sessions.all()].filter(session => session.kind === 'butler' && session.butler?.cell === pair.profile &&
      session.butler.project === pair.project).sort((a, b) => b.butler!.generation - a.butler!.generation);
  }

  const generationOf = (row: Row) => (row.sessionId && deps.sessions.get(row.sessionId)?.butler?.generation) || sessionsOf(row.pair)[0]?.butler?.generation || 0;

  function lastHandover(pair: Pair): { n: number; path: string; at: number } | undefined {
    let names: string[] = [];
    try { names = readdirSync(handoverDir(pair)); } catch { return; }
    const n = Math.max(0, ...names.flatMap(name => /^([1-9][0-9]{0,8})\.md$/.exec(name)?.[1] ?? []).map(Number));
    if (!n) return;
    const path = join(handoverDir(pair), `${n}.md`);
    const at = mtime(path);
    return at === undefined ? undefined : { n, path, at };
  }

  /** The first candidate of the project's chain this host can run. */
  async function model(pair: Pair): Promise<{ harness: Harness; requested: HarnessPicks; model: string } | string> {
    let chain: readonly string[] | null;
    try { chain = await deps.chain(pair); }
    catch (error) { return `读不到项目的模型链：${error instanceof Error ? error.message : String(error)}`; }
    if (!chain?.length) return '项目没有配置模型链（steps.<项目>.default.models 或主机默认链）';
    for (const candidate of chain) {
      const picks = candidatePicks(candidate);
      if (!picks || !await deps.available(picks.harness).catch(() => false)) continue;
      if (picks.harness === 'pi') {
        const catalog = await deps.catalog('pi', pair.workspace).catch(() => null);
        const ref = picks.requested.model!;
        if (catalog && !catalog.models.some(item => item.id === ref.id && (ref.provider === undefined || item.provider === ref.provider))) continue;
      }
      return picks;
    }
    return '项目的模型链里没有本机可用的模型';
  }

  function scripts(dir: string, pair: Pair, harness: Harness) {
    const state = dirOf(pair);
    const limit = harness === 'claude' ? ` --max-minutes ${claudeScriptMinutes}` : '';
    const watch = `node ${quote(join(dir, 'watch.mjs'))} --dir ${quote(state)} --profile ${quote(pair.profile)} --project ${quote(pair.project)} --handbook ${quote(join(dir, 'handbook.md'))}${limit}`;
    const pending = `node ${quote(join(dir, 'pending.mjs'))}`;
    const how = harness === 'claude' ? '用 Bash 工具的 run_in_background 在后台运行（timeout 填 1800000）' : '用 bg_run 在后台运行';
    return { watch, pending, how, state };
  }

  /** The new generation's first prompt: where everything is, what the last one left, and the script to start. */
  async function opening(row: Row, harness: Harness, generation: number): Promise<string> {
    const { pair } = row;
    const dir = await deps.files.dir(pair);
    if (!dir) throw new Error('主机读不到管家的出厂文件目录');
    const general = textOf(join(dir, 'handbook.md')) ?? '（读不到通用手册）';
    const project = await deps.handbook.read(pair).catch(() => undefined);
    cacheProjectHandbook(pair, project?.text);
    const previous = lastHandover(pair);
    const handover = previous ? textOf(previous.path) : undefined;
    const pending = readPending(join(dirOf(pair), 'pending.json'));
    const { watch, pending: note, how, state } = scripts(dir, pair, harness);
    return [
      `你是项目 ${pair.project}（AIHub ${pair.profile}）的管家，这是第 ${generation} 代会话。下面依次是通用手册、项目手册、上一代的交接和待你确认清单。`,
      '',
      `- 本项目的状态目录：${state}`,
      `- 交接目录：${handoverDir(pair)}，这一代的交接写成 ${generation}.md`,
      `- 记一件「待你确认」：${note} add --dir ${quote(state)} --title '<要你定什么>' --body '<背景与建议>' --option '<编号>=<选项>' …（建议的那个选项在编号后加 *）`,
      `- 划掉一件：${note} done --dir ${quote(state)} <编号>；看清单：${note} list --dir ${quote(state)}`,
      `- 通用手册与内置脚本的副本：${dir}（可以改，下次唤醒生效；恢复出厂由用户在页面上做）`,
      '',
      '# 通用手册',
      '',
      general.trim(),
      '',
      '# 项目手册',
      '',
      project?.text.trim() || '无',
      '',
      `# 上一代的交接${previous ? `（${previous.n}.md）` : ''}`,
      '',
      handover?.trim() || '无',
      '',
      '# 待你确认清单',
      '',
      pending.length ? pending.map(item => `- ${item.id}：${item.title}${item.answered ? `（用户已答复：${item.answered.reply}，主机会在这一轮结束后转给你）` : ''}`).join('\n') : '无',
      '',
      `按手册起盯事件脚本：${how}：`,
      '',
      watch,
    ].join('\n');
  }

  /** The project handbook beside the script, which prints it at each wake (the session cannot read AIHub memory there). */
  function cacheProjectHandbook(pair: Pair, text: string | undefined) {
    try {
      mkdirSync(dirOf(pair), { recursive: true, mode: 0o700 });
      writeFileAtomic(join(dirOf(pair), 'project-handbook.md'), text?.trim() ? `${text.trim()}\n` : '', { mode: 0o600 });
    } catch { /* the wake then says 无 and points at the opening */ }
  }

  /** The handover the host writes when the model did not: the six sections from what the host itself knows. */
  function mechanicalHandover(row: Row, generation: number): void {
    const { pair } = row;
    const state = dirOf(pair);
    const pending = readPending(join(state, 'pending.json'));
    const beat = mtime(join(state, 'heartbeat.json'));
    const tail = (textOf(join(state, 'watch.log'), 2 * 1024 * 1024) ?? '').trimEnd().split('\n').slice(-20).join('\n');
    const text = [
      `# 交接 ${generation}`,
      '',
      '## 现状',
      `主机代写：第 ${generation} 代没有按时写交接（会话 ${row.sessionId ?? '无'}）。现状请醒来后用 pf 命令重新读。`,
      '',
      '## 做过的决定',
      '无（上一代未写交接；它的会话记录仍在）',
      '',
      '## 待你确认',
      pending.length ? pending.map(item => [`**待你确认 ${item.id}：${item.title}**`, ...item.body ? [item.body] : [],
        ...item.options.map(option => `  - ${option.id}：${option.label}${option.recommended ? '（建议）' : ''}`)].join('\n')).join('\n') : '无',
      '',
      '## 在跑与等待的票',
      '无（主机不知道；醒来后查看）',
      '',
      '## 脚本与环境',
      `盯事件脚本最近一次心跳：${beat ? iso(beat) : '无'}`,
      ...tail ? ['脚本日志末尾：', '```', tail, '```'] : [],
      '',
      '## 下一步',
      '1. 按手册起盯事件脚本。',
      '2. 读现状，逐件核对待你确认清单。',
      '',
    ].join('\n');
    mkdirSync(handoverDir(pair), { recursive: true, mode: 0o700 });
    writeFileAtomic(join(handoverDir(pair), `${generation}.md`), text, { mode: 0o600 });
  }

  function clearTimer(row: Row) {
    if (row.timer) clearTimeout(row.timer);
    row.timer = undefined;
  }

  function detach(row: Row) {
    row.unwatch?.();
    row.unwatch = undefined;
  }

  function prompt(row: Row, host: SessionHost, text: string) {
    host.prompt(text);
    row.lastPromptAt = now();
  }

  /** Follows the session's events: its context use, its turns' ends and its runtime's exits. */
  function attach(row: Row, session: Session) {
    detach(row);
    const host = deps.sessions.host(session);
    const unsubscribe = host.subscribe(event => {
      if (row.sessionId !== session.id) return;
      if (event.type === 'context_usage') {
        const used = typeof event.usedTokens === 'number' ? event.usedTokens : 0;
        if (row.handoverAskedAt === undefined && used >= limitOf(event.contextWindow)) row.handoverDue = true;
        if (row.handoverAskedAt !== undefined && used >= limitOf(event.contextWindow) * handoverOverrun) void handover(row, true);
      }
      // A turn's end: Claude's runtime reports agent_settled alone, Pi's also prompt_done; settle() takes either twice.
      if (event.type === 'prompt_done' || event.type === 'agent_settled') {
        if (event.aborted !== true) {
          row.failures = 0;
          if (row.state !== 'running') row.state = 'running';
          row.reason = undefined;
        }
        queueMicrotask(() => void settle(row));
      }
    }, false);
    const unexit = host.watchExit(() => { if (row.sessionId === session.id) failed(row, '会话进程退出了'); });
    row.unwatch = () => { unsubscribe(); unexit(); };
  }

  function limitOf(window: unknown): number {
    const value = threshold();
    return typeof window === 'number' && window > 0 ? Math.min(value, Math.floor(window * windowShare)) : value;
  }

  /** After a turn: a handover written moves to the next generation; one due is asked for. */
  async function settle(row: Row) {
    const session = row.sessionId ? deps.sessions.get(row.sessionId) : undefined;
    if (!session || closed || rows.get(keyOf(row.pair.profile, row.pair.project)) !== row) return;
    const host = deps.sessions.host(session);
    if (host.status().running) return;
    const generation = session.butler!.generation;
    if (row.handoverAskedAt !== undefined && lastHandover(row.pair)?.n === generation) return void handover(row, false);
    if (deliverHeld(row, host)) return;
    if (row.handoverDue && row.handoverAskedAt === undefined) {
      row.handoverDue = false;
      row.handoverAskedAt = now();
      try {
        prompt(row, host, `（主机）上下文已到交接阈值。请按手册写交接：写到 ${join(handoverDir(row.pair), `${generation}.md`)}，写完就结束这一轮，下一代会自动开始。`);
      } catch { /* the watchdog composes the handover when the wait runs out */ }
    }
  }

  /** Sends the first answer held for the turn's end as the session's next prompt and strikes it; false when none waits. */
  function deliverHeld(row: Row, host: SessionHost): boolean {
    const file = join(dirOf(row.pair), 'pending.json');
    const item = readPending(file).find(entry => entry.answered);
    if (!item?.answered) return false;
    try { prompt(row, host, answerText(item, item.answered.reply)); }
    catch { return false; }
    editPending(file, item.id);
    return true;
  }

  /** Opens the next generation from this one's handover, composing it first when `compose` (the model did not write it). */
  async function handover(row: Row, compose: boolean) {
    const session = row.sessionId ? deps.sessions.get(row.sessionId) : undefined;
    if (!session || row.starting) return;
    const generation = session.butler!.generation;
    if (lastHandover(row.pair)?.n !== generation) {
      if (!compose) return;
      try { mechanicalHandover(row, generation); }
      catch (error) { log(`butler ${row.pair.profile}/${row.pair.project}: could not write the handover: ${String(error)}`); return; }
    }
    detach(row);
    deps.sessions.stop(session.id);
    row.handoverAskedAt = undefined;
    row.handoverDue = false;
    row.sessionId = undefined;
    await start(row, { next: true });
  }

  function failed(row: Row, reason: string) {
    if (closed || row.state === 'stopped' || row.timer) return;
    row.failures++;
    if (row.failures >= maxFailures) {
      row.state = 'stopped';
      row.reason = `连续 ${row.failures} 次没能拉起：${reason}`;
      if (row.sessionId) deps.sessions.stop(row.sessionId);
      return;
    }
    row.state = 'restarting';
    row.reason = reason;
    const delay = Math.min(firstBackoffMs * 2 ** (row.failures - 1), maxBackoffMs);
    row.timer = setTimeout(() => { row.timer = undefined; void start(row, {}); }, delay);
    row.timer.unref?.();
  }

  /**
   * Starts the project's session: the newest generation again (its runtime resumes the native conversation), or a new
   * generation when there is none, the handover asks for one (`next`) or the chain now runs on another Harness.
   */
  function start(row: Row, { next = false }: { next?: boolean }): Promise<void> {
    if (row.starting) return row.starting;
    row.starting = (async () => {
      if (closed) return;
      // The Cell beside the script: a generation opened before the command carried --profile restarts it without one.
      mkdirSync(dirOf(row.pair), { recursive: true, mode: 0o700 });
      writeFileAtomic(join(dirOf(row.pair), 'butler.json'), `${JSON.stringify({ cell: row.pair.profile, project: row.pair.project })}\n`, { mode: 0o600 });
      await keepHub(row);
      const picked = await model(row.pair);
      if (typeof picked === 'string') {
        row.state = 'no-model';
        row.reason = picked;
        return;
      }
      if (row.state !== 'restarting') row.state = 'starting';
      const latest = sessionsOf(row.pair)[0];
      let session = !next && latest?.harness === picked.harness ? latest : undefined;
      let text: string;
      if (session) {
        text = '（主机）会话重新拉起了（进程退出或主机重启）。按手册确认盯事件脚本在跑，没在跑就按开场输入里的命令重起；不用回复。';
      } else {
        const generation = (latest?.butler?.generation ?? 0) + 1;
        if (latest && lastHandover(row.pair)?.n !== latest.butler!.generation) {
          try { mechanicalHandover({ ...row, sessionId: latest.id }, latest.butler!.generation); } catch { /* the opening says 无 */ }
        }
        if (latest) deps.sessions.stop(latest.id);
        text = await opening(row, picked.harness, generation);
        session = deps.sessions.create(picked.harness, row.pair.workspace, picked.requested,
          { cell: row.pair.profile, project: row.pair.project, generation });
      }
      row.sessionId = session.id;
      attach(row, session);
      const host = deps.sessions.host(session);
      if (host.status().running) return;
      prompt(row, host, text);
    })().catch(error => {
      row.starting = undefined;
      failed(row, error instanceof Error ? error.message : String(error));
    }).finally(() => { row.starting = undefined; });
    return row.starting;
  }

  /** Brings the rows in line with the projects this host maps: one butler each, none for a project no longer mapped. */
  async function reconcile(): Promise<void> {
    if (reconciling) { again = true; return reconciling; }
    reconciling = (async () => {
      do {
        again = false;
        const pairs = await deps.pairs().catch(() => undefined);
        if (!pairs || closed) return;
        const wanted = new Map(pairs.filter(pair => isProfile(pair.profile) && isProject(pair.project))
          .map(pair => [keyOf(pair.profile, pair.project), pair]));
        for (const [key, row] of rows) {
          const pair = wanted.get(key);
          if (pair && pair.workspace === row.pair.workspace && !deps.disabled(pair.workspace)) continue;
          stopRow(row);
          rows.delete(key);
        }
        for (const [key, pair] of wanted) {
          if (deps.disabled(pair.workspace)) continue;
          let row = rows.get(key);
          if (!row) {
            row = { pair, state: 'starting', failures: 0 };
            rows.set(key, row);
            void start(row, {});
          } else if (row.state === 'no-model') void start(row, {});
        }
      } while (again && !closed);
    })().finally(() => { reconciling = undefined; });
    return reconciling;
  }

  function stopRow(row: Row) {
    clearTimer(row);
    detach(row);
    if (row.sessionId) deps.sessions.stop(row.sessionId);
  }

  /** The watchdog: a runtime gone while idle, a handover overdue, a script whose heartbeat stopped. */
  function tick(): void {
    if (closed) return;
    const at = now();
    for (const row of rows.values()) {
      if (!row.starting && at - (row.hubCheckedAt ?? -Infinity) >= hubEveryMs) {
        void keepHub(row);
      }
      if (row.starting || row.timer || row.state === 'stopped' || row.state === 'no-model') continue;
      const session = row.sessionId ? deps.sessions.get(row.sessionId) : undefined;
      if (!session) { void start(row, {}); continue; }
      const host = deps.sessions.host(session);
      const status = host.status();
      if (row.handoverAskedAt !== undefined && (lastHandover(row.pair)?.n === session.butler!.generation ? !status.running : at - row.handoverAskedAt >= handoverWaitMs)) {
        void handover(row, true);
        continue;
      }
      if (status.running || host.held) continue;
      if (host.debug().runtime === 'none' && row.state === 'running') { failed(row, '会话进程不在了'); continue; }
      if (deliverHeld(row, host)) continue;
      const beat = mtime(join(dirOf(row.pair), 'heartbeat.json'));
      const quiet = (since: number | undefined) => since === undefined || at - since >= heartbeatStaleMs;
      if (row.state === 'running' && quiet(beat) && quiet(row.lastPromptAt) && (row.lastGuardAt === undefined || at - row.lastGuardAt >= guardEveryMs)) {
        row.lastGuardAt = at;
        try { prompt(row, host, '（主机）盯事件脚本没在跑（心跳停了两分钟以上）：按手册和开场输入里的命令在后台重起它，确认在跑后结束这一轮。'); }
        catch { /* busy: the next tick tries again */ }
      }
    }
  }

  function view(row: Row): Data {
    const session = row.sessionId ? deps.sessions.get(row.sessionId) : undefined;
    const used = session?.contextUsage?.usedTokens;
    const last = lastHandover(row.pair);
    const model = session?.requested?.model;
    const gate = gateOf(row.pair);
    return {
      cell: row.pair.profile, project: row.pair.project, state: row.state, ...(row.reason ? { reason: row.reason } : {}),
      ...(session ? { sessionId: session.id, cwd: session.cwd, harness: session.harness } : {}),
      ...(model ? { model: model.provider ? `${model.provider}/${model.id}` : model.id } : {}),
      generation: session?.butler?.generation ?? generationOf(row),
      ...(typeof used === 'number' ? { context: { used, threshold: limitOf(session?.contextUsage?.contextWindow) } } : {}),
      ...(last ? { lastHandoverAt: iso(last.at) } : {}),
      pending: readPending(join(dirOf(row.pair), 'pending.json')),
      ...(gate ? { hub: { waiting: true, current: gate.current, required: gate.required } } : {}),
    };
  }

  function rowOf(cell: string, project: string): Row {
    const row = rows.get(keyOf(cell, project));
    if (!row) throw new HttpError(404, '这个项目在本机没有管家。', { ok: false, outcome: 'refused' });
    return row;
  }

  async function restart(row: Row): Promise<void> {
    clearTimer(row);
    row.failures = 0;
    row.reason = undefined;
    row.handoverAskedAt = undefined;
    row.handoverDue = false;
    if (row.sessionId) deps.sessions.stop(row.sessionId);
    row.state = 'starting';
    await start(row, {});
  }

  async function answer(row: Row, input: Data): Promise<void> {
    const id = input.id;
    const option = input.option;
    const text = input.text;
    const keys = Object.keys(input).sort().join(',');
    if (typeof id !== 'string' || !(keys === 'id,option' ? typeof option === 'string' : keys === 'id,text' && typeof text === 'string' && text.trim() && text.length <= 8000)) {
      throw new HttpError(400, '请给出要回答的那一件和选项或答复。', { ok: false, outcome: 'refused' });
    }
    if (id === hubItem) {
      // The host's own reminder: the answer only strikes it, and the gate keeps that it was seen; the model is not woken.
      if (!editPending(join(dirOf(row.pair), 'pending.json'), id)) throw new HttpError(404, '清单里没有这一件（也许已经答复过）。', { ok: false, outcome: 'refused' });
      const gate = gateOf(row.pair);
      if (gate) writeGate(row.pair, { ...gate, acknowledged: true });
      return;
    }
    const session = row.sessionId ? deps.sessions.get(row.sessionId) : undefined;
    if (!session || row.state === 'stopped' || row.state === 'no-model') throw new HttpError(409, notRunning, { ok: false, outcome: 'refused' });
    const file = join(dirOf(row.pair), 'pending.json');
    const item = readPending(file).find(row => row.id === id);
    if (!item) throw new HttpError(404, '清单里没有这一件（也许已经答复过）。', { ok: false, outcome: 'refused' });
    const chosen = typeof option === 'string' ? item.options.find(row => row.id === option) : undefined;
    if (typeof option === 'string' && !chosen) throw new HttpError(400, '没有这个选项。', { ok: false, outcome: 'refused' });
    if (item.answered) throw new HttpError(409, '这一件已经答复过，等管家这一轮结束后送达。', { ok: false, outcome: 'refused' });
    const reply = chosen ? `选项 ${chosen.id}「${chosen.label}」` : `「${(text as string).trim()}」`;
    const host = deps.sessions.host(session);
    // Pi queues a follow-up into the running turn; any other runtime takes nothing until it ends, so the answer waits
    // on the item (it outlives a host restart and a handover) and settle() or the watchdog sends it then.
    if (host.status().running && session.harness !== 'pi') {
      editPending(file, item.id, { answered: { reply, at: iso(now()) } });
      return;
    }
    if (host.status().running) await host.deliver(answerText(item, reply), 'followUp', []);
    else prompt(row, host, answerText(item, reply));
    editPending(file, item.id);
  }

  async function handbookOf(cell: string, project: string): Promise<Data> {
    const row = rowOf(cell, project);
    const dir = await deps.files.dir(row.pair);
    const general = dir ? textOf(join(dir, 'handbook.md')) : undefined;
    const projectPart = await deps.handbook.read(row.pair).catch(() => undefined);
    return {
      project: { text: projectPart?.text ?? '', ...(projectPart?.updatedAt ? { updatedAt: projectPart.updatedAt } : {}) },
      general: { text: general ?? '', ...(dir ? deps.files.state(dir) : { modified: false, factoryUpdated: false }) },
    };
  }

  const segment = (value: string) => { try { return decodeURIComponent(value); } catch { return ''; } };

  const handle: RouteHandler = async (req, res, url, { verify, origin }) => {
    const path = url.pathname;
    if (path !== '/api/butler' && !path.startsWith('/api/butler/')) return false;
    const method = req.method ?? 'GET';
    const write = method !== 'GET' && method !== 'HEAD';
    if (write && req.headers.origin !== origin.origin) throw new HttpError(403, '需要主机页面发起的请求（Origin）。', { ok: false, outcome: 'refused' });
    const reply = (body: Data) => { verify(); json(res, 200, body); return true; };
    if (path === '/api/butler' && method === 'GET') {
      verify();
      return reply({ handoverThreshold: threshold(), rows: [...rows.values()].map(view) });
    }
    if (path === '/api/butler/settings' && method === 'PUT') {
      const input = await readJson(req, 1024);
      verify();
      const value = input.handoverThreshold;
      if (Object.keys(input).length !== 1 || typeof value !== 'number' || !Number.isSafeInteger(value) || value < minThreshold || value > maxThreshold) {
        throw new HttpError(400, `交接阈值须是 ${minThreshold} 到 ${maxThreshold} 之间的整数。`, { ok: false, outcome: 'refused' });
      }
      mkdirSync(root, { recursive: true, mode: 0o700 });
      writeFileAtomic(settingsFile, `${JSON.stringify({ handoverThreshold: value })}\n`, { mode: 0o600 });
      return reply({ handoverThreshold: threshold() });
    }
    if (path === '/api/butler/handbook' && method === 'GET') {
      const cell = url.searchParams.get('cell') ?? '';
      const project = url.searchParams.get('project') ?? '';
      verify();
      return reply(await handbookOf(cell, project));
    }
    if ((path === '/api/butler/handbook' && method === 'PUT') || (path === '/api/butler/handbook/restore' && method === 'POST')) {
      const input = await readJson(req, maxTextBytes + 1024);
      verify();
      const { cell, project, part, text } = input;
      if (typeof cell !== 'string' || typeof project !== 'string') throw new HttpError(400, '请指定 AIHub 和项目。', { ok: false, outcome: 'refused' });
      const row = rowOf(cell, project);
      if (path.endsWith('/restore')) {
        const dir = await deps.files.dir(row.pair);
        if (!dir) throw new HttpError(409, noCopy, { ok: false, outcome: 'refused' });
        deps.files.restore(dir, 'handbook.md');
      } else if (typeof text !== 'string' || Buffer.byteLength(text) > maxTextBytes || (part !== 'project' && part !== 'general')) {
        throw new HttpError(400, '手册内容无效。', { ok: false, outcome: 'refused' });
      } else if (part === 'general') {
        const dir = await deps.files.dir(row.pair);
        if (!dir) throw new HttpError(409, noCopy, { ok: false, outcome: 'refused' });
        deps.files.write(dir, 'handbook.md', text);
      } else {
        try { await deps.handbook.write(row.pair, text); cacheProjectHandbook(row.pair, text); }
        catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(502, `没能写入项目手册：${error instanceof Error ? error.message : String(error)}`, { ok: false, outcome: 'unknown' });
        }
      }
      return reply(await handbookOf(cell, project));
    }
    const action = /^\/api\/butler\/([^/]+)\/([^/]+)\/(restart|answer)$/.exec(path);
    if (action && method === 'POST') {
      const input = await readJson(req, 16 * 1024);
      verify();
      const row = rowOf(segment(action[1]), segment(action[2]));
      if (action[3] === 'restart') await restart(row);
      else await answer(row, input);
      return reply({ row: view(row) });
    }
    throw new HttpError(405, 'Method not allowed.');
  };

  const timer = deps.tickMs === 0 ? undefined : setInterval(tick, deps.tickMs ?? 30_000);
  timer?.unref?.();

  return {
    handle,
    reconcile,
    tick,
    /** The rows as GET /api/butler answers them. */
    view: () => [...rows.values()].map(view),
    close(): void {
      closed = true;
      if (timer) clearInterval(timer);
      for (const row of rows.values()) { clearTimer(row); detach(row); }
    },
  };
}

/** The memory type of a project's handbook part; its newest memory is the one in force. */
export const projectHandbookType = 'rule.butler';
const pfTimeoutMs = 20_000;

/**
 * What the butler reads through the station's pf: the project's model chain (`steps.<project>.default.models`, else the
 * host default chain), the project handbook in AIHub, and the directory its shipped files are in (`_butler` beside the
 * lanes the station runs).
 */
export function butlerPf(pf: Pf) {
  const at = (pair: Pair) => ({ profile: pair.profile, cwd: pair.workspace });
  return {
    chain: (pair: Pair) => pf.cell('butler models', at(pair), async (_ctx, cli) => {
      const own = loadWorkspaceYAML(pair.workspace)?.models?.get(pair.project)?.get(DefaultKey);
      return own ?? cli.cfg.stepTiers?.get('default') ?? null;
    }, { timeoutMs: pfTimeoutMs }),
    hubVersion: (pair: Pair) => pf.cell('butler hub version', at(pair), ctx => ctx.hub.version(), { timeoutMs: pfTimeoutMs }),
    dir: (pair: Pair) => pf.cell('butler files', at(pair), async (_ctx, cli) => {
      const root = await stationWorkflowsDir(cli);
      return root ? join(root, '_butler') : undefined;
    }, { timeoutMs: pfTimeoutMs }).catch(() => undefined),
    handbook: {
      read: (pair: Pair) => pf.cell('butler handbook', at(pair), async ctx => {
        const page = record(jsonOf(await recall(ctx, { project: pair.project, type: projectHandbookType, limit: 1, sort: 'updated' })));
        const first = record(Array.isArray(page?.items) ? page.items[0] : undefined);
        if (typeof first?.id !== 'string') return undefined;
        const shown = await readMemory(ctx, first.id);
        return { text: shown.body.toString('utf8'), ...(typeof first.updated_at === 'string' ? { updatedAt: first.updated_at } : {}) };
      }, { timeoutMs: pfTimeoutMs }),
      write: async (pair: Pair, text: string) => {
        if (!text.trim()) throw new HttpError(400, '项目手册不能为空。', { ok: false, outcome: 'refused' });
        await pf.cell('butler handbook write', at(pair), ctx => remember(ctx, { project: pair.project, type: projectHandbookType,
          title: `${pair.project} 管家项目手册`, content: text }), { timeoutMs: pfTimeoutMs });
      },
    },
  };
}

/** The butler's tree among the lanes: the one host tree an owner may edit (installed.ts EditableHostTrees). */
export const butlerTree = '_butler';
const editableFiles = new Set(['handbook.md', 'watch.mjs', 'pending.mjs']);

/**
 * The butler's files as the host keeps them: the installed copy beside the installed lanes (the lanes directory the
 * station runs, found by `dir`), which a sync never overwrites once edited, against the factory copy in the
 * Bundle's lanes (`factory`, the engine's --workflows-dir). A station that runs a development checkout has no
 * installed copy: it reports nothing edited and refuses edits and restores, so the page never writes the checkout.
 */
export function installedButlerFiles(factory: string | undefined, dir: ButlerFiles['dir']): ButlerFiles {
  if (!EditableHostTrees.includes(butlerTree)) throw new Error(`${butlerTree} is no editable host tree`);
  const installed = (dir: string) => factory !== undefined && isFactorySource(factory) && basename(dir) === butlerTree &&
    dirname(dir) !== factory ? dirname(dir) : undefined;
  const refuse = () => new HttpError(409, noCopy, { ok: false, outcome: 'refused' });
  return {
    dir,
    state(dir) {
      const local = installed(dir);
      const row = local ? installedState(local).find(item => item.name === butlerTree) : undefined;
      return { modified: row?.state === 'modified' || row?.state === 'update', factoryUpdated: row?.state === 'update' };
    },
    write(dir, name, text) {
      if (!installed(dir) || !editableFiles.has(name)) throw refuse();
      writeFileAtomic(join(dir, name), text, { mode: 0o644 });
    },
    restore(dir) {
      const local = installed(dir);
      if (!local || factory === undefined) throw refuse();
      restoreFactory(factory, local, butlerTree);
    },
  };
}
