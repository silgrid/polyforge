// Go: internal/polyforge/stepcall/language.go (polyforge#286 dev.29 D3a).
//
// The language of the daemon's step agents, `[daemon] agent_language`. One
// fact, one place: the vocabulary and its default (the spawn journal's
// record of a dispatch's language, so the capsule module holds them), the
// hand-off body's headings and every label the daemon stamps on
// artifacts/handoff.md in each language, live here.

import { DefaultLanguage, LangEN, LangZhCN, isLanguage } from '../../../execution/src/capsule/index.ts';

// The agent languages `[daemon] agent_language` accepts, and the one an absent key means.
export { DefaultLanguage, LangEN, LangZhCN, isLanguage };

/** The body template's seven headings per language, in the template's order (design #483 §6; workflows/_shared/handoff.md). */
const bodySections: ReadonlyMap<string, readonly string[]> = new Map([
  [LangZhCN, ['结论', '这一步要回答什么', '做了什么', '关键决定和理由', '验证', '发现的问题和风险', '给下游与未决']],
  [LangEN, ['Conclusion', 'The question this step answers', 'What was done', 'Decisions and why', 'Verification', 'Problems and risks found', 'For downstream, and what is open']],
]);

/** The heading a body carries, per language, when its step handed off before. */
const reentrySections: ReadonlyMap<string, string> = new Map([
  [LangZhCN, '回应上一轮'],
  [LangEN, 'Reply to the previous round'],
]);

/** The seven body headings of lang, in order (a fresh array); an absent or unknown language answers DefaultLanguage's. */
export function bodySectionsOf(lang: string): string[] {
  return [...(bodySections.get(lang) ?? bodySections.get(DefaultLanguage)!)];
}

/** The re-entry heading of lang; an absent or unknown language answers DefaultLanguage's. */
export function reentrySectionOf(lang: string): string {
  return reentrySections.get(lang) ?? reentrySections.get(DefaultLanguage)!;
}

/**
 * Every label the daemon stamps on artifacts/handoff.md in one language: the
 * opening, a section's header and the event sections. A field with verbs
 * (%s, %d) is a Go format string; one starting with a separator carries its
 * language's punctuation. Fields are Go's, camelCased, in Go's order.
 */
export interface Labels {
  // The opening: its title, note, table, acceptance and lane step order.
  readonly doc: string;
  readonly openingNote: string;
  readonly item: string;
  readonly value: string;
  readonly workItem: string;
  readonly project: string;
  readonly lane: string;
  readonly goal: string;
  readonly acceptance: string;
  readonly noAcceptance: string;
  readonly stepOrder: string;
  readonly gateRewindsTo: string;
  readonly waivable: string;
  readonly lastStep: string;
  readonly skipped: string;
  readonly noteList: string;
  readonly noteSep: string;
  readonly maxRewinds: string;
  // A section's header (renderSection) and its repos' diff stat.
  readonly sectionTitle: string;
  readonly stampNote: string;
  readonly step: string;
  readonly round: string;
  readonly dispatch: string;
  readonly started: string;
  readonly ended: string;
  readonly duration: string;
  readonly model: string;
  readonly status: string;
  readonly reason: string;
  readonly evidence: string;
  readonly repoCommits: string;
  readonly noRepo: string;
  readonly startUnknown: string;
  readonly repoStat: string;
  readonly usage: string;
  readonly usageScope: string;
  readonly statStartUnknown: string;
  readonly statNoCommits: string;
  readonly statUnavailable: string;
  readonly statNoChanges: string;
  readonly roundEvents: string;
  readonly ownerMessages: string;
  readonly none: string;
  readonly perOwner: string;
  readonly body: string;
  // The event sections (回退 / Rewind, 收尾 / Close).
  readonly event: string;
  readonly rewind: string;
  readonly close: string;
  readonly eventNote: string;
  readonly trigger: string;
  readonly triggerText: string;
  readonly triggerPerOwner: string;
  readonly eventReason: string;
  readonly reasonSeeBody: string;
  readonly resultEnded: string;
  readonly resultCanceled: string;
  readonly redo: string;
  readonly rewinds: string;
  readonly ownerRewinds: string;
  readonly uncountedRewinds: string;
  readonly perOwnerUncounted: string;
  readonly howToRead: string;
  readonly resultCompleted: string;
}

