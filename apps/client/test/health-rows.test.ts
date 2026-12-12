// carries: apps/client/src/renderer/settings/health-rows.ts, apps/client/src/renderer/settings/health-client.ts
// 健康检查's rows from doctor's report and the other pages' states: a Chinese title, one of 2 blocks (主机, 工作空间 —
// every row's block pinned, doctorTable against doctor's check names), one sentence and the action a row offers; a
// row's parts (doctor's items, package sources, declaring repositories) each with its own fix — a hint's command to
// copy, a language toolchain to 开发工具, else 系统软件包, 全部重装, 加入主机清单; the blocks in order, open where a row
// needs care; the phone's short list; the readers of the two routes; no banned word anywhere.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { healthRunOf } from '../src/renderer/settings/health-client.ts';
import { doctorTable, healthCounts, healthRows, healthSections, phoneRows } from '../src/renderer/settings/health-rows.ts';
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
const packages = { support: 'ok', auto: true, mirror: 'china', packages: [{ name: 'build-essential', installed: false, source: 'default' },
  { name: 'jq', installed: true, version: '1.7', source: 'list' }], missing: ['build-essential'] } as const;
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

test('native health decodes fixed states and shows read-only host rows, not legacy infrastructure', () => {
  const services = { aihub: { active: 'active', enabled: true }, station: { active: 'failed', enabled: false }, hold: true, unfinished: true };
  const base = { id: 'native', state: 'done', startedAt: '2026-12-05T10:00:00.000Z', elapsedMs: 1, native: true };
  const sizes = { totalBytes: 100, usedBytes: 30, availableBytes: 70 };
  const run = healthRunOf({ run: { ...base, services: { ...services, aihub: { ...services.aihub, id: 'private-host' } },
    tailscale: 'serve-not-ready', disk: { ...sizes, path: '/private-host' }, installDisk: sizes, prune: 'scratch' } })!;
  assert.deepEqual(run.services, services);
  assert.equal(run.tailscale, 'serve-not-ready');
  assert.equal(run.prune, undefined);
  assert.deepEqual(run.disk, sizes);
  assert.deepEqual(run.installDisk, sizes);
  const rows = healthRows({ ...run, doctor: { ok: false, checks: [{ name: 'workspace scratch', status: 'warn', detail: 'stale' },
    { name: 'null device', status: 'fail', detail: 'bad' }] }, packages: structuredClone(packages) as never,
    imageError: 'ignore', containers: { state: 'error', enabled: true }, remote: { state: 'failed', enabled: true },
    containerNetwork: { status: 'fail', summary: 'ignore' }, origins: [{ id: 'ubuntu', host: 'ignore', ok: false }] });
  assert.deepEqual(rows.filter(row => !row.id.startsWith('doctor:')).map(row => [row.id, row.group, row.status]),
    [['native-services', 'host', 'fail'], ['native-tailscale', 'host', 'warn'], ['state-disk', 'host', 'pass'], ['install-disk', 'host', 'pass']]);
  assert.match(byId(rows, 'native-services')!.summary, /hold.*未完成/);
  assert.equal(byId(rows, 'doctor:workspace scratch:')!.action, undefined);
  assert.doesNotMatch(JSON.stringify(rows), /重建主机容器|private-host/);
  const invalid = healthRunOf({ run: { ...base, services: { ...services, hold: 'private-host' }, tailscale: 'private-host' } })!;
  assert.equal(invalid.native, true);
  assert.equal(invalid.services, undefined);
  assert.equal(invalid.tailscale, undefined);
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
  assert.equal(byId(rows, 'doctor:workspace mapping:team')!.detail, 'unbound: the 连接 team maps no workspace');
  assert.deepEqual(byId(rows, 'doctor:git identity:')!.action, { kind: 'open', label: '去设置', page: 'github', target: { section: 'identity' } });
  assert.equal(byId(rows, 'doctor:aihub projects:team')!.summary, '未检查：前置条件不满足，见原文。');
  const future = byId(rows, 'doctor:a future row:')!;
  assert.deepEqual([future.title, future.group, future.summary], ['a future row', 'host', '正常']);
});

