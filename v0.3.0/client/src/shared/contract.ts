import type { HarnessOptions, HarnessPicks } from './harness-options.ts';
import type { InitResult, Workspace, WorkspaceIndex } from './workspaces.ts';

export const CALL = 'workstation:call';
export const EVENTS = 'workstation:event';

export type Harness = 'pi' | 'claude';
export type HarnessUpdateStatus = 'updating' | 'updated' | 'up-to-date' | 'failed';
export type HarnessInstallation = {
  id: Harness; state: 'missing' | 'installing' | 'ready' | 'failed'; version?: string; error?: string; updateStatus?: HarnessUpdateStatus;
};
export type HarnessInstallations =
  | { kind: 'snapshot'; harnesses: readonly HarnessInstallation[] }
  | { kind: 'unsupported' | 'expired' };
export type DeliveryMode = 'steer' | 'followUp';
export type ImageAttachment = { type: 'image'; mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string };
export type AuthMode = 'none' | 'cookie' | 'basic';
export type Config = { address: string; auth: AuthMode; password: string };
export type Session = {
  id: string; title: string; cwd: string; harness: Harness | 'unknown'; archived: boolean;
  /** The registered workspace whose directory holds cwd (see `matchWorkspace`); null outside every workspace. */
  workspace: string | null;
  /** A general conversation: cwd is the workstation root itself. */
  general: boolean;
  /** Last activity (last history write or metadata update) in epoch milliseconds, when the workstation reports it. */
  modified?: number;
};
/**
 * `defaultCwd` is the workstation root: general conversations run there. `stationIssue` is the workstation's failed
 * start precondition (an outdated Mac app or workstation image), the same text as the settings' `issues.station`.
 */
export type SessionList = { sessions: Session[]; running: string[]; awaiting: string[]; defaultCwd?: string; stationIssue?: string };
// Workspace registration (GET/POST/PATCH/DELETE /api/workspaces…); the shared shapes are in ./workspaces.ts.
/** `inside`: within a workspace or pf mapping; `contains`: holds one. Only a `free` directory can be added, renamed or deleted. */
export type WorkspaceDirectory = { name: string; path: string; state: 'free' | 'workspace' | 'inside' | 'contains' | 'readonly' };
/** One listed directory: `state` is its own, `parent` null at the workstation root. */
export type WorkspaceDirectories = { path: string; parent: string | null; state: WorkspaceDirectory['state']; entries: WorkspaceDirectory[]; truncated: boolean };
export type WorkspaceAdded = { workspace: Workspace; init: InitResult[] };
/**
 * A workspace a Cell still maps cannot be removed: clear its projects first. `unreadable` names the Cells whose pf
 * config could not be read, so the workstation cannot confirm they no longer map it.
 */
export type WorkspaceRemoval = { kind: 'removed' } | { kind: 'mapped' | 'unreadable'; error: string; profiles: string[] };
export type ProjectCandidates =
  | { candidates: { name: string; description?: string }[] }
  | { candidates: null; reason: 'unsupported' | 'unavailable' };
export type WorkspaceBinding = { path: string; profile: string; projects: string[]; expectHash: string | null };
/**
 * `invalid` writes nothing (a project failed its check). `conflict` is a refused write: with `source: 'pf'` it carries
 * pf's own text (CORE-409: the Cell file changed), without it the workstation's (another workspace operation running,
 * the Cell not writable, the last mapping of a Cell).
 */
export type BindingResult =
  | { kind: 'saved'; workspace: Workspace; init: InitResult | null }
  | { kind: 'invalid'; error: string; projects: { name: string; ok: boolean }[] }
  /** `cell`: the workstation refused clearing that Cell's only workspace; the client offers that Cell's settings. */
  | { kind: 'conflict'; error: string; code?: string; source?: 'pf'; cell?: string };
export type ForkAnchor = { entryId: string; text: string; imageCount: number };
/** `timestamp` is the native message time in epoch milliseconds, absent when the harness reported none. */
export type Message = { role: 'user' | 'assistant'; text: string; entryId?: string; timestamp?: number };
/** Bounded call arguments: long strings and lists are clipped, credential-like keys removed. */
export type ToolArgs = { readonly [key: string]: unknown };
/**
 * A unified patch of an applied edit, clipped for display; the counts cover the whole change.
 * A whole-file write has no `removed`: the content it replaced, if any, is unknown.
 */
