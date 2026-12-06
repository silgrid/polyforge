// 设置 › 主机 › 健康检查's rows (polyforge#286 dev.31 HEALTH): pf doctor's rows as they are judged (workstation/service/
// host-health.ts runs `pf --json doctor`) with a Chinese title, a group, one sentence and the fix a row offers, and the
// states other settings pages already read from their own routes (system packages, the host image, the built-in AIHub,
// the container engine, remote access, the download origins). Nothing is judged again here: a row's status is the one
// doctor or that route gave. doctor's detail stays its own English words under 「详情」, `Cell` said as 连接.
import { aihubReason } from '../../shared/bundle-update-reasons.ts';
import type { HostAihub } from '@polyforge/shared';
import type { DoctorStatus, HealthOrigin, HealthReport, SystemPackagesView } from './health-client.ts';
import type { HostImageCheck } from './host-image-client.ts';
import type { SettingsPage, SettingsTarget } from './types.ts';

export type HealthStatus = DoctorStatus;
export type HealthGroup = 'host' | 'aihub' | 'workspace' | 'storage' | 'components' | 'network';
export const healthGroups: Record<HealthGroup, string> = {
  host: '主机', aihub: 'AIHub 连接', workspace: '工作空间', storage: '存储', components: '组件', network: '网络',
};
export const healthStatusText: Record<HealthStatus, string> = { fail: '需要处理', warn: '提醒', pass: '正常', skip: '未检查' };
export type HealthAction =
  | { kind: 'open'; label: string; page: SettingsPage; target?: SettingsTarget }
  | { kind: 'reinstall'; label: '全部重装' }
  | { kind: 'copy'; label: string; text: string };
export type HealthRow = {
  id: string; group: HealthGroup; title: string; status: HealthStatus; summary: string;
  /** The judge's own words (doctor's detail), under 「详情」. */
  detail?: string;
  /** The AIHub connection a row of a named connection judged. */
  connection?: string;
  action?: HealthAction;
};
export type HealthInputs = {
  doctor?: HealthReport;
  origins?: HealthOrigin[];
  packages?: SystemPackagesView;
  image?: HostImageCheck;
  /** Why the channel's image could not be read. */
  imageError?: string;
  aihub?: HostAihub;
  containers?: { state: string; enabled: boolean; message?: string };
  remote?: { state: string; enabled: boolean; reason?: string };
  /** Each AIHub connection's name by its profile (设置 › AIHub › 连接). */
  connections?: ReadonlyMap<string, string>;
};

type Entry = {
  title: string; group: HealthGroup;
  /** The sentence of a row that warns or fails (by status; `warn` stands for both when `fail` is absent). */
  fix?: Partial<Record<'warn' | 'fail', string>>;
  action?: HealthAction;
};

const open = (label: string, page: SettingsPage, target?: SettingsTarget): HealthAction =>
  ({ kind: 'open', label, page, ...(target ? { target } : {}) });
const copy = (text: string): HealthAction => ({ kind: 'copy', label: '复制清理命令', text });
const environment = open('打开开发环境', 'environment');
const connections = open('打开连接', 'cells');
const workspaces = open('打开工作空间', 'workspaces');
const systemPackagesTarget = { section: 'system-packages' };

