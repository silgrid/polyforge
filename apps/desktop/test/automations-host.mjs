import { nextTimerAt, zonedTime } from '@polyforge/session/host';

const now = () => Date.now();
const min = 60_000;
const oncePattern = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/;

function nextRunAt(schedule, after) {
  if (schedule.kind === 'continuous') return undefined;
  if (schedule.kind === 'once') {
    const match = oncePattern.exec(schedule.at);
    if (!match) return undefined;
    const [year, month, day, hour, minute] = match.slice(1).map(Number);
    return zonedTime(year, month, day, hour, minute, schedule.zone);
  }
  if ('everyMinutes' in schedule) {
    const stepMs = schedule.everyMinutes * min;
    return (Math.floor(after / stepMs) + 1) * stepMs;
  }
  return nextTimerAt(
    { at: schedule.at, zone: schedule.zone, every: schedule.everyHours, days: schedule.days },
    after,
  );
}

const prScript = [
  "import { execFileSync } from 'node:child_process';",
  '',
  'type PullRequest = {',
  '  number: number;',
  '  title: string;',
  '  url: string;',
  '  author: { login: string };',
  '};',
  '',
  'const raw = execFileSync(',
  "  'gh',",
  "  ['pr', 'list', '--search', 'review-requested:@me', '--json', 'number,title,url,author'],",
  "  { encoding: 'utf8' },",
  ');',
  'const pulls = JSON.parse(raw) as PullRequest[];',
  'for (const pr of pulls) {',
  "  execFileSync('pf', [",
  "    'event', 'send',",
  "    '--topic', 'github.review',",
  "    '--id', pr.url,",
  "    '--title', `PR #${pr.number} ${pr.title}`,",
  "    '--data', JSON.stringify({ url: pr.url, author: pr.author.login }),",
  "  ], { stdio: 'inherit' });",
  '}',
].join('\n');

const ciScript = [
  "import { execFileSync } from 'node:child_process';",
  "const raw = execFileSync('gh', ['run', 'list', '--status', 'failure', '--limit', '5', '--json', 'databaseId,displayTitle,url'], { encoding: 'utf8' });",
  'for (const run of JSON.parse(raw)) {',
  "  execFileSync('pf', ['event', 'send', '--topic', 'ci.failed', '--id', String(run.databaseId), '--title', run.displayTitle, '--data', JSON.stringify({ url: run.url })]);",
  '}',
].join('\n');

const releaseScript = [
  "import { execFileSync } from 'node:child_process';",
  "const status = execFileSync('git', ['status', '--short'], { encoding: 'utf8' }).trim();",
  "console.log(status ? `未提交改动:\\n${status}` : '工作区干净，可以发版');",
].join('\n');

const streamScript = [
  "import { setInterval } from 'node:timers';",
  "console.log('已连接到工单队列事件流');",
  'setInterval(() => {',
  "  console.log('heartbeat ok');",
  '}, 30_000);',
].join('\n');

const triageScript = [
  "import { execFileSync } from 'node:child_process';",
  "console.log('扫描昨日新增问题...');",
  "execFileSync('pf', ['event', 'send', '--topic', 'triage.daily', '--id', 'issue-101', '--title', '登录页二维码超时']);",
].join('\n');

const bridgeScript = [
  "console.error('无法连接上游 webhook 网关 127.0.0.1:9090');",
  'process.exit(1);',
].join('\n');

