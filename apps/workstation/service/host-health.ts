import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { savedRegistry } from './harnesses.ts';
import { readMirrorChoice } from './host-env.ts';
import { HttpError, record } from './http.ts';
import type { Data } from './http.ts';
import { readImageChannel, hostRoute } from './supervisor.ts';
import { ubuntuArchive } from './system-packages.ts';
import { messageOf, networkReason, reapRecorded, redactedTail, runLong, seconds, urlCredentials } from './tool-install.ts';

// 设置 → 主机 → 健康检查 (polyforge#286 dev.31 HEALTH, owner 12-05): one click checks the host. The check is the Bundle's
// own `pf --json doctor` — the one judgement, the same command a terminal runs — in a child process (its walks are
// synchronous: in this process they would hold every page), with the environment the station's pf gets (station-pf.ts
// pfEnv: PATH, HOME, its config, data dir and daemon socket). Beside it the download origins the host's installs use
// (Ubuntu's archive or USTC's mirror per 下载源, the chosen npm registry, GitHub, the Bundle channel) are asked once,
// a HEAD each: any HTTP answer counts as reachable. The page adds the other settings pages' own states from their own
// routes (settings/SettingsHealth.tsx); nothing here judges again what doctor or those routes judge.
// The last check stays in memory until the next one (a new station has none). One check at a time.
// GET/POST /api/host/health ({action: run|cancel}): a host login cookie (a step agent never holds one, so it cannot
// reach this route), an explicit Origin for the POST, admitted as a write.

export const hostHealthRoute = '/api/host/health';
const pidFileName = 'host-health.pid';
const statuses = new Set(['pass', 'fail', 'warn', 'skip']);
const maxChecks = 500;
const maxDetail = 20_000;

export type HealthTimeouts = { doctorMs: number; originMs: number };
const defaultTimeouts: HealthTimeouts = { doctorMs: 3 * 60_000, originMs: 5_000 };

export type DoctorRow = { name: string; status: 'pass' | 'fail' | 'warn' | 'skip'; detail: string; cell?: string };
export type DoctorHarness = { found: boolean; version?: string; min_version?: string; version_error?: string };
export type HealthReport = { ok: boolean; checks: DoctorRow[]; harnesses?: Record<string, DoctorHarness> };
export type OriginId = 'ubuntu' | 'npm' | 'github' | 'channel';
export type HealthOrigin = { id: OriginId; host: string; ok: boolean; message?: string };
export type HealthRunView = {
  id: string; state: 'running' | 'done' | 'failed' | 'cancelled'; startedAt: string; elapsedMs: number;
  doctor?: HealthReport; origins?: HealthOrigin[]; error?: string; detail?: string;
};

type Run = Omit<HealthRunView, 'elapsedMs'> & { started: number; ended?: number; abort: AbortController; done: Promise<void> };

const text = (value: unknown, max = maxDetail) => typeof value === 'string' ? value.slice(0, max) : undefined;

/** One harness of doctor's `cells.<cell>.harnesses`, the fields the page reads. */
function harnessOf(value: unknown): DoctorHarness | undefined {
  const doc = record(value);
  if (!doc || typeof doc.found !== 'boolean') return;
  const optional = (key: string) => typeof doc[key] === 'string' && doc[key] ? { [key]: text(doc[key], 200) } : {};
  return { found: doc.found, ...optional('version'), ...optional('min_version'), ...optional('version_error') };
}

