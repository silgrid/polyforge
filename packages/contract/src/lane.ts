import type { ShareMark, ShareOrigin } from './shares.ts';
import type { WorkflowSessionView } from './workflow-session.ts';

export const LANE_FORMAT = 1;

export type LaneOwe = { file: string } | { evidence: string } | { handoff: string }
  | `${'file' | 'evidence' | 'handoff'}:${string}`;

export type LaneMetric = 'review' | 'fixup' | 'verification';

export const LANE_TOOLS = ['sync', 'publish', 'merge'] as const;
export type LaneTool = (typeof LANE_TOOLS)[number];
export const LANE_VERDICTS = ['merge', 'fixup', 'redo'] as const;

export type LaneFieldRule = { in?: string[]; pass?: string[] };

export type LaneStep = {
  id: string;
  run: 'session' | `tool:${LaneTool | 'script'}` | `scripts/${string}`;
  brief?: string;
  back?: string[];
  budget?: string;
  interrupt?: 'never';
  inputs?: Record<string, string>;
  owes?: LaneOwe[];
  fields?: Record<string, LaneFieldRule>;
  access?: { files?: string; network?: string; deny?: string[] };
  metric?: LaneMetric;
  hub?: { verbs: string[]; attrs?: string[] };
};

export const stepUsesSession = ({ run, brief }: { run: string; brief?: string }) => run === 'session' || (run === 'tool:sync' && !!brief);

export const scriptOf = ({ run, script }: { run: string; script?: string }) => run === 'tool:script' ? script : run.startsWith('scripts/') ? run : undefined;

export type LaneHeader = {
  format: typeof LANE_FORMAT;
  lane: string;
  summary: string;
  max_rework?: number;
  acceptance?: 'none' | 'required';
  exclusive?: boolean;
  branch?: string;
  fits?: { conf_paths: string };
  params?: Record<string, string>;
  done?: LaneOwe[];
  steps: LaneStep[];
};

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
  createdAt: string;
  name?: string;
  summary?: string;
  hash?: string;
  errors?: string[];
};
export type LaneSaveOptions = { overwrite?: boolean };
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