/** Every row the page can show and its block: 主机 what the host itself has (scratch and the disk too), 工作空间 what each workspace or its repositories hold. */
const blocks: [id: string, block: 'host' | 'workspace'][] = [
  ['doctor:pf build:', 'host'], ['doctor:daemon socket:', 'host'], ['doctor:config reload:', 'host'], ['doctor:config:', 'host'],
  ['doctor:python3:', 'host'], ['doctor:null device:', 'host'], ['doctor:audit tools:', 'host'], ['doctor:daemon command path:', 'host'],
  ['doctor:git identity:', 'host'], ['doctor:server reach:', 'host'], ['doctor:auth:', 'host'],
  ['doctor:workspace mapping:', 'workspace'], ['doctor:aihub projects:', 'workspace'], ['doctor:workspace dirs:', 'workspace'],
  ['doctor:workspace yaml:', 'workspace'], ['doctor:workflow lanes:', 'workspace'], ['doctor:lanes available:', 'workspace'],
  ['doctor:workspace layout:', 'workspace'], ['doctor:workspace memory policy:', 'workspace'], ['doctor:workspace repo clones:', 'workspace'],
  ['doctor:light verification fallbacks:', 'workspace'], ['doctor:host prerequisites:', 'workspace'], ['doctor:environment declarations:', 'workspace'],
  ['doctor:capsule retention:', 'workspace'], ['doctor:rebuildable artifacts:', 'workspace'],
  ['doctor:workspace scratch:', 'host'], ['doctor:disk watermark:', 'host'],
  ['harness:pi', 'host'], ['harness:claude', 'host'], ['harness-node', 'host'],
  ['state-disk', 'host'], ['umask', 'host'], ['origin:npm', 'host'], ['origin:github', 'host'],
  ['linux-sandbox', 'host'],
];

test('every row is in exactly one of the 2 blocks, as the assignment list says', () => {
  const doctorNames = blocks.flatMap(([id]) => id.startsWith('doctor:') ? [id.slice('doctor:'.length, -1)] : []);
  const rows = healthRows({
    doctor: { ok: true, checks: doctorNames.map(name => ({ name, status: 'pass', detail: 'ok' })),
      harnesses: { pi: { found: true, version: '0.70.0' }, claude: { found: false } } },
    harnessNode: { node: '/n', version: '24.1.0', npm: '/npm', requirements: [] },
    disk: { path: '/s', totalBytes: 100, usedBytes: 1, availableBytes: 99 }, umask: '0022',
    origins: (['npm', 'github'] as const).map(id => ({ id, host: `${id}.example`, ok: true })),
    linuxSandbox: { restricted: false, profile: false, template: '/t' },
  });
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
  const sort = (list: [string, string][]) => [...list].sort(([a], [b]) => a.localeCompare(b));
  assert.deepEqual(sort(rows.map(row => [row.id, row.group])), sort(blocks));
  // The page shows exactly the 2 blocks, 主机 first, and every row sits in one of them.
  const sections = healthSections(rows);
  assert.deepEqual(sections.map(section => section.title), ['主机', '工作空间']);
  assert.equal(sections.reduce((sum, section) => sum + section.rows.length, 0), rows.length);
});

test('doctorTable names every check doctor\'s report.ts declares, and no other', () => {
  const report = readFileSync(new URL('../../../packages/pf-cli/src/verbs/doctor/report.ts', import.meta.url), 'utf8');
  const checks = [...report.matchAll(/^export const docCh\w+ = '([^']+)';$/gm)].map(match => match[1]!);
  assert.ok(checks.length >= 27, `report.ts declares ${checks.length} check names`);
  assert.deepEqual(Object.keys(doctorTable).sort(), [...checks].sort());
});

test('清理: the three storage rows that warn offer doctor\'s prune behind a confirmation that says it cannot be undone', () => {
  const rows = healthRows({ doctor: { ok: true, checks: [
    { name: 'workspace scratch', status: 'warn', detail: '2 stale batches' },
    { name: 'capsule retention', status: 'warn', detail: '3 reclaimable (1.2 GiB)', cell: 'default' },
    { name: 'rebuildable artifacts', status: 'warn', detail: '400 MiB', cell: 'default' },
    { name: 'disk watermark', status: 'warn', detail: '81% used', cell: 'default' },
  ] } });
  const action = (id: string) => byId(rows, id)!.action;
  for (const [id, target] of [['doctor:workspace scratch:', 'scratch'], ['doctor:capsule retention:default', 'capsules'],
    ['doctor:rebuildable artifacts:default', 'rebuildables']] as const) {
    const found = action(id);
    assert.equal(found?.kind, 'prune', id);
    assert.equal(found?.kind === 'prune' && found.target, target);
    assert.equal(found?.label, '清理');
    assert.match(found?.kind === 'prune' ? found.confirm : '', /删除后不能恢复。$/);
    // doctor prunes every connection's at once, whichever row was clicked: the confirmation says so.
    assert.match(found?.kind === 'prune' ? found.confirm : '', /此主机所有连接/);
  }
  assert.equal(action('doctor:disk watermark:default'), undefined);
  assert.equal(healthRows({ doctor: { ok: true, checks: [{ name: 'workspace scratch', status: 'pass', detail: 'clean' }] } })[0]!.action, undefined);
});

