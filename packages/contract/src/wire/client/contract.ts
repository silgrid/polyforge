import type {
  BackgroundTask, BindingConflict, ContextUsage, HarnessOptions, HarnessPicks, InitResult, SessionCommands, SubagentRun,
  SubagentWorktree,
  ModelRef, ToolArgs, ToolDiff, Workspace, WorkspaceBrowse, WorkspaceFolder, WorkspaceFolderDeleted, WorkspaceIndex,
} from '../../index.ts';
import { harnessFacts, type CandidateHarness } from '../../candidate.ts';
import type { CardGroupValue, CardRetry, CardStatusValue, QuotaWait, WorkItemDisplayStatus } from '../../card-status.ts';
import type { ReviewVerdict, TicketBrief } from './jobs-wire.ts';
import type { ShareMark, ShareOrigin } from '../../shares.ts';
import type { AgentListener, AgentListeners } from '../../automation.ts';

export type Harness = CandidateHarness;
type HarnessUpdateStatus = 'updating' | 'updated' | 'up-to-date' | 'failed';
export type HarnessInstallation = {
  id: Harness; state: 'missing' | 'installing' | 'ready' | 'failed'; version?: string; error?: string; detail?: string;
  source?: 'managed' | 'external'; progress?: { received: number; total?: number };
  updateStatus?: HarnessUpdateStatus; startedAt?: number;
};
export type HarnessNodeState = { node?: string; version?: string; npm?: string; error?: string };
export type HarnessRegistry = { choice: 'npmmirror' | 'npmjs' | 'custom'; url: string };
export type PiExtensionsState = { state: 'enabled' | 'pending' } | { state: 'degraded'; reason: string };
export type HarnessInstallations =
  | { kind: 'snapshot'; harnesses: readonly HarnessInstallation[]; registry?: HarnessRegistry; piExtensions?: PiExtensionsState;
    node?: HarnessNodeState }
  | { kind: 'expired' };
export type AccessPoint = { autonomy: string; files: string; network: string; confirm: readonly string[]; deny: readonly string[] };
export type PermissionChoice = { id: string; label: string; tag?: string; description: string; access: AccessPoint };
export type PermissionPreset = PermissionChoice & { available: boolean; reason?: string; strengths: Readonly<Record<string, string>> };
export type SessionPermissions = { requested: PermissionChoice; active: PermissionChoice | null; presets: PermissionPreset[]; reason?: string };
export type SessionAgents = { agents: { id: string; name: string; note: string }[]; refused?: string };
export type DeliveryMode = 'steer' | 'followUp';
export type ImageAttachment = { type: 'image'; mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string };
type AuthMode = 'none' | 'cookie';
export type Config = { address: string; auth: AuthMode; password: string };
/** `worked`: milliseconds of its turns, without the waits for its user; `bytes`: of the harness's own record. */
export type SessionAge = { rounds?: number; worked?: number; bytes?: number };
export type Session = {
  id: string; title: string; cwd: string; harness: Harness | 'unknown'; archived: boolean;
  public?: boolean;
  workspace: string | null;
  general: boolean;
  deletedWorkspace?: string;
  createdAt?: number;
  modified?: number;
  lastMessageAt?: number;
  messageCount?: number;
  seenAt?: number;
  pinnedAt?: number;
  kind?: 'workflow';
  blank?: boolean;
  /** `project` is `AIHub/name`, and so is a key of an agent's `openings`. */
  agent?: { id: string; name: string; project?: string };
  startedBy?: string;
  fromStep?: { run?: string; step?: string; hub?: string; wi?: string };
  run?: { hub: string; project: string; wi: string };
  /** The one session of its agent in its workspace. */
  onDuty?: true;
  timed?: true;
  event?: true;
  /** The session that took over. */
  handedTo?: string;
  continued?: true;
  /** `over`: the line it passed. `step`: it is being handed over, else it had better be. `since`: when its note was begun. */
  handover?: { over?: { messages: number } | { megabytes: number }; step?: 'waiting' | 'writing' | 'moving'; since?: number; byUser?: true; failed?: string };
  outdated?: true;
  age?: SessionAge;
  /** The model cannot be used; `next`: what its user may go on with. */
  modelOut?: { tried: { model: string; why: string; until?: number }[]; next?: AgentModel };
};
export type SessionStart = { harness: Harness; agent?: undefined; project?: undefined } | { agent: string; project?: string; harness?: undefined };
export type AgentModel = { harness: Harness; model?: ModelRef; effort?: string };
/** `models`: the first one, then those to go on with when it cannot be used; none follows the host. */
export type AgentPicks = { models?: AgentModel[]; access?: string };
/** When a session of it is too long; what is left out follows the host, 0 leaves a line out. */
export type AgentHandover = { auto?: boolean; messages?: number; megabytes?: number };
export type Agent = { id: string; builtin: boolean; name: string; note: string; prompt: string; opening?: string; openings?: Record<string, string>;
  /** Sessions may start it by themselves. */
  callable?: boolean; public?: boolean; onDuty?: boolean; handover?: AgentHandover;
  /** The local version in use; none when it uses the official text. */
  version?: string;
  news?: true;
  fixed?: string;
  origin?: ShareOrigin;
  shared?: ShareMark[] } & AgentPicks;