function defaultSeed() {
  const base = now();
  return [
    {
      automation: {
        id: 'ci-failure-watch',
        name: 'CI 失败监控',
        note: '检测主分支失败的构建并通知',
        script: ciScript,
        schedule: { kind: 'repeat', everyMinutes: 10 },
        topics: ['ci.failed'],
        timeoutMinutes: 10,
        enabled: true,
        origin: {
          hub: 'team',
          user: 'usr_zhou',
          by: '周遥',
          item: 'ci-failure-watch',
          version: '2026-12-28',
          hash: 'sha-ci-1',
          at: '2026-12-28 14:20',
        },
        nextAt: nextRunAt({ kind: 'repeat', everyMinutes: 10 }, base),
        running: false,
        consecutiveFailures: 3,
      },
      runs: [
        {
          id: 'run-ci-2',
          startedAt: base - 10 * min,
          endedAt: base - 10 * min + 4_200,
          durationMs: 4_200,
          status: 'failed',
          reason: '退出码 1',
          outputTail: 'gh: HTTP 502 Bad Gateway (https://api.github.com/repos/silgrid/polyforge/actions/runs)',
          fullOutput: 'checking workflow runs...\ngh: HTTP 502 Bad Gateway (https://api.github.com/repos/silgrid/polyforge/actions/runs)\nexit status 1',
        },
        {
          id: 'run-ci-1',
          startedAt: base - 20 * min,
          endedAt: base - 20 * min + 2_100,
          durationMs: 2_100,
          status: 'ok',
          outputTail: 'found 1 failed run, sent 1 event',
          fullOutput: 'checking workflow runs...\nfound 1 failed run, sent 1 event',
        },
      ],
      events: [
        {
          eventId: 'evt-ci-1',
          topic: 'ci.failed',
          id: 'run-8812',
          title: 'main 分支集成测试失败',
          data: { branch: 'main', workflow: 'verify', url: 'https://github.com/silgrid/polyforge/actions/runs/8812' },
          at: base - 20 * min,
          source: 'automation',
          automationId: 'ci-failure-watch',
          runId: 'run-ci-1',
          deliveries: [],
        },
      ],
      pendingEvents: [],
    },
    {
      automation: {
        id: 'release-audit',
        name: '发版前检查',
        note: '定时核对发布分支状态与版本清单',
        script: releaseScript,
        schedule: { kind: 'once', at: '2027-01-15 10:00', zone: 'Asia/Shanghai' },
        topics: ['release.audit'],
        enabled: false,
        origin: {
          hub: 'team',
          user: 'usr_chen',
          by: '陈嘉',
          item: 'release-audit',
          version: '2026-12-29',
          hash: 'sha-rel-1',
          at: '2026-12-29 09:00',
        },
        running: false,
      },
      runs: [],
      events: [],
      pendingEvents: [],
    },
    {
      automation: {
        id: 'pr-review-watch',
        name: '检查待审 PR',
        note: '每 5 分钟检查 GitHub 待我评审的 PR',
        script: prScript,
        schedule: { kind: 'repeat', everyMinutes: 5 },
        topics: ['github.review'],
        timeoutMinutes: 15,
        version: '2026-12-31 10:00',
        enabled: true,
        nextAt: nextRunAt({ kind: 'repeat', everyMinutes: 5 }, base),
        running: false,
        trial: {
          runId: 'trial-pr-1',
          status: 'ok',
          startedAt: base - 60 * min,
          endedAt: base - 60 * min + 1_800,
          durationMs: 1_800,
          events: [],
        },
      },
      runs: [
        {
          id: 'run-pr-3',
          startedAt: base - 2 * min,
          endedAt: base - 2 * min + 3_400,
          durationMs: 3_400,
          status: 'ok',
          outputTail: 'sent PR #412 修登录页重试逻辑',
          fullOutput: 'scanning review-requested PRs...\nsent PR #412 修登录页重试逻辑\ndone in 3.4s',
        },
        {
          id: 'run-pr-2',
          startedAt: base - 7 * min,
          endedAt: base - 7 * min,
          durationMs: 0,
          status: 'skipped',
          reason: '上一次还没跑完',
          outputTail: '',
          fullOutput: '',
        },
        {
          id: 'run-pr-1',
          startedAt: base - 12 * min,
          endedAt: base - 12 * min + 5_100,
          durationMs: 5_100,
          status: 'ok',
          outputTail: 'sent PR #409 优化工作流步骤卡片',
          fullOutput: 'scanning review-requested PRs...\nsent PR #409 优化工作流步骤卡片\ndone in 5.1s',
        },
      ],
      events: [
        {
          eventId: 'evt-pr-2',
          topic: 'github.review',
          id: 'https://github.com/silgrid/polyforge/pull/412',
          title: 'PR #412 修登录页重试逻辑',
          data: { url: 'https://github.com/silgrid/polyforge/pull/412', author: 'lin' },
          at: base - 2 * min,
          source: 'automation',
          automationId: 'pr-review-watch',
          runId: 'run-pr-3',
          deliveries: [],
        },
        {
          eventId: 'evt-pr-1',
          topic: 'github.review',
          id: 'https://github.com/silgrid/polyforge/pull/409',
          title: 'PR #409 优化工作流步骤卡片',
          data: { url: 'https://github.com/silgrid/polyforge/pull/409', author: 'chen' },
          at: base - 12 * min,
          source: 'automation',
          automationId: 'pr-review-watch',
          runId: 'run-pr-1',
          noListener: true,
          deliveries: [],
        },
      ],
      pendingEvents: [],
    },
    {
      automation: {
        id: 'issue-stream',
        name: '实时监听工单队列',
        note: '持续监听内部告警队列并转发事件',
        script: streamScript,
        schedule: { kind: 'continuous' },
        topics: ['ops.alert', 'ops.queue'],
        version: '2026-12-30 18:00',
        enabled: true,
        running: true,
      },
      runs: [
        {
          id: 'run-stream-2',
          startedAt: base - 45 * min,
          status: 'running',
          fullOutput: '已连接到工单队列事件流\nheartbeat ok',
        },
        {
          id: 'run-stream-1',
          startedAt: base - 180 * min,
          endedAt: base - 46 * min,
          durationMs: 134 * min,
          status: 'restarted',
          reason: '主机重启',
          outputTail: 'heartbeat ok',
          fullOutput: '已连接到工单队列事件流\nheartbeat ok',
        },
      ],
      events: [
        {
          eventId: 'evt-ops-1',
          topic: 'ops.alert',
          id: 'alert-104',
          title: '构建节点磁盘超过 85%',
          data: { node: 'runner-02', usage: '87%' },
          at: base - 30 * min,
          source: 'automation',
          automationId: 'issue-stream',
          runId: 'run-stream-2',
          deliveries: [],
        },
      ],
      pendingEvents: [],
    },
    {
      automation: {
        id: 'nightly-triage',
        name: '每日问题归类',
        note: '工作日早上扫描未归类问题并发送汇总事件',
        script: triageScript,
        schedule: { kind: 'repeat', at: '08:30', zone: 'Asia/Shanghai', days: [1, 2, 3, 4, 5] },
        topics: ['triage.daily'],
        version: '2026-12-31 09:00',
        enabled: false,
        running: false,
        trial: {
          runId: 'trial-triage-1',
          status: 'ok',
          startedAt: base - 5 * min,
          endedAt: base - 5 * min + 2_000,
          durationMs: 2_000,
          events: [
            { topic: 'triage.daily', id: 'issue-101', title: '登录页二维码超时', seen: false, at: base - 5 * min },
            { topic: 'triage.daily', id: 'issue-102', title: '导出表格偶发 502', seen: false, at: base - 5 * min },
          ],
        },
      },
      runs: [],
      events: [],
      pendingEvents: [
        { topic: 'triage.daily', id: 'issue-101', title: '登录页二维码超时', seen: false, at: base - 5 * min },
        { topic: 'triage.daily', id: 'issue-102', title: '导出表格偶发 502', seen: false, at: base - 5 * min },
      ],
    },
    {
      automation: {
        id: 'webhook-bridge',
        name: '内网事件桥接',
        note: '持续拉取内网 webhook 队列',
        script: bridgeScript,
        schedule: { kind: 'continuous' },
        topics: ['bridge.hook'],
        version: '2026-12-29 21:00',
        enabled: false,
        running: false,
        consecutiveFailures: 6,
      },
      runs: [
        {
          id: 'run-bridge-2',
          startedAt: base - 35 * min,
          endedAt: base - 35 * min + 1_200,
          durationMs: 1_200,
          status: 'failed',
          reason: '连接上游超时',
          outputTail: '无法连接上游 webhook 网关 127.0.0.1:9090',
          fullOutput: 'connecting to http://127.0.0.1:9090/stream...\n无法连接上游 webhook 网关 127.0.0.1:9090\nexit status 1',
        },
        {
          id: 'run-bridge-1',
          startedAt: base - 45 * min,
          endedAt: base - 45 * min + 900,
          durationMs: 900,
          status: 'failed',
          reason: 'ECONNREFUSED 127.0.0.1:9090',
          outputTail: 'ECONNREFUSED 127.0.0.1:9090',
          fullOutput: 'ECONNREFUSED 127.0.0.1:9090',
        },
      ],
      events: [],
      pendingEvents: [],
    },
  ];
}

