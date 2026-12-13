// 设置 › 主机 › 健康检查's rows: pf doctor's rows as they are judged (packages/host/src/host-health.ts runs
// `pf --json doctor`) with a Chinese title, one of 2 blocks (主机 or 工作空间, by what the check reads), one sentence and
// the fix a row offers, plus what the check read itself (the host's services, Tailscale, the download origins, the state
// and install disks, the host's umask), and the Linux app's own computer (the AppArmor profile its Chromium sandbox
// needs where user namespaces are restricted). Nothing is judged again here: a row's status is the one doctor or the
// check gave (the disk's 70% and 95% are this page's). A doctor row with items (its tools) lists them as parts, each
// with its own fix: a command its hint names → 复制命令, any other its hint in the sentence. doctorTable holds every
// check of doctor's report.ts (health-rows.test.ts reads them and fails on a drift). doctor's own English words stay
// under 「原文」, `Cell` said as 连接.
import { formatBytes } from '@polyforge/ui/kit/browser';
import { linuxSandboxCommand } from '../../shared/linux-sandbox.ts';
import type { LinuxSandbox } from '../../shared/linux-sandbox.ts';
import type { DoctorItem, DoctorStatus, HarnessNodeHealth, HealthDisk, HealthOrigin, HealthReport, NativeServices, TailscaleHealth, UnitHealth } from './health-client.ts';
import type { SettingsPage, SettingsTarget } from '@polyforge/ui/kit/state';

export type HealthStatus = DoctorStatus;
/** The 2 blocks, in the page's order. */
export type HealthGroup = 'host' | 'workspace';
export const healthGroups: Record<HealthGroup, string> = { host: '主机', workspace: '工作空间' };
export const healthStatusText: Record<HealthStatus, string> = { fail: '需要处理', warn: '提醒', pass: '正常', skip: '未检查' };
export type HealthAction =
  | { kind: 'open'; label: string; page: SettingsPage; target?: SettingsTarget }
  | { kind: 'copy'; label: '复制命令'; text: string };
/** One part of a row (a doctor item: one tool), with its own sentence and fix. */
export type HealthPart = { id: string; title: string; status: 'pass' | 'fail' | 'warn'; summary: string; action?: HealthAction };
export type HealthRow = {
  id: string; group: HealthGroup; title: string; status: HealthStatus; summary: string;
  /** The judge's own words (doctor's detail), under 「原文」. */
  detail?: string;
  /** 「连接 <name>」: the AIHub connection a row of a named connection judged. */
  connection?: string;
  action?: HealthAction;
  parts?: HealthPart[];
};
export type HealthInputs = {
  doctor?: HealthReport;
  origins?: HealthOrigin[];
  disk?: HealthDisk;
  services?: NativeServices;
  tailscale?: TailscaleHealth;
  installDisk?: HealthDisk;
  /** The host's umask (host-health.ts), four octal digits. */
  umask?: string;
  /** Each AIHub connection's name by its profile (设置 › AIHub › 连接). */
  connections?: ReadonlyMap<string, string>;
  /** The harnesses' Node (host-health.ts). */
  harnessNode?: HarnessNodeHealth;
  /** The Linux app's own computer (polyforgeClient.linuxSandbox), whichever host the page belongs to. */
  linuxSandbox?: LinuxSandbox;
};

type Entry = {
  title: string; group: HealthGroup;
  /** The sentence of a row that warns or fails (by status; `warn` stands for both when `fail` is absent). */
  fix?: Partial<Record<'warn' | 'fail', string>>;
  action?: HealthAction;
};

const open = (label: string, page: SettingsPage, target?: SettingsTarget): HealthAction =>
  ({ kind: 'open', label, page, ...(target ? { target } : {}) });
const copy = (text: string): HealthAction => ({ kind: 'copy', label: '复制命令', text });
const connections = open('打开连接', 'cells');
const workspaces = open('打开工作空间', 'workspaces');