export type AgentText = Pick<Agent, 'note' | 'prompt' | 'opening' | 'openings'>;
/** `part`: `note`, `opening`, `prompt`, or the `AIHub/project` of an opening message. */
export type AgentTextChange = { part: string; lines: { change?: 'add' | 'remove'; text: string }[] };
/** `at`: `YYYY-MM-DD HH:MM` in the host's time zone. `changes`: from the official text to this one; for an agent of one's own, from this one to the one in use. */
export type Version<Text> = { version: string; at: string; text: Text; changes: AgentTextChange[]; shared?: ShareMark[] };
/** `versions`: the oldest first. `news`: what the official update changed. */
export type Versions<Text> = { versions: Version<Text>[]; official?: { at: string; text: Text }; news?: AgentTextChange[] };
export type DraftSave = { next: string; overwrite?: string };
export type LibraryEditingState = 'running' | 'awaiting';
export type AgentVersion = Version<AgentText>;
export type AgentVersions = Versions<AgentText>;
export type AgentDraft = Omit<Agent, 'builtin' | 'version' | 'news' | 'fixed'> & {
  fresh?: true; untouched?: true; moved?: true; problem?: string; save?: DraftSave; editing?: LibraryEditingState;
};
type AgentSetting = { callable: boolean } | { public: boolean } | { onDuty: boolean } | { picks: AgentPicks } | { handover: AgentHandover };
export type AgentTimer = {
  id: string;
  at: string;
  days?: number[];
  every?: number;
  zone: string;
  workspace: string;
  project?: string;
  text: string;
  paused?: true;
};
export type AgentTimerLast = { at: number; text?: string; skipped?: true; session?: string };
export type AgentTimerRow = AgentTimer & { next?: number; last?: AgentTimerLast };
export type AgentTimers = { on: boolean; timers: AgentTimerRow[] };
export type AgentChange =
  | { action: 'change'; id: string; change: AgentSetting }
  | { action: 'delete'; id: string }
  | { action: 'use'; id: string; version?: string }
  | { action: 'keep'; id: string }
  | { action: 'timers'; id: string; on: boolean; timers: AgentTimer[] }
  | { action: 'listeners'; id: string; on: boolean; listeners: AgentListener[] }
  | { action: 'draft'; id?: string }
  | { action: 'draft-change'; id: string; change: AgentSetting | { name: string } | { note: string } | { prompt: string }
    | { opening: string } | { openings: Record<string, string> } }
  | { action: 'draft-save'; id: string; overwrite?: true; anyway?: true }
  | { action: 'draft-drop'; id: string };
/** `handover`: the lines of the host. */
export type AgentsReply = {
  agents: Agent[];
  drafts: AgentDraft[];
  handover: Required<AgentHandover>;
  timers?: Record<string, AgentTimers>;
  listeners?: Record<string, AgentListeners>;
  saved?: string;
};
export type SkillText = { text: string; name?: string; when?: string };
export type Skill = { id: string; builtin: boolean; name: string; note: string; when: string; text: string;
  version?: string; news?: true; fixed?: string; places?: string[];
  unlinked?: { place: string; why: string }[];
  origin?: ShareOrigin;
  shared?: ShareMark[] };
export type SkillDraft = { id: string; text: string; name?: string; slug?: string; when?: string;
  fresh?: true; untouched?: true; moved?: true; problem?: string; save?: DraftSave; editing?: LibraryEditingState };
