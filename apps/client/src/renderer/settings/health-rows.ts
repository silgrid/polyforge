// 设置 › 主机 › 健康检查's rows: pf doctor's rows as they are judged (workstation/service/host-health.ts runs
// `pf --json doctor`) with a Chinese title, one of 2 blocks (主机 or 工作空间, by what the check reads), one sentence and
// the fix a row offers, and the states other settings pages already read from their own routes (system packages, the
// host image, the built-in AIHub, the container engine, remote access, the download origins) plus what the check read
// itself (the state volume's disk, the container network, the host's umask), and the Linux app's own computer (the
// AppArmor profile its Chromium sandbox needs where user namespaces are restricted). Nothing is judged again here: a row's
// status is the one doctor or that route gave (the disk's 70% and 95% are this page's). A doctor row with items (its
// tools) lists them as parts, each with its own fix: a language toolchain → 开发环境's 开发工具, a command its hint names →
// 复制命令, a tool Ubuntu's packages bring → 系统软件包 where this host installs them, any other its hint in the
// sentence. doctorTable holds every check of doctor's report.ts (health-rows.test.ts reads them and fails on a drift).
// 清理's confirmation says the prune covers every connection. doctor's own English words stay under 「原文」, `Cell`
// said as 连接.
import { aihubReason } from '../../shared/bundle-update-reasons.ts';
import type { HostAihub } from '@polyforge/shared';
import { formatBytes } from '../format.ts';
import { linuxSandboxCommand } from '../../shared/linux-sandbox.ts';
import type { LinuxSandbox } from '../../shared/linux-sandbox.ts';
import type { ContainerNetwork, DoctorItem, DoctorStatus, HarnessNodeHealth, HealthDisk, HealthOrigin, HealthReport, NativeServices, PruneTarget, SystemPackagesView, TailscaleHealth, UnitHealth } from './health-client.ts';
import type { HostImageCheck } from './host-image-client.ts';
import type { SettingsComponentsCheck, SettingsPage, SettingsTarget } from './types.ts';

export type HealthStatus = DoctorStatus;
/** The 2 blocks, in the page's order. */
export type HealthGroup = 'host' | 'workspace';
export const healthGroups: Record<HealthGroup, string> = { host: '主机', workspace: '工作空间' };
export const healthStatusText: Record<HealthStatus, string> = { fail: '需要处理', warn: '提醒', pass: '正常', skip: '未检查' };
export type HealthAction =
  | { kind: 'open'; label: string; page: SettingsPage; target?: SettingsTarget }
  | { kind: 'reinstall'; label: '全部重装' }
  | { kind: 'copy'; label: '复制命令'; text: string }
  /** 清理: doctor's own prune, after a confirmation saying what goes and that it cannot be undone. */
  | { kind: 'prune'; label: '清理'; target: PruneTarget; confirm: string }
  /** 加入清单: what apt installed outside the list goes on it (no apt runs). */
  | { kind: 'adopt'; label: '加入清单'; names: string[] }
  /** 加入主机清单: apt installs what a repository declares and the host lacks, then the names go on the owner's list. */
  | { kind: 'install'; label: '加入主机清单'; names: string[] };
/** One part of a row (a doctor item: one tool; a source of system packages), with its own sentence and fix. */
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
  containerNetwork?: ContainerNetwork;
  native?: true;
  services?: NativeServices;
  tailscale?: TailscaleHealth;
  installDisk?: HealthDisk;
  /** The host's umask (host-health.ts), four octal digits. */
  umask?: string;
  packages?: SystemPackagesView;
  image?: HostImageCheck;
  /** Why the channel's image could not be read. */
  imageError?: string;
  aihub?: HostAihub;
  /** The host's last update check (GET /api/settings/components): `space` when a newer release found no room. */
  bundle?: SettingsComponentsCheck;
  containers?: { state: string; enabled: boolean; message?: string };
  remote?: { state: string; enabled: boolean; reason?: string };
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
const prune = (target: PruneTarget, what: string): HealthAction =>
  ({ kind: 'prune', label: '清理', target,
    confirm: `${what}对此主机所有连接的工作空间都生效，不只是点的这一行。主机会运行 pf doctor --prune-${target}，并列出删掉的每个路径。删除后不能恢复。` });
