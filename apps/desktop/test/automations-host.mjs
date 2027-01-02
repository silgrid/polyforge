import { linesBetween } from '@polyforge/contract';
import { nextTimerAt, zonedTime } from '@polyforge/session/host';

const now = () => Date.now();
const min = 60_000;
const oncePattern = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/;
const slugPattern = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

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

function pickText(row) {
  return {
    name: row.name,
    note: row.note ?? '',
    script: row.script,
    schedule: structuredClone(row.schedule),
    topics: [...(row.topics ?? [])],
    ...(row.timeoutMinutes !== undefined && { timeoutMinutes: row.timeoutMinutes }),
  };
}

function sameText(a, b) {
  return JSON.stringify(pickText(a)) === JSON.stringify(pickText(b));
}

function diffText(before, after) {
  const pairs = [
    ['name', before.name, after.name],
    ['note', before.note ?? '', after.note ?? ''],
    ['schedule', JSON.stringify(before.schedule), JSON.stringify(after.schedule)],
    ['topics', (before.topics ?? []).join('\n'), (after.topics ?? []).join('\n')],
    ['timeoutMinutes', String(before.timeoutMinutes ?? ''), String(after.timeoutMinutes ?? '')],
    ['script', before.script, after.script],
  ];
  return pairs
    .filter(([, oldVal, newVal]) => oldVal !== newVal)
    .map(([part, oldVal, newVal]) => ({ part, lines: linesBetween(oldVal, newVal) }));
}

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
          deliveries: [
            {
              listenerId: 'lst-ci-coder',
              agentId: 'coder',
              status: 'pending',
              attempts: 4,
              lastError: '账号额度已用完，请稍后重试',
              notifiedFailed: true,
            },
          ],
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
          outputTail: 'scanning review-requested PRs...\nfound 1 PR (already seen)',
          events: [
            {
              topic: 'github.review',
              id: 'https://github.com/silgrid/polyforge/pull/412',
              title: 'PR #412 修登录页重试逻辑',
              seen: true,
              at: base - 60 * min,
            },
          ],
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
          reason: '上一次运行尚未结束',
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
          deliveries: [
            {
              listenerId: 'lst-pr-review',
              agentId: 'review',
              status: 'consumed',
              sessionId: 'seed-pi',
              deliveredAt: base - 2 * min + 500,
              consumedAt: base - 2 * min + 2_000,
              attempts: 1,
            },
            {
              listenerId: 'lst-pr-coder',
              agentId: 'coder',
              status: 'pending',
              attempts: 2,
              lastError: '尚未登录 Claude Code',
              nextRetryAt: base + 5 * min,
            },
          ],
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
          outputTail: '扫描昨日新增问题...\n发出 2 条事件',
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