export type SkillsReply = { skills: Skill[]; drafts: SkillDraft[]; saved?: string };
export type SkillChange =
  | { action: 'draft'; id?: string }
  | { action: 'draft-drop' | 'keep' | 'delete'; id: string }
  | { action: 'draft-change'; id: string; text?: string; name?: string; slug?: string; when?: string }
  | { action: 'draft-save'; id: string; overwrite?: true; anyway?: true }
  | { action: 'use'; id: string; version?: string };
/** `workingSince`: when the turn that runs, else the oldest background work, of a session began; an older host leaves it out. */
export type SessionList = { sessions: Session[]; running: string[]; awaiting: string[]; background: string[]; workingSince?: Record<string, number>; defaultCwd?: string };
export type WorkspaceDeregistered = { deregistered: true; sessions: number };
export type ProjectCandidates =
  | { candidates: { name: string; description?: string }[] }
  | { candidates: null; reason: 'unavailable' };
export type WorkspaceBinding = { path: string; profile: string; projects: string[]; expectHash: string | null; release?: string[] };
export type BindingResult =
  | { kind: 'saved'; workspace: Workspace; init: InitResult | null; configHash: string | null }
  | { kind: 'invalid'; error: string; projects: { name: string; ok: boolean }[] }
  | { kind: 'conflict'; error: string; code?: string; source?: 'pf'; conflicts?: BindingConflict[] };
export type HistoryImage = { sha256: string; mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; size: number; width?: number; height?: number }
  | { omitted: 'too-large' | 'session-limit' };
export type Message = {
  role: 'user' | 'assistant'; text: string; images?: HistoryImage[]; entryId?: string; requestId?: string; timestamp?: number;
  model?: string; provider?: string; thinking?: string; thinkingMs?: number;
  harness?: Harness;
};
export type HistoryNotice = { entryId: string; source: 'background_task' | 'subagent' | 'compaction' | 'wake' | 'error' | 'account'; text: string; timestamp?: number; harness?: Harness };
export type WorktreeChanges = { commits: number; dirty: number; untracked: number; files: number; insertions: number; deletions: number; stat: string };
export type SubagentWorktreeState = {
  agentId: string; path: string; branch: string; base: string; state: 'active' | 'kept' | 'removed'; changes?: WorktreeChanges;
  branchDeleted?: boolean; branchCommits?: number;
};
export type BackgroundOutput = { text: string; startByte: number; endByte: number; totalBytes: number };
export type TranscriptRow =
  | { kind: 'message'; message: Message }
  | { kind: 'tool'; name: string; args?: ToolArgs; status: 'running' | 'success' | 'error' | 'unknown' };
export type LastReply = HarnessPicks & { model: ModelRef };
export type BackgroundTranscript = { lastReply?: LastReply; subagentType?: string; rows: TranscriptRow[]; hasMore: boolean };
export type ToolDetail = { args?: ToolArgs; diff?: ToolDiff; agent?: SubagentRun; worktree?: SubagentWorktree; images?: HistoryImage[] };
export type HistoryTool = {
  entryId: string;
  key: string;
  name: string;
  status: 'success' | 'error' | 'unknown';
  ended?: true;
  result?: string;
  harness?: Harness;
} & ToolDetail;
export type History = { lastReply?: LastReply; messages: Message[]; tools: HistoryTool[]; notices?: HistoryNotice[]; entryIds: string[]; hasMore: boolean; before?: string;
  turns?: HistoryTurn[];
  wake?: HistoryNotice };
export type HistoryTurn = { entryId: string; text: string; requestId?: string };
export type Lease = { running: boolean; awaiting: boolean; contextUsage?: ContextUsage; background?: number };
export type Dialog = { id: string; title: string; expiresAt?: number; agent?: string } & (
  | { method: 'confirm'; message: string; note?: string; always?: string }
  | { method: 'select'; options: string[] }
  | { method: 'input'; placeholder?: string }
  | { method: 'editor'; prefill?: string }
  | { method: 'questions'; questions: AskedQuestion[] }
);
export type AskedQuestion = { question: string; header?: string; multiSelect?: true; options: { label: string; description?: string }[] };
export type Answer = { confirmed: boolean; always?: true } | { value: string } | { answers: string[] } | { cancelled: true };
export type Availability = 'available' | 'unavailable' | 'unknown';
export type Connection = { key: string; address: string; claude: Availability;
  harnesses?: readonly HarnessInstallation[]; list: SessionList; device?: boolean };