const environment = open('打开开发环境', 'environment');
const devTools = open('打开开发工具', 'environment', { section: 'dev-tools' });
const connections = open('打开连接', 'cells');
const workspaces = open('打开工作空间', 'workspaces');
const systemPackages = open('去装系统软件包', 'environment', { section: 'system-packages' });

/** pf doctor's rows by name (report.ts's check names); a row this table does not know keeps its own name, in 主机. */
export const doctorTable: Record<string, Entry> = {
  'pf build': { title: 'Polyforge 版本', group: 'host' },
  'daemon socket': { title: '执行引擎', group: 'host', fix: { fail: '执行引擎没有回答。主机的引导程序会自动重启它，稍后再检查。' } },
  'config reload': { title: '配置热加载', group: 'host', fix: { warn: '配置文件的改动没有生效，见原文。' } },
  config: { title: '主机配置文件', group: 'host', fix: { fail: '配置文件读不出来，依赖它的检查都跳过了，见原文。' } },
  python3: { title: 'Python 3（步骤脚本用）', group: 'host', fix: { fail: '步骤脚本要 Python 3.12 或更新版本，修法见原文。' } },
  'null device': { title: '/dev/null', group: 'host', fix: { fail: '/dev/null 不再是空设备。重建主机容器即可恢复，原地修复的命令见原文。' } },
  'audit tools': { title: '依赖审计工具', group: 'host', fix: { warn: '缺少依赖审计用的 npm 或 govulncheck，完整门禁的依赖审计会失败。' },
    action: devTools },
  'daemon command path': { title: '步骤的 PATH', group: 'host', fix: { warn: '步骤的 PATH 上找不到某些工具，修法（pf config 命令）见原文。' },
    action: devTools },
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
  'workspace scratch': { title: '临时目录', group: 'host', fix: { warn: '临时目录里有过期或放错位置的内容。' },
    action: prune('scratch', '删除各工作空间 scratch/ 里过期的批次（raw 超过 3 天，tasks、sessions 超过 14 天）；放错位置的内容只列出、不删。') },
  'capsule retention': { title: '胶囊保留', group: 'workspace', fix: { warn: '有可以精简的旧胶囊。' },
    action: prune('capsules', '精简已收尾超过 14 天的胶囊（只留 artifacts/ 和 capsule.json），删除已失败或取消的旧现场和它们的 git 目录；有未推送改动的保留。') },
  'rebuildable artifacts': { title: '可重建产物', group: 'workspace', fix: { warn: '已结束的工单里有可以删掉的构建产物。' },
    action: prune('rebuildables', '删除已结束工单的胶囊里、仓库声明可重建的构建产物目录；产物、提交和 git 状态不动。') },
  'disk watermark': { title: '磁盘用量', group: 'host', fix: { warn: '磁盘用量超过 70%，或有目录读不出来，见原文。' } },
};

const statusOrder: Record<HealthStatus, number> = { fail: 0, warn: 1, pass: 2, skip: 3 };
const groupOrder = Object.keys(healthGroups) as HealthGroup[];
const harnessNames: Record<string, string> = { pi: 'Pi', claude: 'Claude Code' };
const originTitles: Record<HealthOrigin['id'], string> = { ubuntu: 'Ubuntu 软件源', npm: 'npm 源', github: 'GitHub', channel: 'Polyforge 更新频道' };
/** doctor's words with 连接 for `Cell` (a page never says Cell). */
const pageWords = (text: string) => text.replace(/\bCells?\b/g, '连接');

/** The commands language toolchains bring: 开发环境's 开发工具 is where the owner installs them. */
const languageTools = new Set(['go', 'gofmt', 'rust', 'cargo', 'rustc', 'rustfmt', 'rustup', 'clippy', 'cargo-clippy', 'cargo-fmt',
  'clippy-driver', 'node', 'npm', 'npx', 'corepack', 'python', 'pip', 'pip3', 'java', 'javac', 'jar']);