export type ToolDiff = { patch: string; added: number; removed?: number };
export type SubagentTool = { name: string; args?: ToolArgs; status: 'running' | 'success' | 'error' };
/** A Claude sub-agent started by a tool call: its latest tools and its result or latest text. */
export type SubagentRun = { status: 'running' | 'completed' | 'failed' | 'stopped'; toolCount: number; tools: SubagentTool[]; result?: string };
export type ToolDetail = { args?: ToolArgs; diff?: ToolDiff; agent?: SubagentRun };
export type HistoryTool = {
  entryId: string;
  key: string;
  name: string;
  status: 'success' | 'error' | 'unknown';
  ended?: true;
  result?: string;
} & ToolDetail;
/** Context window use after the latest model reply; either side can be unknown. */
export type ContextUsage = { usedTokens?: number; contextWindow?: number };
export type History = { messages: Message[]; tools: HistoryTool[]; entryIds: string[]; hasMore: boolean; before?: string };
/** `contextUsage` is the workstation's last report, also for an idle session. */
export type Lease = { running: boolean; awaiting: boolean; contextUsage?: ContextUsage };
export type Dialog = { id: string; title: string; expiresAt?: number } & (
  | { method: 'confirm'; message: string }
  | { method: 'select'; options: string[] }
  | { method: 'input'; placeholder?: string }
  | { method: 'editor'; prefill?: string }
);
export type Answer = { confirmed: boolean } | { value: string } | { cancelled: true };
export type Availability = 'available' | 'unavailable' | 'unknown';
export type Connection = { key: string; address: string; claude: Availability; list: SessionList };
/** A running step session's context window: counts and a model id only. */
export type JobContext = { tokens?: number; window?: number; percent?: number; model?: string };
export type JobRow = {
  wi: string; slug: string; profile: string; status: string; project?: string; goal?: string; currentStep?: string;
  /** The first line of the open question. */
  question?: string;
  /** The in-flight dispatch's `<harness>:<model>[:<effort>]`. */
  model?: string;
  context?: JobContext;
};
export type JobQuestion = { id: string; question: string; step?: string; askedAt?: string };
export type JobEvent = { at: string; kind: string; step?: string };
export type JobReplyReceipt = { step: string; askedAt: string; recordedAt: string; deliveredAt?: string };
export type JobDetail = {
  wi: string;
  slug: string;
  status: string;
  currentStep?: string;
  /** Steps with an execution record. */
  steps: { name: string; status: string }[];
  question?: JobQuestion;
  /** The lane's step sequence, recorded or not. */
  declaredSteps?: { id: string; skippable: boolean }[];
  events?: JobEvent[];
  replyReceipts?: JobReplyReceipt[];
  context?: JobContext;
  updatedAt?: string;
};
export type JobCandidate = { harness: 'pi' | 'claude'; model: string; effort?: string };
/** One step of `pf override <wi>`: the overlay aspects and what its next dispatch takes. */
export type JobDispatchStep = {
  id: string; status?: string; skippable: boolean; canOverrideModels: boolean;
  models?: string[]; skip?: boolean; tier?: string; effective?: string[]; source?: string; modelOverrideReason?: string; pending?: boolean;
};
export type JobDispatchView = { wi: string; posture: string; steps: JobDispatchStep[] };
export type JobDispatchChange = { action: 'skip' | 'unskip' | 'clear-models' } | { action: 'models'; models: JobCandidate[] };
export type JobDispatchResult = { changed: boolean; posture: string; published: boolean; note?: string; step: JobDispatchStep };
export type JobAnswerResult =
  | { kind: 'ack'; ack: { kind: 'reply' | 'message'; at?: string; delivered?: boolean; disposition?: string; askAt?: string; step?: string } }
  | { kind: 'changed'; message: string }
  | { kind: 'refused'; message: string }
  | { kind: 'unknown'; message: string };
type ToolIdentity = { toolCallId: string; toolName: string; toolKey?: string };
export type ToolEvent = { type: 'tool' } & ToolIdentity & (
  | { phase: 'start'; args?: ToolArgs }
  | { phase: 'update'; output: string | undefined }
  | { phase: 'end'; output: string | undefined; isError: boolean | undefined; args?: ToolArgs; diff?: ToolDiff }
  // A sub-agent snapshot can arrive after its call ended, when the agent runs in the background.
  | { phase: 'agent'; agent: SubagentRun }
);
export type Event =
  | ToolEvent
  | { type: 'connected'; running: boolean }
  | { type: 'dialog'; dialog: Dialog; attempted?: true }
  | { type: 'dialog-closed'; id: string }
  | { type: 'force-stop-needed'; work: { id: string; label: string }[] }
  | { type: 'compaction-end'; aborted: boolean }
  | { type: 'started' }
  // The texts are a bounded preview (at most 20 items, each clipped); the counts are complete.
  | { type: 'queue'; steeringCount: number; followUpCount: number; steering?: string[]; followUp?: string[] }
  // Sent on connect when known and after each model run; persists across workstation restarts.
  | { type: 'usage'; usage: ContextUsage }
  | { type: 'settled'; aborted: boolean }
  | { type: 'snapshot'; blocks: Record<number, string> }
  | { type: 'message'; message: Message }
  | { type: 'delta' | 'text-end'; index: number; text: string }
  | { type: 'notice' | 'lost'; text: string };
export type EventPacket = { watch: string; event: Event };

