// carries: apps/client/src/renderer/settings/health-rows.ts, apps/client/src/renderer/settings/health-client.ts
// 健康检查's rows from doctor's report and the other pages' states: a Chinese title, a group, one sentence and the action
// a row offers; the order (需要处理, 提醒, 正常, 未检查); the readers of the two routes; no banned word anywhere.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { healthRunOf, systemPackagesOf } from '../src/renderer/settings/health-client.ts';
import { doctorTable, healthRows, healthCounts } from '../src/renderer/settings/health-rows.ts';
import type { HealthRow } from '../src/renderer/settings/health-rows.ts';

const banned = ['工作站', '客户端', '宿主机', 'Cell'];
const doctor = {
  ok: false,
  checks: [
    { name: 'config', status: 'pass', detail: 'loaded from /x/cli.toml', cell: 'default' },
    { name: 'pf build', status: 'pass', detail: '0.3.0-dev.31' },
    { name: 'host prerequisites', status: 'fail', detail: 'unmet: gcc', cell: 'default' },
    { name: 'git identity', status: 'warn', detail: 'no user.name' },
    { name: 'workspace scratch', status: 'warn', detail: '2 stale batches' },
    { name: 'server reach', status: 'fail', detail: 'dial tcp: refused', cell: 'team' },
    { name: 'workspace mapping', status: 'warn', detail: 'unbound: the Cell team maps no workspace', cell: 'team' },
    { name: 'aihub projects', status: 'skip', detail: 'not run: aihub unreachable', cell: 'team' },
    { name: 'a future row', status: 'pass', detail: 'fine' },
  ],
  harnesses: { pi: { found: true, version: '0.70.0' }, claude: { found: false } },
} as const;
const packages = { support: 'ok', auto: true, mirror: 'china', packages: [{ name: 'build-essential', installed: false }, { name: 'jq', installed: true, version: '1.7' }],
  missing: ['build-essential'] } as const;

const byId = (rows: HealthRow[], id: string) => rows.find(row => row.id === id);

test('doctor rows: a title and group of their own, the default connection unnamed, a named one shown by its name, details without the banned word', () => {
  const rows = healthRows({ doctor: structuredClone(doctor) as never, connections: new Map([['team', '团队 AIHub']]) });
  const build = byId(rows, 'doctor:pf build:')!;
  assert.deepEqual([build.title, build.group, build.status, build.summary], ['Polyforge 版本', 'host', 'pass', '0.3.0-dev.31']);
  const prerequisites = byId(rows, 'doctor:host prerequisites:default')!;
  assert.deepEqual([prerequisites.title, prerequisites.status, prerequisites.connection], ['项目要求的主机工具', 'fail', undefined]);
  assert.equal(prerequisites.detail, 'unmet: gcc');
  const reach = byId(rows, 'doctor:server reach:team')!;
  assert.deepEqual([reach.title, reach.group, reach.connection, reach.action], ['连得上 AIHub', 'aihub', '团队 AIHub',
    { kind: 'open', label: '打开连接', page: 'cells' }]);
  assert.equal(byId(rows, 'doctor:workspace mapping:team')!.detail, 'unbound: the 连接 team maps no workspace');
  assert.deepEqual(byId(rows, 'doctor:git identity:')!.action, { kind: 'open', label: '去设置', page: 'github', target: { section: 'identity' } });
  assert.deepEqual(byId(rows, 'doctor:workspace scratch:')!.action, { kind: 'copy', label: '复制清理命令', text: 'pf doctor --prune-scratch' });
  assert.equal(byId(rows, 'doctor:aihub projects:team')!.summary, '未检查：前置条件不满足，见详情。');
  const future = byId(rows, 'doctor:a future row:')!;
  assert.deepEqual([future.title, future.group, future.summary], ['a future row', 'host', '正常']);
});

test('the order is 需要处理, 提醒, 正常, 未检查, by group within each; the counts say so', () => {
  const rows = healthRows({ doctor: structuredClone(doctor) as never });
  const order = { fail: 0, warn: 1, pass: 2, skip: 3 };
  for (let i = 1; i < rows.length; i++) assert.ok(order[rows[i - 1].status] <= order[rows[i].status], `${rows[i - 1].id} before ${rows[i].id}`);
  assert.deepEqual(rows.filter(row => row.status === 'fail').map(row => row.id), ['doctor:host prerequisites:default', 'doctor:server reach:team']);
  assert.deepEqual(healthCounts(rows), { fail: 2, warn: 4, pass: 4, skip: 1 });
});