/** Commands Ubuntu's packages bring (系统软件包 installs them): only these point there. */
const ubuntuTools = new Set(['gcc', 'g++', 'cc', 'c++', 'make', 'cmake', 'ninja', 'pkg-config', 'autoconf', 'automake', 'libtool', 'clang',
  'protoc', 'jq', 'curl', 'wget', 'zip', 'unzip', 'rsync', 'sqlite3', 'psql', 'mysql', 'redis-cli', 'bison', 'flex', 'patch', 'xz', 'zstd',
  'shellcheck', 'graphviz', 'dot', 'ffmpeg', 'git-lfs', 'python3']);

/** The first command a hint names in backquotes (a repository's install hint, a doctor fix). */
function hintCommand(hint: string | undefined, prefix = ''): string | undefined {
  for (const [, command] of (hint ?? '').matchAll(/`([^`]+)`/g)) if (command!.startsWith(prefix) && !command!.startsWith('[')) return command;
}

/** A host prerequisite's part: its repo (the subject's name before its workspace), its sentence and its fix. */
function prerequisitePart(item: DoctorItem, index: number, input: HealthInputs): HealthPart {
  const repo = item.subject?.replace(/ \(.*\)$/, '');
  const base = { id: `${item.subject ?? ''}:${item.name}:${index}`, title: repo ? `${item.name}（${repo}）` : item.name, status: item.status };
  if (item.status === 'pass') return { ...base, summary: item.detail ? `已装好：${item.detail}` : '已装好。' };
  const summary = `${repo ? `${repo} 要求的 ` : ''}${item.name} 没装好。`;
  const command = hintCommand(item.hint);
  if (command) return { ...base, summary, action: copy(command) };
  // No command to copy: the repository's own hint, and the page where such a tool is installed.
  const said = item.hint ? `${summary}提示：${item.hint}` : summary;
  if (languageTools.has(item.name)) return { ...base, summary: said, action: devTools };
  return { ...base, summary: said, ...(input.packages?.support === 'ok' && ubuntuTools.has(item.name) ? { action: systemPackages } : {}) };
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
      parts = check.items.map((item, index) => check.name === 'host prerequisites' ? prerequisitePart(item, index, input) : commandPathPart(item, index));
      const unmet = parts.filter(part => part.status !== 'pass').length;
      if (unmet) {
        summary = check.name === 'host prerequisites' ? `有 ${unmet} 个工具没装好，逐项见下。` : `步骤的 PATH 上有 ${unmet} 个工具找不到，逐项见下。`;
        action = undefined;
      }
    } else if (check.name === 'host prerequisites' && check.status === 'fail' && input.packages) {
      // An older pf's report (no items): 系统软件包 where this host installs them, else why it cannot.
      if (input.packages.support === 'ok') action = systemPackages;
      else if (input.packages.message) summary = `${summary}${input.packages.message}`;
    }
    if (input.native) {
      if (action?.kind === 'prune') action = undefined;
      if (bad && check.name === 'null device') summary = '/dev/null 不再是空设备，请在系统中检查设备，见原文。';
      if (bad && check.name === 'daemon socket') summary = '执行引擎没有回答，请检查主机服务。';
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
 * (or there is none), 提醒 with no node and no harness yet or a range the host could not read; each offers the Harness page,
 * whose 「安装 Node.js」 installs the default LTS.
 */
function harnessNodeRow(found: HarnessNodeHealth): HealthRow {
  const base = { id: 'harness-node', group: 'host' as const, title: 'Harness 用的 Node.js',
    action: open('去 Harness', 'models', { section: 'install' }) };
  const wants = found.requirements.map(item => `${harnessNames[item.harness] ?? item.harness} 要 ${item.range}`).join('，');
  if (!found.node || !found.version) {
    const why = found.node ? found.error ?? `${found.node} 不能运行。` : 'PATH 上没有 Node.js。';
    return { ...base, status: found.requirements.length ? 'fail' : 'warn',
      summary: `${why}${wants ? `${wants}。` : 'Pi 和 Claude Code 要用 PATH 上的 node 和 npm 安装和运行。'}` };
  }
  const where = `${found.version}（${found.node}）${found.npm ? '' : '，没有 npm'}`;
  const unmet = found.requirements.filter(item => item.ok === false);
  if (unmet.length) {
    return { ...base, status: 'fail', summary: `PATH 上的 Node.js 是 ${where}，${unmet.map(item =>
      `${harnessNames[item.harness] ?? item.harness} 要 ${item.range}`).join('，')}。` };
  }
  if (found.requirements.some(item => item.ok === undefined)) return { ...base, status: 'warn', summary: `Node.js ${where}；${wants}，有的范围读不懂。` };
  if (!found.npm) return { ...base, status: 'warn', summary: `Node.js ${where}：装或更新 Harness 要用 npm。` };
  const { action: _action, ...pass } = base;
  return { ...pass, status: 'pass', summary: `Node.js ${where}${wants ? `，满足 ${wants}` : ''}。` };
}

const reinstall = { kind: 'reinstall', label: '全部重装' } as const;
const sourceTitles = { default: '默认列表', list: '主机清单' } as const;

/**
 * 默认列表 and 主机清单 as parts, each with what the container lacks and 全部重装 (which installs every missing name of
 * the union) while nothing installs; a name the default list holds counts there only. None when dpkg could not be read.
 */
function sourceParts(packages: SystemPackagesView): HealthPart[] {
  if (packages.queryError) return [];
  const offer = packages.support === 'ok' && packages.job?.state !== 'running';
  return (['default', 'list'] as const).flatMap(source => {
    const own = packages.packages.filter(row => row.source === source);
    if (!own.length) return [];
    const missing = own.filter(row => !row.installed).map(row => row.name);
    const base = { id: `source:${source}`, title: sourceTitles[source] };
    return [missing.length ? { ...base, status: 'fail' as const, summary: `缺少：${missing.join('、')}。`, ...(offer ? { action: reinstall } : {}) }
      : { ...base, status: 'pass' as const, summary: `${own.length} 个都已装好。` }];
  });
}

function packagesRows(packages: SystemPackagesView): HealthRow[] {
  const rows: HealthRow[] = [];
  if (packages.unlisted?.length) {
    rows.push({ id: 'system-packages-unlisted', group: 'host', title: '清单外的包', status: 'warn',
      summary: `终端里用 apt 装过、清单里没有：${packages.unlisted.join('、')}。容器重建后它们会没有；加入清单后会自动装回。`,
      action: { kind: 'adopt', label: '加入清单', names: [...packages.unlisted] } });
  }
  if (packages.gh && !packages.gh.ready) {
    rows.push({ id: 'system-packages-gh', group: 'host', title: 'gh（GitHub 命令行）', status: 'warn',
      summary: `默认列表里的 gh 没有装好：${packages.gh.error ?? '原因见主机日志。'}`, action: open('去装 gh', 'github') });
  }
  const declared = declaredRow(packages);
  if (declared) rows.push(declared);
  const hosted = packages.packages.filter(row => row.source !== 'repo');
  if (!hosted.length && !packages.startup) return rows;
  const parts = sourceParts(packages);
  const base = { id: 'system-packages', group: 'host' as const, title: '系统软件包', ...(parts.length ? { parts } : {}) };
  const startup = packages.startup;
  const reasonText: Record<string, string> = {
    'supervisor-pending': 'Bundle 控制 socket 尚未就绪，等待启动器完成健康探测。',
    'not-supervised': '此主机不由 Bundle 引导程序运行，不能安装系统软件包。',
    'not-root': '装系统软件包需要以 root 运行的主机。',
    platform: '此主机的平台不能安装系统软件包。',
    'not-ubuntu': '主机系统不是带 Ubuntu 软件源签名的 Ubuntu，不能安装系统软件包。',
    'auto-off': '主机启动后自动重装已关闭。',
    'empty-list': '系统软件包清单为空。',
    'already-installed': '清单中的系统软件包都已安装。',
    'query-failed': '无法确认清单中缺少哪些系统软件包，未执行自动重装。',
  };
  const reason = startup?.reason ? reasonText[startup.reason] : undefined;
  const failedDetail = packages.job?.state === 'failed' && packages.job.detail ? { detail: packages.job.detail } : {};
  // The default list's apt part missing keeps the host's engine from starting: no work is claimed until it is there.
  if (packages.components) {
    return [{ ...base, status: packages.job?.state === 'running' ? 'warn' : 'fail', summary: packages.components.message, ...failedDetail }, ...rows];
  }
  if (packages.job?.state === 'running') return [{ ...base, status: 'warn', summary: `正在重装：${packages.job.names.join('、')}。` }, ...rows];
  if (packages.job?.state === 'failed' && packages.job.trigger === 'start' && startup?.state === 'failed') {
    return [{ ...base, status: 'fail', summary: `启动后的自动重装没有成功：${packages.job.error ?? '请到开发环境查看安装记录。'}`, ...failedDetail,
      ...(packages.support === 'ok' && !parts.some(part => part.action) ? { action: reinstall } : {}) }, ...rows];
  }
  if (startup?.state === 'waiting') return [{ ...base, status: 'warn', summary: `自动重装尚未执行：${reason ?? '等待启动条件满足。'}` }, ...rows];
  if (startup?.state === 'checking') return [{ ...base, status: 'warn', summary: '正在检查清单中的系统软件包。' }, ...rows];
  if (startup?.state === 'failed') return [{ ...base, status: 'fail', summary: `自动重装未能开始：${reason ?? '请查看主机日志。'}` }, ...rows];
  if (startup?.state === 'skipped' && startup.reason !== 'already-installed') {
    return [{ ...base, status: startup.reason === 'auto-off' || startup.reason === 'empty-list' ? 'skip' : 'warn',
      summary: `自动重装未执行：${reason ?? '请查看主机日志。'}` }, ...rows];
  }
  if (packages.support === 'not-root') return [{ ...base, status: 'warn', summary: packages.message ?? reasonText['not-root']! }, ...rows];
  if (packages.support === 'unsupported') return [{ ...base, status: 'warn',
    summary: `自动重装未执行：${reasonText[packages.reason ?? ''] ?? '此主机暂不能安装系统软件包。'}` }, ...rows];
  if (packages.queryError) return [{ ...base, status: 'warn', summary: packages.queryError }, ...rows];
  const missing = hosted.filter(row => !row.installed).length;
  if (!missing) return [{ ...base, status: 'pass', summary: `默认列表和主机清单的 ${hosted.length} 个都已装好。` }, ...rows];
  const failed = packages.job?.state === 'failed' && packages.job.error
    ? `${packages.job.trigger === 'start' ? '启动后的自动重装' : '上次安装'}没有成功：${packages.job.error}` : '';
  return [{ ...base, status: 'fail', summary: `容器里缺少 ${missing} 个，逐项见下。${failed}`, ...failedDetail }, ...rows];
}

/**
 * 仓库声明的系统软件包 (工作空间): one part per declaring repository (`<workspace>/<repo>`), its missing names and
 * 加入主机清单 for those no host list holds yet — what a list holds already is 全部重装's, in 主机's 系统软件包.
 */
function declaredRow(packages: SystemPackagesView): HealthRow | undefined {
  if (!packages.declared?.length) return;
  const base = { id: 'declared-packages', group: 'workspace' as const, title: '仓库声明的系统软件包' };
  if (packages.queryError) return { ...base, status: 'warn', summary: packages.queryError };
  const rows = new Map(packages.packages.map(row => [row.name, row]));
  const offer = packages.support === 'ok' && packages.job?.state !== 'running';
  const parts = packages.declared.map((entry): HealthPart => {
    const part = { id: `declared:${entry.repo}`, title: entry.repo };
    if ('error' in entry) return { ...part, status: 'warn', summary: `声明读不出来：${entry.error}` };
    const missing = entry.names.filter(name => !rows.get(name)?.installed);
    if (!missing.length) return { ...part, status: 'pass', summary: `声明的 ${entry.names.length} 个都已装好。` };
    const adding = missing.filter(name => rows.get(name)?.source === 'repo');
    const listed = missing.filter(name => !adding.includes(name));
    return { ...part, status: 'fail',
      summary: `缺少：${missing.join('、')}。${listed.length ? `其中 ${listed.join('、')} 已在主机的列表里，由「主机」块的系统软件包装回。` : ''}`,
      ...(offer && adding.length ? { action: { kind: 'install', label: '加入主机清单', names: adding } as const } : {}) };
  });
  const lacking = parts.filter(part => part.status === 'fail').length;
  if (lacking) {
    const cannot = packages.support === 'ok' ? '' : '此主机不能装系统软件包，原因见「主机」块的系统软件包。';
    return { ...base, status: 'fail', summary: `有 ${lacking} 个仓库缺系统软件包，逐项见下。${cannot}`, parts };
  }
  if (parts.some(part => part.status === 'warn')) return { ...base, status: 'warn', summary: '有仓库的声明读不出来，逐项见下。', parts };
  return { ...base, status: 'pass', summary: `${parts.length} 个仓库声明的都已装好。`, parts };
}

/** The state volume's disk: above 70% used 提醒, from 95% 需要处理 (df's share: used of used + available). */
function diskRow(disk: HealthDisk, kind: 'legacy' | 'state' | 'install'): HealthRow {
  const share = disk.usedBytes + disk.availableBytes > 0 ? disk.usedBytes / (disk.usedBytes + disk.availableBytes) : 0;
  const status: HealthStatus = share >= 0.95 ? 'fail' : share > 0.7 ? 'warn' : 'pass';
  const tail = kind !== 'legacy' ? (status === 'pass' ? '' : '请检查剩余空间。') :
    status === 'fail' ? '快满了：满了以后主机写不进会话和设置。' : status === 'warn' ? '会话、记录和容器引擎的数据都在这里。' : '';
  return { id: kind === 'install' ? 'install-disk' : 'state-disk', group: 'host',
    title: kind === 'install' ? '安装目录磁盘' : kind === 'state' ? '状态目录磁盘' : '状态卷磁盘', status,
    summary: `已用 ${Math.floor(share * 100)}%（${formatBytes(disk.usedBytes)}，剩 ${formatBytes(disk.availableBytes)}）${kind === 'legacy' ? `，在 ${disk.path}` : ''}。${tail}` };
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

/**
 * The umask terminals, sessions and steps inherit: 提醒 when it takes the read bit from the group or others, since images
 * built, archives packed and files handed to containers on the host then fail to read them.
 */
function umaskRow(umask: string, native?: true): HealthRow {
  const mask = Number.parseInt(umask, 8);
  const octal = (mode: number) => (mode & ~mask).toString(8);
  const hidden = (mask & 0o044) !== 0;
  const modes = `新建的文件是 ${octal(0o666)}、文件夹是 ${octal(0o777)}`;
  return { id: 'umask', group: 'host', title: '新建文件的权限', status: hidden ? 'warn' : 'pass',
    summary: native ? `${modes}（umask ${umask}）。${hidden ? '请检查组和其他用户所需的读权限。' : ''}`
      : hidden ? `${modes}，别的用户和容器读不到（umask ${umask}）：在主机里构建镜像、打包，或把文件交给容器时可能失败。`
      : `${modes}，别的用户和容器读得到（umask ${umask}）。` };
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

function componentRows(input: HealthInputs): HealthRow[] {
  const rows: HealthRow[] = [];
  if (input.image) {
    const latest = input.image.latest?.version;
    rows.push(input.image.update.available
      ? { id: 'image', group: 'host', title: '主机镜像', status: 'warn',
        summary: latest ? `有新的主机镜像 ${latest}。` : '有新的主机镜像。', action: open('去升级', 'workstation') }
      : { id: 'image', group: 'host', title: '主机镜像', status: 'pass', summary: '已是最新。' });
  } else if (input.imageError) {
    rows.push({ id: 'image', group: 'host', title: '主机镜像', status: 'skip', summary: '未检查：读不到分发频道，见原文。', detail: input.imageError });
  }
  const { aihub } = input;
  if (aihub?.supported && aihub.enabled) {
    const title = '内置 AIHub';
    if (aihub.state === 'running') rows.push({ id: 'aihub', group: 'host', title, status: 'pass', summary: '运行中。' });
    else if (aihub.state === 'starting') rows.push({ id: 'aihub', group: 'host', title, status: 'warn', summary: '正在启动。' });
    else rows.push({ id: 'aihub', group: 'host', title, status: 'fail',
      summary: aihub.reason ? aihubReason(aihub.reason) : '已开启，但没有在运行。', action: connections });
  }
  const { containers } = input;
  if (containers?.enabled && containers.state !== 'running') {
    const moving = containers.state === 'installing' || containers.state === 'starting';
    rows.push({ id: 'containers', group: 'host', title: '容器引擎', status: moving ? 'warn' : 'fail',
      summary: moving ? '正在安装或启动。' : containers.message ?? '已开启，但没有在运行。', action: environment });
  }
  const { remote } = input;
  if (remote?.enabled && remote.state !== 'connected' && remote.state !== 'off') {
    const waiting = remote.state.startsWith('waiting-') || remote.state === 'installing' || remote.state === 'starting';
    rows.push({ id: 'remote', group: 'host', title: '对外访问', status: waiting ? 'warn' : 'fail',
      summary: waiting ? '还在等待登录、批准或启动。' : '已开启，但没有连上。', action: open('打开对外访问', 'remote') });
  }
  return rows;
}

/** Every row of a check, in the page's order: by block, then 需要处理, 提醒, 正常, 未检查, as given within each. */
export function healthRows(input: HealthInputs): HealthRow[] {
  const rows: HealthRow[] = [];
  if (input.doctor) rows.push(...doctorRows(input.doctor, input.native ? { ...input, packages: undefined } : input), ...harnessRows(input.doctor));
  if (input.harnessNode) {
    const row = harnessNodeRow(input.harnessNode);
    if (input.native && row.action) {
      delete row.action;
      row.summary += ' 请按 Node.js 官方说明安装或更新。';
    }
    rows.push(row);
  }
  if (input.native) {
    if (input.services) rows.push(servicesRow(input.services));
    if (input.tailscale) rows.push({ id: 'native-tailscale', title: 'Tailscale', group: 'host',
      status: input.tailscale === 'serving' ? 'pass' : 'warn', summary: tailscaleText[input.tailscale] });
  } else {
    if (input.packages) rows.push(...packagesRows(input.packages));
    rows.push(...componentRows(input));
  }
  if (input.disk) rows.push(diskRow(input.disk, input.native ? 'state' : 'legacy'));
  if (input.native && input.installDisk) rows.push(diskRow(input.installDisk, 'install'));
  const room = !input.native && input.bundle?.space;
  if (room && input.bundle) {
    rows.push({ id: 'update-space', group: 'host', title: '新版本下载', status: 'warn',
      summary: `${input.bundle.latest} 没有下载：状态卷剩 ${formatBytes(room.availableBytes)}，安装最多要 ${formatBytes(room.needBytes)}。` +
        '清理磁盘后，主机下次检查时会下载。' });
  }
  if (input.umask) rows.push(umaskRow(input.umask, input.native));
  if (input.linuxSandbox) rows.push(linuxSandboxRow(input.linuxSandbox));
  for (const origin of input.origins ?? []) {
    if (input.native && origin.id !== 'npm' && origin.id !== 'github') continue;
    rows.push({ id: `origin:${origin.id}`, group: 'host', title: originTitles[origin.id], status: origin.ok ? 'pass' : 'warn',
      summary: origin.ok ? `连得上 ${origin.host}。` : origin.message ?? `连不上 ${origin.host}。` });
  }
  const network = input.containerNetwork;
  if (!input.native && network) {
    rows.push({ id: 'container-network', group: 'host', title: '容器网络', status: network.status, summary: network.summary,
      ...(network.detail ? { detail: network.detail } : {}), ...(network.command && network.status !== 'pass' ? { action: copy(network.command) } : {}) });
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
 * The phone's list (owner 12-06: a phone does the main things): 需要处理 and 提醒 only, each with a page to go to — a
 * command to copy, a prune, a reinstall, 加入清单 or 加入主机清单 stay on the desktop; a row's parts that need care, likewise.
 */
export function phoneRows(rows: readonly HealthRow[]): HealthRow[] {
  const jump = (action?: HealthAction) => action?.kind === 'open' ? { action } : {};
  return rows.filter(row => row.status === 'fail' || row.status === 'warn').map(({ action, parts, ...row }) => ({
    ...row, ...jump(action),
    ...(parts ? { parts: parts.filter(part => part.status !== 'pass').map(({ action: own, ...part }) => ({ ...part, ...jump(own) })) } : {}),
  }));
}
