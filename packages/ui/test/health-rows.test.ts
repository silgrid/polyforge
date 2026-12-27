// carries: packages/ui/src/host/settings/health-view.ts, packages/ui/src/host/settings/health-client.ts
// 健康检查's rows from doctor's report and the check's own reads: a Chinese title, one of 2 blocks (主机, 工作空间 —
// every row's block pinned against the health registry), one sentence and the action a row offers; a
// row's parts (doctor's items) each with its own fix — a hint's command to copy, else the hint in the sentence; the
// checks of one title on one connection in one row; the blocks in order; the phone's list; the route's reader; no banned
// word anywhere.
import assert from 'node:assert/strict';
import { healthChecks, type HealthCheck } from '@polyforge/contract';
import { test } from 'node:test';
import { healthRunOf } from '../src/host/settings/health-client.ts';
import { healthCounts, healthRows, needsCare, phoneRows, worstFirst } from '../src/host/settings/health-view.ts';
import type { HealthRow } from '../src/host/settings/health-view.ts';

const banned = ['工作站', '客户端', '宿主机', 'Cell'];
const doctor = {
  checks: [
    { name: 'config', status: 'pass', detail: 'loaded from /x/config.toml', cell: 'default' },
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
/** Go and Rust a project asks for, golangci-lint, protoc, buf, gcc. */
const prerequisites = { name: 'host prerequisites', status: 'fail', detail: 'unmet under the step PATH: …', cell: 'default', items: [
  { subject: 'ieops-datachain (/workspace/gmi-ws)', name: 'go', status: 'fail', detail: 'probe `go env GOVERSION` exited 127',
    hint: 'install Go matching go.mod (currently 1.26.11)' },
  { subject: 'ieops-datachain (/workspace/gmi-ws)', name: 'cargo-clippy', status: 'fail', detail: 'probe `cargo clippy --version` exited 127',
    hint: 'add the clippy component: `rustup toolchain install 1.98.0 --profile minimal -c clippy`' },
  { subject: 'ieops-datachain (/workspace/gmi-ws)', name: 'golangci-lint', status: 'fail', detail: 'probe `golangci-lint version` exited 127',
    hint: 'install golangci-lint v2.12.2: `make golangci-lint` installs it into ./bin' },
  { subject: 'kv (/workspace/gmi-ws)', name: 'protoc', status: 'fail', detail: 'probe `protoc --version` exited 127', hint: 'install protobuf-compiler' },
  { subject: 'kv (/workspace/gmi-ws)', name: 'buf', status: 'fail', detail: 'probe `buf --version` exited 127', hint: 'see https://buf.build/docs/installation' },
  { subject: 'ieops-datachain (/workspace/gmi-ws)', name: 'gcc', status: 'pass', detail: 'gcc (Ubuntu 13.3.0) 13.3.0' },
] } as const;

const byId = (rows: HealthRow[], id: string) => rows.find(row => row.id === id);

test('health takes the route\'s fixed states and shows read-only host rows', () => {
  const services = { supervisor: { active: 'active', enabled: null }, aihub: { active: 'active', enabled: null },
    station: { active: 'failed', enabled: null }, hold: true, unfinished: true };
  const base = { id: 'native', state: 'done', startedAt: '2026-12-05T10:00:00.000Z', elapsedMs: 1 };
  const sizes = { totalBytes: 100, usedBytes: 30, availableBytes: 70 };
  const run = healthRunOf({ run: { ...base, services, tailscale: 'serve-not-ready', disks: [{ holds: ['state', 'install'], ...sizes }] } })!;
  assert.deepEqual(run.services, services);
  assert.equal(run.tailscale, 'serve-not-ready');
  assert.deepEqual(run.disks, [{ holds: ['state', 'install'], ...sizes }]);
  const rows = healthRows({ ...run, doctor: { checks: [{ name: 'workspace scratch', status: 'warn', detail: 'stale' }] } });
  assert.deepEqual(rows.filter(row => !row.id.startsWith('doctor:')).map(row => [row.id, row.group, row.status]),
    [['native-services', 'host', 'fail'], ['native-tailscale', 'host', 'warn'], ['disk:0', 'host', 'pass']]);
  assert.match(byId(rows, 'native-services')!.summary, /hold.*未完成/);
  assert.equal(byId(rows, 'doctor:workspace scratch:')!.action, undefined);
  assert.doesNotMatch(JSON.stringify(rows), /重建主机容器/);
});

test('the services row shows the supervisor and services from process states and points at the host check', () => {
  const service = (active: 'active' | 'inactive' | 'unknown') => ({ active, enabled: null });
  const row = (services: Parameters<typeof healthRows>[0]['services']) => byId(healthRows({ services }), 'native-services')!;
  const healthy = row({ supervisor: service('active'), aihub: service('active'), station: service('active'), hold: false, unfinished: false });
  assert.deepEqual([healthy.status, healthy.action, healthy.summary],
    ['pass', undefined, '看管进程：运行中；AIHub：运行中；Station：运行中。hold：无；主机操作：无未完成操作。']);
  const stopped = row({ supervisor: service('inactive'), aihub: service('active'), station: service('active'), hold: false, unfinished: false });
  assert.equal(stopped.status, 'fail');
  assert.match(stopped.summary, /看管进程：未运行/);
  assert.doesNotMatch(stopped.summary, /systemd|systemctl/);
  const unknown = row({ supervisor: service('unknown'), aihub: service('unknown'), station: service('unknown'), hold: false, unfinished: false });
  assert.deepEqual([unknown.status, unknown.action], ['warn', undefined]);
  assert.match(unknown.summary, /看管进程：状态未知.*请在 Polyforge 里点「检查」/);
  const legacy = row({ aihub: service('active'), station: service('active'), hold: false, unfinished: false });
  assert.equal(legacy.status, 'warn');
  assert.match(legacy.summary, /看管进程：状态未知/);
});

test('the Mac host\'s own Tailscale node: one sentence per state, never a systemd unit name', () => {
  const states = ['unavailable', 'signed-out', 'not-running', 'no-certificate',
    'serve-unavailable', 'serve-not-ready', 'serving'] as const;
  for (const tailscale of states) {
    const row = byId(healthRows({ tailscale }), 'native-tailscale')!;
    assert.equal(row.status, tailscale === 'serving' ? 'pass' : 'warn');
    assert.match(row.summary, /内置 Tailscale 节点|HTTPS/);
    assert.doesNotMatch(row.summary, /systemd|service|系统/);
  }
});

test('doctor rows: a title and class of their own, the default connection unnamed, a named one shown as 连接 <name>, words without the banned word', () => {
  const rows = healthRows({ doctor: structuredClone(doctor) as never, connections: new Map([['team', '团队 AIHub']]) });
  const build = byId(rows, 'doctor:pf build:')!;
  assert.deepEqual([build.title, build.group, build.status, build.summary], ['Polyforge 版本', 'host', 'pass', '0.3.0-dev.31']);
  const prerequisite = byId(rows, 'doctor:host prerequisites:default')!;
  assert.deepEqual([prerequisite.title, prerequisite.group, prerequisite.status, prerequisite.connection], ['项目要求的主机工具', 'workspace', 'fail', undefined]);
  assert.equal(prerequisite.detail, 'unmet: gcc');
  const reach = byId(rows, 'doctor:server reach:team')!;
  assert.deepEqual([reach.title, reach.group, reach.connection, reach.action], ['连得上 AIHub', 'host', '连接 团队 AIHub',
    { kind: 'open', label: '打开连接', page: 'cells' }]);
  assert.match(byId(rows, 'doctor:workspace mapping:team')!.detail!, /unbound: the 连接 team maps no workspace/);
  assert.deepEqual(byId(rows, 'doctor:git identity:')!.action, { kind: 'open', label: '去设置', page: 'github', target: { section: 'identity' } });
  const skipped = byId(healthRows({ doctor: { checks: [{ name: 'workspace yaml', status: 'skip', detail: 'not run' }] } }), 'doctor:workspace yaml:')!;
  assert.equal(skipped.summary, '未检查：前置条件不满足，见原文。');
  const future = byId(rows, 'doctor:a future row:')!;
  assert.deepEqual([future.title, future.group, future.summary], ['a future row', 'host', '正常']);
});

/** Every row the page can show, its block — 主机 what the host itself has (scratch and the disk too), 工作空间 what each workspace or its repositories hold — and the checks it holds. */
const blocks: [id: string, block: 'host' | 'workspace', checks?: string[]][] = [
  ['doctor:pf build:', 'host', ['pf build']], ['doctor:config:', 'host', ['config']], ['doctor:daemon command path:', 'host', ['daemon command path']],
  ['doctor:git identity:', 'host', ['git identity']], ['doctor:server reach:', 'host', ['server reach', 'auth']],
  ['doctor:workspace mapping:', 'workspace', ['workspace mapping', 'workspace dirs', 'aihub projects']],
  ['doctor:workspace yaml:', 'workspace', ['workspace yaml']], ['doctor:workflow lanes:', 'workspace', ['workflow lanes', 'lanes available']],
  ['doctor:repository checks:', 'workspace', ['repository checks']],
  ['doctor:host prerequisites:', 'workspace', ['host prerequisites']], ['doctor:workspace scratch:', 'host', ['workspace scratch']],
  ['harness:pi', 'host'], ['harness:claude', 'host'], ['harness-node', 'host'],
  ['native-services', 'host', ['daemon socket']], ['native-tailscale', 'host'], ['host-cert', 'host'], ['disk:0', 'host'],
  ['umask', 'host'], ['xcode-tools', 'host'], ['session-skills', 'host'],
  ['origin:npm', 'host'], ['origin:github', 'host'], ['linux-sandbox', 'host'],
];
const registered: readonly HealthCheck[] = healthChecks.doctor;
const paged = registered.filter(check => check.title);

test('every row is in exactly one of the 2 blocks, as the assignment list says', () => {
  const unit = { active: 'active', enabled: true } as const;
  const rows = healthRows({
    doctor: { checks: paged.map(({ name }) => ({ name, status: 'pass', detail: 'ok' })),
      harnesses: { pi: { found: true, version: '0.70.0' }, claude: { found: false } } },
    harnessNode: { node: '/n', version: '24.1.0', npm: '/npm', requirements: [] },
    services: { supervisor: unit, aihub: unit, station: unit, hold: false, unfinished: false }, tailscale: 'serving', certExpiry: 30,
    disks: [{ holds: ['state', 'install', 'workspace'], totalBytes: 100, usedBytes: 1, availableBytes: 99 }], umask: '0022', xcodeToolsMissing: true,
    skills: [{ skill: 'polyforge', place: '~/.claude/skills', outcome: 'kept' }],
    origins: (['npm', 'github'] as const).map(id => ({ id, host: `${id}.example`, ok: true })),
    linuxSandbox: { restricted: false, profile: false, command: "sudo install -m 644 '/t' /etc/apparmor.d/polyforge-client && sudo apparmor_parser -r /etc/apparmor.d/polyforge-client" },
  });
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
  const sort = (list: [string, string][]) => [...list].sort(([a], [b]) => a.localeCompare(b));
  assert.deepEqual(sort(rows.map(row => [row.id, row.group])), sort(blocks.map(([id, block]) => [id, block])));
  assert.deepEqual(blocks.flatMap(([, , checks]) => checks ?? []).sort(), paged.map(check => check.name).sort());
  for (const [id, , checks = []] of blocks) for (const name of checks) if (checks.length > 1) assert.match(byId(rows, id)!.detail!, new RegExp(`^${name}：ok$`, 'm'));
});

test('the checks only the command line runs', () => {
  assert.deepEqual(registered.filter(check => !check.title).map(check => check.name).sort(), ['audit tools', 'capsule retention', 'config reload',
    'disk watermark', 'environment declarations', 'light verification fallbacks', 'null device', 'rebuildable artifacts', 'workspace layout', 'workspace repo clones']);
});

test('checks of one title on one connection are one row', () => {
  type Status = 'pass' | 'fail' | 'warn' | 'skip';
  const check = (name: string, status: Status, cell?: string) => ({ name, status, detail: `${name} says`, ...(cell ? { cell } : {}) });
  const only = (...checks: ReturnType<typeof check>[]) => {
    const rows = healthRows({ doctor: { checks } });
    assert.equal(rows.length, 1);
    return rows[0]!;
  };
  const connections = { kind: 'open', label: '打开连接', page: 'cells' };
  const workspaces = { kind: 'open', label: '打开工作空间', page: 'workspaces' };
  // Which one is wrong says its own sentence, with the row's button; the raw text names each check.
  const auth = only(check('server reach', 'pass'), check('auth', 'fail'));
  assert.deepEqual([auth.title, auth.status, auth.summary, auth.action, auth.detail],
    ['连得上 AIHub', 'fail', 'AIHub 不接受这个连接的密钥。', connections, 'server reach：server reach says\nauth：auth says']);
  const reach = only(check('server reach', 'fail'), check('auth', 'skip'));
  assert.deepEqual([reach.status, reach.summary, reach.action], ['fail', '连不上 AIHub，见原文。', connections]);
  // The heaviest status; every sentence of what is wrong.
  const dirs = only(check('workspace mapping', 'warn'), check('workspace dirs', 'fail'), check('aihub projects', 'fail'));
  assert.deepEqual([dirs.title, dirs.status, dirs.summary, dirs.action], ['工作空间目录', 'fail',
    '有连接还没有映射工作空间：它只读数据，不执行工单。有映射的工作空间目录不存在。有映射的项目在 AIHub 上读不到。', workspaces]);
  assert.deepEqual(only(check('workspace mapping', 'pass'), check('workspace dirs', 'fail')).action, workspaces);
  const lanes = only(check('workflow lanes', 'pass'), check('lanes available', 'warn'));
  assert.deepEqual([lanes.title, lanes.status, lanes.summary], ['工作流', 'warn', '这台主机没有可用的工作流：在「工作流」页新建一条。']);
  // One 正常 and one 未检查 is 正常.
  const half = only(check('workspace mapping', 'pass'), check('aihub projects', 'skip'));
  assert.deepEqual([half.status, half.summary, half.action], ['pass', '正常', undefined]);
  // One row a connection, whatever the connections' names.
  const names = new Map([['a', '团队'], ['b', '团队']]);
  const two = healthRows({ connections: names, doctor: { checks: [check('server reach', 'pass', 'a'), check('auth', 'pass', 'a'), check('server reach', 'pass', 'b'), check('auth', 'fail', 'b')] } });
  assert.deepEqual(two.map(row => [row.id, row.status]), [['doctor:server reach:b', 'fail'], ['doctor:server reach:a', 'pass']]);
  // 服务: the units' sentence, or the engine's when it does not answer; a Mac has the engine alone.
  const unit = { active: 'active', enabled: null } as const;
  const services = { supervisor: unit, aihub: unit, station: unit, hold: false, unfinished: false };
  const engine = (status: Status, withUnits = true) => healthRows({ doctor: { checks: [check('daemon socket', status)] }, ...(withUnits ? { services } : {}) });
  const units = '看管进程：运行中；AIHub：运行中；Station：运行中。hold：无；主机操作：无未完成操作。';
  assert.deepEqual(engine('pass').map(row => [row.title, row.status, row.summary, row.detail]), [['服务', 'pass', units, `${units}\ndaemon socket：daemon socket says`]]);
  assert.deepEqual(engine('fail').map(row => [row.status, row.summary]), [['fail', '执行引擎没有回答，请检查主机服务。']]);
  assert.deepEqual(engine('fail', false).map(row => [row.title, row.status, row.summary]), [['服务', 'fail', '执行引擎没有回答，请检查主机服务。']]);
});

test('the scratch row says what keep takes', () => {
  const row = (status: 'pass' | 'warn', bytes?: number) => healthRows({ doctor: { checks: [{ name: 'workspace scratch', status, detail: 'x',
    ...(bytes ? { items: [{ name: 'scratch/keep bytes', status: 'pass' as const, detail: String(bytes) }] } : {}) }] } })[0]!;
  const said = (found: HealthRow) => [found.title, found.status, found.summary];
  assert.deepEqual(said(row('pass')), ['临时目录', 'pass', '正常']);
  assert.deepEqual(said(row('pass', 1.2 * 2 ** 30)), ['临时目录', 'pass', '正常。长期目录 scratch/keep 占 1.2 GB，不会自动清。']);
  assert.deepEqual(said(row('warn')), ['临时目录', 'warn', '临时目录里有放错位置或清不掉的内容，见原文。']);
  assert.deepEqual(said(row('warn', 1.2 * 2 ** 30)), ['临时目录', 'warn', '临时目录里有放错位置或清不掉的内容，见原文。长期目录 scratch/keep 占 1.2 GB，不会自动清。']);
});

test('the repositories without checks of their own are counted in a row that needs no care', () => {
  const checked = (...names: string[]) => healthRows({ doctor: { checks: [{ name: 'repository checks', status: 'pass', detail: `see: ${names.join(', ')}`,
    ...(names.length ? { items: names.map(name => ({ name, status: 'pass' as const })) } : {}) }] } });
  const rows = checked('go', 'node', 'py', 'py-old', 'rs');
  assert.deepEqual([rows[0]!.title, rows[0]!.group, rows[0]!.status, rows[0]!.summary, rows[0]!.detail], ['项目的检查', 'workspace', 'pass',
    '有 5 个仓库没写自己的检查：go、node、py、py-old、rs。工单只跑默认的几条。在会话里说「接入这个项目」就能写好。', 'see: go, node, py, py-old, rs']);
  assert.equal(rows.some(needsCare), false);
  assert.equal(checked()[0]!.summary, '正常');
});

test('a project\'s tools, one part each: a hint\'s command is copied, any other says its hint', () => {
  const rows = healthRows({ doctor: { checks: [structuredClone(prerequisites) as never] } });
  const row = byId(rows, 'doctor:host prerequisites:default')!;
  assert.deepEqual([row.status, row.summary, row.action], ['fail', '有 5 个工具没装好，逐项见下。', undefined]);
  assert.deepEqual(row.parts?.map(part => [part.title, part.status, part.action]), [
    ['go（ieops-datachain）', 'fail', undefined],
    ['cargo-clippy（ieops-datachain）', 'fail', { kind: 'copy', label: '复制命令', text: 'rustup toolchain install 1.98.0 --profile minimal -c clippy' }],
    ['golangci-lint（ieops-datachain）', 'fail', { kind: 'copy', label: '复制命令', text: 'make golangci-lint' }],
    ['protoc（kv）', 'fail', undefined],
    ['buf（kv）', 'fail', undefined],
    ['gcc（ieops-datachain）', 'pass', undefined],
  ]);
  assert.equal(row.parts![0]!.summary, 'ieops-datachain 要求的 go 没装好。提示：install Go matching go.mod (currently 1.26.11)');
  assert.equal(row.parts![3]!.summary, 'kv 要求的 protoc 没装好。提示：install protobuf-compiler');
  assert.equal(row.parts![4]!.summary, 'kv 要求的 buf 没装好。提示：see https://buf.build/docs/installation');
  assert.equal(row.parts![2]!.summary, 'ieops-datachain 要求的 golangci-lint 没装好。');
  assert.equal(row.parts![5]!.summary, '已装好：gcc (Ubuntu 13.3.0) 13.3.0');
  // A missing tool opens the host section containing command_path.
  const path = byId(healthRows({ doctor: { checks: [{ name: 'daemon command path', status: 'warn', detail: 'the PATH …', cell: 'default', items: [
    { name: 'pf', status: 'pass', detail: '/opt/pf/bin/pf' },
    { name: 'go', status: 'warn', detail: 'does not resolve: ~/.local/bin has `go`',
      hint: 'put its directory first in `[host] command_path`' },
  ] }] } }), 'doctor:daemon command path:default')!;
  assert.deepEqual(path.parts?.map(part => [part.title, part.summary, part.action]), [
    ['pf', '找得到：/opt/pf/bin/pf', undefined],
    ['go', '步骤的 PATH 上找不到 go。', { kind: 'open', label: '设置命令路径', page: 'workstation', target: { section: 'advanced' } }],
  ]);
});

test('the host\'s rows come before the workspaces\', what needs care first in each; a desktop lists what needs care first overall', () => {
  const rows = healthRows({ doctor: { ...structuredClone(doctor), checks: [...doctor.checks, { name: 'workspace yaml', status: 'skip', detail: 'not run' }] } as never,
    origins: [{ id: 'npm', host: 'registry.npmmirror.com', ok: true }] });
  const runs = (list: typeof rows, key: 'group' | 'status') => list.map(row => row[key]).filter((value, index, all) => value !== all[index - 1]);
  assert.deepEqual(runs(rows, 'group'), ['host', 'workspace']);
  assert.deepEqual(runs(rows.filter(row => row.group === 'host'), 'status'), ['fail', 'warn', 'pass']);
  assert.deepEqual(runs(rows.filter(row => row.group === 'workspace'), 'status'), ['fail', 'warn', 'skip']);
  const listed = worstFirst(rows);
  assert.deepEqual(runs(listed, 'status'), ['fail', 'warn', 'pass', 'skip']);
  assert.deepEqual(new Set(listed), new Set(rows));
  // As given within a state: the host's before the workspaces'.
  assert.deepEqual(runs(listed.filter(row => row.status === 'warn'), 'group'), ['host', 'workspace']);
  assert.deepEqual(healthCounts(rows), { fail: 2, warn: 4, pass: 5, skip: 1 });
});

test('the phone lists 需要处理 and 提醒 only, each with a page to go to, never a copy', () => {
  const rows = healthRows({ doctor: { checks: [...structuredClone(doctor).checks.filter(check => check.name !== 'host prerequisites'),
    structuredClone(prerequisites)] as never } });
  const phone = phoneRows(rows);
  assert.ok(phone.every(row => row.status === 'fail' || row.status === 'warn'));
  assert.ok(phone.every(row => !row.action || row.action.kind === 'open'));
  assert.equal(byId(phone, 'doctor:workspace scratch:')!.action, undefined);
  const parts = byId(phone, 'doctor:host prerequisites:default')!.parts!;
  assert.deepEqual(parts.map(part => [part.title, part.action?.kind]), [['go（ieops-datachain）', undefined], ['cargo-clippy（ieops-datachain）', undefined],
    ['golangci-lint（ieops-datachain）', undefined], ['protoc（kv）', undefined], ['buf（kv）', undefined]]);
});

test('Harness rows: installed, missing (去安装), all missing is 需要处理', () => {
  const rows = healthRows({ doctor: structuredClone(doctor) as never });
  assert.deepEqual([byId(rows, 'harness:pi')!.status, byId(rows, 'harness:pi')!.summary, byId(rows, 'harness:pi')!.group], ['pass', '已安装 0.70.0', 'host']);
  const claude = byId(rows, 'harness:claude')!;
  assert.deepEqual([claude.title, claude.status, claude.action], ['Harness：Claude Code', 'warn',
    { kind: 'open', label: '去安装', page: 'models', target: { harness: 'claude', section: 'install' } }]);
  const none = healthRows({ doctor: { checks: [], harnesses: { pi: { found: false }, claude: { found: false } } } });
  assert.deepEqual(none.filter(row => row.id.startsWith('harness:')).map(row => row.status), ['fail', 'fail']);
  const old = healthRows({ doctor: { checks: [], harnesses: { pi: { found: true, version: '0.1.0', version_error: 'pi 0.1.0 is older than 0.60.0' } } } });
  assert.deepEqual([byId(old, 'harness:pi')!.status, byId(old, 'harness:pi')!.summary], ['warn', '版本不符合要求，见原文。']);
  const agy = (version?: string, version_error?: string) => byId(healthRows({ doctor: { checks: [],
    harnesses: { antigravity: { found: true, ...(version ? { version } : {}), ...(version_error ? { version_error } : {}) } } } }),
    'harness:antigravity')!;
  const low = agy('1.6.0', '已安装的 Antigravity 1.6.0 低于最低支持版本 1.6.1。');
  assert.deepEqual([low.status, low.summary, low.detail], ['warn', '版本不符合要求，见原文。', '已安装的 Antigravity 1.6.0 低于最低支持版本 1.6.1。']);
  const unreported = agy(undefined, 'Antigravity 的命令没有报告受支持的版本。');
  assert.deepEqual([unreported.status, unreported.detail], ['warn', 'Antigravity 的命令没有报告受支持的版本。']);
  const supported = agy('1.6.1');
  assert.deepEqual([supported.status, supported.summary, supported.detail, supported.title], ['pass', '已安装 1.6.1', undefined, 'Harness：Antigravity']);
});

test('a disk: above 70% 提醒, from 95% 需要处理, whatever it holds; with several, each title says what is on it', () => {
  const disk = (used: number, available: number, holds: ('state' | 'install' | 'workspace')[] = ['state', 'install', 'workspace']) =>
    ({ holds, totalBytes: used + available, usedBytes: used, availableBytes: available });
  const one = (...given: Parameters<typeof disk>) => healthRows({ disks: [disk(...given)] })[0]!;
  const GiB = 2 ** 30;
  assert.deepEqual([one(50 * GiB, 50 * GiB).title, one(50 * GiB, 50 * GiB).status, one(50 * GiB, 50 * GiB).summary, one(50 * GiB, 50 * GiB).group],
    ['磁盘', 'pass', '已用 50%（50 GB，剩 50 GB）。', 'host']);
  assert.equal(one(71 * GiB, 29 * GiB).status, 'warn');
  assert.match(one(71 * GiB, 29 * GiB).summary, /^已用 71%.*请检查剩余空间。$/);
  assert.equal(one(70 * GiB, 30 * GiB).status, 'pass');
  const two = healthRows({ disks: [disk(50, 50, ['state', 'install']), disk(95, 5, ['workspace'])] });
  assert.deepEqual(two.map(row => [row.title, row.status]), [['磁盘（工作空间）', 'fail'], ['磁盘（状态目录、安装目录）', 'pass']]);
  // Two that hold the same are still two rows.
  const alike = healthRows({ disks: [disk(97, 3, ['workspace']), disk(75, 25, ['workspace'])] });
  assert.deepEqual(alike.map(row => [row.title, row.status]), [['磁盘（工作空间）', 'fail'], ['磁盘（工作空间）', 'warn']]);
  assert.equal(new Set(alike.map(row => row.id)).size, 2);
});

test('a Mac without the Xcode command line tools gets a row with the command to copy; no other host has one', () => {
  assert.deepEqual(byId(healthRows({ xcodeToolsMissing: true }), 'xcode-tools'), { id: 'xcode-tools', group: 'host', title: 'Xcode 命令行工具',
    status: 'fail', summary: '没有安装 Xcode 命令行工具，git 用不了；在终端运行 xcode-select --install。',
    action: { kind: 'copy', label: '复制命令', text: 'xcode-select --install' } });
  assert.equal(byId(healthRows({}), 'xcode-tools'), undefined);
});

test('the umask row: 0022 is 正常 with the modes new files and folders get; one that hides them from other users is 提醒', () => {
  const mask = (umask: string) => byId(healthRows({ umask }), 'umask')!;
  assert.deepEqual([mask('0022').title, mask('0022').group, mask('0022').status, mask('0022').summary],
    ['新建文件的权限', 'host', 'pass', '新建的文件是 644、文件夹是 755（umask 0022）。']);
  assert.equal(mask('0002').status, 'pass');
  assert.deepEqual([mask('0077').status, mask('0077').summary], ['warn', '新建的文件是 600、文件夹是 700（umask 0077）。请检查组和其他用户所需的读权限。']);
  assert.equal(mask('0027').status, 'warn');
  assert.equal(byId(healthRows({}), 'umask'), undefined);
});

test('download origins: npm and GitHub, each reachable or not', () => {
  const rows = healthRows({ origins: [{ id: 'npm', host: 'registry.npmmirror.com', ok: true },
    { id: 'github', host: 'github.com', ok: false, message: '连接 github.com 失败：连接超时。' }] });
  assert.deepEqual([byId(rows, 'origin:npm')!.title, byId(rows, 'origin:npm')!.group, byId(rows, 'origin:npm')!.status], ['npm 源', 'host', 'pass']);
  assert.deepEqual([byId(rows, 'origin:github')!.status, byId(rows, 'origin:github')!.summary], ['warn', '连接 github.com 失败：连接超时。']);
});

test('the host certificate row: a warning pointing at the rotation entry through its last 60 days; none before or unread', () => {
  const expiry = (certExpiry?: number) => byId(healthRows({ certExpiry }), 'host-cert');
  const row = expiry(60)!;
  assert.deepEqual([row.title, row.group, row.status], ['主机的 HTTPS 证书', 'host', 'warn']);
  assert.match(row.summary, /还剩 60 天过期，请用「修改对外地址 \/ 轮换证书」/);
  assert.equal(expiry(61), undefined);
  assert.equal(expiry(0)!.status, 'fail');
  assert.equal(expiry(undefined), undefined);
});

test('the built-in skills row: an own copy in use is 提醒 with the skill, its places and the way back; one the host could not link is 需要处理; none otherwise', () => {
  const skills = (...found: [skill: string, place: string, outcome: 'kept' | 'failed'][]) =>
    byId(healthRows({ skills: found.map(([skill, place, outcome]) => ({ skill, place, outcome })) }), 'session-skills');
  const own = skills(['polyforge', '~/.claude/skills', 'kept'], ['polyforge', '~/.pi/agent/skills', 'kept'], ['output-format', '~/.pi/agent/skills', 'kept'])!;
  assert.deepEqual([own.title, own.group, own.status, own.summary], ['内置 skill', 'host', 'warn',
    '会话用的是你自己的，不是内置的：polyforge（~/.claude/skills、~/.pi/agent/skills）、output-format（~/.pi/agent/skills）。移走后重启主机，就会用内置的。']);
  const both = skills(['polyforge', '~/.claude/skills', 'kept'], ['polyforge', '~/.agents/skills', 'failed'])!;
  assert.equal(both.status, 'fail');
  assert.match(both.summary, /^会话用不了内置的：polyforge（~\/\.agents\/skills）。请检查这些文件夹能否写入，再重启主机。会话用的是你自己的，不是内置的：polyforge（~\/\.claude\/skills）。/);
  assert.equal(skills(), undefined);
  assert.equal(byId(healthRows({}), 'session-skills'), undefined);
});

test('the Linux app row: the AppArmor install command the desktop injects, shown where the system restricts user namespaces and the profile is missing', () => {
  const command = "sudo install -m 644 '/home/u/.local/lib/polyforge-client/1.0.0/polyforge-client.apparmor' /etc/apparmor.d/polyforge-client" +
    ' && sudo apparmor_parser -r /etc/apparmor.d/polyforge-client';
  const sandbox = (restricted: boolean, profile: boolean) =>
    byId(healthRows({ linuxSandbox: { restricted, profile, command } }), 'linux-sandbox')!;
  const missing = sandbox(true, false);
  assert.deepEqual([missing.title, missing.group, missing.status, missing.action, missing.detail],
    ['此电脑的应用沙盒', 'host', 'warn', { kind: 'copy', label: '复制命令', text: command }, command]);
  for (const [restricted, profile] of [[true, true], [false, false], [false, true]]) {
    const row = sandbox(restricted, profile);
    assert.deepEqual([row.status, row.action], ['pass', undefined]);
  }
  assert.equal(byId(healthRows({}), 'linux-sandbox'), undefined);
});

test('every title, summary and label says no banned word', () => {
  const texts: string[] = [];
  for (const entry of paged) texts.push(entry.title!, ...Object.values(entry.fix ?? {}));
  const rows = healthRows({ doctor: { checks: [...structuredClone(doctor).checks.filter(check => check.name !== 'host prerequisites'),
    structuredClone(prerequisites)] as never },
    disks: [{ holds: ['state', 'install'], totalBytes: 100, usedBytes: 99, availableBytes: 1 }, { holds: ['workspace'], totalBytes: 100, usedBytes: 99, availableBytes: 1 }], umask: '0077',
    services: { supervisor: { active: 'inactive', enabled: null }, aihub: { active: 'inactive', enabled: null },
      station: { active: 'inactive', enabled: null }, hold: false, unfinished: false },
    linuxSandbox: { restricted: true, profile: false, command: "sudo install -m 644 '/t' /etc/apparmor.d/polyforge-client && sudo apparmor_parser -r /etc/apparmor.d/polyforge-client" } });
  for (const row of rows) {
    texts.push(row.title, row.summary, row.detail ?? '', row.connection ?? '', row.action?.label ?? '');
    for (const part of row.parts ?? []) texts.push(part.title, part.summary, part.action?.label ?? '');
  }
  for (const text of texts) for (const word of banned) assert.ok(!text.includes(word), `${word} in ${text}`);
});

test('the reader answers the route\'s answer: the last check, or undefined when there is none', () => {
  const run = healthRunOf({ run: { id: 'r', state: 'done', startedAt: '2026-12-05T10:00:00.000Z', elapsedMs: 1200,
    disks: [{ holds: ['state'], totalBytes: 100, usedBytes: 40, availableBytes: 60 }], umask: '0022' } });
  assert.deepEqual([run?.disks, run?.umask], [[{ holds: ['state'], totalBytes: 100, usedBytes: 40, availableBytes: 60 }], '0022']);
  assert.equal(healthRunOf({}), undefined);
  assert.throws(() => healthRunOf(undefined), /无效/);
});

test('lanes available: a project with no lane warns and says where a lane is added', () => {
  const rows = healthRows({ doctor: { checks: [{ name: 'lanes available', status: 'warn', detail: 'no lane to run work items on in 1 mapped project(s): app', cell: 'default' }] } });
  const row = byId(rows, 'doctor:lanes available:default')!;
  assert.deepEqual([row.title, row.group, row.status, row.action], ['工作流', 'workspace', 'warn', undefined]);
  assert.match(row.summary, /「工作流」页新建/);
  assert.doesNotMatch(row.summary, /初始化车道|工作流市场/);
});

test('Harness 用的 Node.js: met is 正常; below an installed harness\'s engines or missing is 需要处理; no node and no harness yet 提醒', () => {
  const row = (harnessNode: Parameters<typeof healthRows>[0]['harnessNode']) => healthRows({ harnessNode }).find(item => item.id === 'harness-node')!;
  const pi = { harness: 'pi' as const, range: '>=22.19.0' };
  const met = row({ node: '/h/.local/bin/node', version: '24.12.0', npm: '/h/.local/bin/npm', requirements: [{ ...pi, ok: true }] });
  assert.deepEqual([met.status, met.summary, met.action], ['pass', 'Node.js 24.12.0（/h/.local/bin/node），满足 Pi 要 >=22.19.0。', undefined]);
  const old = row({ node: '/usr/bin/node', version: '18.19.1', npm: '/usr/bin/npm', requirements: [{ ...pi, ok: false }] });
  assert.deepEqual([old.status, old.summary, old.action], ['fail', 'PATH 上的 Node.js 是 18.19.1（/usr/bin/node），Pi 要 >=22.19.0。 请按 Node.js 官方说明安装或更新。',
    undefined]);
  assert.equal(row({ requirements: [pi] }).status, 'fail');
  const none = row({ requirements: [] });
  assert.deepEqual([none.status, none.summary], ['warn', 'PATH 上没有 Node.js。Pi 和 Claude Code 要用 PATH 上的 node 和 npm 安装和运行。 请按 Node.js 官方说明安装或更新。']);
  assert.equal(row({ node: '/x/node', version: '24.1.0', requirements: [] }).status, 'warn');
  assert.equal(row({ node: '/x/node', version: '24.1.0', npm: '/x/npm', requirements: [{ harness: 'pi', range: 'odd' }] }).status, 'warn');
});