test('Harness rows: installed, missing (去安装), all missing is 需要处理', () => {
  const rows = healthRows({ doctor: structuredClone(doctor) as never });
  assert.deepEqual([byId(rows, 'harness:pi')!.status, byId(rows, 'harness:pi')!.summary], ['pass', '已安装 0.70.0']);
  const claude = byId(rows, 'harness:claude')!;
  assert.deepEqual([claude.title, claude.status, claude.action], ['Harness：Claude Code', 'warn',
    { kind: 'open', label: '去安装', page: 'models', target: { harness: 'claude', section: 'install' } }]);
  const none = healthRows({ doctor: { ok: true, checks: [], harnesses: { pi: { found: false }, claude: { found: false } } } });
  assert.deepEqual(none.filter(row => row.id.startsWith('harness:')).map(row => row.status), ['fail', 'fail']);
  const old = healthRows({ doctor: { ok: true, checks: [], harnesses: { pi: { found: true, version: '0.1.0', version_error: 'pi 0.1.0 is older than 0.60.0' } } } });
  assert.deepEqual([byId(old, 'harness:pi')!.status, byId(old, 'harness:pi')!.summary], ['warn', '版本不符合要求，见详情。']);
});

test('system packages: what a rebuilt container lacks is 需要处理 with 全部重装; a failed reinstall says why; not root says how to switch', () => {
  const missing = byId(healthRows({ packages: structuredClone(packages) as never }), 'system-packages')!;
  assert.deepEqual([missing.title, missing.group, missing.status, missing.summary, missing.action],
    ['系统软件包', 'components', 'fail', '容器里缺少：build-essential。', { kind: 'reinstall', label: '全部重装' }]);
  const failed = byId(healthRows({ packages: { ...structuredClone(packages), job: { id: 'j', action: 'reinstall', names: ['build-essential'],
    trigger: 'start', step: 'update', state: 'failed', elapsedMs: 10, error: '主机解析不了 mirrors.ustc.edu.cn 的地址（DNS）。', log: [] } } as never }), 'system-packages')!;
  assert.equal(failed.summary, '容器里缺少：build-essential。启动后的自动重装没有成功：主机解析不了 mirrors.ustc.edu.cn 的地址（DNS）。');
  const working = byId(healthRows({ packages: { ...structuredClone(packages), job: { id: 'j', action: 'reinstall', names: ['build-essential'],
    trigger: 'page', step: 'install', state: 'running', elapsedMs: 10, log: [] } } as never }), 'system-packages')!;
  assert.deepEqual([working.status, working.summary, working.action], ['warn', '正在重装：build-essential。', undefined]);
  const all = byId(healthRows({ packages: { ...structuredClone(packages), missing: [], packages: [{ name: 'jq', installed: true }] } as never }), 'system-packages')!;
  assert.deepEqual([all.status, all.summary], ['pass', '清单里的 1 个都已装好。']);
  const notRoot = byId(healthRows({ packages: { ...structuredClone(packages), support: 'not-root', reason: 'not-root',
    message: '装系统软件包需要以 root 运行的主机。…' } as never }), 'system-packages')!;
  assert.deepEqual([notRoot.status, notRoot.summary, notRoot.action], ['warn', '装系统软件包需要以 root 运行的主机。…', undefined]);
  assert.equal(byId(healthRows({ packages: { ...structuredClone(packages), packages: [], missing: [] } as never }), 'system-packages'), undefined);
  // A project's unmet prerequisite points at 系统软件包 where this host installs them, or says why it cannot.
  const point = byId(healthRows({ doctor: structuredClone(doctor) as never, packages: structuredClone(packages) as never }),
    'doctor:host prerequisites:default')!;
  assert.deepEqual(point.action, { kind: 'open', label: '去装系统软件包', page: 'environment', target: { section: 'system-packages' } });
  const cannot = byId(healthRows({ doctor: structuredClone(doctor) as never, packages: { ...structuredClone(packages), support: 'not-root',
    message: '装系统软件包需要以 root 运行的主机。' } as never }), 'doctor:host prerequisites:default')!;
  assert.match(cannot.summary, /装系统软件包需要以 root 运行的主机。$/);
});

