import { workedBySession } from './session-lane.ts';
import type { ShareMark, ShareOrigin } from './shares.ts';
import type { WorkflowSessionView } from './workflow-session.ts';
import type { LibraryEditingState } from './wire/client/contract.ts';
import { isRecord } from './wire/client/wire.ts';

export const LANE_FORMAT = 1;

export type LaneOwe = { file: string } | { evidence: string } | { handoff: string }
  | `${'file' | 'evidence' | 'handoff'}:${string}`;

export type LaneMetric = 'review' | 'fixup' | 'verification';

export type LaneFieldRule = { in?: string[]; pass?: string[] };

export type LaneActionMeta = {
  label: string;
  alone?: boolean;
  brief?: boolean;
  mode?: 'background' | 'inline';
  briefNote?: string;
  humanOption?: string;
};

export const TICKET_ACTIONS = {
  sync: { label: '同步', alone: true, brief: true, mode: 'inline', briefNote: '冲突时开会话' },
  publish: { label: '发布', alone: true, mode: 'inline' },
  merge: { label: '合入', alone: true, mode: 'inline', humanOption: '人工合并' },
  checks: { label: '检查计划', mode: 'inline' },
} as const satisfies Record<string, LaneActionMeta>;

export type LaneTool = keyof typeof TICKET_ACTIONS;
export const LANE_TOOLS = Object.keys(TICKET_ACTIONS) as readonly LaneTool[];
export const TICKET_EVIDENCE = ['plan-fast', 'plan-light', 'plan-full'] as const;
export const LANE_VERDICTS = ['merge', 'fixup', 'redo'] as const;

export type LaneNext = string | { to: string; when?: string };

export type LanePipeline = {
  steps: string[];
  concurrent?: string[];
  progress: string;
  label?: string;
};

export type CoreLaneStep = {
  id: string;
  run: 'session' | `tool:${string}` | `scripts/${string}`;
  brief?: string;
  back?: string[];
  next?: LaneNext[];
  budget?: string;
  interrupt?: 'never';
  inputs?: Record<string, string>;
  actions?: string[];
  owes?: LaneOwe[];
  fields?: Record<string, LaneFieldRule>;
  access?: { files?: string; network?: string; deny?: string[] };
};

export type TicketLaneStepFields = {
  metric?: LaneMetric;
  hub?: { verbs: string[]; attrs?: string[] };
};

export type LaneStep = CoreLaneStep & TicketLaneStepFields;

export const actionOf = ({ run }: { run?: string }) =>
  typeof run === 'string' && run.startsWith('tool:') ? run.slice('tool:'.length) : undefined;

export const knownAction = (
  name: string | undefined,
  actions: Readonly<Record<string, LaneActionMeta>> = TICKET_ACTIONS,
) => Boolean(name && name !== 'script' && Object.hasOwn(actions, name));

export const stepUsesSession = (
  { run, brief }: { run?: string; brief?: string },
  actions: Readonly<Record<string, LaneActionMeta>> = TICKET_ACTIONS,
) => {
  if (run === 'session') return true;
  const name = actionOf({ run });
  return Boolean(name && brief && actions[name]?.brief);
};

export const scriptOf = ({ run, script }: { run: string; script?: string }) => run === 'tool:script' ? script : run.startsWith('scripts/') ? run : undefined;

export type CoreLaneHeader = {
  format: typeof LANE_FORMAT;
  lane: string;
  summary: string;
  max_rework?: number;
  exclusive?: boolean;
  params?: Record<string, string>;
  done?: LaneOwe[];
  pipelines?: LanePipeline[];
  steps: LaneStep[];
};

export type TicketLaneHeaderFields = {
  acceptance?: 'none' | 'required';
  branch?: string;
  fits?: { conf_paths: string };
};

export type LaneHeader = CoreLaneHeader & TicketLaneHeaderFields;

export type LaneHeaderField = (value: unknown) => string | undefined;
export type LaneStepField = {
  check: (value: unknown, step?: LaneStep) => boolean;
  forbidOnScript?: true;
};
export type LaneFields = {
  header?: Readonly<Record<string, LaneHeaderField>>;
  step?: Readonly<Record<string, LaneStepField>>;
  actions?: Readonly<Record<string, LaneActionMeta>>;
};

export const isNonEmptyText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
export const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isNonEmptyText);

export const TICKET_LANE_FIELDS = {
  actions: TICKET_ACTIONS,
  header: {
    acceptance: value => value === 'required' || value === 'none' ? undefined : 'acceptance',
    branch: value => isNonEmptyText(value) ? undefined : 'branch',
    fits: value => isRecord(value) && isNonEmptyText(value.conf_paths) ? undefined : 'fits.conf_paths',
  } satisfies Record<keyof TicketLaneHeaderFields, LaneHeaderField>,
  step: {
    metric: {
      check: (value, step) => {
        if (value !== 'review' && value !== 'fixup' && value !== 'verification') return false;
        if (value !== 'review') return true;
        const rule = step?.fields?.verdict;
        if (!rule) return true;
        const allowed = LANE_VERDICTS as readonly string[];
        return [...(rule.in ?? []), ...(rule.pass ?? [])].every(v => allowed.includes(v));
      },
    },
    hub: {
      forbidOnScript: true,
      check: value => isRecord(value) && isTextList(value.verbs) && (!('attrs' in value) || isTextList(value.attrs)),
    },
  } satisfies Record<keyof TicketLaneStepFields, LaneStepField>,
} as const satisfies LaneFields;

export function hostLaneNames(entries: readonly Pick<LaneEntry, 'name' | 'source'>[]): ReadonlySet<string> {
  return new Set(entries.filter(row => row.source !== 'registry').map(row => row.name));
}

