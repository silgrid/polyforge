// carries: apps/client/src/renderer/settings/health-rows.ts, apps/client/src/renderer/settings/health-client.ts
// 健康检查's rows from doctor's report and the other pages' states: a Chinese title, one of 5 classes, one sentence and
// the action a row offers; a row's parts (doctor's items) each with its own fix — a mise toolchain to 开发环境, a hint's
// command to copy, else 系统软件包; the classes in order, open where a row needs care; the phone's short list; the
// readers of the two routes; no banned word anywhere.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { healthRunOf, systemPackagesOf } from '../src/renderer/settings/health-client.ts';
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
const packages = { support: 'ok', auto: true, mirror: 'china', packages: [{ name: 'build-essential', installed: false }, { name: 'jq', installed: true, version: '1.7' }],
  missing: ['build-essential'] } as const;
/** dev.31's screenshot: Go and Rust a project asks for, mise's shims without a default, golangci-lint, gcc. */
const shim = (tool: string, version: string) => `exited 1: mise ERROR No version is set for shim: ${tool}. Run \`mise use -g ${version}\` to set a default`;
const prerequisites = { name: 'host prerequisites', status: 'fail', detail: 'unmet under the step PATH: …', cell: 'default', items: [
  { subject: 'ieops-datachain (/workspace/gmi-ws)', name: 'go', status: 'fail', detail: `probe \`go env GOVERSION\` ${shim('go', 'go@1.26.11')}`,
    hint: 'install Go matching go.mod (currently 1.26.11)' },
  { subject: 'ieops-datachain (/workspace/gmi-ws)', name: 'cargo-clippy', status: 'fail', detail: `probe \`cargo clippy --version\` ${shim('cargo', 'rust@1.98.1')}`,
    hint: 'add the clippy component: `rustup toolchain install 1.98.0 --profile minimal -c clippy`' },
  { subject: 'ieops-datachain (/workspace/gmi-ws)', name: 'golangci-lint', status: 'fail', detail: 'probe `golangci-lint version` exited 127',
    hint: 'install golangci-lint v2.12.2: `make golangci-lint` installs it into ./bin' },
  { subject: 'kv (/workspace/gmi-ws)', name: 'protoc', status: 'fail', detail: 'probe `protoc --version` exited 127', hint: 'install protobuf-compiler' },
  { subject: 'kv (/workspace/gmi-ws)', name: 'buf', status: 'fail', detail: 'probe `buf --version` exited 127', hint: 'see https://buf.build/docs/installation' },
  { subject: 'ieops-datachain (/workspace/gmi-ws)', name: 'gcc', status: 'pass', detail: 'gcc (Ubuntu 13.3.0) 13.3.0' },
] } as const;

const byId = (rows: HealthRow[], id: string) => rows.find(row => row.id === id);