/** pf doctor's rows by name (skills/polyforge/verbs/doctor.md); a row this table does not know keeps its own name. */
export const doctorTable: Record<string, Entry> = {
  'pf build': { title: 'Polyforge 版本', group: 'host' },
  python3: { title: 'Python 3（步骤脚本用）', group: 'host', fix: { fail: '步骤脚本要 Python 3.9 或更新版本，修法见详情。' } },
  'null device': { title: '/dev/null', group: 'host', fix: { fail: '/dev/null 不再是空设备。重建主机容器即可恢复，原地修复的命令见详情。' } },
  'audit tools': { title: '依赖审计工具', group: 'host', fix: { warn: '缺少依赖审计用的 npm 或 govulncheck，完整门禁的依赖审计会失败。' },
    action: environment },
  'host prerequisites': { title: '项目要求的主机工具', group: 'host',
    fix: { fail: '有项目要求的工具在此主机上没装好，各项目给的安装提示见详情。', warn: '有项目的主机要求读不出来，见详情。' } },
  'daemon command path': { title: '步骤的 PATH', group: 'host', fix: { warn: '步骤的 PATH 上找不到某些工具，修法（pf config 命令）见详情。' },
    action: environment },
  'git identity': { title: 'Git 身份', group: 'host', fix: { warn: '提交用的 Git 身份没有配好。' }, action: open('去设置', 'github', { section: 'identity' }) },
  'daemon socket': { title: '执行引擎', group: 'host', fix: { fail: '执行引擎没有回答。主机的引导程序会自动重启它，稍后再检查。' } },
  'config reload': { title: '配置热加载', group: 'host', fix: { warn: '配置文件的改动没有生效，见详情。' } },
  config: { title: '主机配置文件', group: 'aihub', fix: { fail: '配置文件读不出来，依赖它的检查都跳过了，见详情。' } },
  'workspace mapping': { title: '工作空间映射', group: 'aihub',
    fix: { warn: '有连接还没有映射工作空间：它只读数据，不执行工单。', fail: '工作空间映射有误，见详情。' }, action: workspaces },
  'server reach': { title: '连得上 AIHub', group: 'aihub', fix: { fail: '连不上 AIHub，见详情。' }, action: connections },
  auth: { title: 'AIHub 密钥', group: 'aihub', fix: { fail: 'AIHub 不接受这个连接的密钥。' }, action: connections },
  'aihub projects': { title: '映射的项目', group: 'aihub', fix: { fail: '有映射的项目在 AIHub 上读不到。' }, action: workspaces },
  'workspace dirs': { title: '工作空间目录', group: 'workspace', fix: { fail: '有映射的工作空间目录不存在。' } },
  'workspace yaml': { title: '工作空间配置', group: 'workspace', fix: { warn: '工作空间配置（.polyforge.yaml）有需要注意的地方，见详情。',
    fail: '工作空间配置（.polyforge.yaml）有错，领取工单会被拒绝，见详情。' } },
  'workflow lanes': { title: '工作流', group: 'workspace', fix: { warn: '有工作流定义需要注意，见详情。', fail: '有内置工作流定义有错，见详情。' } },
  'step tiers catalog': { title: '能力档目录', group: 'workspace', fix: { warn: '有写到的模型不在能力档目录里。' }, action: open('打开能力档', 'tiers') },
  'workspace layout': { title: '工作空间布局', group: 'workspace', fix: { warn: '工作空间根目录里有不该放的东西，去处见详情。' } },
  'workspace memory policy': { title: '记忆策略', group: 'workspace',
    fix: { warn: '有工作空间还没有记忆策略：在终端运行 pf init <工作空间> 写入默认策略。' } },
  'workspace repo clones': { title: '仓库克隆', group: 'workspace', fix: { warn: '有仓库克隆里有未提交或未推送的改动，见详情。' } },
  'light verification fallbacks': { title: '轻量验证回退', group: 'workspace' },
  'workspace scratch': { title: '临时目录', group: 'storage', fix: { warn: '临时目录里有过期或放错位置的内容。' },
    action: copy('pf doctor --prune-scratch') },
  'capsule retention': { title: '胶囊保留', group: 'storage', fix: { warn: '有可以精简的旧胶囊。' }, action: copy('pf doctor --prune-capsules') },
  'rebuildable artifacts': { title: '可重建产物', group: 'storage', fix: { warn: '已结束的工单里有可以删掉的构建产物。' },
    action: copy('pf doctor --prune-rebuildables') },
  'disk watermark': { title: '磁盘用量', group: 'storage', fix: { warn: '磁盘用量超过 70%，或有目录读不出来，见详情。' } },
};