test('a project\'s tools, one part each: a hint\'s command is copied, a language toolchain goes to 开发工具, an Ubuntu tool to 系统软件包, any other says its hint', () => {
  const rows = healthRows({ doctor: { ok: false, checks: [structuredClone(prerequisites) as never] }, packages: structuredClone(packages) as never });
  const row = byId(rows, 'doctor:host prerequisites:default')!;
  assert.deepEqual([row.status, row.summary, row.action], ['fail', '有 5 个工具没装好，逐项见下。', undefined]);
  const devTools = { kind: 'open', label: '打开开发工具', page: 'environment', target: { section: 'dev-tools' } };
  assert.deepEqual(row.parts?.map(part => [part.title, part.status, part.action]), [
    // A toolchain whose hint names no command: 开发环境's 开发工具, where the owner installs one.
    ['go（ieops-datachain）', 'fail', devTools],
    ['cargo-clippy（ieops-datachain）', 'fail', { kind: 'copy', label: '复制命令', text: 'rustup toolchain install 1.98.0 --profile minimal -c clippy' }],
    ['golangci-lint（ieops-datachain）', 'fail', { kind: 'copy', label: '复制命令', text: 'make golangci-lint' }],
    ['protoc（kv）', 'fail', { kind: 'open', label: '去装系统软件包', page: 'environment', target: { section: 'system-packages' } }],
    // Neither a toolchain, a command nor an Ubuntu tool: no button, the repository's hint in the sentence.
    ['buf（kv）', 'fail', undefined],
    ['gcc（ieops-datachain）', 'pass', undefined],
  ]);
  assert.equal(row.parts![0]!.summary, 'ieops-datachain 要求的 go 没装好。提示：install Go matching go.mod (currently 1.26.11)');
  assert.equal(row.parts![3]!.summary, 'kv 要求的 protoc 没装好。提示：install protobuf-compiler');
  assert.equal(row.parts![4]!.summary, 'kv 要求的 buf 没装好。提示：see https://buf.build/docs/installation');
  assert.equal(row.parts![2]!.summary, 'ieops-datachain 要求的 golangci-lint 没装好。');
  assert.equal(row.parts![5]!.summary, '已装好：gcc (Ubuntu 13.3.0) 13.3.0');
  // No toolchain rows any more: nothing offers to install or set a default in 开发环境.
  for (const part of row.parts!) assert.doesNotMatch(`${part.summary} ${part.action?.label ?? ''}`, /去开发环境装|设默认/);
  // Where this host installs no system package, a tool that is no toolchain and names no command has no button.
  const notRoot = byId(healthRows({ doctor: { ok: false, checks: [structuredClone(prerequisites) as never] },
    packages: { ...structuredClone(packages), support: 'not-root', message: '装系统软件包需要以 root 运行的主机。' } as never }),
  'doctor:host prerequisites:default')!;
  assert.equal(notRoot.parts![3]!.action, undefined);
  // The step PATH's tools: a missing one copies the command its fix names.
  const path = byId(healthRows({ doctor: { ok: true, checks: [{ name: 'daemon command path', status: 'warn', detail: 'the PATH …', cell: 'default', items: [
    { name: 'pf', status: 'pass', detail: '/opt/pf/bin/pf' },
    { name: 'go', status: 'warn', detail: 'does not resolve: ~/.local/bin has `go`',
      hint: "put its directory first in `[daemon] command_path`: `pf config set command_path '/h/.local/bin:/usr/bin'` (unset, …)" },
  ] }] } }), 'doctor:daemon command path:default')!;
  assert.deepEqual(path.parts?.map(part => [part.title, part.summary, part.action]), [
    ['pf', '找得到：/opt/pf/bin/pf', undefined],
    ['go', '步骤的 PATH 上找不到 go。', { kind: 'copy', label: '复制命令', text: "pf config set command_path '/h/.local/bin:/usr/bin'" }],
  ]);
});

