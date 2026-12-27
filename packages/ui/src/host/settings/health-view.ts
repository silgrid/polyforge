import { doctorPresentation } from './health.ts';
import { formatBytes } from '@polyforge/ui/kit/browser';
import { harnessFacts, isCandidateHarness } from '@polyforge/contract';
import type { DoctorItem, DoctorStatus, HarnessNodeHealth, HealthDisk, HealthOrigin, HealthReport, NativeServices, SkillProblem, TailscaleHealth, UnitHealth } from './health-client.ts';
import type { SettingsPage, SettingsTarget } from '@polyforge/ui/kit/state';

export type HealthStatus = DoctorStatus;
export type HealthGroup = 'host' | 'workspace';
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
  /** The doctor check a row says and the connection it judged. */
  check?: { name: string; cell?: string };
  /** 「连接 <name>」: the AIHub connection a row of a named connection judged. */
  connection?: string;
  action?: HealthAction;
  parts?: HealthPart[];
};
export type HealthInputs = {
  doctor?: HealthReport;
  origins?: HealthOrigin[];
  disks?: HealthDisk[];
  services?: NativeServices & { supervisor?: UnitHealth };
  /** The Mac host's own node (tailscale-node.ts): absent while its switch is off. */
  tailscale?: TailscaleHealth;
  /** The host's own certificate's remaining days (host-health.ts): absent when it cannot be read. */
  certExpiry?: number;
  /** The host's umask (host-health.ts), four octal digits. */
  umask?: string;
  /** A Mac without the Xcode command line tools (host-health.ts). */
  xcodeToolsMissing?: true;
  /** Each AIHub connection's name by its profile (设置 › AIHub › 连接). */
  connections?: ReadonlyMap<string, string>;
  /** The harnesses' Node (host-health.ts). */
  harnessNode?: HarnessNodeHealth;
  /** The built-in skills sessions do not get from this host; absent when they get all of them. */
  skills?: SkillProblem[];
  /**
   * The Linux app's own computer (polyforgeClient.linuxSandbox, the desktop's shared/linux-sandbox.ts): whether the
   * system restricts user namespaces, whether the app's AppArmor profile is installed, and the command that installs
   * it; injected by the desktop, absent without the app's bridge.
   */
  linuxSandbox?: LinuxSandboxHealth;
};

const open = (label: string, page: SettingsPage, target?: SettingsTarget): HealthAction =>
  ({ kind: 'open', label, page, ...(target ? { target } : {}) });
const copy = (text: string): HealthAction => ({ kind: 'copy', label: '复制命令', text });
const actions = {
  connections: open('打开连接', 'cells'),
  workspaces: open('打开工作空间', 'workspaces'),
  identity: open('去设置', 'github', { section: 'identity' }),
};

const statusOrder: Record<HealthStatus, number> = { fail: 0, warn: 1, pass: 2, skip: 3 };
const groupOrder: HealthGroup[] = ['host', 'workspace'];
const harnessName = (name: string) => isCandidateHarness(name) ? harnessFacts[name].displayName : name;
const originTitles: Record<HealthOrigin['id'], string> = { npm: 'npm 源', github: 'GitHub' };
/** doctor's words with 连接 for `Cell` (a page never says Cell). */
const pageWords = (text: string) => text.replace(/\bCells?\b/g, '连接');