const statusOrder: Record<HealthStatus, number> = { fail: 0, warn: 1, pass: 2, skip: 3 };
const groupOrder = Object.keys(healthGroups) as HealthGroup[];
const harnessNames: Record<string, string> = { pi: 'Pi', claude: 'Claude Code' };
const originTitles: Record<HealthOrigin['id'], string> = { ubuntu: 'Ubuntu 软件源', npm: 'npm 源', github: 'GitHub', channel: 'Polyforge 更新频道' };
/** doctor's words with 连接 for `Cell` (a page never says Cell). */
const pageWords = (text: string) => text.replace(/\bCells?\b/g, '连接');

function doctorRows(report: HealthReport, input: HealthInputs): HealthRow[] {
  return report.checks.map(check => {
    const entry: Entry = doctorTable[check.name] ?? { title: check.name, group: 'host' };
    const bad = check.status === 'fail' || check.status === 'warn';
    let summary = check.status === 'skip' ? '未检查：前置条件不满足，见详情。'
      : bad ? entry.fix?.[check.status as 'warn' | 'fail'] ?? entry.fix?.warn ?? entry.fix?.fail ?? '见详情。'
        : check.name === 'pf build' ? check.detail : '正常';
    let action = bad ? entry.action : undefined;
    // A project's unmet prerequisite: 系统软件包 where this host installs them, else why it cannot.
    if (check.name === 'host prerequisites' && check.status === 'fail' && input.packages) {
      if (input.packages.support === 'ok') action = open('去装系统软件包', 'environment', systemPackagesTarget);
      else if (input.packages.message) summary = `${summary}${input.packages.message}`;
    }
    const connection = check.cell && check.cell !== 'default' ? input.connections?.get(check.cell) ?? check.cell : undefined;
    return { id: `doctor:${check.name}:${check.cell ?? ''}`, group: entry.group, title: entry.title, status: check.status, summary,
      ...(check.detail ? { detail: pageWords(check.detail) } : {}), ...(connection ? { connection: pageWords(connection) } : {}),
      ...(action ? { action } : {}) };
  });
}

function harnessRows(report: HealthReport): HealthRow[] {
  const entries = Object.entries(report.harnesses ?? {});
  const none = entries.length > 0 && entries.every(([, harness]) => !harness.found);
  return entries.map(([name, harness]) => {
    const install = open('去安装', 'models', { harness: name as SettingsTarget['harness'], section: 'install' });
    const title = `Harness：${harnessNames[name] ?? name}`;
    if (!harness.found) return { id: `harness:${name}`, group: 'components', title, status: none ? 'fail' : 'warn',
      summary: none ? '没有安装：会话和工单都需要至少一个 Harness。' : '没有安装。', action: install };
    if (harness.version_error) return { id: `harness:${name}`, group: 'components', title, status: 'warn', summary: '版本不符合要求，见详情。',
      detail: harness.version_error, action: install };
    return { id: `harness:${name}`, group: 'components', title, status: 'pass', summary: harness.version ? `已安装 ${harness.version}` : '已安装' };
  });
}

function packagesRow(packages: SystemPackagesView): HealthRow | undefined {
  if (!packages.packages.length || packages.support === 'unsupported') return;
  const base = { id: 'system-packages', group: 'components' as const, title: '系统软件包' };
  if (packages.support === 'not-root') return { ...base, status: 'warn', summary: packages.message ?? '装系统软件包需要以 root 运行的主机。' };
  if (packages.job?.state === 'running') return { ...base, status: 'warn', summary: `正在重装：${packages.job.names.join('、')}。` };
  if (!packages.missing.length) return { ...base, status: 'pass', summary: `清单里的 ${packages.packages.length} 个都已装好。` };
  const failed = packages.job?.state === 'failed' && packages.job.error
    ? `${packages.job.trigger === 'start' ? '启动后的自动重装' : '上次安装'}没有成功：${packages.job.error}` : '';
  return { ...base, status: 'fail', summary: `容器里缺少：${packages.missing.join('、')}。${failed}`,
    ...(packages.job?.state === 'failed' && packages.job.detail ? { detail: packages.job.detail } : {}),
    action: { kind: 'reinstall', label: '全部重装' } };
}