test('doctor rows: a title and class of their own, the default connection unnamed, a named one shown as 连接 <name>, words without the banned word', () => {
  const rows = healthRows({ doctor: structuredClone(doctor) as never, connections: new Map([['team', '团队 AIHub']]) });
  const build = byId(rows, 'doctor:pf build:')!;
  assert.deepEqual([build.title, build.group, build.status, build.summary], ['Polyforge 版本', 'components', 'pass', '0.3.0-dev.31']);
  const prerequisite = byId(rows, 'doctor:host prerequisites:default')!;
  assert.deepEqual([prerequisite.title, prerequisite.group, prerequisite.status, prerequisite.connection], ['项目要求的主机工具', 'tools', 'fail', undefined]);
  assert.equal(prerequisite.detail, 'unmet: gcc');
  const reach = byId(rows, 'doctor:server reach:team')!;
  assert.deepEqual([reach.title, reach.group, reach.connection, reach.action], ['连得上 AIHub', 'aihub', '连接 团队 AIHub',
    { kind: 'open', label: '打开连接', page: 'cells' }]);
  assert.equal(byId(rows, 'doctor:workspace mapping:team')!.detail, 'unbound: the 连接 team maps no workspace');
  assert.deepEqual(byId(rows, 'doctor:git identity:')!.action, { kind: 'open', label: '去设置', page: 'github', target: { section: 'identity' } });
  assert.equal(byId(rows, 'doctor:aihub projects:team')!.summary, '未检查：前置条件不满足，见原文。');
  const future = byId(rows, 'doctor:a future row:')!;
  assert.deepEqual([future.title, future.group, future.summary], ['a future row', 'components', '正常']);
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

test('a project\'s tools, one part each: a mise toolchain goes to 开发环境, a hint\'s command is copied, an Ubuntu tool to 系统软件包, any other says its hint', () => {
  const rows = healthRows({ doctor: { ok: false, checks: [structuredClone(prerequisites) as never] }, packages: structuredClone(packages) as never });
  const row = byId(rows, 'doctor:host prerequisites:default')!;
  assert.deepEqual([row.status, row.summary, row.action], ['fail', '有 5 个工具没装好，逐项见下。', undefined]);
  assert.deepEqual(row.parts?.map(part => [part.title, part.status, part.action]), [
    // mise has them without a default: the fix is to set one.
    ['go（ieops-datachain）', 'fail', { kind: 'open', label: '去开发环境设默认 Go', page: 'environment', target: { section: 'tool-go' } }],
    ['cargo-clippy（ieops-datachain）', 'fail', { kind: 'open', label: '去开发环境设默认 Rust', page: 'environment', target: { section: 'tool-rust' } }],
    ['golangci-lint（ieops-datachain）', 'fail', { kind: 'copy', label: '复制命令', text: 'make golangci-lint' }],
    ['protoc（kv）', 'fail', { kind: 'open', label: '去装系统软件包', page: 'environment', target: { section: 'system-packages' } }],
    // Neither a toolchain, a command nor an Ubuntu tool: no button, the repository's hint in the sentence.
    ['buf（kv）', 'fail', undefined],
    ['gcc（ieops-datachain）', 'pass', undefined],
  ]);
  assert.equal(row.parts![3]!.summary, 'kv 要求的 protoc 没装好。提示：install protobuf-compiler');
  assert.equal(row.parts![4]!.summary, 'kv 要求的 buf 没装好。提示：see https://buf.build/docs/installation');
  // A toolchain mise does not have yet: 装.
  const missingGo = byId(healthRows({ doctor: { ok: false, checks: [{ ...structuredClone(prerequisites), items: [
    { subject: 'a (/w)', name: 'go', status: 'fail', detail: 'probe `go version` exited 127' }] } as never] } }), 'doctor:host prerequisites:default')!;
  assert.deepEqual(missingGo.parts![0]!.action, { kind: 'open', label: '去开发环境装 Go', page: 'environment', target: { section: 'tool-go' } });
  // mise's own word for a toolchain installed without a default says so.
  assert.equal(row.parts![0]!.summary, 'ieops-datachain 要求的 go 没装好：mise 装了它，但没有设默认版本。');
  assert.equal(row.parts![2]!.summary, 'ieops-datachain 要求的 golangci-lint 没装好。');
  assert.equal(row.parts![5]!.summary, '已装好：gcc (Ubuntu 13.3.0) 13.3.0');
  // Where this host installs no system package, a tool that is no mise toolchain and names no command has no button.
  const notRoot = byId(healthRows({ doctor: { ok: false, checks: [structuredClone(prerequisites) as never] },
    packages: { ...structuredClone(packages), support: 'not-root', message: '装系统软件包需要以 root 运行的主机。' } as never }),
  'doctor:host prerequisites:default')!;
  assert.equal(notRoot.parts![3]!.action, undefined);
  // The step PATH's tools: a missing one copies the command its fix names.
  const path = byId(healthRows({ doctor: { ok: true, checks: [{ name: 'daemon command path', status: 'warn', detail: 'the PATH …', cell: 'default', items: [
    { name: 'pf', status: 'pass', detail: '/opt/pf/bin/pf' },
    { name: 'go', status: 'warn', detail: 'does not resolve: mise has `go` installed',
      hint: "put mise's shims directory first in `[daemon] command_path`: `pf config set command_path '/m/shims:/usr/bin'` (unset, …)" },
  ] }] } }), 'doctor:daemon command path:default')!;
  assert.deepEqual(path.parts?.map(part => [part.title, part.summary, part.action]), [
    ['pf', '找得到：/opt/pf/bin/pf', undefined],
    ['go', '步骤的 PATH 上找不到 go。', { kind: 'copy', label: '复制命令', text: "pf config set command_path '/m/shims:/usr/bin'" }],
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

test('5 classes in order, each with its counts; a class with a problem opens, an all-well one stays shut', () => {
  const rows = healthRows({ doctor: structuredClone(doctor) as never, origins: [{ id: 'npm', host: 'registry.npmmirror.com', ok: true }] });
  const sections = healthSections(rows);
  assert.deepEqual(sections.map(section => [section.title, section.open, section.counts]), [
    ['版本与组件', true, { fail: 0, warn: 1, pass: 3, skip: 0 }],
    ['开发工具', true, { fail: 1, warn: 1, pass: 0, skip: 0 }],
    ['AIHub 与工作空间', true, { fail: 1, warn: 1, pass: 1, skip: 1 }],
    ['磁盘与清理', true, { fail: 0, warn: 1, pass: 0, skip: 0 }],
    ['网络', false, { fail: 0, warn: 0, pass: 1, skip: 0 }],
  ]);
  // Within a class: 需要处理, 提醒, 正常, 未检查, as given within each.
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
  assert.deepEqual(parts.map(part => [part.title, part.action?.kind]), [['go（ieops-datachain）', 'open'], ['cargo-clippy（ieops-datachain）', 'open'],
    ['golangci-lint（ieops-datachain）', undefined], ['protoc（kv）', 'open'], ['buf（kv）', undefined]]);
});

test('Harness rows: installed, missing (去安装), all missing is 需要处理', () => {
  const rows = healthRows({ doctor: structuredClone(doctor) as never });
  assert.deepEqual([byId(rows, 'harness:pi')!.status, byId(rows, 'harness:pi')!.summary, byId(rows, 'harness:pi')!.group], ['pass', '已安装 0.70.0', 'components']);
  const claude = byId(rows, 'harness:claude')!;
  assert.deepEqual([claude.title, claude.status, claude.action], ['Harness：Claude Code', 'warn',
    { kind: 'open', label: '去安装', page: 'models', target: { harness: 'claude', section: 'install' } }]);
  const none = healthRows({ doctor: { ok: true, checks: [], harnesses: { pi: { found: false }, claude: { found: false } } } });
  assert.deepEqual(none.filter(row => row.id.startsWith('harness:')).map(row => row.status), ['fail', 'fail']);
  const old = healthRows({ doctor: { ok: true, checks: [], harnesses: { pi: { found: true, version: '0.1.0', version_error: 'pi 0.1.0 is older than 0.60.0' } } } });
  assert.deepEqual([byId(old, 'harness:pi')!.status, byId(old, 'harness:pi')!.summary], ['warn', '版本不符合要求，见原文。']);
});

test('system packages: what a rebuilt container lacks is 需要处理 with 全部重装; what apt installed outside the list is offered (加入清单)', () => {
  const missing = byId(healthRows({ packages: structuredClone(packages) as never }), 'system-packages')!;
  assert.deepEqual([missing.title, missing.group, missing.status, missing.summary, missing.action],
    ['系统软件包', 'tools', 'fail', '容器里缺少：build-essential。', { kind: 'reinstall', label: '全部重装' }]);
  const failed = byId(healthRows({ packages: { ...structuredClone(packages), job: { id: 'j', action: 'reinstall', names: ['build-essential'],
    trigger: 'start', step: 'update', state: 'failed', elapsedMs: 10, error: '主机解析不了 mirrors.ustc.edu.cn 的地址（DNS）。', log: [] } } as never }), 'system-packages')!;
  assert.equal(failed.summary, '容器里缺少：build-essential。启动后的自动重装没有成功：主机解析不了 mirrors.ustc.edu.cn 的地址（DNS）。');
  const working = byId(healthRows({ packages: { ...structuredClone(packages), job: { id: 'j', action: 'reinstall', names: ['build-essential'],
    trigger: 'page', step: 'install', state: 'running', elapsedMs: 10, log: [] } } as never }), 'system-packages')!;
  assert.deepEqual([working.status, working.summary, working.action], ['warn', '正在重装：build-essential。', undefined]);
  const all = byId(healthRows({ packages: { ...structuredClone(packages), missing: [], packages: [{ name: 'jq', installed: true }] } as never }), 'system-packages')!;
  assert.deepEqual([all.status, all.summary], ['pass', '1 个都已装好（默认列表、清单和仓库声明的）。']);
  const notRoot = byId(healthRows({ packages: { ...structuredClone(packages), support: 'not-root', reason: 'not-root',
    message: '装系统软件包需要以 root 运行的主机。…' } as never }), 'system-packages')!;
  assert.deepEqual([notRoot.status, notRoot.summary, notRoot.action], ['warn', '装系统软件包需要以 root 运行的主机。…', undefined]);
  assert.equal(byId(healthRows({ packages: { ...structuredClone(packages), packages: [], missing: [] } as never }), 'system-packages'), undefined);
  const offered = byId(healthRows({ packages: { ...structuredClone(packages), unlisted: ['net-tools', 'sl'] } as never }), 'system-packages-unlisted')!;
  assert.deepEqual([offered.title, offered.group, offered.status, offered.action], ['清单外的包', 'tools', 'warn',
    { kind: 'adopt', label: '加入清单', names: ['net-tools', 'sl'] }]);
  assert.equal(offered.summary, '终端里用 apt 装过、清单里没有：net-tools、sl。容器重建后它们会没有；加入清单后会自动装回。');
  assert.equal(byId(healthRows({ packages: structuredClone(packages) as never }), 'system-packages-unlisted'), undefined);
});

test('health shows startup waiting, skipped and failed reasons even when package support is unsupported', () => {
  const row = (state: string, reason: string, support: 'ok' | 'unsupported' = 'unsupported') =>
    byId(healthRows({ packages: { ...structuredClone(packages), support, reason: 'not-supervised',
      startup: { state, reason } } as never }), 'system-packages')!;
  const waiting = row('waiting', 'supervisor-pending');
  assert.deepEqual([waiting.status, waiting.summary, waiting.action], ['warn',
    '自动重装尚未执行：Bundle 控制 socket 尚未就绪，等待启动器完成健康探测。', undefined]);
  assert.deepEqual([row('skipped', 'not-supervised').status, row('skipped', 'not-supervised').summary], ['warn',
    '自动重装未执行：此主机不由 Bundle 引导程序运行，不能安装系统软件包。']);
  assert.deepEqual([row('skipped', 'query-failed', 'ok').status, row('skipped', 'query-failed', 'ok').summary], ['warn',
    '自动重装未执行：无法确认清单中缺少哪些系统软件包，未执行自动重装。']);
  assert.equal(row('skipped', 'auto-off', 'ok').status, 'skip');
  assert.equal(row('skipped', 'empty-list', 'ok').status, 'skip');
  assert.equal(row('failed', 'query-failed', 'ok').status, 'fail');
  const failed = byId(healthRows({ packages: { ...structuredClone(packages), startup: { state: 'failed' }, job: {
    id: 'j', action: 'reinstall', trigger: 'start', names: ['jq'], step: 'update', state: 'failed', elapsedMs: 4,
    error: '网络不可达。', detail: '检查软件源。', log: [] } } as never }), 'system-packages')!;
  assert.deepEqual([failed.status, failed.summary, failed.detail, failed.action?.kind], ['fail',
    '启动后的自动重装没有成功：网络不可达。', '检查软件源。', 'reinstall']);
  const unsupported = byId(healthRows({ packages: { ...structuredClone(packages), support: 'unsupported', reason: 'not-supervised',
    message: 'secret' } as never }), 'system-packages')!;
  assert.equal(unsupported.summary, '自动重装未执行：此主机不由 Bundle 引导程序运行，不能安装系统软件包。');
  assert.equal(unsupported.summary.includes('secret'), false);
  assert.equal(byId(healthRows({ packages: { ...structuredClone(packages), packages: [], missing: [],
    startup: { state: 'skipped', reason: 'empty-list' } } as never }), 'system-packages')!.status, 'skip');
});

test('the state volume\'s disk: above 70% 提醒, from 95% 需要处理; the container network row as the host judged it', () => {
  const disk = (used: number, available: number) => byId(healthRows({ disk: { path: '/var/lib/polyforge/station', totalBytes: used + available,
    usedBytes: used, availableBytes: available } }), 'state-disk')!;
  const GiB = 2 ** 30;
  assert.deepEqual([disk(50 * GiB, 50 * GiB).status, disk(50 * GiB, 50 * GiB).summary, disk(50 * GiB, 50 * GiB).group],
    ['pass', '已用 50%（50 GB，剩 50 GB），在 /var/lib/polyforge/station。', 'storage']);
  assert.equal(disk(71 * GiB, 29 * GiB).status, 'warn');
  assert.match(disk(71 * GiB, 29 * GiB).summary, /^已用 71%.*会话、记录和容器引擎的数据都在这里。$/);
  assert.equal(disk(95 * GiB, 5 * GiB).status, 'fail');
  assert.equal(disk(70 * GiB, 30 * GiB).status, 'pass');
  const broken = byId(healthRows({ containerNetwork: { status: 'fail', summary: '容器的 bridge 网络和端口映射（-p）用不了：…', command: 'modprobe nft_masq nft_nat',
    detail: 'network: No such file or directory (os error 2)' } }), 'container-network')!;
  assert.deepEqual([broken.title, broken.group, broken.status, broken.action, broken.detail], ['容器网络', 'network', 'fail',
    { kind: 'copy', label: '复制命令', text: 'modprobe nft_masq nft_nat' }, 'network: No such file or directory (os error 2)']);
  const fine = byId(healthRows({ containerNetwork: { status: 'pass', summary: '容器的 bridge 网络和端口映射（-p）可用。' } }), 'container-network')!;
  assert.deepEqual([fine.status, fine.action], ['pass', undefined]);
});

test('the umask row: 0022 is 正常 with the modes new files and folders get; one that hides them from other users is 提醒', () => {
  const mask = (umask: string) => byId(healthRows({ umask }), 'umask')!;
  assert.deepEqual([mask('0022').title, mask('0022').group, mask('0022').status, mask('0022').summary],
    ['新建文件的权限', 'storage', 'pass', '新建的文件是 644、文件夹是 755，别的用户和容器读得到（umask 0022）。']);
  assert.equal(mask('0002').status, 'pass');
  assert.deepEqual([mask('0077').status, mask('0077').summary], ['warn',
    '新建的文件是 600、文件夹是 700，别的用户和容器读不到（umask 0077）：在主机里构建镜像、打包，或把文件交给容器时可能失败。']);
  assert.equal(mask('0027').status, 'warn');
  assert.equal(byId(healthRows({}), 'umask'), undefined);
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
  assert.deepEqual([byId(rows, 'image')!.status, byId(rows, 'image')!.summary, byId(rows, 'image')!.action, byId(rows, 'image')!.group],
    ['warn', '有新的主机镜像 0.3.0-dev.31。', { kind: 'open', label: '去升级', page: 'workstation' }, 'components']);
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
  const remote = byId(healthRows({ remote: { state: 'failed', enabled: true } }), 'remote')!;
  assert.deepEqual([remote.group, remote.status], ['network', 'fail']);
  // Off (not enabled) components have no row.
  assert.equal(byId(healthRows({ aihub: { supported: true, enabled: false, state: 'disabled', dataPath: null, snapshots: [] } as never }), 'aihub'), undefined);
});

test('every title, summary and label says no banned word', () => {
  const texts: string[] = [];
  for (const entry of Object.values(doctorTable)) texts.push(entry.title, ...Object.values(entry.fix ?? {}));
  const rows = healthRows({ doctor: { ok: false, checks: [...structuredClone(doctor).checks.filter(check => check.name !== 'host prerequisites'),
    structuredClone(prerequisites)] as never }, packages: { ...structuredClone(packages), unlisted: ['sl'] } as never,
    disk: { path: '/s', totalBytes: 100, usedBytes: 99, availableBytes: 1 }, umask: '0077' });
  for (const row of rows) {
    texts.push(row.title, row.summary, row.detail ?? '', row.connection ?? '', row.action?.label ?? '');
    if (row.action?.kind === 'prune') texts.push(row.action.confirm);
    for (const part of row.parts ?? []) texts.push(part.title, part.summary, part.action?.label ?? '');
  }
  for (const text of texts) for (const word of banned) assert.ok(!text.includes(word), `${word} in ${text}`);
});

test('the readers take the routes\' answers — items, disk, container network, umask, unlisted — and refuse anything else', () => {
  const run = healthRunOf({ run: { id: 'r', state: 'done', startedAt: '2026-12-05T10:00:00.000Z', elapsedMs: 1200, prune: 'scratch',
    doctor: { ...doctor, checks: [...doctor.checks, { ...prerequisites, items: [...prerequisites.items, { name: 'x', status: 'odd' }] }] },
    origins: [{ id: 'npm', host: 'registry.npmmirror.com', ok: true }],
    disk: { path: '/s', totalBytes: 100, usedBytes: 40, availableBytes: 60 },
    containerNetwork: { status: 'fail', summary: 's', command: 'c', detail: 'd' }, umask: '0022' } });
  assert.equal(run?.doctor?.checks.length, doctor.checks.length + 1);
  assert.deepEqual(run?.doctor?.checks.at(-1)?.items, prerequisites.items);
  assert.deepEqual([run?.prune, run?.disk, run?.containerNetwork, run?.umask], ['scratch', { path: '/s', totalBytes: 100, usedBytes: 40, availableBytes: 60 },
    { status: 'fail', summary: 's', command: 'c', detail: 'd' }, '0022']);
  const plain = healthRunOf({ run: { id: 'r', state: 'done', startedAt: '2026-12-05T10:00:00.000Z', elapsedMs: 1, disk: { path: '/s' },
    containerNetwork: { status: 'maybe' }, prune: 'all', umask: '022' } });
  assert.deepEqual([plain?.disk, plain?.containerNetwork, plain?.prune, plain?.umask], [undefined, undefined, undefined, undefined]);
  assert.equal(healthRunOf({}), undefined);
  assert.throws(() => healthRunOf({ run: { id: 'r', state: 'odd' } }), /无效/);
  const view = systemPackagesOf({ ...packages, unlisted: ['sl', 7] });
  assert.deepEqual([view.missing, view.unlisted], [['build-essential'], ['sl']]);
  assert.equal(systemPackagesOf(packages).unlisted, undefined);
  assert.deepEqual(systemPackagesOf({ ...packages, startup: { state: 'waiting', reason: 'supervisor-pending', message: 'waiting' } }).startup,
    { state: 'waiting', reason: 'supervisor-pending', message: 'waiting' });
  assert.equal(systemPackagesOf({ ...packages, startup: { state: 'invalid', message: 'secret' } }).startup, undefined);
  const pending = systemPackagesOf({ ...packages, support: 'unsupported', reason: 'not-supervised', startup: {
    state: 'waiting', reason: 'supervisor-pending', message: 'secret' } });
  const pendingRow = byId(healthRows({ packages: pending }), 'system-packages')!;
  assert.equal(pendingRow.status, 'warn');
  assert.match(pendingRow.summary, /控制 socket 尚未就绪/);
  assert.doesNotMatch(pendingRow.summary, /secret/);
  assert.throws(() => systemPackagesOf({ support: 'maybe' }), /无效/);
});

test('lanes available: a project with no lane warns and says where a lane is added', () => {
  const rows = healthRows({ doctor: { ok: true, checks: [{ name: 'lanes available', status: 'warn', detail: 'no lane to run work items on in 1 mapped project(s): app', cell: 'default' }] } });
  const row = byId(rows, 'doctor:lanes available:default')!;
  assert.deepEqual([row.title, row.group, row.status, row.action], ['可用的工作流', 'aihub', 'warn', undefined]);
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

test('system packages: the default list missing is 「组件未装好」 (需要处理, 全部重装; 提醒 while it installs); gh not installed is its own 提醒', () => {
  const base = { support: 'ok', auto: true, mirror: 'china', packages: [{ name: 'git', installed: false, source: 'default' }], missing: ['git'],
    components: { missing: ['git'], message: '组件未装好：缺 git（去健康检查安装）。' } };
  const gate = byId(healthRows({ packages: base as never }), 'system-packages')!;
  assert.deepEqual([gate.status, gate.summary, gate.action], ['fail', '组件未装好：缺 git（去健康检查安装）。', { kind: 'reinstall', label: '全部重装' }]);
  const installing = byId(healthRows({ packages: { ...base, job: { id: 'j', action: 'reinstall', names: ['git'], trigger: 'start', step: 'install',
    state: 'running', elapsedMs: 1, log: [] } } as never }), 'system-packages')!;
  assert.deepEqual([installing.status, installing.action], ['warn', undefined]);
  const gh = byId(healthRows({ packages: { ...base, components: undefined, missing: [], packages: [], gh: { ready: false, error: '连不上 github.com。' } } as never }),
    'system-packages-gh')!;
  assert.deepEqual([gh.status, gh.summary, gh.action], ['warn', '默认列表里的 gh 没有装好：连不上 github.com。', { kind: 'open', label: '去装 gh', page: 'github' }]);
  // The reader keeps each row's source, the declarations and the gate.
  const read = systemPackagesOf({ ...base, packages: [{ name: 'git', installed: false, source: 'default' }, { name: 'jq', installed: true, source: 'repo', repos: ['w/app'] }],
    declared: [{ repo: 'w/app', names: ['jq'] }, { repo: 'w/bad', error: '不是有效的 JSON。' }], gh: { ready: true } });
  assert.deepEqual([read.packages, read.declared, read.gh, read.components], [[{ name: 'git', installed: false, source: 'default' },
    { name: 'jq', installed: true, source: 'repo', repos: ['w/app'] }], [{ repo: 'w/app', names: ['jq'] }, { repo: 'w/bad', error: '不是有效的 JSON。' }],
    { ready: true }, base.components]);
});

test('a newer release the state volume has no room for: 新版本下载 warns with what it needs; none when it fits', () => {
  const base = { kind: 'bundle' as const, current: '0.3.0-rc.4', latest: '0.3.0-rc.5', upgradable: true };
  const row = healthRows({ bundle: { ...base, space: { needBytes: 900 * 1024 ** 2, availableBytes: 100 * 1024 ** 2 } } })
    .find(item => item.id === 'update-space');
  assert.equal(row?.status, 'warn');
  assert.equal(row?.group, 'storage');
  assert.match(row?.summary ?? '', /^0\.3\.0-rc\.5 没有下载：状态卷剩 100 MB，安装最多要 900 MB。/);
  for (const word of banned) assert.ok(!row?.summary.includes(word), word);
  assert.equal(healthRows({ bundle: { ...base, staged: 'ready' } }).some(item => item.id === 'update-space'), false);
});