export type CardRow = {
  key: string; wi?: string; taskId?: string; profile: string; workspace: string; project: string;
  slug?: string; goal?: string; workflow?: string; workflowVersion?: string; stepIndex?: number; stepCount?: number;
  status: CardStatusValue; group: CardGroupValue;
  reason?: string; retry?: CardRetry; waiting?: 'taking' | 'waiting'; step?: string; model?: string; context?: ContextUsage;
  opener?: string; openerName?: string; session?: string;
  quota?: QuotaWait;
} & QueueCardFacts;
export type QueueCardFacts = {
  priority?: 'urgent' | 'high' | 'normal' | 'low'; createdAt?: string;
  waitingFor?: string[];
  butlerMade?: true;
  brief?: TicketBrief; verdict?: ReviewVerdict;
  approval?: true;
  noWorkflow?: true;
};
export type CardsTruncated = { profile: string; project: string; status: 'draft' | 'ready' };
export type CardFailure = { profile: string; project?: string; reason: string };
export type CardsReply = {
  cards: CardRow[] | null; error?: string; unconfigured?: true; failures: CardFailure[]; truncated?: CardsTruncated[];
};
export type TaskRow = {
  id: string; profile: string; project: string; status: string; goal: string;
  summary?: string; model?: string; startedAt?: string; endedAt?: string; wallMs?: number;
};
export type ListFailure = { reason: string; detail?: string };
export const noteKinds = ['decision', 'question', 'notice', 'out_of_scope', 'risk'] as const;
export type NoteKind = (typeof noteKinds)[number];
type JobEvent = { at: string; kind: string; step?: string };
export type JobDetail = {
  wi: string;
  slug: string;
  status: string;
  currentStep?: string;
  steps: { name: string; status: string }[];
  declaredSteps?: { id: string; skippable: boolean }[];
  events?: JobEvent[];
  context?: ContextUsage;
  updatedAt?: string;
};
export type RunMembers = {
  agents: Record<string, string>; butler: string; woken: Record<string, { session: string; live: boolean; model?: string }>;
  quota?: Record<string, { until?: string; heldMs: number }>;
  waits?: number;
};
export type JobCandidate = { harness: Harness; model: string; effort?: string };
export type JobDispatchStep = {
  id: string; status?: string; skippable: boolean; canOverrideModels: boolean;
  models?: string[]; skip?: boolean; effective?: string[]; source?: string; modelOverrideReason?: string; pending?: boolean;
};
export type JobDispatchView = { wi: string; posture: string; steps: JobDispatchStep[] };
export type JobDispatchChange = { action: 'skip' | 'unskip' | 'clear-models' } | { action: 'models'; models: JobCandidate[] };
export type JobDispatchResult = { changed: boolean; posture: string; published: boolean; note?: string; step: JobDispatchStep };
type ToolIdentity = { toolCallId: string; toolName: string; toolKey?: string };
export type ToolEvent = { type: 'tool' } & ToolIdentity & (
  | { phase: 'start'; args?: ToolArgs; startedAt?: number }
  | { phase: 'update'; output: string | undefined }
  | { phase: 'end'; output: string | undefined; isError: boolean | undefined; args?: ToolArgs; diff?: ToolDiff; worktree?: SubagentWorktree;
    images?: HistoryImage[] }
  | { phase: 'agent'; agent: SubagentRun }
);
export type ReplyStamp = { timestamp: number; provider?: string; model?: string };
export type Event =
  | ToolEvent
  | { type: 'connected'; running: boolean; resumed?: true; resumable?: true }
  | { type: 'dialog'; dialog: Dialog; attempted?: true }
  | { type: 'dialog-closed'; id: string }
  | { type: 'compaction-end'; aborted: boolean }
  | { type: 'started' }
  | { type: 'retry'; attempt: number; maxAttempts: number }
  | { type: 'retry-end' }
  | { type: 'queue'; steeringCount: number; followUpCount: number; steering?: string[]; followUp?: string[] }
  | { type: 'usage'; usage: ContextUsage }
  | { type: 'settled'; aborted: boolean }
  | { type: 'background'; task: BackgroundTask }
  | { type: 'snapshot'; blocks: Record<number, string>; thinking?: Record<number, string>; reply?: ReplyStamp }
  | { type: 'message'; message: Message }
  | { type: 'noted' }
  | { type: 'delta' | 'text-end'; index: number; text: string }
  | { type: 'thinking-delta'; index: number; text: string }
  | { type: 'activity'; index: number; kind: 'thinking' }
  | { type: 'activity'; index: number; kind: 'toolcall'; toolName: string; id?: string; bytes: number }
  | { type: 'activity-end'; index: number }
  | { type: 'notice'; text: string; recorded?: true; ongoing?: true }
  | { type: 'lost'; text: string; notRunning?: true; refused?: true }
  | { type: 'terminal-ready'; terminal?: string; offset?: number }
  | { type: 'terminal-output'; data: string }
  | { type: 'terminal-exit'; code: number | null; reason?: string };