export function createAutomationsFixture(options) {
  const source = options === undefined ? defaultSeed() : structuredClone(options.rows ?? []);
  const entries = new Map(source.map(entry => [entry.automation.id, entry]));

  function project(entry) {
    const runs = entry.runs.map(({ fullOutput: _full, truncated: _trunc, ...run }) => run);
    return {
      ...entry.automation,
      ...(runs[0] && { lastRun: runs[0] }),
      runs,
    };
  }

  function listReply() {
    return [{ automations: [...entries.values()].map(project), drafts: [] }];
  }

  function detailReply(id) {
    const entry = entries.get(id);
    if (!entry) return [{ error: '没有这个自动化任务。' }, 404];
    const projected = project(entry);
    return [{
      automation: projected,
      runs: projected.runs ?? [],
      events: entry.events,
      pendingEvents: entry.pendingEvents,
    }];
  }

  function runOutputReply(id, runId) {
    const entry = entries.get(id);
    const found = entry?.runs.find(item => item.id === runId);
    if (!found) return [{ error: '没有这次运行记录。' }, 404];
    const { fullOutput, truncated, ...run } = found;
    return [{ run, output: fullOutput ?? run.outputTail ?? '', ...(truncated && { truncated: true }) }];
  }

  function updateRun(id, runId, patch) {
    const entry = entries.get(id);
    const run = entry?.runs.find(item => item.id === runId);
    if (!entry || !run) return false;
    if (patch.appendOutput) {
      run.fullOutput = `${run.fullOutput ?? ''}${patch.appendOutput}`;
    }
    if (patch.fullOutput !== undefined) {
      run.fullOutput = patch.fullOutput;
    }
    if (patch.status !== undefined) {
      const continuousOk = entry.automation.schedule.kind === 'continuous' && patch.status === 'ok';
      run.status = continuousOk ? 'failed' : patch.status;
      if (continuousOk && patch.reason === undefined) {
        run.reason = '持续运行脚本意外退出';
      }
      if (run.status !== 'running') {
        const at = now();
        run.endedAt = at;
        run.durationMs = Math.max(0, at - run.startedAt);
        run.outputTail = (run.fullOutput ?? '').slice(-400);
        entry.automation.running = entry.runs.some(item => item.status === 'running');
      }
    }
    if (patch.reason !== undefined) {
      run.reason = patch.reason;
    }
    return true;
  }

  function change(input) {
    const { action, id, existing } = input ?? {};
    const entry = typeof id === 'string' ? entries.get(id) : undefined;
    if (!entry) return [{ error: '没有这个自动化任务。' }, 404];
    if (action === 'enable') {
      if (entry.automation.enabled) return listReply();
      if (entry.pendingEvents.length > 0 && existing === undefined) {
        return [{
          error: `现在就有 ${entry.pendingEvents.length} 条事件，要处理吗？`,
          reason: 'existing-events',
          count: entry.pendingEvents.length,
          events: entry.pendingEvents,
        }, 409];
      }
      if (entry.pendingEvents.length > 0) {
        if (existing === 'send') {
          const runId = entry.automation.trial?.runId;
          for (const item of entry.pendingEvents) {
            entry.events.unshift({
              eventId: `evt-${item.id}-${now()}`,
              topic: item.topic,
              id: item.id,
              title: item.title,
              ...(item.data !== undefined && { data: item.data }),
              at: now(),
              source: 'automation',
              automationId: id,
              ...(runId && { runId }),
              ...(entry.hasListeners ? {} : { noListener: true }),
              deliveries: [],
            });
          }
        }
        entry.pendingEvents = [];
      }
      const at = now();
      entry.automation.enabled = true;
      entry.automation.consecutiveFailures = 0;
      if (entry.automation.schedule.kind === 'continuous') {
        entry.automation.running = true;
        delete entry.automation.nextAt;
        entry.runs.unshift({
          id: `run-live-${at}`,
          startedAt: at,
          status: 'running',
          fullOutput: 'started\n',
        });
      } else {
        entry.automation.running = false;
        const nextAt = nextRunAt(entry.automation.schedule, at);
        if (nextAt !== undefined) entry.automation.nextAt = nextAt;
        else delete entry.automation.nextAt;
      }
      return listReply();
    }
    if (action === 'disable') {
      const at = now();
      entry.automation.enabled = false;
      entry.automation.running = false;
      delete entry.automation.nextAt;
      for (const run of entry.runs) {
        if (run.status !== 'running') continue;
        run.status = 'stopped';
        run.endedAt = at;
        run.durationMs = Math.max(0, at - run.startedAt);
        run.reason = '已停用';
        if (run.fullOutput) run.outputTail = run.fullOutput.slice(-400);
      }
      return listReply();
    }
    if (action === 'delete') {
      entries.delete(id);
      return listReply();
    }
    return [{ error: '自动化请求无效。' }, 400];
  }

  return {
    updateRun,
    route(method, pathname, searchParams, input) {
      if (pathname === '/api/automations') {
        return method === 'GET' ? listReply() : change(input);
      }
      const runMatch = /^\/api\/automations\/([^/]+)\/runs\/([^/]+)$/.exec(pathname);
      if (runMatch && method === 'GET') {
        return runOutputReply(decodeURIComponent(runMatch[1]), decodeURIComponent(runMatch[2]));
      }
      const detailMatch = /^\/api\/automations\/([^/]+)$/.exec(pathname);
      if (detailMatch && method === 'GET') {
        return detailReply(decodeURIComponent(detailMatch[1]));
      }
      if (pathname === '/api/automation-events' && method === 'GET') {
        const topic = searchParams.get('topic');
        const automationId = searchParams.get('automationId');
        const all = [...entries.values()].flatMap(entry => entry.events);
        const filtered = all.filter(item => (!topic || item.topic === topic) && (!automationId || item.automationId === automationId));
        return [{ events: filtered }];
      }
      return undefined;
    },
  };
}