/** pf doctor's rows by name (report.ts's check names); a row this table does not know keeps its own name, in 主机. */
export const doctorTable: Record<string, Entry> = {
  'pf build': { title: 'Polyforge 版本', group: 'host' },
  'daemon socket': { title: '执行引擎', group: 'host', fix: { fail: '执行引擎没有回答，请检查主机服务。' } },
  'config reload': { title: '配置热加载', group: 'host', fix: { warn: '配置文件的改动没有生效，见原文。' } },
  config: { title: '主机配置文件', group: 'host', fix: { fail: '配置文件读不出来，依赖它的检查都跳过了，见原文。' } },
  python3: { title: 'Python 3（步骤脚本用）', group: 'host', fix: { fail: '步骤脚本要 Python 3.12 或更新版本，修法见原文。' } },
  'null device': { title: '/dev/null', group: 'host', fix: { fail: '/dev/null 不再是空设备，请在系统中检查设备，见原文。' } },
  'audit tools': { title: '依赖审计工具', group: 'host', fix: { warn: '缺少依赖审计用的 npm 或 govulncheck，完整门禁的依赖审计会失败。' } },
  'daemon command path': { title: '步骤的 PATH', group: 'host', fix: { warn: '步骤的 PATH 上找不到某些工具，修法（pf config 命令）见原文。' } },
  'git identity': { title: 'Git 身份', group: 'host', fix: { warn: '提交用的 Git 身份没有配好。' }, action: open('去设置', 'github', { section: 'identity' }) },
  'server reach': { title: '连得上 AIHub', group: 'host', fix: { fail: '连不上 AIHub，见原文。' }, action: connections },
  auth: { title: 'AIHub 密钥', group: 'host', fix: { fail: 'AIHub 不接受这个连接的密钥。' }, action: connections },
  'workspace mapping': { title: '工作空间映射', group: 'workspace',
    fix: { warn: '有连接还没有映射工作空间：它只读数据，不执行工单。', fail: '工作空间映射有误，见原文。' }, action: workspaces },
  'aihub projects': { title: '映射的项目', group: 'workspace', fix: { fail: '有映射的项目在 AIHub 上读不到。' }, action: workspaces },
  'workspace dirs': { title: '工作空间目录', group: 'workspace', fix: { fail: '有映射的工作空间目录不存在。' } },
  'workspace yaml': { title: '工作空间配置', group: 'workspace', fix: { warn: '工作空间配置（.polyforge.yaml）有需要注意的地方，见原文。',
    fail: '工作空间配置（.polyforge.yaml）有错，领取工单会被拒绝，见原文。' } },
  'workflow lanes': { title: '工作流', group: 'workspace', fix: { warn: '有工作流定义需要注意，见原文。', fail: '有内置工作流定义有错，见原文。' } },
  'lanes available': { title: '可用的工作流', group: 'workspace',
    fix: { warn: '有项目还没有可用的工作流：在「工作流」页新建一条，或在工作空间的 .polyforge/workflows/ 里加一条。' } },
  'workspace layout': { title: '工作空间布局', group: 'workspace', fix: { warn: '工作空间根目录里有不该放的东西，去处见原文。' } },
  'workspace memory policy': { title: '记忆策略', group: 'workspace',
    fix: { warn: '有工作空间还没有记忆策略：在终端运行 pf init <工作空间> 写入默认策略。' } },
  'workspace repo clones': { title: '仓库克隆', group: 'workspace', fix: { warn: '有仓库克隆里有未提交或未推送的改动，见原文。' } },
  'light verification fallbacks': { title: '轻量验证回退', group: 'workspace' },
  'host prerequisites': { title: '项目要求的主机工具', group: 'workspace',
    fix: { fail: '有项目要求的工具在此主机上没装好，各项目给的安装提示见原文。', warn: '有项目的主机要求读不出来，见原文。' } },
  'environment declarations': { title: '环境声明', group: 'workspace',
    fix: { warn: '有仓库的环境声明里写了地址，见原文。', fail: '有仓库的环境声明不合格，不会部署它，逐个原因见原文。' } },
  'workspace scratch': { title: '临时目录', group: 'host', fix: { warn: '临时目录里有过期或放错位置的内容。' } },
  'capsule retention': { title: '胶囊保留', group: 'workspace', fix: { warn: '有可以精简的旧胶囊。' } },
  'rebuildable artifacts': { title: '可重建产物', group: 'workspace', fix: { warn: '已结束的工单里有可以删掉的构建产物。' } },
  'disk watermark': { title: '磁盘用量', group: 'host', fix: { warn: '磁盘用量超过 70%，或有目录读不出来，见原文。' } },
};