/** The first command a hint names in backquotes (a repository's install hint, a doctor fix). */
function hintCommand(hint: string | undefined): string | undefined {
  for (const [, command] of (hint ?? '').matchAll(/`([^`]+)`/g)) if (!command!.startsWith('[')) return command;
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


function commandPathPart(item: DoctorItem, index: number): HealthPart {
  const base = { id: `${item.name}:${index}`, title: item.name, status: item.status };
  if (item.status === 'pass') return { ...base, summary: item.detail ? `找得到：${item.detail}` : '找得到。' };
  return { ...base, summary: `步骤的 PATH 上找不到 ${item.name}。`, action: open('设置命令路径', 'workstation', { section: 'advanced' }) };
}

function doctorRows(report: HealthReport, input: HealthInputs): HealthRow[] {
  return report.checks.map(check => {
    const entry = doctorPresentation(check.name, check.status, check.detail);
    let summary = entry.summary;
    let action = entry.action ? actions[entry.action] : undefined;
    let parts: HealthPart[] | undefined;
    if (check.items && (check.name === 'host prerequisites' || check.name === 'daemon command path')) {
      parts = check.items.map((item, index) => check.name === 'host prerequisites' ? prerequisitePart(item, index) : commandPathPart(item, index));
      const unmet = parts.filter(part => part.status !== 'pass').length;
      if (unmet) {
        summary = check.name === 'host prerequisites' ? `有 ${unmet} 个工具没装好，逐项见下。` : `步骤的 PATH 上有 ${unmet} 个工具找不到，逐项见下。`;
        action = undefined;
      }
    }
    // What scratch/keep takes (doctor's items): the owner's to delete, no warning.
    const keep = check.name === 'workspace scratch' && check.items?.[0]?.detail;
    if (keep) summary = `${summary.replace(/。?$/, '。')}长期目录 scratch/keep 占 ${formatBytes(Number(keep))}，不会自动清。`;
    if (check.name === 'repository checks' && check.items) {
      summary = `有 ${check.items.length} 个仓库没写自己的检查：${check.items.map(item => item.name).join('、')}。工单只跑默认的几条。在会话里说「接入这个项目」就能写好。`;
    }
    const named = check.cell && check.cell !== 'default' ? input.connections?.get(check.cell) ?? check.cell : undefined;
    return { id: `doctor:${check.name}:${check.cell ?? ''}`, check: { name: check.name, ...(check.cell ? { cell: check.cell } : {}) },
      group: entry.group, title: entry.title, status: check.status, summary,
      ...(check.detail ? { detail: pageWords(check.detail) } : {}), ...(named ? { connection: `连接 ${pageWords(named)}` } : {}),
      ...(action ? { action } : {}), ...(parts ? { parts } : {}) };
  });
}

export const needsCare = (row: HealthRow) => row.status === 'fail' || row.status === 'warn';

/** The rows of one title on one connection as one: the heaviest status, every sentence of what is wrong, and each one's own words. */
function merged(rows: readonly HealthRow[]): HealthRow[] {
  return [...Map.groupBy(rows, row => `${row.title}\n${row.check?.cell ?? ''}`).values()].map(group => {
    if (group.length === 1) return group[0]!;
    const heaviest = worstFirst(group)[0]!;
    const wrong = group.filter(needsCare);
    const action = wrong.find(row => row.action)?.action;
    return { ...group[0]!, status: heaviest.status, summary: wrong.map(row => row.summary).join('') || heaviest.summary, action,
      detail: group.map(row => row.check ? `${row.check.name}：${row.detail ?? ''}` : row.summary).join('\n') };
  });
}

function harnessRows(report: HealthReport): HealthRow[] {
  const entries = Object.entries(report.harnesses ?? {});
  const none = entries.length > 0 && entries.every(([, harness]) => !harness.found);
  return entries.map(([name, harness]) => {
    const install = open('去安装', 'models', { harness: name as SettingsTarget['harness'], section: 'install' });
    const title = `Harness：${harnessName(name)}`;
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
  const wants = found.requirements.map(item => `${harnessName(item.harness)} 要 ${item.range}`).join('，');
  if (!found.node || !found.version) {
    const why = found.node ? found.error ?? `${found.node} 不能运行。` : 'PATH 上没有 Node.js。';
    return { ...base, status: found.requirements.length ? 'fail' : 'warn',
      summary: `${why}${wants ? `${wants}。` : 'Pi 和 Claude Code 要用 PATH 上的 node 和 npm 安装和运行。'}${install}` };
  }
  const where = `${found.version}（${found.node}）${found.npm ? '' : '，没有 npm'}`;
  const unmet = found.requirements.filter(item => item.ok === false);
  if (unmet.length) {
    return { ...base, status: 'fail', summary: `PATH 上的 Node.js 是 ${where}，${unmet.map(item =>
      `${harnessName(item.harness)} 要 ${item.range}`).join('，')}。${install}` };
  }
  if (found.requirements.some(item => item.ok === undefined)) return { ...base, status: 'warn', summary: `Node.js ${where}；${wants}，有的范围读不懂。${install}` };
  if (!found.npm) return { ...base, status: 'warn', summary: `Node.js ${where}：装或更新 Harness 要用 npm。${install}` };
  return { ...base, status: 'pass', summary: `Node.js ${where}${wants ? `，满足 ${wants}` : ''}。` };
}

/** The built-in skills sessions do not get: one it could not link 需要处理, the owner's own copy in its place 提醒. */
function skillsRow(problems: SkillProblem[]): HealthRow {
  const named = (outcome: SkillProblem['outcome']) => {
    const found = problems.filter(problem => problem.outcome === outcome);
    return [...new Set(found.map(({ skill }) => skill))].map(name =>
      `${name}（${found.filter(({ skill }) => skill === name).map(({ place }) => place).join('、')}）`).join('、');
  };
  const failed = named('failed');
  const kept = named('kept');
  return { id: 'session-skills', group: 'host', title: '内置 skill', status: failed ? 'fail' : 'warn', summary:
    (failed && `会话用不了内置的：${failed}。请检查这些文件夹能否写入，再重启主机。`) +
    (kept && `会话用的是你自己的，不是内置的：${kept}。移走后重启主机，就会用内置的。`) };
}

const holdText: Record<HealthDisk['holds'][number], string> = { state: '状态目录', install: '安装目录', workspace: '工作空间' };

/** A disk: above 70% used 提醒, from 95% 需要处理 (df's share: used of used + available). `alone`: the host's directories are all on it. */
function diskRow({ holds, usedBytes, availableBytes }: HealthDisk, index: number, alone: boolean): HealthRow {
  const share = usedBytes + availableBytes > 0 ? usedBytes / (usedBytes + availableBytes) : 0;
  const status: HealthStatus = share >= 0.95 ? 'fail' : share > 0.7 ? 'warn' : 'pass';
  return { id: `disk:${index}`, group: 'host', title: alone ? '磁盘' : `磁盘（${holds.map(hold => holdText[hold]).join('、')}）`, status,
    summary: `已用 ${Math.floor(share * 100)}%（${formatBytes(usedBytes)}，剩 ${formatBytes(availableBytes)}）。${status === 'pass' ? '' : '请检查剩余空间。'}` };
}

const unitStateText: Record<UnitHealth['active'], string> = {
  active: '运行中', inactive: '未运行', failed: '失败', transitioning: '切换中', 'not-found': '未找到', unknown: '状态未知',
};

const unknownUnit: UnitHealth = { active: 'unknown', enabled: null };

function servicesRow({ supervisor = unknownUnit, aihub, station, hold, unfinished }: NativeServices & { supervisor?: UnitHealth }): HealthRow {
  const units = [supervisor, aihub, station];
  const fail = units.some(unit => unit.enabled === false || ['inactive', 'failed', 'not-found'].includes(unit.active));
  const healthy = hold === false && unfinished === false && units.every(unit => unit.active === 'active' && unit.enabled !== false);
  const state = ({ active, enabled }: UnitHealth) => `${unitStateText[active]}${enabled === true ? '、已启用' : enabled === false ? '、未启用' : ''}`;
  const flags = `hold：${hold === true ? '存在' : hold === false ? '无' : '未知'}；主机操作：${unfinished === true ? '未完成' : unfinished === false ? '无未完成操作' : '未知'}。`;
  return { id: 'native-services', group: 'host', title: '服务', status: fail ? 'fail' : healthy ? 'pass' : 'warn',
    summary: `看管进程：${state(supervisor)}；AIHub：${state(aihub)}；Station：${state(station)}。${flags}${healthy ? '' : '请在 Polyforge 里点「检查」查看或启动主机。'}` };
}

/** The Mac host's own node, one sentence per state (no systemd unit names: the app starts it, not a unit). */
const tailscaleText: Record<TailscaleHealth, string> = {
  unavailable: '无法读取内置 Tailscale 节点的状态。',
  'signed-out': '内置 Tailscale 节点尚未登录。',
  'not-running': '内置 Tailscale 节点尚未运行或等待批准。',
  'no-certificate': '内置 Tailscale 节点已运行，但 tailnet 未启用 HTTPS 证书域名。',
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

/** Without the command line tools macOS's git is a stub: every step and the AIHub's git fail. */
const xcodeToolsRow: HealthRow = { id: 'xcode-tools', group: 'host', title: 'Xcode 命令行工具', status: 'fail',
  summary: '没有安装 Xcode 命令行工具，git 用不了；在终端运行 xcode-select --install。', action: copy('xcode-select --install') };

/** The computer running the Linux app: without the profile on a restricting system the app's next start fails. */
function linuxSandboxRow({ restricted, profile, command }: LinuxSandboxHealth): HealthRow {
  const row = { id: 'linux-sandbox', group: 'host', title: '此电脑的应用沙盒' } as const;
  if (!restricted) return { ...row, status: 'pass', summary: '无需额外配置。' };
  if (profile) return { ...row, status: 'pass', summary: 'AppArmor 配置已安装。' };
  return { ...row, status: 'warn', detail: command, action: copy(command),
    summary: '缺少 Polyforge 的 AppArmor 配置，应用下次会启动不了；请在终端运行复制的命令（需 sudo）。' };
}

/** The Linux app's own computer as the health row needs it (shared/linux-sandbox.ts): the state and the command its fix copies. */
export type LinuxSandboxHealth = { restricted: boolean; profile: boolean; command: string };

/** The host's own certificate: in its last 60 days a 提醒 to rotate it, since the phones trust it as installed. */
const certAfterRotate = '之后各设备要重新配对或重装证书。';
function certExpiryRow(days: number | undefined): HealthRow | undefined {
  if (days === undefined || days > 60) return undefined;
  const issue = `请用「修改对外地址 / 轮换证书」重新生成；${certAfterRotate}`;
  return { id: 'host-cert', group: 'host', title: '主机的 HTTPS 证书', status: days > 0 ? 'warn' : 'fail',
    summary: days > 0 ? `还剩 ${days} 天过期，${issue}` : `已过期，${issue}` };
}

/** Every row of a check, in the page's order: by block, then 需要处理, 提醒, 正常, 未检查, as given within each. */
export function healthRows(input: HealthInputs): HealthRow[] {
  // The units before doctor's: in the row they share, their sentence stands when all is well.
  const rows = merged([...(input.services ? [servicesRow(input.services)] : []), ...(input.doctor ? doctorRows(input.doctor, input) : [])]);
  if (input.doctor) rows.push(...harnessRows(input.doctor));
  if (input.harnessNode) rows.push(harnessNodeRow(input.harnessNode));
  if (input.skills?.length) rows.push(skillsRow(input.skills));
  if (input.tailscale) rows.push({ id: 'native-tailscale', title: '内置 Tailscale 节点', group: 'host',
    status: input.tailscale === 'serving' ? 'pass' : 'warn', summary: tailscaleText[input.tailscale] });
  const cert = certExpiryRow(input.certExpiry);
  if (cert) rows.push(cert);
  rows.push(...(input.disks ?? []).map((disk, index, all) => diskRow(disk, index, all.length === 1)));
  if (input.umask) rows.push(umaskRow(input.umask));
  if (input.xcodeToolsMissing) rows.push(xcodeToolsRow);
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

/** 需要处理, 提醒, 正常, 未检查, each as given. */
export const worstFirst = (rows: readonly HealthRow[]) => [...rows].sort((a, b) => statusOrder[a.status] - statusOrder[b.status]);

/**
 * The phone's cards: 需要处理 and 提醒 only, each with a page to go to — a command to copy stays on the desktop; a row's
 * parts that need care, likewise.
 */
export function phoneRows(rows: readonly HealthRow[]): HealthRow[] {
  const jump = (action?: HealthAction) => action?.kind === 'open' ? { action } : {};
  return rows.filter(needsCare).map(({ action, parts, ...row }) => ({
    ...row, ...jump(action),
    ...(parts ? { parts: parts.filter(part => part.status !== 'pass').map(({ action: own, ...part }) => ({ ...part, ...jump(own) })) } : {}),
  }));
}