test('a report without items (an older pf) keeps the row\'s own fix: 系统软件包 where this host installs them, else why it cannot', () => {
  const point = byId(healthRows({ doctor: structuredClone(doctor) as never, packages: structuredClone(packages) as never }),
    'doctor:host prerequisites:default')!;
  assert.deepEqual([point.parts, point.action], [undefined,
    { kind: 'open', label: '去装系统软件包', page: 'environment', target: { section: 'system-packages' } }]);
  const cannot = byId(healthRows({ doctor: structuredClone(doctor) as never, packages: { ...structuredClone(packages), support: 'not-root',
    message: '装系统软件包需要以 root 运行的主机。' } as never }), 'doctor:host prerequisites:default')!;
  assert.match(cannot.summary, /装系统软件包需要以 root 运行的主机。$/);
});

test('2 blocks in order, 主机 then 工作空间, each with its counts; a block with a problem opens, an all-well one stays shut', () => {
  const rows = healthRows({ doctor: structuredClone(doctor) as never, origins: [{ id: 'npm', host: 'registry.npmmirror.com', ok: true }] });
  const sections = healthSections(rows);
  assert.deepEqual(sections.map(section => [section.title, section.open, section.counts]), [
    ['主机', true, { fail: 1, warn: 3, pass: 5, skip: 0 }],
    ['工作空间', true, { fail: 1, warn: 1, pass: 0, skip: 1 }],
  ]);
  const well = healthSections(healthRows({ doctor: { ok: true, checks: [{ name: 'pf build', status: 'pass', detail: 'v' },
    { name: 'workspace layout', status: 'warn', detail: 'stray file' }] } }));
  assert.deepEqual(well.map(section => [section.group, section.open]), [['host', false], ['workspace', true]]);
  // Within a block: 需要处理, 提醒, 正常, 未检查, as given within each.
  const order = { fail: 0, warn: 1, pass: 2, skip: 3 };
  for (const section of sections) {
    for (let i = 1; i < section.rows.length; i++) assert.ok(order[section.rows[i - 1]!.status] <= order[section.rows[i]!.status]);
  }
  assert.deepEqual(healthCounts(rows), { fail: 2, warn: 4, pass: 5, skip: 1 });
});

test('the phone lists 需要处理 and 提醒 only, each with a page to go to, never a copy, prune or reinstall', () => {
  const rows = healthRows({ doctor: { ok: false, checks: [...structuredClone(doctor).checks.filter(check => check.name !== 'host prerequisites'),
    structuredClone(prerequisites)] as never }, packages: structuredClone(packages) as never });
  const phone = phoneRows(rows);
  assert.ok(phone.every(row => row.status === 'fail' || row.status === 'warn'));
  assert.ok(phone.every(row => !row.action || row.action.kind === 'open'));
  assert.equal(byId(phone, 'doctor:workspace scratch:')!.action, undefined);
  assert.equal(byId(phone, 'system-packages')!.action, undefined);
  const parts = byId(phone, 'doctor:host prerequisites:default')!.parts!;
  assert.deepEqual(parts.map(part => [part.title, part.action?.kind]), [['go（ieops-datachain）', 'open'], ['cargo-clippy（ieops-datachain）', undefined],
    ['golangci-lint（ieops-datachain）', undefined], ['protoc（kv）', 'open'], ['buf（kv）', undefined]]);
});

test('Harness rows: installed, missing (去安装), all missing is 需要处理', () => {
  const rows = healthRows({ doctor: structuredClone(doctor) as never });
  assert.deepEqual([byId(rows, 'harness:pi')!.status, byId(rows, 'harness:pi')!.summary, byId(rows, 'harness:pi')!.group], ['pass', '已安装 0.70.0', 'host']);
  const claude = byId(rows, 'harness:claude')!;
  assert.deepEqual([claude.title, claude.status, claude.action], ['Harness：Claude Code', 'warn',
    { kind: 'open', label: '去安装', page: 'models', target: { harness: 'claude', section: 'install' } }]);
  const none = healthRows({ doctor: { ok: true, checks: [], harnesses: { pi: { found: false }, claude: { found: false } } } });
  assert.deepEqual(none.filter(row => row.id.startsWith('harness:')).map(row => row.status), ['fail', 'fail']);
  const old = healthRows({ doctor: { ok: true, checks: [], harnesses: { pi: { found: true, version: '0.1.0', version_error: 'pi 0.1.0 is older than 0.60.0' } } } });
  assert.deepEqual([byId(old, 'harness:pi')!.status, byId(old, 'harness:pi')!.summary], ['warn', '版本不符合要求，见原文。']);
});