const statusOrder: Record<HealthStatus, number> = { fail: 0, warn: 1, pass: 2, skip: 3 };
const groupOrder = Object.keys(healthGroups) as HealthGroup[];
const harnessNames: Record<string, string> = { pi: 'Pi', claude: 'Claude Code' };
const originTitles: Record<HealthOrigin['id'], string> = { npm: 'npm 源', github: 'GitHub' };
/** doctor's words with 连接 for `Cell` (a page never says Cell). */
const pageWords = (text: string) => text.replace(/\bCells?\b/g, '连接');

/** The first command a hint names in backquotes (a repository's install hint, a doctor fix). */
function hintCommand(hint: string | undefined, prefix = ''): string | undefined {
  for (const [, command] of (hint ?? '').matchAll(/`([^`]+)`/g)) if (command!.startsWith(prefix) && !command!.startsWith('[')) return command;
}

/** A host prerequisite's part: its repo (the subject's name before its workspace), its sentence and its fix. */
function prerequisitePart(item: DoctorItem, index: number): HealthPart {
  const repo = item.subject?.replace(/ \(.*\)$/, '');
  const base = { id: `${item.subject ?? ''}:${item.name}:${index}`, title: repo ? `${item.name}（${repo}）` : item.name, status: item.status };
  if (item.status === 'pass') return { ...base, summary: item.detail ? `已装好：${item.detail}` : '已装好。' };
  const summary = `${repo ? `${repo} 要求的 ` : ''}${item.name} 没装好。`;
  const command = hintCommand(item.hint);
  if (command) return { ...base, summary, action: copy(command) };
  // No command to copy: the repository's own hint.
  return { ...base, summary: item.hint ? `${summary}提示：${item.hint}` : summary };
}

/** A step PATH tool's part: where it resolves, or that it does not and the command its fix names. */
function commandPathPart(item: DoctorItem, index: number): HealthPart {
  const base = { id: `${item.name}:${index}`, title: item.name, status: item.status };
  if (item.status === 'pass') return { ...base, summary: item.detail ? `找得到：${item.detail}` : '找得到。' };
  const command = hintCommand(item.hint, 'pf config ');
  return { ...base, summary: `步骤的 PATH 上找不到 ${item.name}。`, ...(command ? { action: copy(command) } : {}) };
}

function doctorRows(report: HealthReport, input: HealthInputs): HealthRow[] {
  return report.checks.map(check => {
    const entry: Entry = doctorTable[check.name] ?? { title: check.name, group: 'host' };
    const bad = check.status === 'fail' || check.status === 'warn';
    let summary = check.status === 'skip' ? '未检查：前置条件不满足，见原文。'
      : bad ? entry.fix?.[check.status as 'warn' | 'fail'] ?? entry.fix?.warn ?? entry.fix?.fail ?? '见原文。'
        : check.name === 'pf build' ? check.detail : '正常';
    let action = bad ? entry.action : undefined;
    let parts: HealthPart[] | undefined;
    if (check.items && (check.name === 'host prerequisites' || check.name === 'daemon command path')) {
      parts = check.items.map((item, index) => check.name === 'host prerequisites' ? prerequisitePart(item, index) : commandPathPart(item, index));
      const unmet = parts.filter(part => part.status !== 'pass').length;
      if (unmet) {
        summary = check.name === 'host prerequisites' ? `有 ${unmet} 个工具没装好，逐项见下。` : `步骤的 PATH 上有 ${unmet} 个工具找不到，逐项见下。`;
        action = undefined;
      }
    }
    const named = check.cell && check.cell !== 'default' ? input.connections?.get(check.cell) ?? check.cell : undefined;
    return { id: `doctor:${check.name}:${check.cell ?? ''}`, group: entry.group, title: entry.title, status: check.status, summary,
      ...(check.detail ? { detail: pageWords(check.detail) } : {}), ...(named ? { connection: `连接 ${pageWords(named)}` } : {}),
      ...(action ? { action } : {}), ...(parts ? { parts } : {}) };
  });
}

function harnessRows(report: HealthReport): HealthRow[] {
  const entries = Object.entries(report.harnesses ?? {});
  const none = entries.length > 0 && entries.every(([, harness]) => !harness.found);
  return entries.map(([name, harness]) => {
    const install = open('去安装', 'models', { harness: name as SettingsTarget['harness'], section: 'install' });
    const title = `Harness：${harnessNames[name] ?? name}`;
    if (!harness.found) return { id: `harness:${name}`, group: 'host', title, status: none ? 'fail' : 'warn',
      summary: none ? '没有安装：会话和工单都需要至少一个 Harness。' : '没有安装。', action: install };
    if (harness.version_error) return { id: `harness:${name}`, group: 'host', title, status: 'warn', summary: '版本不符合要求，见原文。',
      detail: harness.version_error, action: install };
    return { id: `harness:${name}`, group: 'host', title, status: 'pass', summary: harness.version ? `已安装 ${harness.version}` : '已安装' };
  });
}

/**
 * The Node the harnesses run on (PATH's node, the owner's): 需要处理 when an installed harness asks for a version it is not
 * (or there is none), 提醒 with no node and no harness yet or a range the host could not read; the owner installs it.
 */
function harnessNodeRow(found: HarnessNodeHealth): HealthRow {
  const base = { id: 'harness-node', group: 'host' as const, title: 'Harness 用的 Node.js' };
  const install = ' 请按 Node.js 官方说明安装或更新。';
  const wants = found.requirements.map(item => `${harnessNames[item.harness] ?? item.harness} 要 ${item.range}`).join('，');
  if (!found.node || !found.version) {
    const why = found.node ? found.error ?? `${found.node} 不能运行。` : 'PATH 上没有 Node.js。';
    return { ...base, status: found.requirements.length ? 'fail' : 'warn',
      summary: `${why}${wants ? `${wants}。` : 'Pi 和 Claude Code 要用 PATH 上的 node 和 npm 安装和运行。'}${install}` };
  }
  const where = `${found.version}（${found.node}）${found.npm ? '' : '，没有 npm'}`;
  const unmet = found.requirements.filter(item => item.ok === false);
  if (unmet.length) {
    return { ...base, status: 'fail', summary: `PATH 上的 Node.js 是 ${where}，${unmet.map(item =>
      `${harnessNames[item.harness] ?? item.harness} 要 ${item.range}`).join('，')}。${install}` };
  }
  if (found.requirements.some(item => item.ok === undefined)) return { ...base, status: 'warn', summary: `Node.js ${where}；${wants}，有的范围读不懂。${install}` };
  if (!found.npm) return { ...base, status: 'warn', summary: `Node.js ${where}：装或更新 Harness 要用 npm。${install}` };
  return { ...base, status: 'pass', summary: `Node.js ${where}${wants ? `，满足 ${wants}` : ''}。` };
}

/** The state or install directory's disk: above 70% used 提醒, from 95% 需要处理 (df's share: used of used + available). */
function diskRow(disk: HealthDisk, kind: 'state' | 'install'): HealthRow {
  const share = disk.usedBytes + disk.availableBytes > 0 ? disk.usedBytes / (disk.usedBytes + disk.availableBytes) : 0;
  const status: HealthStatus = share >= 0.95 ? 'fail' : share > 0.7 ? 'warn' : 'pass';
  return { id: kind === 'install' ? 'install-disk' : 'state-disk', group: 'host',
    title: kind === 'install' ? '安装目录磁盘' : '状态目录磁盘', status,
    summary: `已用 ${Math.floor(share * 100)}%（${formatBytes(disk.usedBytes)}，剩 ${formatBytes(disk.availableBytes)}）。${status === 'pass' ? '' : '请检查剩余空间。'}` };
}

const unitStateText: Record<UnitHealth['active'], string> = {
  active: '运行中', inactive: '未运行', failed: '失败', transitioning: '切换中', 'not-found': '未找到', unknown: '状态未知',
};

function servicesRow({ aihub, station, hold, unfinished }: NativeServices): HealthRow {
  const units = [aihub, station];
  const fail = units.some(unit => unit.enabled === false || ['inactive', 'failed', 'not-found'].includes(unit.active));
  const healthy = hold === false && unfinished === false && units.every(unit => unit.active === 'active' && unit.enabled === true);
  const state = ({ active, enabled }: UnitHealth) => `${unitStateText[active]}、${enabled === true ? '已启用' : enabled === false ? '未启用' : '启用状态未知'}`;
  const flags = `hold：${hold === true ? '存在' : hold === false ? '无' : '未知'}；主机操作：${unfinished === true ? '未完成' : unfinished === false ? '无未完成操作' : '未知'}。`;
  return { id: 'native-services', group: 'host', title: '服务', status: fail ? 'fail' : healthy ? 'pass' : 'warn',
    summary: `AIHub：${state(aihub)}；Station：${state(station)}。${flags}${healthy ? '' : '请检查 systemd 和主机操作状态；WSL2 须启用 systemd。'}`,
    ...(!healthy ? { action: copy('systemctl status polyforge-aihub.service polyforge-station.service') } : {}) };
}

const tailscaleText: Record<TailscaleHealth, string> = {
  missing: '未找到系统 Tailscale。如需远程访问，请按 Tailscale 官方说明安装。',
  unavailable: '无法读取系统 Tailscale 状态，请检查服务和当前账户权限。',
  'signed-out': 'Tailscale 尚未登录。',
  'not-running': 'Tailscale 尚未运行或等待批准。',
  'no-certificate': 'Tailscale 已运行，但没有本站可用的 HTTPS 证书域名。',
  'serve-unavailable': '有 HTTPS 证书域名，但无法读取 Serve 配置。',
  'serve-not-ready': '有 HTTPS 证书域名，但页面和预览的 HTTPS Serve 未正确配置。',
  serving: '页面和预览的 HTTPS Serve 已配置（未验证实际连通性）。',
};

/** The umask terminals, sessions and steps inherit: 提醒 when it takes the read bit from the group or others. */
function umaskRow(umask: string): HealthRow {
  const mask = Number.parseInt(umask, 8);
  const octal = (mode: number) => (mode & ~mask).toString(8);
  const hidden = (mask & 0o044) !== 0;
  const modes = `新建的文件是 ${octal(0o666)}、文件夹是 ${octal(0o777)}`;
  return { id: 'umask', group: 'host', title: '新建文件的权限', status: hidden ? 'warn' : 'pass',
    summary: `${modes}（umask ${umask}）。${hidden ? '请检查组和其他用户所需的读权限。' : ''}` };
}

/** The computer running the Linux app: without the profile on a restricting system the app's next start fails. */
function linuxSandboxRow({ restricted, profile, template }: LinuxSandbox): HealthRow {
  const row = { id: 'linux-sandbox', group: 'host', title: '此电脑的应用沙盒' } as const;
  if (!restricted) return { ...row, status: 'pass', summary: '此电脑没有限制用户命名空间，Polyforge 应用的沙盒不需要额外配置。' };
  if (profile) return { ...row, status: 'pass', summary: '此电脑限制了用户命名空间，Polyforge 应用的 AppArmor 配置已安装。' };
  const command = linuxSandboxCommand(template);
  return { ...row, status: 'warn', detail: command, action: copy(command),
    summary: '此电脑限制了用户命名空间，缺少 Polyforge 应用的 AppArmor 配置，应用下次会启动不了。请在终端执行复制的命令（需要 sudo）。' };
}

/** Every row of a check, in the page's order: by block, then 需要处理, 提醒, 正常, 未检查, as given within each. */
export function healthRows(input: HealthInputs): HealthRow[] {
  const rows: HealthRow[] = [];
  if (input.doctor) rows.push(...doctorRows(input.doctor, input), ...harnessRows(input.doctor));
  if (input.harnessNode) rows.push(harnessNodeRow(input.harnessNode));
  if (input.services) rows.push(servicesRow(input.services));
  if (input.tailscale) rows.push({ id: 'native-tailscale', title: 'Tailscale', group: 'host',
    status: input.tailscale === 'serving' ? 'pass' : 'warn', summary: tailscaleText[input.tailscale] });
  if (input.disk) rows.push(diskRow(input.disk, 'state'));
  if (input.installDisk) rows.push(diskRow(input.installDisk, 'install'));
  if (input.umask) rows.push(umaskRow(input.umask));
  if (input.linuxSandbox) rows.push(linuxSandboxRow(input.linuxSandbox));
  for (const origin of input.origins ?? []) {
    rows.push({ id: `origin:${origin.id}`, group: 'host', title: originTitles[origin.id], status: origin.ok ? 'pass' : 'warn',
      summary: origin.ok ? `连得上 ${origin.host}。` : origin.message ?? `连不上 ${origin.host}。` });
  }
  return rows.map((row, index) => ({ row, index })).sort((a, b) => groupOrder.indexOf(a.row.group) - groupOrder.indexOf(b.row.group) ||
    statusOrder[a.row.status] - statusOrder[b.row.status] || a.index - b.index).map(({ row }) => row);
}

export function healthCounts(rows: readonly HealthRow[]): Record<HealthStatus, number> {
  const counts: Record<HealthStatus, number> = { fail: 0, warn: 0, pass: 0, skip: 0 };
  for (const row of rows) counts[row.status]++;
  return counts;
}

/** The blocks that have rows, in order: their rows, counts, and whether they open (a row needing care or a reminder). */
export function healthSections(rows: readonly HealthRow[]): { group: HealthGroup; title: string; rows: HealthRow[];
  counts: Record<HealthStatus, number>; open: boolean }[] {
  return groupOrder.flatMap(group => {
    const own = rows.filter(row => row.group === group);
    if (!own.length) return [];
    const counts = healthCounts(own);
    return [{ group, title: healthGroups[group], rows: own, counts, open: counts.fail + counts.warn > 0 }];
  });
}

/**
 * The phone's list: 需要处理 and 提醒 only, each with a page to go to — a command to copy stays on the desktop; a row's
 * parts that need care, likewise.
 */
export function phoneRows(rows: readonly HealthRow[]): HealthRow[] {
  const jump = (action?: HealthAction) => action?.kind === 'open' ? { action } : {};
  return rows.filter(row => row.status === 'fail' || row.status === 'warn').map(({ action, parts, ...row }) => ({
    ...row, ...jump(action),
    ...(parts ? { parts: parts.filter(part => part.status !== 'pass').map(({ action: own, ...part }) => ({ ...part, ...jump(own) })) } : {}),
  }));
}