type Operations = {
  connect: [Config, Connection];
  disconnect: [null, void];
  list: [{ key: string }, SessionList];
  jobs: [{ key: string }, { jobs: JobRow[] | null; reason?: string }];
  /** How many of the jobs `jobs` lists are running or waiting for an answer; null when the workstation cannot tell. */
  runningJobs: [{ key: string }, number | null];
  jobDetail: [{ key: string; wi: string; profile: string }, JobDetail | null];
  jobAnswer: [{ key: string; wi: string; profile: string; expected: JobQuestion; text: string }, JobAnswerResult];
  jobDispatch: [{ key: string; wi: string; profile: string }, JobDispatchView];
  jobOverride: [{ key: string; wi: string; profile: string; step: string; change: JobDispatchChange }, JobDispatchResult];
  history: [{ key: string; id: string; before?: string }, History];
  create: [{ key: string; harness: Harness; cwd: string }, Session];
  /** Deletes a session nobody used (no message, nothing running); the workstation refuses any other. */
  deleteSession: [{ key: string; id: string }, void];
  forkAnchors: [{ key: string; id: string }, ForkAnchor[]];
  fork: [{ key: string; id: string; entryId: string }, Session];
  status: [{ key: string; id: string }, Lease];
  harnessOptions: [{ key: string; id: string; catalog?: boolean }, HarnessOptions];
  configureHarness: [{ key: string; id: string; change: HarnessPicks }, HarnessOptions];
  send: [{ key: string; id: string; watch: string; text: string; images?: ImageAttachment[]; delivery?: DeliveryMode }, void];
  stop: [{ key: string; id: string }, 'requested' | 'idle'];
  resume: [{ key: string; id: string; watch: string }, void];
  answer: [{ key: string; id: string; watch: string; requestId: string; answer: Answer }, void];
  watch: [{ key: string; id: string; watch: string }, void];
  unwatch: [{ key: string; watch: string }, void];
  workspaces: [{ key: string }, WorkspaceIndex];
  /** Lists one directory under the workstation root; no path lists the root; `hidden` includes dot directories. */
  workspaceDirectories: [{ key: string; path?: string; hidden?: boolean }, WorkspaceDirectories];
  /**
   * Folder writes under the root for the add dialog, answering the folder's path: create one, rename one within its
   * parent, delete an empty one. A registered workspace, a folder inside or holding one, or one pf maps is refused.
   */
  createWorkspaceFolder: [{ key: string; path: string }, string];
  renameWorkspaceFolder: [{ key: string; path: string; name: string }, string];
  deleteWorkspaceFolder: [{ key: string; path: string }, string];
  /** Registers a directory (creating it first when `create`) and runs pf init there. */
  addWorkspace: [{ key: string; path: string }, WorkspaceAdded];
  renameWorkspace: [{ key: string; path: string; name: string }, WorkspaceIndex];
  removeWorkspace: [{ key: string; path: string }, WorkspaceRemoval];
  initWorkspace: [{ key: string; path: string; profile: string | null }, InitResult];
  workspaceProjects: [{ key: string; profile: string }, ProjectCandidates];
  bindWorkspace: [{ key: string } & WorkspaceBinding, BindingResult];
};
export type Action = keyof Operations;
export type Input<A extends Action> = Operations[A][0];
export type Output<A extends Action> = Operations[A][1];
/** `refused`: the workstation refused the write and wrote nothing; `outcomeUnknown`: it may have taken effect. */
export type Reply<T> = { ok: true; value: T } | { ok: false; error: string; outcomeUnknown?: true; refused?: true };
export class CommandOutcomeUnknown extends Error {}
/** A write the workstation refused (`outcome: 'refused'`): nothing was written; the message is its reason. */
export class WriteRefused extends Error {}
export interface Transport {
  call<A extends Action>(action: A, input: Input<A>): Promise<Reply<Output<A>>>;
  onEvent(listener: (packet: EventPacket) => void): () => void;
  harnessInstallations?(key: string, signal: AbortSignal, harness?: Harness, action?: 'update'): Promise<HarnessInstallations>;
}

export const harnessLabel = (harness: Session['harness']) => harness === 'pi' ? 'Pi' : harness === 'claude' ? 'Claude Code' : '未知';

export function effectiveClaude(legacy: Availability, harnesses?: readonly HarnessInstallation[]): Availability {
  const claude = harnesses?.find(row => row.id === 'claude');
  return claude ? (claude.state === 'ready' ? 'available' : 'unavailable') : legacy;
}

export function runtimeCapability(harness: Session['harness'], claude: Availability): string | null {
  if (harness === 'pi' || (harness === 'claude' && claude === 'available')) return null;
  if (harness === 'unknown') return '未知 Harness，仅支持查看历史。';
  return claude === 'unavailable'
    ? '工作站没有可用的 Claude Code，仅支持查看历史。'
    : '无法确认工作站的 Claude Code 可用性，仅支持查看历史。';
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败，请重试。';
}