export type EventPacket = { watch: string; event: Event };
export type TerminalCommand = { type: 'input'; data: string } | { type: 'resize'; cols: number; rows: number };

type Operations = {
  connect: [Config, Connection];
  disconnect: [null, void];
  list: [{ key: string }, SessionList];
  jobs: [{ key: string }, CardsReply];
  jobDetail: [{ key: string; wi: string; profile: string }, JobDetail | null];
  jobDispatch: [{ key: string; wi: string; profile: string }, JobDispatchView];
  jobOverride: [{ key: string; wi: string; profile: string; step: string; change: JobDispatchChange }, JobDispatchResult];
  history: [{ key: string; id: string; before?: string; tail?: number; from?: string }, History];
  create: [{ key: string; cwd: string; replaces?: string } & SessionStart, Session & { existing?: true }];
  agents: [{ key: string }, AgentsReply];
  changeAgent: [{ key: string; input: AgentChange }, AgentsReply];
  agentDraftSession: [{ key: string; draft: string }, Session];
  skillDraftSession: [{ key: string; skill: string }, Session];
  automationDraftSession: [{ key: string; automation: string }, Session];
  tryoutSession: [
    { key: string; tryout: { kind: 'agent' | 'skill'; id: string }; cwd: string; project?: string; harness?: Harness },
    Session & { opening?: string },
  ];
  butlerSession: [{ key: string; cell: string; project: string; wi: string }, Session];
  ensureWorkflowSession: [{ key: string; id: string }, Session];
  deleteSession: [{ key: string; id: string }, void];
  renameSession: [{ key: string; id: string; name: string }, string];
  archiveSession: [{ key: string; id: string; archived: boolean }, void];
  publishSession: [{ key: string; id: string; public: boolean }, void];
  pinSession: [{ key: string; id: string; pinned: boolean }, void];
  markSessionSeen: [{ key: string; id: string; at: number }, void];
  deleteSessionWithHistory: [{ key: string; id: string; removeWorktrees?: boolean }, void];
  sessionWorktrees: [{ key: string; id: string }, SubagentWorktreeState[]];
  fork: [{ key: string; id: string; entryId: string }, Session];
  status: [{ key: string; id: string }, Lease];
  harnessOptions: [{ key: string; id: string; catalog?: boolean }, HarnessOptions];
  configureHarness: [{ key: string; id: string; change: HarnessPicks }, HarnessOptions];
  sessionCommands: [{ key: string; id: string }, SessionCommands];
  reloadSession: [{ key: string; id: string }, void];
  send: [{ key: string; id: string; watch: string; text: string; images?: ImageAttachment[]; delivery?: DeliveryMode; editOf?: string;
    requestId?: string; retry?: true; asked?: number; harness?: Harness; stops?: string[] }, { sessionId?: string; taken?: string }];
  stop: [{ key: string; id: string }, 'requested' | 'idle'];
  backgroundOutput: [{ key: string; id: string; taskId: string; before?: number }, BackgroundOutput];
  stopBackground: [{ key: string; id: string; taskId: string }, void];
  detachAgent: [{ key: string; id: string; taskId: string }, void];
  steerBackground: [{ key: string; id: string; taskId: string; message: string }, void];
  backgroundTranscript: [{ key: string; id: string; taskId: string }, BackgroundTranscript];
  subagentWorktree: [{ key: string; id: string; taskId: string }, SubagentWorktreeState];
  removeSubagentWorktree: [{ key: string; id: string; taskId: string }, SubagentWorktreeState];
  resume: [{ key: string; id: string; watch: string }, void];
  answer: [{ key: string; id: string; watch: string; requestId: string; answer: Answer }, void];
  watch: [{ key: string; id: string; watch: string; resume?: true }, void];
  unwatch: [{ key: string; watch: string }, void];
  openTerminal: [{ key: string; id?: string; path?: string; terminal: string; cols: number; rows: number; attach?: { terminal: string; since: number } }, void | 'gone'];
  terminalInput: [{ key: string; terminal: string } & TerminalCommand, void];
  closeTerminal: [{ key: string; terminal: string; host?: string }, void];
  workspaces: [{ key: string }, WorkspaceIndex];
  registerWorkspace: [{ key: string; path: string }, Workspace];
  deregisterWorkspace: [{ key: string; path: string }, WorkspaceDeregistered];
  renameWorkspace: [{ key: string; path: string; name: string }, WorkspaceIndex];
  setWorkspaceDisabled: [{ key: string; path: string; disabled: boolean }, WorkspaceIndex];
  initWorkspace: [{ key: string; path: string; profile: string | null }, InitResult];
  workspaceProjects: [{ key: string; profile: string }, ProjectCandidates];
  bindWorkspace: [{ key: string } & WorkspaceBinding, BindingResult];
  browseWorkspace: [{ key: string; path?: string; hidden?: boolean }, WorkspaceBrowse];
  createWorkspaceFolder: [{ key: string; parent: string; name: string; hidden?: boolean }, WorkspaceFolder];
  renameWorkspaceFolder: [{ key: string; path: string; name: string; hidden?: boolean }, WorkspaceFolder];
  deleteWorkspaceFolder: [{ key: string; path: string }, WorkspaceFolderDeleted];
};
export type Action = keyof Operations;
export type Input<A extends Action> = Operations[A][0];
export type Output<A extends Action> = Operations[A][1];
export class CommandOutcomeUnknown extends Error {}
export class HostRefused extends Error {}
export class AnswerLost extends CommandOutcomeUnknown {}
export class WriteRefused extends Error {}
export class TurnRefused extends WriteRefused {
  readonly waitAvailability: boolean;
  constructor(message: string, waitAvailability = false) {
    super(message);
    this.waitAvailability = waitAvailability;
  }
}
export class HostUnavailable extends Error {}
export class TimedOut extends Error {}
export interface Transport {
  call<A extends Action>(action: A, input: Input<A>, signal?: AbortSignal): Promise<Output<A>>;
  onEvent(listener: (packet: EventPacket) => void): () => void;
  harnessInstallations(key: string, signal: AbortSignal, harness?: Harness, action?: 'update'): Promise<HarnessInstallations>;
  setHarnessRegistry(key: string, signal: AbortSignal, registry: string): Promise<HarnessInstallations>;
}