function componentRows(input: HealthInputs): HealthRow[] {
  const rows: HealthRow[] = [];
  if (input.image) {
    const latest = input.image.latest?.version;
    rows.push(input.image.update.available
      ? { id: 'image', group: 'components', title: '主机镜像', status: 'warn',
        summary: latest ? `有新的主机镜像 ${latest}。` : '有新的主机镜像。', action: open('去升级', 'workstation') }
      : { id: 'image', group: 'components', title: '主机镜像', status: 'pass', summary: '已是最新。' });
  } else if (input.imageError) {
    rows.push({ id: 'image', group: 'components', title: '主机镜像', status: 'skip', summary: '未检查：读不到分发频道，见详情。', detail: input.imageError });
  }
  const { aihub } = input;
  if (aihub?.supported && aihub.enabled) {
    const title = '内置 AIHub';
    if (aihub.state === 'running') rows.push({ id: 'aihub', group: 'components', title, status: 'pass', summary: '运行中。' });
    else if (aihub.state === 'starting') rows.push({ id: 'aihub', group: 'components', title, status: 'warn', summary: '正在启动。' });
    else rows.push({ id: 'aihub', group: 'components', title, status: 'fail',
      summary: aihub.reason ? aihubReason(aihub.reason) : '已开启，但没有在运行。', action: connections });
  }
  const { containers } = input;
  if (containers?.enabled && containers.state !== 'running') {
    const moving = containers.state === 'installing' || containers.state === 'starting';
    rows.push({ id: 'containers', group: 'components', title: '容器引擎', status: moving ? 'warn' : 'fail',
      summary: moving ? '正在安装或启动。' : containers.message ?? '已开启，但没有在运行。', action: environment });
  }
  const { remote } = input;
  if (remote?.enabled && remote.state !== 'connected' && remote.state !== 'off') {
    const waiting = remote.state.startsWith('waiting-') || remote.state === 'installing' || remote.state === 'starting';
    rows.push({ id: 'remote', group: 'components', title: '对外访问', status: waiting ? 'warn' : 'fail',
      summary: waiting ? '还在等待登录、批准或启动。' : '已开启，但没有连上。', action: open('打开对外访问', 'remote') });
  }
  return rows;
}

/** Every row of a check, in the page's order: 需要处理, 提醒, 正常, 未检查; by group within each, as given within a group. */
export function healthRows(input: HealthInputs): HealthRow[] {
  const rows: HealthRow[] = [];
  if (input.doctor) rows.push(...doctorRows(input.doctor, input), ...harnessRows(input.doctor));
  const packages = input.packages && packagesRow(input.packages);
  if (packages) rows.push(packages);
  rows.push(...componentRows(input));
  for (const origin of input.origins ?? []) {
    rows.push({ id: `origin:${origin.id}`, group: 'network', title: originTitles[origin.id], status: origin.ok ? 'pass' : 'warn',
      summary: origin.ok ? `连得上 ${origin.host}。` : origin.message ?? `连不上 ${origin.host}。` });
  }
  return rows.map((row, index) => ({ row, index })).sort((a, b) => statusOrder[a.row.status] - statusOrder[b.row.status] ||
    groupOrder.indexOf(a.row.group) - groupOrder.indexOf(b.row.group) || a.index - b.index).map(({ row }) => row);
}

export function healthCounts(rows: readonly HealthRow[]): Record<HealthStatus, number> {
  const counts: Record<HealthStatus, number> = { fail: 0, warn: 0, pass: 0, skip: 0 };
  for (const row of rows) counts[row.status]++;
  return counts;
}