test('image, built-in AIHub, container engine, remote access and download origins', () => {
  const rows = healthRows({
    image: { image: { kind: 'base', version: '0.3.0-dev.30', level: 3, platform: 'linux/amd64', stage0: 2 }, host: { platform: 'linux', dataDir: '/d' },
      latest: { version: '0.3.0-dev.31', release: '0.3.0-dev.31', level: 4, stage0: 2, security: false }, update: { available: true, reasons: ['base-level'] },
      bundle: null },
    aihub: { supported: true, enabled: true, state: 'failed', reason: 'aihub-start-failed', dataPath: null, snapshots: [] } as never,
    containers: { state: 'error', enabled: true, message: '容器引擎没能启动。' },
    remote: { state: 'connected', enabled: true },
    origins: [{ id: 'ubuntu', host: 'mirrors.ustc.edu.cn', ok: true }, { id: 'github', host: 'github.com', ok: false, message: '连接 github.com 失败：连接超时。' }],
  });
  assert.deepEqual([byId(rows, 'image')!.status, byId(rows, 'image')!.summary, byId(rows, 'image')!.action],
    ['warn', '有新的主机镜像 0.3.0-dev.31。', { kind: 'open', label: '去升级', page: 'workstation' }]);
  assert.deepEqual([byId(rows, 'aihub')!.status, byId(rows, 'aihub')!.action], ['fail', { kind: 'open', label: '打开连接', page: 'cells' }]);
  assert.deepEqual([byId(rows, 'containers')!.status, byId(rows, 'containers')!.summary], ['fail', '容器引擎没能启动。']);
  assert.equal(byId(rows, 'remote'), undefined);
  assert.deepEqual([byId(rows, 'origin:ubuntu')!.title, byId(rows, 'origin:ubuntu')!.group, byId(rows, 'origin:ubuntu')!.status],
    ['Ubuntu 软件源', 'network', 'pass']);
  assert.deepEqual([byId(rows, 'origin:github')!.status, byId(rows, 'origin:github')!.summary], ['warn', '连接 github.com 失败：连接超时。']);
  const fresh = healthRows({ image: { image: { kind: 'base', version: '0.3.0-dev.31', level: 4, platform: 'linux/amd64', stage0: 2 },
    host: { platform: 'linux', dataDir: '/d' }, latest: null, update: { available: false, reasons: [] }, bundle: null } });
  assert.deepEqual([byId(fresh, 'image')!.status, byId(fresh, 'image')!.summary], ['pass', '已是最新。']);
  assert.deepEqual([byId(healthRows({ imageError: '无法连接分发频道。' }), 'image')!.status], ['skip']);
  // Off (not enabled) components have no row.
  assert.equal(byId(healthRows({ aihub: { supported: true, enabled: false, state: 'disabled', dataPath: null, snapshots: [] } as never }), 'aihub'), undefined);
});

test('every title, summary and label of the table says no banned word', () => {
  const texts: string[] = [];
  for (const entry of Object.values(doctorTable)) texts.push(entry.title, ...Object.values(entry.fix ?? {}));
  const rows = healthRows({ doctor: structuredClone(doctor) as never, packages: structuredClone(packages) as never });
  for (const row of rows) texts.push(row.title, row.summary, row.detail ?? '', row.connection ?? '', row.action?.label ?? '');
  for (const text of texts) for (const word of banned) assert.ok(!text.includes(word), `${word} in ${text}`);
});

test('the readers take the routes\' answers and refuse anything else', () => {
  const run = healthRunOf({ run: { id: 'r', state: 'done', startedAt: '2026-12-05T10:00:00.000Z', elapsedMs: 1200, doctor,
    origins: [{ id: 'npm', host: 'registry.npmmirror.com', ok: true }] } });
  assert.equal(run?.doctor?.checks.length, doctor.checks.length);
  assert.equal(healthRunOf({}), undefined);
  assert.throws(() => healthRunOf({ run: { id: 'r', state: 'odd' } }), /无效/);
  const view = systemPackagesOf(packages);
  assert.deepEqual(view.missing, ['build-essential']);
  assert.throws(() => systemPackagesOf({ support: 'maybe' }), /无效/);
});