export function createAutomationsFixture(options, onDropSession) {
  const source = options?.rows === undefined ? defaultSeed() : structuredClone(options.rows);
  const entries = new Map();
  const drafts = new Map();
  const trials = new Map();
  const seenKeys = new Set();
  const holdTrials = new Set(options?.holdTrials ?? []);
  const failTrials = new Set(options?.failTrials ?? []);
  let draftSeq = 0;
  let trialSeq = 0;
  let versionSeq = 0;

  for (const raw of source) {
    const entry = structuredClone(raw);
    const ver = entry.automation.version;
    entry.history = {
      ...(entry.automation.origin && { official: { at: entry.automation.origin.at, text: pickText(entry.automation) } }),
      versions: ver ? [{ version: ver, at: ver, text: pickText(entry.automation), shared: entry.automation.shared ?? [] }] : [],
    };
    if (entry.automation.trial) {
      trials.set(entry.automation.id, { script: entry.automation.script, trial: entry.automation.trial });
      delete entry.automation.trial;
    }
    entries.set(entry.automation.id, entry);
    for (const ev of entry.events ?? []) seenKeys.add(`${ev.topic}\0${ev.id}`);
  }
  for (const draft of structuredClone(options?.drafts ?? [])) {
    if (draft.trial) {
      trials.set(draft.id, { script: draft.script ?? '', trial: draft.trial });
      delete draft.trial;
    }
    drafts.set(draft.id, draft);
  }

  function trialOf(id, script) {
    const record = trials.get(id);
    if (!record || record.script !== script) return undefined;
    return structuredClone(record.trial);
  }

  function syncShared(entry) {
    const marks = entry.history.versions.flatMap(v => v.shared ?? []);
    if (marks.length) entry.automation.shared = marks;
    else delete entry.automation.shared;
  }

  function isVersionShared(entry, version) {
    if (!version) return false;
    return Boolean(entry.history.versions.find(v => v.version === version)?.shared?.length);
  }

  function nextVersionLabel() {
    versionSeq += 1;
    return `2027-01-01 10:${String(versionSeq).padStart(2, '0')}`;
  }

  function project(entry) {
    const runs = entry.runs.map(({ fullOutput: _full, truncated: _trunc, ...run }) => run);
    const trial = trialOf(entry.automation.id, entry.automation.script);
    return {
      ...entry.automation,
      ...(trial && { trial }),
      ...(runs[0] && { lastRun: runs[0] }),
      runs,
    };
  }

  function projectDraft(draft) {
    const entry = entries.get(draft.id);
    const trial = trialOf(draft.id, draft.script ?? '');
    if (!entry) return { ...structuredClone(draft), ...(trial && { trial }) };
    const base = draft.base;
    const untouched = Boolean(draft.untouched) || (draft.schedule && sameText(draft, entry.automation));
    const moved = Boolean(!untouched && base && !sameText(base, entry.automation));
    const canOverwrite = Boolean(
      !moved && entry.automation.version && !isVersionShared(entry, entry.automation.version),
    );
    const { base: _b, ...rest } = draft;
    return {
      ...structuredClone(rest),
      ...(trial && { trial }),
      ...(untouched ? { untouched: true } : {
        ...(moved && { moved: true }),
        save: { next: nextVersionLabel(), ...(canOverwrite && { overwrite: entry.automation.version }) },
      }),
    };
  }

  function listReply(extra = {}) {
    return [{
      automations: [...entries.values()].map(project),
      drafts: [...drafts.values()].map(projectDraft),
      ...extra,
    }];
  }

  function pendingOf(trial) {
    if (!trial || trial.status === 'running') return [];
    const seen = new Set();
    const pending = [];
    for (const ev of trial.events) {
      const key = `${ev.topic}\0${ev.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!seenKeys.has(key)) pending.push({ ...ev, seen: false });
    }
    return pending;
  }

  function detailReply(id) {
    const entry = entries.get(id);
    const draft = drafts.get(id);
    if (!entry && !draft) return [{ error: '没有这个自动化任务。' }, 404];
    const projected = entry ? project(entry) : undefined;
    const projectedDraft = draft ? projectDraft(draft) : undefined;
    return [{
      ...(projected && { automation: projected }),
      ...(projectedDraft && { draft: projectedDraft }),
      runs: projected?.runs ?? [],
      events: entry?.events ?? [],
      pendingEvents: pendingOf(projectedDraft?.trial ?? projected?.trial),
    }];
  }

  function versionsReply(id) {
    const entry = entries.get(id);
    if (!entry) return [{ error: '没有这个自动化任务。' }, 404];
    const current = pickText(entry.automation);
    return [{
      ...(entry.history.official && { official: entry.history.official }),
      versions: entry.history.versions.map(v => ({
        version: v.version,
        at: v.at,
        text: v.text,
        changes: entry.history.official ? diffText(entry.history.official.text, v.text) : diffText(v.text, current),
        ...(v.shared?.length && { shared: v.shared }),
      })),
    }];
  }

  function runOutputReply(id, runId) {
    const entry = entries.get(id);
    const found = entry?.runs.find(item => item.id === runId);
    if (!found) return [{ error: '没有这次运行记录。' }, 404];
    const { fullOutput, truncated, ...run } = found;
    return [{ run, output: fullOutput ?? run.outputTail ?? '', ...(truncated && { truncated: true }) }];
  }

  function makeTrial(id, target, existingEntry) {
    const at = now();
    const runId = `trial-${++trialSeq}`;
    if (holdTrials.has(id)) {
      return {
        runId,
        status: 'running',
        startedAt: at,
        outputTail: `正在试跑 ${target.name || id}...`,
        events: [],
      };
    }
    if (failTrials.has(id)) {
      return {
        runId,
        status: 'failed',
        startedAt: at,
        endedAt: at + 800,
        durationMs: 800,
        reason: '退出码 1',
        outputTail: `试跑失败 ${target.name || id}`,
        events: [],
      };
    }
    const topic = target.topics?.[0] ?? 'default';
    const itemId = `trial-item-${id}`;
    const baseEvents = options?.trialEvents?.[id] ?? [
      ...(existingEntry?.events?.[0] ? [{
        topic: existingEntry.events[0].topic,
        id: existingEntry.events[0].id,
        title: existingEntry.events[0].title,
        seen: true,
        at,
      }] : []),
      {
        topic,
        id: itemId,
        title: `试跑发现新条目 ${itemId}`,
        data: { source: 'trial', itemId },
        seen: seenKeys.has(`${topic}\0${itemId}`),
        at,
      },
    ];
    return {
      runId,
      status: 'ok',
      startedAt: at,
      endedAt: at + 1_200,
      durationMs: 1_200,
      outputTail: `试跑完成：检查脚本 ${target.name || id}，发出 ${baseEvents.length} 条事件`,
      events: baseEvents.map(ev => ({ ...ev, seen: seenKeys.has(`${ev.topic}\0${ev.id}`) })),
    };
  }

  function applyPending(entry, pending, existing, runId) {
    if (pending.length === 0) return;
    if (existing === 'skip') {
      for (const item of pending) seenKeys.add(`${item.topic}\0${item.id}`);
      return;
    }
    for (const item of pending) {
      seenKeys.add(`${item.topic}\0${item.id}`);
      entry.events.unshift({
        eventId: `evt-${item.id}-${now()}`,
        topic: item.topic,
        id: item.id,
        title: item.title,
        ...(item.data !== undefined && { data: item.data }),
        at: now(),
        source: 'automation',
        automationId: entry.automation.id,
        ...(runId && { runId }),
        ...(entry.hasListeners ? {} : { noListener: true }),
        deliveries: [],
      });
    }
  }

  function updateRun(id, runId, patch) {
    const entry = entries.get(id);
    if (!entry) return false;
    let run = entry.runs.find(item => item.id === runId);
    if (!run) {
      if (!patch.create) return false;
      const prevAt = entry.runs[0]?.startedAt ?? 0;
      const startedAt = patch.startedAt ?? Math.max(now(), prevAt + 1);
      run = {
        id: runId || `run-${startedAt}`,
        startedAt,
        status: patch.status ?? 'running',
        fullOutput: patch.fullOutput ?? '',
      };
      entry.runs.unshift(run);
      if (run.status === 'running') entry.automation.running = true;
    }
    if (patch.appendOutput) run.fullOutput = `${run.fullOutput ?? ''}${patch.appendOutput}`;
    if (patch.fullOutput !== undefined) run.fullOutput = patch.fullOutput;
    if (patch.status !== undefined) {
      const continuousOk = entry.automation.schedule.kind === 'continuous' && patch.status === 'ok';
      run.status = continuousOk ? 'failed' : patch.status;
      if (continuousOk && patch.reason === undefined) run.reason = '持续运行脚本意外退出';
      if (run.status === 'running') {
        entry.automation.running = true;
      } else {
        const at = Math.max(now(), run.startedAt);
        run.endedAt = at;
        run.durationMs = Math.max(0, at - run.startedAt);
        run.outputTail = (run.fullOutput ?? '').slice(-400);
        entry.automation.running = entry.runs.some(item => item.status === 'running');
        if (run.status === 'failed' || run.status === 'timeout') {
          entry.automation.consecutiveFailures = (entry.automation.consecutiveFailures ?? 0) + 1;
        } else if (run.status === 'ok') {
          entry.automation.consecutiveFailures = 0;
        }
      }
    }
    if (patch.reason !== undefined) run.reason = patch.reason;
    return true;
  }

  function retryDelivery(eventId, listenerId) {
    for (const entry of entries.values()) {
      const event = entry.events.find(row => row.eventId === eventId);
      if (!event) continue;
      const delivery = event.deliveries.find(row => row.listenerId === listenerId);
      if (!delivery) return [{ error: '找不到这条投递。', ok: false, outcome: 'refused' }, 404];
      if (delivery.status !== 'pending' || !delivery.notifiedFailed) {
        return [{ error: '正在处理，不用再送。', ok: false, outcome: 'refused' }, 409];
      }
      delete delivery.notifiedFailed;
      delete delivery.lastError;
      delivery.attempts += 1;
      delivery.nextRetryAt = now() + min;
      return [{ ok: true, event }];
    }
    return [{ error: '找不到这条投递。', ok: false, outcome: 'refused' }, 404];
  }

  function change(input) {
    const { action, id, existing } = input ?? {};
    if (action === 'draft' && id === undefined) {
      const existingFresh = [...drafts.values()].find(d => d.fresh && d.untouched);
      if (existingFresh) return listReply({ saved: existingFresh.id });
      const draftId = `auto-draft-${++draftSeq}`;
      drafts.set(draftId, {
        id: draftId, name: '', note: '', slug: '', topics: [], script: '', fresh: true, untouched: true,
      });
      return listReply({ saved: draftId });
    }
    if (action === 'draft') {
      const entry = entries.get(id);
      if (!entry) return [{ error: '没有这个自动化任务。' }, 404];
      if (!drafts.has(id)) {
        drafts.set(id, {
          id,
          ...pickText(entry.automation),
          base: pickText(entry.automation),
          untouched: true,
        });
      }
      return listReply({ saved: id });
    }
    if (action === 'draft-change') {
      const draft = drafts.get(id);
      if (!draft) return [{ error: '这份草稿已经不在了。' }, 404];
      const contentChanged = input.script !== undefined || input.schedule !== undefined || input.topics !== undefined;
      for (const field of ['name', 'note', 'script', 'schedule', 'topics', 'slug']) {
        if (input[field] !== undefined) draft[field] = structuredClone(input[field]);
      }
      if (input.timeoutMinutes === null) delete draft.timeoutMinutes;
      else if (input.timeoutMinutes !== undefined) draft.timeoutMinutes = input.timeoutMinutes;
      delete draft.untouched;
      if (contentChanged) trials.delete(id);
      return listReply();
    }
    if (action === 'draft-drop') {
      if (!drafts.has(id)) return [{ error: '这份草稿已经不在了。' }, 404];
      drafts.delete(id);
      trials.delete(id);
      onDropSession?.(id);
      return listReply();
    }
    if (action === 'trial') {
      const draft = drafts.get(id);
      const entry = entries.get(id);
      if (!draft && !entry) return [{ error: '没有这个自动化任务。' }, 404];
      const target = draft ?? entry.automation;
      if (!String(target.script ?? '').trim()) return [{ error: '脚本不能为空。' }, 400];
      const trial = makeTrial(id, target, entry);
      trials.set(id, { script: target.script, trial });
      return listReply({ runId: trial.runId });
    }
    if (action === 'trial-stop') {
      const record = trials.get(id);
      const trial = record?.trial;
      if (trial && trial.status === 'running') {
        trial.status = 'stopped';
        trial.reason = '已停止';
        trial.endedAt = now();
        trial.durationMs = Math.max(0, trial.endedAt - trial.startedAt);
      }
      return listReply();
    }
    if (action === 'draft-save') {
      const draft = drafts.get(id);
      if (!draft) return [{ error: '这份草稿已经不在了。' }, 404];
      const existingEntry = entries.get(id);
      const draftTrial = trialOf(id, draft.script ?? '');
      if (!existingEntry) {
        const slug = String(draft.slug ?? '').trim();
        if (!slugPattern.test(slug)) return [{ error: '调用名格式不对。' }, 400];
        if (entries.has(slug)) return [{ error: `调用名「${slug}」已被占用，请换一个。`, reason: 'taken' }, 409];
        if (!String(draft.name ?? '').trim() || !draft.schedule || !String(draft.script ?? '').trim()) {
          return [{ error: '请填写完整的名称、计划和脚本。' }, 400];
        }
        const ver = nextVersionLabel();
        const text = pickText(draft);
        const created = {
          automation: {
            id: slug,
            ...text,
            version: ver,
            enabled: false,
            running: false,
          },
          runs: [],
          events: [],
          history: { versions: [{ version: ver, at: ver, text, shared: [] }] },
        };
        entries.set(slug, created);
        if (draftTrial) trials.set(slug, { script: text.script, trial: draftTrial });
        trials.delete(id);
        drafts.delete(id);
        onDropSession?.(id);
        return listReply({ saved: slug });
      }
      const pending = existingEntry.automation.enabled ? pendingOf(draftTrial) : [];
      if (pending.length > 0 && existing === undefined) {
        return [{
          error: `现在就有 ${pending.length} 条事件，要处理吗？`,
          reason: 'existing-events',
          count: pending.length,
          events: pending,
        }, 409];
      }
      const text = pickText(draft);
      if (input.overwrite === true && existingEntry.automation.version) {
        const row = existingEntry.history.versions.find(v => v.version === existingEntry.automation.version);
        if (row) row.text = text;
      } else {
        const ver = nextVersionLabel();
        existingEntry.history.versions.push({ version: ver, at: ver, text, shared: [] });
        existingEntry.automation.version = ver;
      }
      Object.assign(existingEntry.automation, text);
      if (pending.length > 0) applyPending(existingEntry, pending, existing, draftTrial?.runId);
      drafts.delete(id);
      onDropSession?.(id);
      return listReply({ saved: id });
    }

    const entry = typeof id === 'string' ? entries.get(id) : undefined;
    if (!entry) return [{ error: '没有这个自动化任务。' }, 404];
    if (action === 'use') {
      const target = input.version === undefined
        ? entry.history.official?.text
        : entry.history.versions.find(v => v.version === input.version)?.text;
      if (!target) return [{ error: '没有这个版本。' }, 404];
      Object.assign(entry.automation, pickText(target));
      if (input.version === undefined) delete entry.automation.version;
      else entry.automation.version = input.version;
      return listReply();
    }
    if (action === 'keep') {
      delete entry.automation.news;
      return listReply();
    }
    if (action === 'enable') {
      if (entry.automation.enabled) return listReply();
      const publishedTrial = trialOf(id, entry.automation.script);
      const pending = pendingOf(publishedTrial);
      if (pending.length > 0 && existing === undefined) {
        return [{
          error: `现在就有 ${pending.length} 条事件，要处理吗？`,
          reason: 'existing-events',
          count: pending.length,
          events: pending,
        }, 409];
      }
      if (pending.length > 0) {
        applyPending(entry, pending, existing, publishedTrial?.runId);
      }
      const at = now();
      entry.automation.enabled = true;
      entry.automation.consecutiveFailures = 0;
      if (entry.automation.schedule.kind === 'continuous') {
        entry.automation.running = true;
        delete entry.automation.nextAt;
        entry.runs.unshift({ id: `run-live-${at}`, startedAt: at, status: 'running', fullOutput: 'started\n' });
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
      drafts.delete(id);
      trials.delete(id);
      onDropSession?.(id);
      return listReply();
    }
    return [{ error: '自动化请求无效。' }, 400];
  }

  const sharePort = {
    take(id, version) {
      const entry = entries.get(id);
      const found = entry?.history.versions.find(v => v.version === version);
      if (!entry || !found) return { error: { error: '没有这个版本。' }, status: 404 };
      return {
        item: id,
        name: found.text.name,
        note: found.text.note,
        version,
        content: pickText(found.text),
      };
    },
    mark(id, version, mark) {
      const entry = entries.get(id);
      const found = entry?.history.versions.find(v => v.version === version);
      if (!entry || !found) return;
      found.shared = [...(found.shared ?? []).filter(m => !(m.hub === mark.hub && m.hash === mark.hash)), mark];
      syncShared(entry);
    },
    install({ content, origin }, as) {
      const slug = (as ?? origin.item).trim();
      if (!slugPattern.test(slug)) return { error: { error: '调用名格式不对。' }, status: 400 };
      if (entries.has(slug)) return { error: { error: `调用名「${slug}」已被占用，请换一个。`, reason: 'taken' }, status: 409 };
      const text = pickText(content);
      entries.set(slug, {
        automation: { id: slug, ...text, enabled: false, running: false, origin },
        runs: [],
        events: [],
        pendingEvents: [],
        history: { official: { at: origin.at, text }, versions: [] },
      });
      return { id: slug };
    },
    compare(id, incoming) {
      const entry = entries.get(id);
      return {
        news: diffText(entry.history.official.text, incoming),
        mine: diffText(incoming, pickText(entry.automation)),
      };
    },
    adopt(id, incoming, origin) {
      const entry = entries.get(id);
      const text = pickText(incoming);
      entry.history.official = { at: origin.at, text };
      Object.assign(entry.automation, text);
      entry.automation.origin = origin;
      delete entry.automation.version;
      delete entry.automation.news;
    },
    keep(id, hash) {
      const entry = entries.get(id);
      if (entry?.automation.origin) entry.automation.origin = { ...entry.automation.origin, seen: hash };
    },
    origin: id => entries.get(id)?.automation.origin,
  };

  function writeDraft(id, patch = {}) {
    if (!drafts.has(id) && patch.create) {
      const entry = entries.get(id);
      if (entry) {
        drafts.set(id, {
          id,
          ...pickText(entry.automation),
          base: pickText(entry.automation),
          untouched: true,
        });
      } else if (patch.fresh) {
        drafts.set(id, {
          id, name: '', note: '', slug: '', topics: [], script: '', fresh: true, untouched: true,
        });
      }
    }
    const draft = drafts.get(id);
    if (!draft) return false;
    let contentTouched = false;
    for (const field of ['name', 'note', 'script', 'schedule', 'topics', 'slug']) {
      if (patch[field] !== undefined) {
        draft[field] = structuredClone(patch[field]);
        contentTouched = true;
      }
    }
    if (patch.timeoutMinutes === null) {
      delete draft.timeoutMinutes;
      contentTouched = true;
    } else if (patch.timeoutMinutes !== undefined) {
      draft.timeoutMinutes = patch.timeoutMinutes;
      contentTouched = true;
    }
    if (contentTouched) delete draft.untouched;
    if ('editing' in patch) {
      if (patch.editing) draft.editing = patch.editing;
      else delete draft.editing;
    }
    return true;
  }

  return {
    updateRun,
    writeDraft,
    editing: id => drafts.has(id),
    sharePort,
    route(method, pathname, searchParams, input) {
      if (pathname === '/api/automations') {
        return method === 'GET' ? listReply() : change(input);
      }
      const versionsMatch = /^\/api\/automations\/([^/]+)\/versions$/.exec(pathname);
      if (versionsMatch && method === 'GET') {
        return versionsReply(decodeURIComponent(versionsMatch[1]));
      }
      const runMatch = /^\/api\/automations\/([^/]+)\/runs\/([^/]+)$/.exec(pathname);
      if (runMatch && method === 'GET') {
        return runOutputReply(decodeURIComponent(runMatch[1]), decodeURIComponent(runMatch[2]));
      }
      const detailMatch = /^\/api\/automations\/([^/]+)$/.exec(pathname);
      if (detailMatch && method === 'GET') {
        return detailReply(decodeURIComponent(detailMatch[1]));
      }
      const retryMatch = /^\/api\/events\/([^/]+)\/deliveries\/([^/]+)\/retry$/.exec(pathname);
      if (retryMatch && method === 'POST') {
        return retryDelivery(decodeURIComponent(retryMatch[1]), decodeURIComponent(retryMatch[2]));
      }
      if (pathname === '/api/automation-events' && method === 'GET') {
        const topic = searchParams.get('topic');
        const automationId = searchParams.get('automationId');
        const all = [...entries.values()].flatMap(entry => entry.events);
        const filtered = all.filter(ev =>
          (!topic || ev.topic === topic) && (!automationId || ev.automationId === automationId),
        );
        return [{ events: filtered }];
      }
      return undefined;
    },
  };
}