const zhCN: Labels = Object.freeze({
  doc: '交接文档',
  openingNote: '本文件只追加：开头和事件段由 daemon 写入；每段的头部由 daemon 盖章，正文由该步经 `pf step handoff` 写入',
  item: '项',
  value: '值',
  workItem: '工单',
  project: '项目',
  lane: '车道',
  goal: '目标',
  acceptance: '验收清单（工单原文）',
  noAcceptance: '（工单正文没有验收段：`## Acceptance` / `## 验收`）',
  stepOrder: '车道步骤顺序',
  gateRewindsTo: '，fail 回退到 `%s`',
  waivable: '，可放行',
  lastStep: '最后一步',
  skipped: '已跳过',
  noteList: '（%s）',
  noteSep: '；',
  maxRewinds: '回退次数上限（max_rewinds）：%d',

  sectionTitle: '%s · 第 %d 轮 · 派发 %d · %s',
  stampNote: '以下头部由 daemon 盖章（调用台账 seq %d），step 不写',
  step: '步骤',
  round: '轮次',
  dispatch: '派发',
  started: '开始',
  ended: '结束',
  duration: '耗时',
  model: '模型',
  status: '状态',
  reason: '原因',
  evidence: '证据',
  repoCommits: '各仓提交',
  noRepo: '（无任务仓）',
  startUnknown: '（起点未知）',
  repoStat: '（%s）',
  usage: 'Token 用量',
  usageScope: '子 agent 用量',
  statStartUnknown: '起点未知',
  statNoCommits: '无新提交',
  statUnavailable: '改动统计不可得',
  statNoChanges: '无改动',
  roundEvents: '本轮事件',
  ownerMessages: '本步本轮收到的 owner 消息',
  none: '（无）',
  perOwner: '`--per-owner` 引用的 owner 消息',
  body: '正文（step 撰写）',

  event: '事件',
  rewind: '回退',
  close: '收尾',
  eventNote: 'daemon 写入',
  trigger: '触发：%s',
  triggerText: '`%s` 第 %d 轮交接 `%s`（调用台账 call %d）',
  triggerPerOwner: '，依据 owner 消息 `%s`（原文见该段头部）',
  eventReason: '原因：%s',
  reasonSeeBody: '见该步该段正文',
  resultEnded: '结果：工单结束，状态 `%s`',
  resultCanceled: '结果：owner 取消，工单以 canceled 结束',
  redo: '要重做的步骤（按顺序）：%s',
  rewinds: '回退次数：%d/%d',
  ownerRewinds: '（另有 owner 的回退 %d 次，不计次数）',
  uncountedRewinds: '（另有不计数类回退 %d/%d 次）',
  perOwnerUncounted: '；本次依据 owner 的话，不计次数',
  howToRead: '读法：被点名的步骤逐条回应上一轮（正文加「回应上一轮」）；它们之前的段落仍然有效、可以参考',
  resultCompleted: '结果：车道的每一步都已 done，daemon 收尾（wrap）工单',
});

