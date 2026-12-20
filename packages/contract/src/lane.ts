import type { WorkflowSessionView } from './workflow-session.ts';

export const LANE_FORMAT = 1;

export type LaneOwe = { file: string } | { evidence: string } | { handoff: string }
  | `${'file' | 'evidence' | 'handoff'}:${string}`;

export type LaneStep = {
  id: string;
  run: 'session' | 'tool:sync' | 'tool:publish' | 'tool:merge';
  brief?: string;
  back?: string[];
  budget?: string;
  owes?: LaneOwe[];
  access?: { files?: string; network?: string; deny?: string[] };
  hub?: { verbs: string[]; attrs?: string[] };
};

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
  steps: LaneStep[];
};

export type LaneFiles = Record<string, string>;
export type LaneVersion = { name: string; version: number };
export type LaneCatalogDetail = { name: string; version: number; summary: string; steps: LaneStep[] };
export type LaneSource = LanePin['source'];
export type LaneUpdate = { hash: string; versionLabel: string };
export type LaneEntry = LaneVersion & {
  source: LaneSource;
  hash?: string;
  builtin?: boolean;
  readonly?: boolean;
  versionLabel?: string;
  header?: LaneHeader;
  error?: string;
  update?: LaneUpdate;
  /** The lane identity (a workspace lane's `wf_<16hex>` id). */
  id?: string;
  /** A workspace lane whose last save has not finished writing its published directory. */
  pending?: boolean;
};
export type LaneRead = {
  files: LaneFiles;
  header: LaneHeader;
  pin: LanePin;
  hash: string;
  builtin: boolean;
  readonly: boolean;
  versionLabel: string;
  update?: LaneUpdate;
};
export type LaneSeedStatus = 'available' | 'installed' | 'update' | 'conflict';
export type LaneSeedEntry = {
  name: string;
  hash: string;
  versionLabel: string;
  summary?: string;
  header?: LaneHeader;
  status: LaneSeedStatus;
  installedHash?: string;
  error?: string;
};
export type LaneCopyKind = 'new' | 'edit' | 'clone';
export type LaneCopyView = {
  id: string;
  kind: LaneCopyKind;
  baseHash: string;
  lastSavedName?: string;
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
  createdAt: string;
  name?: string;
  summary?: string;
  hash?: string;
  errors?: string[];
};
export type LaneOpenCopyInput = { kind: LaneCopyKind; name: string; source?: string; summary?: string };
export type LaneVersionRecord = { label: string; hash: string; savedAt: string };
export type LaneVersionView = LaneVersionRecord & { current?: boolean };
export type LaneVersionContentView = LaneVersionRecord & { files: LaneFiles; header: LaneHeader };

export interface LaneClient {
  list(): Promise<LaneEntry[]>;
  read(name: string): Promise<LaneRead>;
  publish(name: string): Promise<LaneVersion>;
  install(name: string, version: number): Promise<{ name: string; version: number; registered: boolean }>;
  seeds(): Promise<LaneSeedEntry[]>;
  catalog(): Promise<LaneVersion[]>;
  catalogRead(name: string, version: number): Promise<LaneCatalogDetail>;
  remove(name: string, options: { ifHash: string }): Promise<void>;
  installBuiltin(name: string, expected: { seedHash: string; expect: 'installed' | 'absent'; ifHash?: string }): Promise<LaneEntry>;
  copies(): Promise<LaneCopySummary[]>;
  openCopy(open: LaneOpenCopyInput): Promise<LaneCopyView>;
  readCopy(id: string): Promise<LaneCopyView>;
  writeCopy(id: string, input: { path: string; content: string; ifHash?: string }): Promise<LaneCopyView>;
  discardCopy(id: string): Promise<void>;
  saveCopy(id: string): Promise<LaneRead>;
  versions(name: string): Promise<LaneVersionView[]>;
  versionContent(name: string, version: string): Promise<LaneVersionContentView>;
  startFromVersion(name: string, version: string): Promise<LaneCopyView>;
  ensureWorkflowSession(input: { id: string; harness: string }): Promise<{ success: boolean; sessionId: string; harness: string; cwd: string }>;
  workflowSessions(options?: { id?: string }): Promise<WorkflowSessionView[]>;
}
export type LanePin = {
  source: 'workspace' | 'factory' | 'registry';
  name: string;
  version: number;
  hash: string;
};
