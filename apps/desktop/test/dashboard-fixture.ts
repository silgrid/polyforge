import type { Page } from '@playwright/test';
import type {
  AgentRun,
  DashboardIssue,
  DashTicket,
  Harness,
  LinkLetter,
  LinkNode,
  LinksReply,
  LinkStart,
  QuotaReply,
  QuotaRow,
  RunsReply,
  RunState,
  StartedBy,
  TaskRun,
  TasksReply,
  TeamLetter,
  TeamReply,
  TeamStart,
  TicketsReply,
  TicketWork,
  TrailReply,
  TurnRow,
  TurnsReply,
  UsageReply,
  UsageRow,
  WorkReply,
} from '@polyforge/contract';
import { harnessFacts } from '@polyforge/contract';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const DEFAULT_NOW = Date.UTC(2026, 11, 31, 6, 6, 0);

const timerNames: Record<string, string> = {
  duty: '值班汇总',
  deps: '依赖巡检',
};

const mainHarnesses: Record<string, Harness> = {
  'm-shop': 'claude',
  'm-order': 'claude',
  'm-ops': 'pi',
};

export type DashboardFixtureOptions = {
  now?: number;
  lowQuota?: boolean;
  failingTimer?: boolean;
  downHub?: string;
  oldHub?: string;
};

export type DashboardHubFixture = {
  id: string;
  name: string;
  builtin?: boolean;
  projects: string[];
  people: Record<string, string>;
  tickets: DashTicket[];
  teamPeople: TeamReply['people'];
  teamNodes: LinkNode[];
  teamStarts: TeamStart[];
  teamLetters: TeamLetter[];
  issue?: DashboardIssue | { reason: 'old' };
};

export type UsageSample = Omit<UsageRow, 'slot'> & { at: number };

export type DashboardFixture = {
  now: number;
  since: number;
  hubs: DashboardHubFixture[];
  runs: AgentRun[];
  turns: TurnRow[];
  accounts: QuotaRow[];
  tasks: TaskRun[];
  nodes: LinkNode[];
  starts: LinkStart[];
  letters: LinkLetter[];
  work: TicketWork[];
  trails: Record<string, TrailReply>;
  usage: UsageSample[];
  usageSilent: number;
};

export type DashboardApiRequest = {
  method: string;
  path: string;
  params: Record<string, string>;
};

function bucket15m(at: number): number {
  return Math.floor(at / (15 * MIN)) * (15 * MIN);
}

function isLiveState(state: RunState | undefined): boolean {
  return state === 'running' || state === 'awaiting' || state === 'background';
}