test('the state volume\'s disk: above 70% 提醒, from 95% 需要处理', () => {
  const disk = (used: number, available: number) => byId(healthRows({ disk: { path: '/var/lib/polyforge/station', totalBytes: used + available,
    usedBytes: used, availableBytes: available } }), 'state-disk')!;
  const GiB = 2 ** 30;
  assert.deepEqual([disk(50 * GiB, 50 * GiB).status, disk(50 * GiB, 50 * GiB).summary, disk(50 * GiB, 50 * GiB).group],
    ['pass', '已用 50%（50 GB，剩 50 GB），在 /var/lib/polyforge/station。', 'host']);
  assert.equal(disk(71 * GiB, 29 * GiB).status, 'warn');
  assert.match(disk(71 * GiB, 29 * GiB).summary, /^已用 71%.*会话、记录和容器引擎的数据都在这里。$/);
  assert.equal(disk(95 * GiB, 5 * GiB).status, 'fail');
  assert.equal(disk(70 * GiB, 30 * GiB).status, 'pass');
});

test('the umask row: 0022 is 正常 with the modes new files and folders get; one that hides them from other users is 提醒', () => {
  const mask = (umask: string) => byId(healthRows({ umask }), 'umask')!;
  assert.deepEqual([mask('0022').title, mask('0022').group, mask('0022').status, mask('0022').summary],
    ['新建文件的权限', 'host', 'pass', '新建的文件是 644、文件夹是 755，别的用户和容器读得到（umask 0022）。']);
  assert.equal(mask('0002').status, 'pass');
  assert.deepEqual([mask('0077').status, mask('0077').summary], ['warn',
    '新建的文件是 600、文件夹是 700，别的用户和容器读不到（umask 0077）：在主机里构建镜像、打包，或把文件交给容器时可能失败。']);
  assert.equal(mask('0027').status, 'warn');
  assert.equal(byId(healthRows({}), 'umask'), undefined);
});

test('the Linux app row: the AppArmor install command where the system restricts user namespaces and the profile is missing', () => {
  const sandbox = (restricted: boolean, profile: boolean) =>
    byId(healthRows({ native: true, linuxSandbox: { restricted, profile, template: '/home/u/.local/lib/polyforge-client/1.0.0/polyforge-client.apparmor' } }),
      'linux-sandbox')!;
  const command = "sudo install -m 644 '/home/u/.local/lib/polyforge-client/1.0.0/polyforge-client.apparmor' /etc/apparmor.d/polyforge-client" +
    ' && sudo apparmor_parser -r /etc/apparmor.d/polyforge-client';
  const missing = sandbox(true, false);
  assert.deepEqual([missing.title, missing.group, missing.status, missing.action, missing.detail],
    ['此电脑的应用沙盒', 'host', 'warn', { kind: 'copy', label: '复制命令', text: command }, command]);
  for (const [restricted, profile] of [[true, true], [false, false], [false, true]]) {
    const row = sandbox(restricted, profile);
    assert.deepEqual([row.status, row.action], ['pass', undefined]);
  }
  assert.equal(byId(healthRows({ native: true }), 'linux-sandbox'), undefined);
});

test('every title, summary and label says no banned word', () => {
  const texts: string[] = [];
  for (const entry of Object.values(doctorTable)) texts.push(entry.title, ...Object.values(entry.fix ?? {}));
  const rows = healthRows({ doctor: { ok: false, checks: [...structuredClone(doctor).checks.filter(check => check.name !== 'host prerequisites'),
    structuredClone(prerequisites)] as never }, packages: { ...structuredClone(packages), unlisted: ['sl'], declared: [{ repo: 'w/a', names: ['jq', 'sl'] },
    { repo: 'w/b', error: 'x' }] } as never,
    disk: { path: '/s', totalBytes: 100, usedBytes: 99, availableBytes: 1 }, umask: '0077',
    linuxSandbox: { restricted: true, profile: false, template: '/t' } });
  for (const row of rows) {
    texts.push(row.title, row.summary, row.detail ?? '', row.connection ?? '', row.action?.label ?? '');
    if (row.action?.kind === 'prune') texts.push(row.action.confirm);
    for (const part of row.parts ?? []) texts.push(part.title, part.summary, part.action?.label ?? '');
  }
  for (const text of texts) for (const word of banned) assert.ok(!text.includes(word), `${word} in ${text}`);
});