export const harnessLabel = (harness: Session['harness']) =>
  harness === 'unknown' ? '未知' : harnessFacts[harness]?.displayName ?? '未知';

export const harnessUsable = (row: HarnessInstallation) => row.state === 'ready' || row.updateStatus === 'updating';

export function effectiveHarness(harness: Harness, known: Availability, harnesses?: readonly HarnessInstallation[]): Availability {
  const row = harnesses?.find(item => item.id === harness);
  return row ? (harnessUsable(row) ? 'available' : 'unavailable') : known;
}

export function effectiveClaude(known: Availability, harnesses?: readonly HarnessInstallation[]): Availability {
  return effectiveHarness('claude', known, harnesses);
}

export function runtimeCapability(harness: Session['harness'], claude: Availability,
  harnesses?: readonly HarnessInstallation[]): string | null {
  switch (harness) {
    case 'pi': return null;
    case 'claude':
    case 'antigravity':
    case 'codex': {
      const facts = harnessFacts[harness];
      const known = harness === 'claude' ? claude : 'unknown';
      const state = harnesses ? effectiveHarness(harness, known, harnesses) : known;
      return state === 'available' ? null : state === 'unavailable'
        ? `主机没有可用的 ${facts.displayName}，仅支持查看历史。`
        : `无法确认 ${facts.displayName} 是否可用，仅支持查看历史。`;
    }
    case 'unknown': return '未知 Harness，仅支持查看历史。';
    default: {
      const unhandled: never = harness;
      void unhandled;
      return '未知 Harness，仅支持查看历史。';
    }
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败，请重试。';
}