const en: Labels = Object.freeze({
  doc: 'Hand-off document',
  openingNote: 'append-only: the daemon writes the opening and the events and stamps each section\'s header; each step writes its body through `pf step handoff`',
  item: 'Item',
  value: 'Value',
  workItem: 'Work item',
  project: 'Project',
  lane: 'Lane',
  goal: 'Goal',
  acceptance: 'Acceptance (verbatim from the work item)',
  noAcceptance: '(the work item has no `## Acceptance` section)',
  stepOrder: 'Lane step order',
  gateRewindsTo: ', fail rewinds to `%s`',
  waivable: ', waivable',
  lastStep: 'last step',
  skipped: 'skipped',
  noteList: ' (%s)',
  noteSep: '; ',
  maxRewinds: 'Rewind budget (max_rewinds): %d',

  sectionTitle: '%s · round %d · dispatch %d · %s',
  stampNote: 'the header below is the daemon\'s stamp (call ledger seq %d); the step does not write it',
  step: 'Step',
  round: 'Round',
  dispatch: 'Dispatch',
  started: 'Started',
  ended: 'Ended',
  duration: 'Duration',
  model: 'Model',
  status: 'Status',
  reason: 'Reason',
  evidence: 'Evidence',
  repoCommits: 'Task repo commits',
  noRepo: '(no task repo)',
  startUnknown: '(start unknown)',
  repoStat: ' (%s)',
  usage: 'Token usage',
  usageScope: 'Sub-agent usage',
  statStartUnknown: 'start unknown',
  statNoCommits: 'no new commits',
  statUnavailable: 'diff stat unavailable',
  statNoChanges: 'no changes',
  roundEvents: 'Events of this round',
  ownerMessages: 'Owner messages to this step this round',
  none: '(none)',
  perOwner: 'The owner message `--per-owner` cites',
  body: 'Body (written by the step)',

  event: 'Event',
  rewind: 'Rewind',
  close: 'Close',
  eventNote: 'written by the daemon',
  trigger: 'Trigger: %s',
  triggerText: '`%s` round %d handed off `%s` (call ledger call %d)',
  triggerPerOwner: ', resting on the owner message `%s` (quoted verbatim in that section\'s header)',
  eventReason: 'Reason: %s',
  reasonSeeBody: 'see that step\'s section body',
  resultEnded: 'Result: the work item ended, status `%s`',
  resultCanceled: 'Result: the owner cancelled; the work item ended canceled',
  redo: 'Steps to redo (in order): %s',
  rewinds: 'Rewinds: %d/%d',
  ownerRewinds: ' (plus %d owner rewinds, not counted)',
  uncountedRewinds: ' (plus %d/%d lane-declared uncounted rewinds)',
  perOwnerUncounted: '; this one rests on the owner\'s word and is not counted',
  howToRead: 'How to read: each named step answers the previous round point by point (its body adds the re-entry heading); the sections before it still stand as reference',
  resultCompleted: 'Result: every step of the lane is done; the daemon wraps the work item',
});

const labels: ReadonlyMap<string, Labels> = new Map([
  [LangZhCN, zhCN],
  [LangEN, en],
]);

/**
 * The lane-changed event's title and line (dev.31 REG-HOST: a re-claim's lane snapshot is not the one the capsule
 * carried), per language; kept beside Labels, whose fields the dev.28 oracle pins. Unknown languages answer
 * DefaultLanguage's.
 */
export function laneChangedLabels(lang: string): { title: string; text: string } {
  return lang !== LangZhCN
    ? { title: 'Lane changed', text: "this claim's lane `%s` (source %s) is not the snapshot the capsule carried: content hash `%s` → `%s`; the sections above were written against the earlier content" }
    : { title: '车道内容变更', text: '本次认领取的车道 `%s`（来源 %s）与胶囊里原有的快照不同：内容哈希 `%s` → `%s`；上面的段落基于原来的内容' };
}

/** The stamp labels of lang (a frozen table); an absent or unknown language answers DefaultLanguage's. */
export function labelsOf(lang: string): Labels {
  return labels.get(lang) ?? labels.get(DefaultLanguage)!;
}

/**
 * Go's fmt.Sprintf for the label format strings: %s and %d (a string, a
 * number or a bigint, written as Go writes them) and %%. Any other verb is a
 * programming error.
 */
export function sprintf(format: string, ...args: readonly (string | number | bigint)[]): string {
  let out = '';
  let n = 0;
  for (let i = 0; i < format.length; i++) {
    const c = format[i]!;
    if (c !== '%') {
      out += c;
      continue;
    }
    const v = format[++i];
    if (v === '%') {
      out += '%';
      continue;
    }
    if (v !== 's' && v !== 'd') throw new Error(`sprintf: unsupported verb %${v}`);
    if (n >= args.length) {
      out += `%!${v}(MISSING)`;
      continue;
    }
    out += String(args[n++]);
  }
  return out;
}