function countByProject<T extends { project?: string }>(items: readonly T[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) {
    const key = item.project ?? '';
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function countTasksByProject(items: readonly TaskRun[]): Record<string, { runs: number; done: number }> {
  const counts: Record<string, { runs: number; done: number }> = {};
  for (const item of items) {
    const key = item.project ?? '';
    const entry = counts[key] ?? { runs: 0, done: 0 };
    entry.runs++;
    if (item.state === 'done') entry.done++;
    counts[key] = entry;
  }
  return counts;
}

function hubIssue(id: string, options: DashboardFixtureOptions): DashboardIssue | { reason: 'old' } | undefined {
  if (options.oldHub === id) return { reason: 'old' };
  if (options.downHub === id) return { reason: 'unavailable', error: '无法连接 AIHub。' };
  return undefined;
}

function makeRuns(now: number, since: number): AgentRun[] {
  const byMainShop: StartedBy = { kind: 'session', session: 'm-shop', title: '商城改版' };
  const byMainOrder: StartedBy = { kind: 'session', session: 'm-order', title: '订单提速' };
  const byMainOps: StartedBy = { kind: 'session', session: 'm-ops', title: '日常运维' };
  const byUser: StartedBy = { kind: 'user' };
  const byDuty: StartedBy = { kind: 'timer', timer: 'duty' };
  const byDeps: StartedBy = { kind: 'timer', timer: 'deps' };

  const row = (
    session: string,
    title: string,
    harness: Harness,
    by: StartedBy,
    at: number,
    last: number,
    state?: RunState,
    extra: Partial<AgentRun> = {},
  ): AgentRun => ({
    session,
    title,
    harness,
    by,
    at,
    last,
    ...(state !== undefined ? { state } : {}),
    ...extra,
  });

  return [
    row('s-code-live', '结算页支持叠加优惠券', 'claude', byMainShop, now - 110 * MIN, now - 12 * MIN, 'awaiting', {
      agent: { id: 'code', name: '写代码' }, model: 'claude-opus-5-5', project: 'team/商城前端', workspace: 'shop-web', worked: 62 * MIN,
    }),
    row('s-code-await', '退款状态同步慢半拍', 'claude', byMainOrder, now - 52 * MIN, now - 12 * MIN, 'awaiting', {
      agent: { id: 'code', name: '写代码' }, model: 'claude-sonnet-5-5', project: 'team/订单服务', workspace: 'order-api', worked: 40 * MIN,
    }),
    row('s-deps-wait', '依赖巡检待确认', 'pi', byDeps, now - 5 * HOUR, now - 290 * MIN, 'awaiting', {
      agent: { id: 'deps', name: '依赖巡检' }, model: 'glm-5.3', project: 'team/商城前端', workspace: 'shop-web', worked: 10 * MIN,
    }),
    row('s-bg-ops', '日志归档排查', 'pi', byMainOps, now - 28 * MIN, now - 5 * MIN, 'background', {
      agent: { id: 'dig', name: '排查问题' }, model: 'glm-5.3', project: 'team/运维脚本', workspace: 'ops-tools', worked: 23 * MIN,
    }),
    row('s-rev-done', '搜索结果支持拼音匹配', 'codex', byMainShop, now - 70 * MIN, now - 45 * MIN, 'done', {
      agent: { id: 'review', name: '代码审查' }, model: 'gpt-5.3-codex', project: 'team/商城前端', workspace: 'shop-web', worked: 25 * MIN,
    }),
    row('s-rate-fail', '订单导出改成后台生成', 'claude', byMainOrder, now - 4 * HOUR, now - 236 * MIN, 'failed', {
      agent: { id: 'code', name: '写代码' }, model: 'claude-opus-5-5', project: 'team/订单服务', workspace: 'order-api', worked: 4 * MIN, why: 'rate',
    }),
    row('s-quota-fail', '商品详情补上空状态', 'codex', byMainShop, now - 6 * HOUR, now - 357 * MIN, 'failed', {
      agent: { id: 'review', name: '代码审查' }, model: 'gpt-5.3-codex', project: 'team/商城前端', workspace: 'shop-web', worked: 3 * MIN, why: 'quota',
    }),
    row('s-signin-fail', '值班汇总巡检', 'claude', byDuty, now - 3 * DAY - 5 * HOUR, now - 3 * DAY - 5 * HOUR + 2 * MIN, 'failed', {
      agent: { id: 'duty', name: '值班看护' }, model: 'claude-sonnet-5-5', project: 'team/运维脚本', workspace: 'ops-tools', worked: 2 * MIN, why: 'signin',
    }),
    row('s-timeout-fail', '依赖巡检升级核对', 'pi', byDeps, now - 2 * DAY, now - 2 * DAY + 35 * MIN, 'failed', {
      agent: { id: 'deps', name: '依赖巡检' }, model: 'glm-5.3', project: 'team/商城前端', workspace: 'shop-web', worked: 35 * MIN, why: 'timeout',
    }),
    row('s-other-fail', '会员码打开太慢', 'antigravity', byUser, now - 3 * DAY, now - 3 * DAY + 9 * MIN, 'failed', {
      agent: { id: 'dig', name: '排查问题' }, model: 'gemini-3-pro', project: 'out/会员小程序', workspace: 'member-mini', worked: 9 * MIN, why: 'other',
    }),
    row('s-stopped', '购物车支持键盘操作', 'antigravity', byMainShop, now - 1 * DAY - 3 * HOUR, now - 1 * DAY - 165 * MIN, 'stopped', {
      agent: { id: 'look', name: '界面走查' }, model: 'gemini-3-pro', project: 'team/商城前端', workspace: 'shop-web', worked: 15 * MIN,
    }),
    row('s-broken', '备份失败时自动重试', 'pi', byMainOps, now - 2 * DAY - 4 * HOUR, now - 2 * DAY - 4 * HOUR, 'broken', {
      agent: { id: 'plan', name: '审方案' }, model: 'glm-5.3', project: 'team/运维脚本', workspace: 'ops-tools',
    }),
    row('s-adhoc', '临时开的 Codex', 'codex', byMainShop, now - 5 * HOUR, now - 280 * MIN, 'done', {
      model: 'gpt-5.3-codex', project: 'team/商城前端', workspace: 'shop-web', worked: 20 * MIN,
    }),
    row('s-noproject', '跨项目排查', 'claude', byUser, now - 7 * HOUR, now - 405 * MIN, 'done', {
      agent: { id: 'dig', name: '排查问题' }, model: 'claude-opus-5-5', worked: 15 * MIN,
    }),
    row('s-gone', '已删的会话', 'codex', byMainOrder, now - 4 * DAY, now - 4 * DAY + 18 * MIN, 'done', {
      agent: { id: 'review', name: '代码审查' }, project: 'team/订单服务', worked: 18 * MIN, gone: true,
    }),
    row('s-pre-record', '收货地址改成分批加载', 'claude', byMainShop, since - 3 * DAY, since - 3 * DAY + 30 * MIN, undefined, {
      agent: { id: 'code', name: '写代码' }, project: 'team/商城前端', workspace: 'shop-web',
    }),
    row('s-overnight', '订单导出长跑', 'claude', byMainOrder, now - 20 * HOUR, now, 'running', {
      agent: { id: 'code', name: '写代码' }, model: 'claude-opus-5-5', project: 'team/订单服务', workspace: 'order-api', worked: 110 * MIN,
    }),
    row('s-old-review', '早期支付回调审查', 'codex', byMainOrder, now - 36 * DAY, now - 36 * DAY + 14 * MIN, undefined, {
      agent: { id: 'review', name: '代码审查' }, project: 'team/订单服务', workspace: 'order-api',
    }),
    row('s-before-shop', '上月结算页改版', 'claude', byMainShop, now - 38 * DAY, now - 38 * DAY + 40 * MIN, undefined, {
      agent: { id: 'code', name: '写代码' }, project: 'team/商城前端', workspace: 'shop-web',
    }),
    row('s-before-noproject', '上月跨仓排查', 'pi', byUser, now - 40 * DAY, now - 40 * DAY + 15 * MIN, undefined, {
      agent: { id: 'dig', name: '排查问题' },
    }),
    row('s-notes', '笔记标签页整理', 'pi', byUser, now - 1 * DAY - 1 * HOUR, now - 1 * DAY - 45 * MIN, 'done', {
      agent: { id: 'weekly', name: '周报整理' }, model: 'glm-5.3', project: 'own/个人笔记', workspace: 'notes', worked: 15 * MIN,
    }),
  ];
}

function makeTurns(runs: readonly AgentRun[]): TurnRow[] {
  const turns: TurnRow[] = [];
  for (const run of runs) {
    if (run.state === undefined) continue;
    if (run.session === 's-code-live') {
      turns.push({ session: run.session, at: run.at, end: run.at + 40 * MIN, state: 'done' });
      turns.push({ session: run.session, at: run.last - 22 * MIN, state: 'awaiting' });
      continue;
    }
    if (run.session === 's-overnight') {
      turns.push({ session: run.session, at: run.at + 15 * HOUR, end: run.at + 16 * HOUR, state: 'done' });
      turns.push({ session: run.session, at: run.last - 50 * MIN, state: 'running' });
      continue;
    }
    if (run.state === 'broken' || isLiveState(run.state)) {
      turns.push({ session: run.session, at: run.at, state: run.state });
      continue;
    }
    turns.push({
      session: run.session,
      at: run.at,
      end: run.last,
      state: run.state,
      ...(run.why ? { why: run.why } : {}),
    });
  }
  return turns;
}

function makeAccounts(now: number, lowQuota: boolean): QuotaRow[] {
  const checkedAt = new Date(now - 3 * MIN).toISOString();
  const staleAt = new Date(now - 2 * HOUR).toISOString();
  const resetsShort = new Date(now + 3 * HOUR).toISOString();
  const resetsWeek = new Date(now + 2 * DAY).toISOString();
  return [
    {
      harness: 'claude',
      account: 'work',
      name: 'Claude 工作号',
      quota: {
        status: 'ok',
        checkedAt,
        dataAt: checkedAt,
        meters: [
          { type: 'limit', id: 'session', label: '5 小时', usedPercent: lowQuota ? 91 : 82, resetsAt: resetsShort },
          { type: 'limit', id: 'weekly_all', label: '每周', usedPercent: 54, resetsAt: resetsWeek },
          { type: 'limit', id: 'weekly_scoped:Opus', label: '每周 Opus', usedPercent: 32, resetsAt: resetsWeek },
        ],
      },
    },
    {
      harness: 'codex',
      account: 'work',
      name: 'Codex 工作号',
      quota: {
        status: 'ok',
        checkedAt,
        dataAt: checkedAt,
        meters: [{ type: 'limit', id: 'codex:secondary', label: '每周', usedPercent: 37, resetsAt: resetsWeek }],
      },
    },
    {
      harness: 'antigravity',
      account: 'main',
      name: 'Antigravity',
      quota: {
        status: 'ok',
        checkedAt,
        dataAt: checkedAt,
        meters: [
          { type: 'limit', id: 'gemini-pro:5h', label: 'Gemini Pro 5 小时', usedPercent: 24, resetsAt: resetsShort },
          { type: 'limit', id: 'gemini-pro:weekly', label: 'Gemini Pro 每周', usedPercent: 18, resetsAt: resetsWeek },
          { type: 'limit', id: 'claude-gpt:5h', label: 'Claude and GPT models 5 小时', usedPercent: 60, resetsAt: resetsShort },
          { type: 'limit', id: 'claude-gpt:weekly', label: 'Claude and GPT models 每周', usedPercent: 45, resetsAt: resetsWeek },
        ],
      },
    },
    {
      harness: 'pi',
      account: 'glm',
      name: 'Pi 网关',
      quota: {
        status: 'ok',
        checkedAt,
        dataAt: checkedAt,
        meters: [
          {
            type: 'balance',
            label: '余额',
            total: '110.00',
            unit: 'CNY',
            parts: [{ label: '充值', total: '100.00' }, { label: '赠送', total: '10.00' }],
          },
        ],
      },
    },
    {
      harness: 'claude',
      account: 'backup',
      name: 'Claude 备用号',
      quota: { status: 'unavailable', checkedAt, meters: [] },
    },
    {
      harness: 'codex',
      account: 'backup',
      name: 'Codex 备用号',
      quota: { status: 'failed', checkedAt, dataAt: staleAt, meters: [] },
    },
  ];
}

function makeTasks(now: number, failingTimer: boolean): TaskRun[] {
  const tasks: TaskRun[] = [
    {
      id: 'k-rel-now',
      kind: 'workflow',
      def: 'release',
      name: '发版检查',
      project: 'team/运维脚本',
      at: now - 24 * MIN,
      state: 'running',
      steps: [
        { name: '核对清单', at: now - 24 * MIN, end: now - 16 * MIN, state: 'done' },
        { name: '审改动', at: now - 15 * MIN, state: 'now' },
        { name: '试装', state: 'next' },
        { name: '确认', state: 'next' },
      ],
      session: 's-rel-now',
    },
    {
      id: 'k-deps-wait',
      kind: 'timer',
      def: 'deps',
      name: '依赖巡检',
      project: 'team/商城前端',
      at: now - 5 * HOUR,
      state: 'waiting',
      steps: [
        { name: '查依赖', at: now - 5 * HOUR, end: now - 290 * MIN, state: 'done' },
        { name: '写结论', at: now - 290 * MIN, state: 'now' },
      ],
      session: 's-deps-wait',
    },
    {
      id: 'k-night-done',
      kind: 'workflow',
      def: 'night',
      name: '夜间回归',
      project: 'team/运维脚本',
      at: now - 12 * HOUR,
      end: now - 11 * HOUR,
      state: 'done',
      returned: 2,
      steps: [
        { name: '拉代码', at: now - 12 * HOUR, end: now - 715 * MIN, state: 'done' },
        { name: '跑检查', at: now - 715 * MIN, end: now - 690 * MIN, state: 'done' },
        { name: '排查', at: now - 690 * MIN, end: now - 665 * MIN, state: 'done' },
        { name: '写结论', at: now - 665 * MIN, end: now - 11 * HOUR, state: 'done' },
      ],
    },
    {
      id: 'k-shots-stop',
      kind: 'workflow',
      def: 'shots',
      name: '多端截图比对',
      project: 'team/移动端',
      at: now - 1 * DAY - 2 * HOUR,
      end: now - 1 * DAY - 102 * MIN,
      state: 'stopped',
      steps: [
        { name: '打包', at: now - 1 * DAY - 2 * HOUR, end: now - 1 * DAY - 110 * MIN, state: 'done' },
        { name: '截图', at: now - 1 * DAY - 110 * MIN, end: now - 1 * DAY - 102 * MIN, state: 'failed' },
      ],
    },
    {
      id: 'k-slow-broken',
      kind: 'timer',
      def: 'slow',
      name: '慢查询巡检',
      project: 'team/订单服务',
      at: now - 2 * DAY - 3 * HOUR,
      state: 'broken',
    },
    {
      id: 'k-deps-timeout',
      kind: 'timer',
      def: 'deps',
      name: '依赖巡检',
      project: 'team/商城前端',
      at: now - 2 * DAY,
      end: now - 2 * DAY + 35 * MIN,
      state: 'failed',
      why: 'timeout',
      session: 's-timeout-fail',
    },
    {
      id: 'k-slow-rate',
      kind: 'timer',
      def: 'slow',
      name: '慢查询巡检',
      project: 'team/订单服务',
      at: now - 3 * DAY,
      end: now - 3 * DAY + 6 * MIN,
      state: 'failed',
      why: 'rate',
    },
    {
      id: 'k-before-night',
      kind: 'workflow',
      def: 'night',
      name: '夜间回归',
      project: 'team/运维脚本',
      at: now - 35 * DAY,
      end: now - 35 * DAY + 45 * MIN,
      state: 'done',
    },
    {
      id: 'k-before-noproject',
      kind: 'workflow',
      def: 'release',
      name: '发版检查',
      at: now - 36 * DAY,
      end: now - 36 * DAY + 20 * MIN,
      state: 'failed',
      why: 'other',
    },
  ];

  for (let i = 0; i < 6; i++) {
    const at = now - (i + 1) * DAY - 5 * HOUR;
    const failed = failingTimer ? i < 3 : i === 2;
    tasks.push({
      id: `k-duty-${i + 1}`,
      kind: 'timer',
      def: 'duty',
      name: '值班汇总',
      project: 'team/运维脚本',
      at,
      end: at + (failed ? 2 : 8) * MIN,
      state: failed ? 'failed' : 'done',
      ...(failed ? { why: 'signin' as const } : {}),
      ...(i === 2 ? { session: 's-signin-fail' } : {}),
    });
  }

  return tasks.sort((a, b) => b.at - a.at);
}

function fromNodeOf(by: StartedBy): LinkNode {
  if (by.kind === 'user') return { id: 'p:me', kind: 'person', name: '你' };
  if (by.kind === 'timer') {
    return { id: `t:${by.timer!}`, kind: 'timer', name: timerNames[by.timer!]! };
  }
  if (by.kind === 'event') {
    return { id: `e:${by.listener ?? 'event'}`, kind: 'timer', name: '事件' };
  }
  const harness = mainHarnesses[by.session];
  return { id: `s:${by.session}`, kind: 'session', name: by.title, ...(harness ? { harness } : {}) };
}

function toNodeOf(run: AgentRun): LinkNode {
  if (run.agent) return { id: `a:${run.agent.id}`, kind: 'agent', name: run.agent.name, harness: run.harness };
  return { id: `a:adhoc-${run.harness}`, kind: 'agent', name: `临时开的 ${harnessFacts[run.harness].displayName}`, harness: run.harness };
}

function makeLinks(runs: readonly AgentRun[], now: number): { nodes: LinkNode[]; starts: LinkStart[]; letters: LinkLetter[] } {
  const nodesById = new Map<string, LinkNode>();
  const addNode = (node: LinkNode) => {
    if (!nodesById.has(node.id)) nodesById.set(node.id, node);
  };
  const starts: LinkStart[] = [];
  for (const run of runs) {
    const from = fromNodeOf(run.by);
    const to = toNodeOf(run);
    addNode(from);
    addNode(to);
    starts.push({
      from: from.id,
      to: to.id,
      session: run.session,
      at: run.at,
      ...(run.project ? { project: run.project } : {}),
      ...(isLiveState(run.state) ? { live: true as const } : {}),
    });
  }
  const letters: LinkLetter[] = [
    { from: 's:m-shop', to: 's:m-order', at: now - 15 * MIN, session: 'm-shop', project: 'team/商城前端', wi: 'wi_501' },
    { from: 's:m-order', to: 's:m-ops', at: now - 3 * HOUR, session: 'm-order', project: 'team/订单服务' },
  ];
  return { nodes: [...nodesById.values()], starts, letters };
}

function makeTeamHub(now: number, since: number, options: DashboardFixtureOptions): DashboardHubFixture {
  const people: Record<string, string> = { me: '你', lin: '林川', he: '小禾', yuan: '阿远', qiao: '南乔' };
  const tickets: DashTicket[] = [
    {
      id: 'wi_501', slug: '商城前端#501', title: '结算页支持叠加优惠券', project: '商城前端',
      status: 'needs_owner', at: 'waiting', created: now - 3 * HOUR, started: now - 2 * HOUR, moved: now - 12 * MIN,
      reporter: 'me', owner: 'me', lane: 'develop', step: '写代码',
    },
    {
      id: 'wi_502', slug: '订单服务#502', title: '订单导出改成后台生成', project: '订单服务',
      status: 'running', at: 'doing', created: now - 28 * HOUR, started: now - 27 * HOUR, moved: now - 25 * HOUR,
      reporter: 'me', owner: 'me', lane: 'develop', step: '审查',
    },
    {
      id: 'wi_503', slug: '商城前端#503', title: '搜索结果支持拼音匹配', project: '商城前端',
      status: 'running', at: 'doing', created: now - 26 * HOUR, started: now - 25 * HOUR, moved: now - 23 * HOUR,
      reporter: 'me', owner: 'me',
    },
    {
      id: 'wi_504', slug: '运维脚本#504', title: '磁盘快满时提前提醒', project: '运维脚本',
      status: 'ready', at: 'queued', created: now - 2 * HOUR, moved: now - 2 * HOUR,
      reporter: 'me', owner: 'me', lane: 'develop',
    },
    {
      id: 'wi_505', slug: '商城前端#505', title: '发票页支持批量导出', project: '商城前端',
      status: 'draft', at: 'draft', created: now - 4 * HOUR, moved: now - 4 * HOUR,
      reporter: 'me',
    },
    {
      id: 'wi_506', slug: '商城前端#506', title: '收货地址改成分批加载', project: '商城前端',
      status: 'done', at: 'done', created: now - 3 * DAY, started: now - 3 * DAY + 30 * MIN,
      closed: now - 2 * DAY, moved: now - 2 * DAY, reporter: 'me', owner: 'me', lane: 'develop',
    },
    {
      id: 'wi_507', slug: '移动端#507', title: '扫码页旧机型兼容', project: '移动端',
      status: 'canceled', at: 'canceled', created: now - 5 * DAY, closed: now - 4 * DAY, moved: now - 4 * DAY,
      reporter: 'lin', owner: 'lin',
    },
    {
      id: 'wi_508', slug: '订单服务#508', title: '对账脚本并发锁修复', project: '订单服务',
      status: 'failed', at: 'failed', created: now - 6 * DAY, started: now - 6 * DAY + 20 * MIN,
      closed: now - 5 * DAY, moved: now - 5 * DAY, reporter: 'yuan', owner: 'yuan', lane: 'develop',
    },
    {
      id: 'wi_509', slug: '移动端#509', title: '首页改成可滑动的卡片', project: '移动端',
      status: 'running', at: 'doing', created: now - 8 * HOUR, started: now - 7 * HOUR, moved: now - 16 * MIN,
      reporter: 'lin', owner: 'lin', lane: 'develop', step: '写代码',
    },
    {
      id: 'wi_510', slug: '商城前端#510', title: '上月优惠券弹层优化', project: '商城前端',
      status: 'done', at: 'done', created: now - 37 * DAY, started: now - 37 * DAY + 1 * HOUR,
      closed: now - 35 * DAY, moved: now - 35 * DAY, reporter: 'me', owner: 'me', lane: 'develop',
    },
  ];
  const teamPeople: TeamReply['people'] = [
    { id: 'me', name: '你', since, busy: 3 },
    { id: 'lin', name: '林川', since: since + 2 * DAY, busy: 1 },
    { id: 'he', name: '小禾', since: now - 4 * DAY },
    { id: 'yuan', name: '阿远' },
    { id: 'qiao', name: '南乔', since, busy: 0 },
  ];
  const teamNodes: LinkNode[] = [
    { id: 'p:me', kind: 'person', name: '你' },
    { id: 'p:lin', kind: 'person', name: '林川' },
    { id: 'p:he', kind: 'person', name: '小禾' },
    { id: 'p:qiao', kind: 'person', name: '南乔' },
    { id: 's:pub-shop', kind: 'session', name: '商城改版', harness: 'claude' },
    { id: 's:priv-lin', kind: 'session', name: '没公开的会话' },
    { id: 'a:code', kind: 'agent', name: '写代码', harness: 'claude' },
    { id: 'a:review', kind: 'agent', name: '代码审查', harness: 'codex' },
  ];
  const teamStarts: TeamStart[] = [
    { at: bucket15m(now - 34 * MIN), person: 'me', from: 's:pub-shop', to: 'a:code', project: '商城前端', count: 4 },
    { at: bucket15m(now - 2 * HOUR), person: 'me', from: 's:pub-shop', to: 'a:review', project: '商城前端', count: 3 },
    { at: bucket15m(now - 5 * HOUR), person: 'me', from: 'p:me', to: 'a:code', count: 1 },
    { at: bucket15m(now - 1 * DAY), person: 'lin', from: 's:priv-lin', to: 'a:code', project: '移动端', count: 2 },
    { at: bucket15m(now - 2 * DAY), person: 'he', from: 'p:he', to: 'a:review', project: '商城前端', count: 1 },
  ];
  const teamLetters: TeamLetter[] = [
    { at: bucket15m(now - 15 * MIN), a: 'me', b: 'qiao', count: 3 },
    { at: bucket15m(now - 4 * HOUR), a: 'lin', b: 'he', count: 2 },
  ];
  return {
    id: 'team',
    name: '团队',
    projects: ['商城前端', '订单服务', '移动端', '运维脚本'],
    people,
    tickets,
    teamPeople,
    teamNodes,
    teamStarts,
    teamLetters,
    issue: hubIssue('team', options),
  };
}

function makeOutHub(now: number, since: number, options: DashboardFixtureOptions): DashboardHubFixture {
  return {
    id: 'out',
    name: '外包',
    projects: ['会员小程序', '活动页'],
    people: { me: '你', cheng: '程一', bai: '白露' },
    tickets: [
      {
        id: 'wi_601', slug: '会员小程序#601', title: '会员码打开太慢', project: '会员小程序',
        status: 'running', at: 'doing', created: now - 5 * HOUR, started: now - 4 * HOUR, moved: now - 21 * MIN,
        reporter: 'me', owner: 'me', lane: 'develop', step: '写代码',
      },
      {
        id: 'wi_602', slug: '活动页#602', title: '抽奖页提前预热', project: '活动页',
        status: 'done', at: 'done', created: now - 4 * DAY, started: now - 4 * DAY + 30 * MIN,
        closed: now - 3 * DAY, moved: now - 3 * DAY, reporter: 'bai', owner: 'cheng', lane: 'develop',
      },
    ],
    teamPeople: [
      { id: 'me', name: '你', since, busy: 1 },
      { id: 'cheng', name: '程一', since: since + 3 * DAY, busy: 1 },
      { id: 'bai', name: '白露' },
    ],
    teamNodes: [
      { id: 'p:me', kind: 'person', name: '你' },
      { id: 'p:cheng', kind: 'person', name: '程一' },
      { id: 'a:code', kind: 'agent', name: '写代码', harness: 'claude' },
    ],
    teamStarts: [
      { at: bucket15m(now - 3 * HOUR), person: 'cheng', from: 'p:cheng', to: 'a:code', project: '会员小程序', count: 2 },
    ],
    teamLetters: [
      { at: bucket15m(now - 6 * HOUR), a: 'me', b: 'cheng', count: 2 },
    ],
    issue: hubIssue('out', options),
  };
}

function makeOwnHub(now: number): DashboardHubFixture {
  return {
    id: 'own',
    name: '内置 AIHub',
    builtin: true,
    projects: ['个人笔记'],
    people: { me: '你' },
    tickets: [
      {
        id: 'wi_701', slug: '个人笔记#701', title: '旧笔记按月归档', project: '个人笔记',
        status: 'ready', at: 'queued', created: now - 1 * DAY, moved: now - 1 * DAY, reporter: 'me', owner: 'me',
      },
    ],
    teamPeople: [],
    teamNodes: [],
    teamStarts: [],
    teamLetters: [],
  };
}

function makeWorkAndTrails(now: number): { work: TicketWork[]; trails: Record<string, TrailReply> } {
  const work: TicketWork[] = [
    {
      hub: 'team',
      wi: 'wi_501',
      steps: [
        { name: '方案', state: 'done' },
        { name: '写代码', state: 'wait' },
        { name: '审查', state: 'next' },
        { name: '合入', state: 'next' },
      ],
      wait: { what: '优惠券和满减同时命中时，先算哪个？', at: now - 12 * MIN },
      moved: now - 12 * MIN,
      rounds: 2,
      returned: 1,
      sessions: [
        { session: 's-code-live', name: '写代码', harness: 'claude', at: now - 110 * MIN, step: '写代码', live: true },
        { session: 's-rev-done', name: '代码审查', harness: 'codex', at: now - 65 * MIN, step: '审查' },
      ],
    },
    {
      hub: 'team',
      wi: 'wi_502',
      steps: [
        { name: '方案', state: 'done' },
        { name: '写代码', state: 'done' },
        { name: '审查', state: 'now' },
        { name: '合入', state: 'next' },
      ],
      moved: now - 25 * HOUR,
      rounds: 3,
      returned: 1,
      sessions: [],
    },
    {
      hub: 'team',
      wi: 'wi_503',
      main: { session: 'm-shop', title: '商城改版' },
      moved: now - 45 * MIN,
      rounds: 1,
      returned: 0,
      sessions: [
        { session: 's-rev-done', name: '代码审查', harness: 'codex', at: now - 55 * MIN },
      ],
    },
    {
      hub: 'team',
      wi: 'wi_508',
      steps: [
        { name: '排查', state: 'done' },
        { name: '写代码', state: 'done' },
        { name: '审查', state: 'failed' },
        { name: '合入', state: 'next' },
      ],
      moved: now - 5 * DAY,
      rounds: 1,
      returned: 0,
      sessions: [],
    },
  ];

  const trails: Record<string, TrailReply> = {
    'team/wi_501': {
      rows: [
        { at: now - 3 * HOUR, kind: 'filed', from: '你' },
        { at: now - 2 * HOUR, kind: 'claimed', from: '商城改版', session: 'm-shop' },
        {
          at: now - 110 * MIN, end: now - 70 * MIN, kind: 'start', from: '商城改版', to: '写代码',
          session: 's-code-live', harness: 'claude', step: '写代码', round: 1, state: 'done',
        },
        {
          at: now - 65 * MIN, end: now - 45 * MIN, kind: 'returned', from: '代码审查', to: '写代码',
          session: 's-rev-done', harness: 'codex', step: '审查', round: 1, state: 'done', text: '边界条件缺测试',
        },
        {
          at: now - 34 * MIN, end: now - 12 * MIN, kind: 'start', from: '商城改版', to: '写代码',
          session: 's-code-live', harness: 'claude', step: '写代码', round: 2, state: 'awaiting',
        },
        { at: now - 12 * MIN, kind: 'wait', from: '写代码', session: 's-code-live', text: '优惠券和满减同时命中时，先算哪个？' },
      ],
    },
    'team/wi_506': {
      rows: [
        { at: now - 3 * DAY, kind: 'filed', from: '你' },
        { at: now - 2 * DAY, kind: 'closed', from: '你' },
      ],
      pruned: true,
    },
  };

  return { work, trails };
}

function makeUsage(now: number): UsageSample[] {
  return [
    {
      at: now - 2 * HOUR,
      session: 'm-shop',
      title: '商城改版',
      harness: 'claude',
      model: 'claude-opus-5-5',
      kind: 'main',
      project: 'team/商城前端',
      turns: 4,
      input: 42_000,
      output: 9_800,
      cacheRead: 310_000,
      cacheWrite: 24_000,
    },
    {
      at: now - 90 * MIN,
      session: 's-code-live',
      title: '结算页支持叠加优惠券',
      harness: 'claude',
      model: 'claude-opus-5-5',
      agent: { id: 'code', name: '写代码' },
      kind: 'agent',
      project: 'team/商城前端',
      turns: 3,
      input: 24_000,
      output: 6_400,
      cacheRead: 165_000,
      cacheWrite: 13_000,
    },
    {
      at: now - 50 * MIN,
      session: 's-rev-done',
      title: '搜索结果支持拼音匹配',
      harness: 'codex',
      model: 'gpt-5.3-codex',
      agent: { id: 'review', name: '代码审查' },
      kind: 'agent',
      project: 'team/商城前端',
      turns: 2,
      input: 18_500,
      output: 4_100,
      cacheRead: 95_000,
      cacheWrite: 8_200,
    },
    {
      at: now - 280 * MIN,
      session: 's-adhoc',
      title: '临时开的 Codex',
      harness: 'codex',
      model: 'gpt-5.3-codex',
      kind: 'agent',
      project: 'team/商城前端',
      turns: 1,
      input: 11_000,
      output: 2_300,
      cacheRead: 40_000,
      cacheWrite: 3_500,
    },
    {
      at: now - 1 * DAY - 2 * HOUR,
      session: 's-adhoc-codex-2',
      title: '临时查订单超时',
      harness: 'codex',
      model: 'gpt-5.3-codex',
      kind: 'agent',
      project: 'team/订单服务',
      turns: 2,
      input: 14_000,
      output: 3_100,
      cacheRead: 52_000,
      cacheWrite: 4_100,
    },
    {
      at: now - 3 * HOUR,
      session: 's-adhoc-pi',
      title: '临时开的 Pi',
      harness: 'pi',
      model: 'glm-5.3',
      kind: 'agent',
      project: 'team/运维脚本',
      turns: 1,
      input: 7_200,
      output: 1_800,
      cacheRead: 21_000,
      cacheWrite: 1_600,
    },
    {
      at: now - 3 * HOUR - 30 * MIN,
      session: 's-liaison',
      title: '联络员',
      harness: 'pi',
      model: 'glm-5.3',
      agent: { id: 'liaison', name: '联络员' },
      kind: 'agent',
      turns: 2,
      input: 6_800,
      output: 1_400,
      cacheRead: 19_000,
      cacheWrite: 1_500,
    },
    {
      at: now - 405 * MIN,
      session: 's-noproject',
      title: '跨项目排查',
      harness: 'claude',
      model: 'claude-opus-5-5',
      agent: { id: 'dig', name: '排查问题' },
      kind: 'agent',
      turns: 2,
      input: 15_000,
      output: 3_400,
      cacheRead: 62_000,
      cacheWrite: 5_000,
    },
    {
      at: now - 75 * MIN,
      session: 'step-501-code',
      title: '写代码步骤',
      harness: 'claude',
      model: 'claude-opus-5-5',
      kind: 'step',
      project: 'team/商城前端',
      hub: 'team',
      wi: 'wi_501',
      turns: 3,
      input: 28_000,
      output: 7_200,
      cacheRead: 190_000,
      cacheWrite: 16_000,
    },
    {
      at: now - 25 * HOUR,
      session: 'butler-502',
      title: '订单服务#502 管家',
      harness: 'pi',
      model: 'glm-5.3',
      kind: 'butler',
      project: 'team/订单服务',
      hub: 'team',
      wi: 'wi_502',
      turns: 2,
      input: 9_600,
      output: 1_900,
      cacheRead: 25_000,
      cacheWrite: 2_100,
    },
    {
      at: now - 20 * MIN,
      session: 'butler-rel-now',
      title: '发版检查 管家',
      harness: 'claude',
      model: 'claude-sonnet-5-5',
      kind: 'butler',
      project: 'team/运维脚本',
      turns: 1,
      input: 6_200,
      output: 1_300,
      cacheRead: 22_000,
      cacheWrite: 1_900,
    },
    {
      at: now - 1 * DAY - 170 * MIN,
      session: 's-stopped',
      title: '购物车支持键盘操作',
      harness: 'antigravity',
      model: 'gemini-3-pro',
      agent: { id: 'look', name: '界面走查' },
      kind: 'agent',
      project: 'team/商城前端',
      turns: 2,
      input: 16_000,
      output: 3_600,
      cacheRead: 48_000,
      cacheWrite: 3_900,
    },
    {
      at: now - 4 * DAY + 18 * MIN,
      session: 's-gone',
      title: '已删的会话',
      harness: 'codex',
      model: 'gpt-5.3-codex',
      agent: { id: 'review', name: '代码审查' },
      kind: 'agent',
      project: 'team/订单服务',
      turns: 1,
      input: 8_400,
      output: 1_500,
      cacheRead: 31_000,
      cacheWrite: 1_800,
      gone: true,
    },
  ];
}

export function buildDashboardFixture(options: DashboardFixtureOptions = {}): DashboardFixture {
  const now = options.now ?? DEFAULT_NOW;
  const since = now - 13 * DAY;
  const runs = makeRuns(now, since);
  const { nodes, starts, letters } = makeLinks(runs, now);
  const { work, trails } = makeWorkAndTrails(now);
  return {
    now,
    since,
    hubs: [makeTeamHub(now, since, options), makeOutHub(now, since, options), makeOwnHub(now)],
    runs,
    turns: makeTurns(runs),
    accounts: makeAccounts(now, Boolean(options.lowQuota)),
    tasks: makeTasks(now, Boolean(options.failingTimer)),
    nodes,
    starts,
    letters,
    work,
    trails,
    usage: makeUsage(now),
    usageSilent: 3,
  };
}

export function dashboardRunsReply(
  fixture: DashboardFixture,
  query: { from?: number; to?: number; before?: number; agent?: string } = {},
): RunsReply {
  if (query.agent) {
    return {
      since: fixture.since,
      runs: fixture.runs.filter(run => run.agent?.id === query.agent),
      before: {},
    };
  }
  const from = query.from ?? fixture.now - 7 * DAY;
  const to = query.to ?? fixture.now;
  const before = query.before ?? from - (to - from);
  const inRange = fixture.runs.filter(run => run.at >= from && run.at <= to);
  const prev = fixture.runs.filter(run => run.at >= before && run.at < from);
  return { since: fixture.since, runs: inRange, before: countByProject(prev) };
}

export function dashboardTurnsReply(
  fixture: DashboardFixture,
  query: { from?: number; to?: number } = {},
): TurnsReply {
  const from = query.from ?? fixture.now - DAY;
  const to = query.to ?? fixture.now;
  const turns = fixture.turns.filter(turn => (turn.end ?? fixture.now) >= from && turn.at <= to);
  const sessionIds = new Set(turns.map(turn => turn.session));
  const runs = fixture.runs.filter(run => sessionIds.has(run.session));
  return { since: fixture.since, runs, turns };
}

export function dashboardQuotaReply(fixture: DashboardFixture): QuotaReply {
  return { accounts: fixture.accounts };
}

export function dashboardTasksReply(
  fixture: DashboardFixture,
  query: { from?: number; to?: number; before?: number } = {},
): TasksReply {
  const from = query.from ?? fixture.now - 7 * DAY;
  const to = query.to ?? fixture.now;
  const before = query.before ?? from - (to - from);
  const runs = fixture.tasks.filter(task => task.at >= from && task.at <= to);
  const prev = fixture.tasks.filter(task => task.at >= before && task.at < from);
  const recent: Record<string, TaskRun[]> = {};
  for (const task of fixture.tasks) {
    const list = recent[task.def] ?? [];
    if (list.length < 14) list.push(task);
    recent[task.def] = list;
  }
  return { since: fixture.since, runs, recent, before: countTasksByProject(prev) };
}

export function dashboardLinksReply(
  fixture: DashboardFixture,
  query: { from?: number; to?: number } = {},
): LinksReply {
  const from = query.from ?? fixture.now - 7 * DAY;
  const to = query.to ?? fixture.now;
  const starts = fixture.starts.filter(item => item.at >= from && item.at <= to);
  const letters = fixture.letters.filter(item => item.at >= from && item.at <= to);
  return { nodes: fixture.nodes, starts, letters };
}

export function dashboardTicketsReply(
  fixture: DashboardFixture,
  query: { profile: string; from?: number; to?: number; before?: number; scope?: 'mine' | 'team' },
): TicketsReply {
  const hub = fixture.hubs.find(item => item.id === query.profile)!;
  if (hub.issue) {
    return { profile: hub.id, people: {}, projects: [], tickets: [], before: {}, issue: hub.issue };
  }
  const from = query.from ?? fixture.now - 7 * DAY;
  const to = query.to ?? fixture.now;
  const before = query.before ?? from - (to - from);
  const mineOnly = query.scope !== 'team';
  const scoped = hub.tickets.filter(ticket => !mineOnly || ticket.reporter === 'me' || ticket.owner === 'me');
  const open = (ticket: DashTicket) => ticket.at !== 'done' && ticket.at !== 'canceled' && ticket.at !== 'failed';
  const tickets = scoped.filter(ticket => open(ticket)
    || (ticket.created >= from && ticket.created <= to)
    || (ticket.closed !== undefined && ticket.closed >= from && ticket.closed <= to));
  const prevDone = scoped.filter(ticket => ticket.at === 'done'
    && ticket.closed !== undefined && ticket.closed >= before && ticket.closed < from);
  return {
    profile: hub.id,
    me: 'me',
    people: hub.people,
    projects: hub.projects,
    tickets,
    before: countByProject(prevDone),
  };
}

export function dashboardWorkReply(
  fixture: DashboardFixture,
  query: { from?: number; to?: number } = {},
): WorkReply {
  const from = query.from ?? fixture.now - 7 * DAY;
  const to = query.to ?? fixture.now;
  const work = fixture.work.filter(item => item.moved === undefined || (item.moved >= from && item.moved <= to));
  return { since: fixture.since, work };
}

export function dashboardTicketReply(
  fixture: DashboardFixture,
  query: { hub: string; wi: string },
): TrailReply {
  return fixture.trails[`${query.hub}/${query.wi}`] ?? { rows: [] };
}

export function dashboardTeamReply(
  fixture: DashboardFixture,
  query: { profile: string; from?: number; to?: number },
): TeamReply {
  const hub = fixture.hubs.find(item => item.id === query.profile)!;
  if (hub.issue) {
    return { people: [], nodes: [], starts: [], letters: [], issue: hub.issue };
  }
  const from = query.from ?? fixture.now - 7 * DAY;
  const to = query.to ?? fixture.now;
  return {
    people: hub.teamPeople,
    nodes: hub.teamNodes,
    starts: hub.teamStarts.filter(item => item.at >= from && item.at <= to),
    letters: hub.teamLetters.filter(item => item.at >= from && item.at <= to),
  };
}

export function dashboardUsageReply(fixture: DashboardFixture, boundaries: readonly number[]): UsageReply {
  const rows: UsageRow[] = [];
  for (const sample of fixture.usage) {
    let slot = -1;
    for (let i = 0; i < boundaries.length - 1; i++) {
      const start = boundaries[i]!;
      const end = boundaries[i + 1]!;
      if (sample.at >= start && sample.at < end) {
        slot = i;
        break;
      }
    }
    if (slot < 0) continue;
    const { at: _at, ...rest } = sample;
    rows.push({ slot, ...rest });
  }
  return { since: fixture.since, rows, silent: fixture.usageSilent };
}

function numParam(url: URL, name: string): number | undefined {
  const raw = url.searchParams.get(name);
  return raw ? Number(raw) : undefined;
}

export async function routeDashboardFixture(page: Page, fixture: DashboardFixture): Promise<DashboardApiRequest[]> {
  const requests: DashboardApiRequest[] = [];
  await page.route(/\/api\/dashboard\/(runs|turns|quota|tasks|links|tickets|work|ticket|team|usage)(\?.*)?$/, async route => {
    const request = route.request();
    const url = new URL(request.url());
    requests.push({ method: request.method(), path: url.pathname, params: Object.fromEntries(url.searchParams) });
    if (request.method() !== 'GET') return route.fulfill({ status: 405, json: { error: 'GET only' } });
    const range = { from: numParam(url, 'from'), to: numParam(url, 'to'), before: numParam(url, 'before') };
    switch (url.pathname) {
      case '/api/dashboard/runs':
        return route.fulfill({ json: dashboardRunsReply(fixture, { ...range, agent: url.searchParams.get('agent') ?? undefined }) });
      case '/api/dashboard/turns':
        return route.fulfill({ json: dashboardTurnsReply(fixture, range) });
      case '/api/dashboard/quota':
        return route.fulfill({ json: dashboardQuotaReply(fixture) });
      case '/api/dashboard/tasks':
        return route.fulfill({ json: dashboardTasksReply(fixture, range) });
      case '/api/dashboard/links':
        return route.fulfill({ json: dashboardLinksReply(fixture, range) });
      case '/api/dashboard/tickets':
        return route.fulfill({
          json: dashboardTicketsReply(fixture, {
            ...range,
            profile: url.searchParams.get('profile') ?? 'team',
            scope: url.searchParams.get('scope') === 'team' ? 'team' : 'mine',
          }),
        });
      case '/api/dashboard/work':
        return route.fulfill({ json: dashboardWorkReply(fixture, range) });
      case '/api/dashboard/ticket':
        return route.fulfill({
          json: dashboardTicketReply(fixture, {
            hub: url.searchParams.get('hub') ?? 'team',
            wi: url.searchParams.get('wi') ?? '',
          }),
        });
      case '/api/dashboard/team':
        return route.fulfill({
          json: dashboardTeamReply(fixture, {
            ...range,
            profile: url.searchParams.get('profile') ?? 'team',
          }),
        });
      case '/api/dashboard/usage': {
        const raw = url.searchParams.get('at') ?? '';
        const at = raw.split(',').map(Number);
        const invalid = at.length < 2 || at.length > 32
          || at.some(n => !Number.isFinite(n))
          || at.some((n, i) => i > 0 && n <= at[i - 1]!);
        if (invalid) return route.fulfill({ status: 400, json: { error: 'invalid at' } });
        return route.fulfill({ json: dashboardUsageReply(fixture, at) });
      }
    }
    return route.fulfill({ status: 404, json: { error: 'no such route' } });
  });
  return requests;
}