export function isMissingHostLane(
  bundle: string | null | undefined,
  names: ReadonlySet<string> | null | undefined,
): boolean {
  return Boolean(names && bundle && !workedBySession(bundle) && !names.has(bundle));
}

export const LANE_AGENT_FILE = 'AGENT.md';
export const laneAgentAccess = ['allow-all', 'look'] as const;
export type LaneAgent = { models?: string[]; access?: (typeof laneAgentAccess)[number]; prompt: string };

export type LaneFiles = Record<string, string>;
export type LaneVersion = { name: string; version: number };
export type LaneSource = LanePin['source'];
export type LaneEntry = LaneVersion & {
  source: LaneSource;
  hash?: string;
  builtin?: boolean;
  customized?: boolean;
  news?: boolean;
  versionLabel?: string;
  header?: LaneHeader;
  ticketOnly?: true;
  error?: string;
  id?: string;
  pending?: boolean;
  origin?: ShareOrigin;
  shared?: ShareMark[];
};
export type LaneRead = {
  files: LaneFiles;
  header: LaneHeader;
  pin: LanePin;
  hash: string;
  builtin: boolean;
  customized?: boolean;
  news?: boolean;
  versionLabel: string;
  trial?: string;
};
export type LaneCopyKind = 'new' | 'edit' | 'clone';
export type LaneCopyView = {
  id: string;
  kind: LaneCopyKind;
  baseHash: string;
  lastSavedName?: string;
  began?: string;
  builtin?: boolean;
  dropsOnDiscard?: boolean;
  canOverwrite?: boolean;
  nextVersion?: string;
  moved?: boolean;
  createdAt: string;
  files: LaneFiles;
  header: LaneHeader | null;
  errors: string[];
  name?: string;
  summary?: string;
  hash?: string;
};
export type LaneCopySummary = {
  id: string;
  kind: LaneCopyKind;
  baseHash: string;
  lastSavedName?: string;
  began?: string;
  builtin?: boolean;
  dropsOnDiscard?: boolean;
  createdAt: string;
  name?: string;
  summary?: string;
  hash?: string;
  errors?: string[];
  editing?: LibraryEditingState;
};
export type LaneSaveOptions = { overwrite?: boolean; ifHash?: string };
export type LaneOpenCopyInput = { kind: LaneCopyKind; name: string; source?: string; summary?: string };
export type LaneVersionRecord = { label: string; hash: string; savedAt: string; shared?: ShareMark[] };
export type LaneVersionView = LaneVersionRecord & { current?: boolean };
export type LaneVersionContentView = LaneVersionRecord & { files: LaneFiles; header: LaneHeader };

export const LANE_TRIAL_FILE = 'trial.yaml';
export type LaneTrialPath = 'normal' | 'rework' | 'failed' | 'empty';
export type LaneTrialWords = {
  paths: Record<LaneTrialPath, string>;
  engine: string;
  checked: string;
  unchecked: string;
};
export const LANE_TRIAL_PATHS: Record<LaneTrialPath, string> = {
  normal: '正常',
  rework: '退回重写',
  failed: '有一步失败',
  empty: '没东西可做',
};
export const LANE_TRIAL_UNCHECKED = '说明文字、排队、项目里跳过的步骤、权限、时限';
export const LANE_TRIAL_WORDS: LaneTrialWords = {
  paths: LANE_TRIAL_PATHS,
  engine: '正式运行的检查',
  checked: '只查产出、证据、交接和完成时的检查对不对得上。',
  unchecked: LANE_TRIAL_UNCHECKED,
};
export const laneTrialWords = (trial?: Pick<LaneTrial, 'words'>): LaneTrialWords => trial?.words ?? LANE_TRIAL_WORDS;
export type LaneTrialRow = {
  path: LaneTrialPath;
  status: 'pass' | 'fail' | 'na';
  reason?: string;
  steps: string[];
  end?: 'done' | 'ask' | 'fail';
  at?: string;
  engine: string[];
  extra: string[];
  mergeChecks: number;
};
export type LaneTrial = { ok: boolean; missing: boolean; paths: LaneTrialRow[]; problems: string[]; words?: LaneTrialWords };

export interface LaneClient {
  list(): Promise<LaneEntry[]>;
  read(name: string): Promise<LaneRead>;
  remove(name: string, options: { ifHash: string }): Promise<void>;
  copies(): Promise<LaneCopySummary[]>;
  openCopy(open: LaneOpenCopyInput): Promise<LaneCopyView>;
  readCopy(id: string): Promise<LaneCopyView>;
  writeCopy(id: string, input: { path: string; content: string; ifHash?: string }): Promise<LaneCopyView>;
  discardCopy(id: string): Promise<void>;
  saveCopy(id: string, options?: LaneSaveOptions): Promise<LaneRead>;
  versions(name: string): Promise<LaneVersionView[]>;
  versionContent(name: string, version: string): Promise<LaneVersionContentView>;
  startFromVersion(name: string, version: string): Promise<LaneCopyView>;
  useVersion(name: string, version?: string): Promise<LaneRead>;
  keepMine(name: string): Promise<void>;
  trial(name: string): Promise<LaneTrial>;
  trialCopy(id: string): Promise<LaneTrial>;
  ensureWorkflowSession(input: { id: string; harness?: string }): Promise<{ success: boolean; sessionId: string; harness: string; cwd: string }>;
  workflowSessions(options?: { id?: string }): Promise<WorkflowSessionView[]>;
}
export type LanePin = {
  source: 'workspace' | 'factory' | 'registry';
  name: string;
  version: number;
  hash: string;
};