/** doctor's --json document (report.ts DoctorReport), field by field; undefined when it is not one. */
export function healthReportOf(value: unknown): HealthReport | undefined {
  const doc = record(value);
  if (!doc || typeof doc.ok !== 'boolean' || !Array.isArray(doc.checks)) return;
  const checks: DoctorRow[] = [];
  for (const item of doc.checks.slice(0, maxChecks)) {
    const row = record(item);
    if (!row || typeof row.name !== 'string' || !row.name || typeof row.status !== 'string' || !statuses.has(row.status) ||
        typeof row.detail !== 'string') return;
    checks.push({ name: row.name.slice(0, 200), status: row.status as DoctorRow['status'], detail: row.detail.slice(0, maxDetail),
      ...(typeof row.cell === 'string' && row.cell ? { cell: row.cell.slice(0, 200) } : {}) });
  }
  // The harnesses are the host's: the default Cell's facts, else the first Cell's that has them.
  const cells = record(doc.cells);
  const facts = cells && (record(record(cells.default)?.harnesses) ??
    Object.values(cells).map(cell => record(record(cell)?.harnesses)).find(Boolean));
  const harnesses = facts ? Object.fromEntries(Object.entries(facts).flatMap(([name, value]) => {
    const harness = harnessOf(value);
    return harness && /^[a-z][a-z0-9-]{0,31}$/.test(name) ? [[name, harness]] : [];
  })) : undefined;
  return { ok: doc.ok, checks, ...(harnesses && Object.keys(harnesses).length ? { harnesses } : {}) };
}

/** The origins this host downloads from: Ubuntu (per 下载源 and the architecture), npm (Harness), GitHub, the channel. */
export function hostOrigins(state: string, arch = process.arch, platform = process.platform): { id: OriginId; url: string }[] {
  const out: { id: OriginId; url: string }[] = [];
  const deb = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : undefined;
  if (platform === 'linux' && deb) out.push({ id: 'ubuntu', url: `${ubuntuArchive(deb, readMirrorChoice(state))}/` });
  out.push({ id: 'npm', url: savedRegistry(state) }, { id: 'github', url: 'https://github.com/' });
  const channel = readImageChannel();
  const origin = channel?.format === 'current' ? channel.origins[0] : channel?.origin;
  if (origin) out.push({ id: 'channel', url: `${origin}/` });
  return out;
}

export type HostHealthOptions = {
  /** The station's state directory: the running doctor's pid file, 下载源 and the npm registry. */
  state: string;
  /** The Bundle's pf (config.pf). */
  pf: string;
  /** The station pf's environment (station-pf.ts pfEnv). */
  env: NodeJS.ProcessEnv;
  request?: typeof fetch;
  origins?: () => { id: OriginId; url: string }[];
  timeouts?: Partial<HealthTimeouts>;
};