test('the readers take the route\'s answer — items, disk, umask — and refuse anything else', () => {
  const run = healthRunOf({ run: { id: 'r', state: 'done', startedAt: '2026-12-05T10:00:00.000Z', elapsedMs: 1200, prune: 'scratch',
    doctor: { ...doctor, checks: [...doctor.checks, { ...prerequisites, items: [...prerequisites.items, { name: 'x', status: 'odd' }] }] },
    origins: [{ id: 'npm', host: 'registry.npmmirror.com', ok: true }],
    disk: { path: '/s', totalBytes: 100, usedBytes: 40, availableBytes: 60 }, umask: '0022' } });
  assert.equal(run?.doctor?.checks.length, doctor.checks.length + 1);
  assert.deepEqual(run?.doctor?.checks.at(-1)?.items, prerequisites.items);
  assert.deepEqual([run?.prune, run?.disk, run?.umask], ['scratch', { path: '/s', totalBytes: 100, usedBytes: 40, availableBytes: 60 }, '0022']);
  const plain = healthRunOf({ run: { id: 'r', state: 'done', startedAt: '2026-12-05T10:00:00.000Z', elapsedMs: 1, disk: { path: '/s' },
    prune: 'all', umask: '022' } });
  assert.deepEqual([plain?.disk, plain?.prune, plain?.umask], [undefined, undefined, undefined]);
  assert.equal(healthRunOf({}), undefined);
  assert.throws(() => healthRunOf({ run: { id: 'r', state: 'odd' } }), /无效/);
});

test('lanes available: a project with no lane warns and says where a lane is added', () => {
  const rows = healthRows({ doctor: { ok: true, checks: [{ name: 'lanes available', status: 'warn', detail: 'no lane to run work items on in 1 mapped project(s): app', cell: 'default' }] } });
  const row = byId(rows, 'doctor:lanes available:default')!;
  assert.deepEqual([row.title, row.group, row.status, row.action], ['可用的工作流', 'workspace', 'warn', undefined]);
  assert.match(row.summary, /「工作流」页新建/);
  assert.doesNotMatch(row.summary, /初始化车道|工作流市场/);
});

test('Harness 用的 Node.js: met is 正常; below an installed harness\'s engines or missing is 需要处理; no node and no harness yet 提醒', () => {
  const row = (harnessNode: Parameters<typeof healthRows>[0]['harnessNode']) => healthRows({ harnessNode }).find(item => item.id === 'harness-node')!;
  const pi = { harness: 'pi' as const, range: '>=22.19.0' };
  const met = row({ node: '/h/.local/bin/node', version: '24.12.0', npm: '/h/.local/bin/npm', requirements: [{ ...pi, ok: true }] });
  assert.deepEqual([met.status, met.summary, met.action], ['pass', 'Node.js 24.12.0（/h/.local/bin/node），满足 Pi 要 >=22.19.0。', undefined]);
  const old = row({ node: '/usr/bin/node', version: '18.19.1', npm: '/usr/bin/npm', requirements: [{ ...pi, ok: false }] });
  assert.deepEqual([old.status, old.summary], ['fail', 'PATH 上的 Node.js 是 18.19.1（/usr/bin/node），Pi 要 >=22.19.0。']);
  assert.deepEqual(old.action, { kind: 'open', label: '去 Harness', page: 'models', target: { section: 'install' } });
  assert.equal(row({ requirements: [pi] }).status, 'fail');
  const none = row({ requirements: [] });
  assert.deepEqual([none.status, none.summary], ['warn', 'PATH 上没有 Node.js。Pi 和 Claude Code 要用 PATH 上的 node 和 npm 安装和运行。']);
  assert.equal(row({ node: '/x/node', version: '24.1.0', requirements: [] }).status, 'warn');
  assert.equal(row({ node: '/x/node', version: '24.1.0', npm: '/x/npm', requirements: [{ harness: 'pi', range: 'odd' }] }).status, 'warn');
  // The reader takes the host's field and leaves out a requirement it cannot use.
  const run = healthRunOf({ run: { id: 'r', state: 'done', startedAt: '2026-12-10T00:00:00Z', elapsedMs: 1,
    harnessNode: { node: '/x/node', version: '24.1.0', requirements: [{ ...pi, ok: true }, { harness: 'other', range: '1' }] } } });
  assert.deepEqual(run?.harnessNode, { node: '/x/node', version: '24.1.0', requirements: [{ ...pi, ok: true }] });
});