export function createHostHealth({ state, pf, env, request = fetch, origins = () => hostOrigins(state),
  timeouts: overrides = {} }: HostHealthOptions) {
  const timeouts = { ...defaultTimeouts, ...overrides };
  const pidFile = join(state, pidFileName);
  const closing = new AbortController();
  let run: Run | undefined;
  const now = () => performance.now();

  const reaped = reapRecorded(pidFile);
  if (reaped) console.warn(`[health] 已结束上一个主机进程留下的 pf doctor（pid ${reaped}）。`);

  function runView(current: Run): HealthRunView {
    return { id: current.id, state: current.state, startedAt: current.startedAt,
      elapsedMs: Math.round((current.ended ?? now()) - current.started),
      ...(current.doctor ? { doctor: current.doctor } : {}), ...(current.origins ? { origins: current.origins } : {}),
      ...(current.error ? { error: current.error } : {}), ...(current.detail ? { detail: current.detail } : {}) };
  }

  const view = (): { run?: HealthRunView } => run ? { run: runView(run) } : {};

  async function probe({ id, url }: { id: OriginId; url: string }, signal: AbortSignal): Promise<HealthOrigin> {
    const host = new URL(url).host;
    try {
      const response = await request(url, { method: 'HEAD', redirect: 'manual',
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeouts.originMs)]) });
      await response.body?.cancel();
      return { id, host, ok: true };
    } catch (error) {
      signal.throwIfAborted();
      return { id, host, ok: false, message: networkReason(`连接 ${host} `, error, timeouts.originMs, host) };
    }
  }

  async function doctor(current: Run, signal: AbortSignal): Promise<void> {
    const ended = await runLong(pf, ['--json', 'doctor'], { env, signal, timeoutMs: timeouts.doctorMs, maxOutput: 16 * 1024 * 1024,
      pidFile, pidFileError: '[health] 无法记录 pf doctor 的进程', onOutput: () => {} });
    signal.throwIfAborted();
    const detail = () => [`命令：pf --json doctor`, `退出码：${ended.code ?? '无'}${ended.signal ? `（信号 ${ended.signal}）` : ''}` +
      `${ended.error ? `；${ended.error}` : ''}`, '--- 输出末尾 ---', redactedTail(ended.output, [urlCredentials])].join('\n');
    const fail = (error: string) => Object.assign(new Error(error), { detail: detail() });
    if (ended.timedOut) throw fail(`检查超过 ${seconds(timeouts.doctorMs)}没有完成，已中止。`);
    if (ended.code !== 0 && ended.code !== 1) throw fail(`检查没能完成：pf doctor ${ended.code === null ? '没有正常退出' : `退出码 ${ended.code}`}。`);
    let parsed: unknown;
    try { parsed = JSON.parse(ended.stdout); } catch { parsed = undefined; }
    const report = healthReportOf(parsed);
    if (!report) throw fail('检查没能完成：pf doctor 没有给出可读的报告。');
    current.doctor = report;
  }

  function launch(): Run {
    const current: Run = { id: randomUUID(), state: 'running', startedAt: new Date().toISOString(), started: now(),
      abort: new AbortController(), done: Promise.resolve() };
    run = current;
    const signal = AbortSignal.any([current.abort.signal, closing.signal]);
    const probes = (async () => {
      let list: { id: OriginId; url: string }[] = [];
      try { list = origins(); } catch (error) { console.warn(`[health] 读不到下载源：${messageOf(error)}`); }
      current.origins = await Promise.all(list.map(item => probe(item, signal)));
    })();
    // Both end before the check does: a doctor that fails still leaves the origins' answers.
    current.done = Promise.allSettled([doctor(current, signal), probes]).then(([checked, probed]) => {
      if (signal.aborted) {
        current.state = 'cancelled';
        return;
      }
      const failure = checked.status === 'rejected' ? checked.reason : probed.status === 'rejected' ? probed.reason : undefined;
      if (failure === undefined) {
        current.state = 'done';
        return;
      }
      current.state = 'failed';
      current.error = failure instanceof Error ? failure.message : messageOf(failure);
      const detail = (failure as { detail?: string }).detail;
      if (detail) current.detail = detail;
    }).finally(() => { current.ended = now(); });
    return current;
  }

  async function act(input: Data, verify: () => void): Promise<{ run?: HealthRunView }> {
    const { action } = input;
    if ((action !== 'run' && action !== 'cancel') || Object.keys(input).length !== 1) throw new HttpError(400, 'Expected action run or cancel.');
    if (closing.signal.aborted) throw new HttpError(503, '主机正在关闭，请稍后再试。');
    verify();
    if (action === 'run') {
      if (run?.state !== 'running') launch();
      return view();
    }
    if (run?.state !== 'running') throw new HttpError(409, '没有进行中的检查。', { code: 'no-run' });
    run.abort.abort();
    await run.done;
    return view();
  }

  /** GET and POST `{action}` of /api/host/health. POST is a write (station.ts admits it). */
  const handle = hostRoute(hostHealthRoute, 'health check route', 256, { get: () => view(), async post(input, verify) {
    verify();
    return [200, await act(input, verify)];
  } });

  async function close(): Promise<void> {
    closing.abort();
    run?.abort.abort();
    await run?.done;
  }

  /**
   * 重建环境 (env-rebuild.ts): starts a check — or joins the one running — and answers it once it has ended, the same run
   * the page shows.
   */
  async function checked(): Promise<HealthRunView> {
    if (closing.signal.aborted) throw new HttpError(503, '主机正在关闭，请稍后再试。');
    const current = run?.state === 'running' ? run : launch();
    await current.done;
    return runView(current);
  }

  return { handle, view: async () => view(), act, checked, close, get busy() { return run?.state === 'running'; } };
}
