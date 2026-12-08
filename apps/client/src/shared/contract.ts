import type {
  BackgroundTask, BindingConflict, BindingError, ContextUsage, HarnessOptions, HarnessPicks, InitResult, SessionCommands, SubagentRun,
  SubagentWorktree,
  ToolArgs, ToolDiff, Workspace, WorkspaceAddRequest, WorkspaceDeletePlan, WorkspaceFolders, WorkspaceIndex,
} from '@polyforge/shared';

export type Harness = 'pi' | 'claude';
type HarnessUpdateStatus = 'updating' | 'updated' | 'up-to-date' | 'failed';
/**
 * `error`: why the install or the last update failed, one line; `detail`: the rest the host reported (step, error, npm
 * output); `startedAt`: when an install or update in progress began (epoch ms).
 */
export type HarnessInstallation = {
  id: Harness; state: 'missing' | 'installing' | 'ready' | 'failed'; version?: string; error?: string; detail?: string;
  updateStatus?: HarnessUpdateStatus; startedAt?: number;
};
/** The npm registry the host installs and updates the harnesses from. */
export type HarnessRegistry = { choice: 'npmmirror' | 'npmjs' | 'custom'; url: string };
/** Whether Pi's native sessions load the host's bundled extensions (`enabled`, `pending` before the first check, `degraded`). */
export type PiExtensionsState = { state: 'enabled' | 'pending' } | { state: 'degraded'; reason: string };
export type HarnessInstallations =
  | { kind: 'snapshot'; harnesses: readonly HarnessInstallation[]; registry?: HarnessRegistry; piExtensions?: PiExtensionsState }
  | { kind: 'expired' };
/**
 * A session's authorization point as the host sends it (@polyforge/harness/access, normalized): autonomy × files ×
 * network × confirm/deny × enforce. The page never builds one; it posts back a point the host gave it.
 */
export type AccessPoint = {
  autonomy: string; files: string; network: string; confirm: readonly string[]; deny: readonly string[]; enforce: string;
};
/**
 * A point worded by the host for one harness: its preset (`allow-all`, `ask`, `guard`, `workspace`, `read-only`) or
 * `custom`, the name, the strength tag (软约束 / 隔离; none on 全部放行) and what it lets the session do there.
 */
export type PermissionChoice = { id: string; label: string; tag?: string; description: string; access: AccessPoint };
/** A preset on one harness: whether this host can start it, why not, and how each dimension is enforced. */
export type PermissionPreset = PermissionChoice & { available: boolean; reason?: string; strengths: Readonly<Record<string, string>> };
/**
 * GET/POST /api/sessions/<id>/permissions (POST `{access: <point> | null}`): the requested point, the one the runtime
 * confirmed (null until then), the presets, and what to say about the pair. A new-session default carries the same table.
 */
export type SessionPermissions = { requested: PermissionChoice; active: PermissionChoice | null; presets: PermissionPreset[]; reason?: string };
export type DeliveryMode = 'steer' | 'followUp';
export type ImageAttachment = { type: 'image'; mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string };
type AuthMode = 'none' | 'cookie';
export type Config = { address: string; auth: AuthMode; password: string };
export type Session = {
  id: string; title: string; cwd: string; harness: Harness | 'unknown'; archived: boolean;
  /** The registered workspace whose directory holds cwd (see `matchWorkspace`); null outside every workspace. */
  workspace: string | null;
  /** A general conversation: cwd is the workstation root itself. */
  general: boolean;
  /** The name of the deleted workspace the session ran in: read-only history (no workspace, not general). */
  deletedWorkspace?: string;
  /** Last activity (last history write or metadata update) in epoch milliseconds, when the workstation reports it. */
  modified?: number;
  /** The time of its latest message (its history's last write, else its creation) in epoch ms, when reported. */
  lastMessageAt?: number;
  /** The latest message time the owner has seen (the host keeps it); a later `lastMessageAt` is unread. */
  seenAt?: number;
};
/**
 * `defaultCwd` is the workstation root: general conversations run there. `stationIssue` is the workstation's failed
 * start precondition (an outdated Mac app or workstation image), the same text as the settings' `issues.station`.
 */
/** `background`: the idle or running sessions with background work running. */
export type SessionList = { sessions: Session[]; running: string[]; awaiting: string[]; background: string[]; defaultCwd?: string; stationIssue?: string };
// Workspace registration (GET/POST/PATCH/DELETE /api/workspaces…); the shared shapes are in ./workspaces.ts.
/** `bindingErrors`: the Cells whose mapping the workstation could not write; the workspace is registered all the same. */
export type WorkspaceAdded = { workspace: Workspace; init: InitResult[]; bindingErrors?: BindingError[] };
/** POST /api/workspaces/delete: the workspace, its mappings and folder are gone; `sessions` stay as read-only history. */
export type WorkspaceDeleted = { deleted: true; sessions: number };
export type ProjectCandidates =
  | { candidates: { name: string; description?: string }[] }
  /** `stopped`: the host's built-in AIHub is not running (workstation/service/workspaces.ts). */
  | { candidates: null; reason: 'unavailable' | 'stopped' };
/** `release`: the directories that give the requested projects up first (「从 A 解绑后绑到这里」). */
export type WorkspaceBinding = { path: string; profile: string; projects: string[]; expectHash: string | null; release?: string[] };
/**
 * `saved` carries the Cell's config hash after the write (the next write's expectHash). `invalid` writes nothing (a
 * project failed its check). `conflict` is a refused write: `conflicts` the projects the Cell maps to other directories
 * (nothing written; a `release` of them binds them here); with `source: 'pf'` it carries pf's own text (CORE-409: the
 * Cell file changed), without either the workstation's (another workspace operation running, the Cell not writable).
 */
export type BindingResult =
  | { kind: 'saved'; workspace: Workspace; init: InitResult | null; configHash: string | null }
  | { kind: 'invalid'; error: string; projects: { name: string; ok: boolean }[] }
  | { kind: 'conflict'; error: string; code?: string; source?: 'pf'; conflicts?: BindingConflict[] };
/**
 * `timestamp` is the native message time in epoch milliseconds, absent when the harness reported none. A reply carries
 * the model that wrote it (`model`, and the `provider` it was served by), absent when unknown.
 */
/**
 * A picture of the history (workstation/service/history-images.ts): kept by the host under its sha256 — its type, size in
 * bytes and pixel size when known — or left out over a limit, with the reason (`too-large`: over 5 MiB; `session-limit`:
 * the session's 100 MiB are taken).
 */
export type HistoryImage = { sha256: string; mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; size: number; width?: number; height?: number }
  | { omitted: 'too-large' | 'session-limit' };
/** `images`: a message's pictures the host kept (its text then holds no 「[图片]」 for them). */
/**
 * `entryId`: the history row the host recorded the message under, on a live message as on a read one. `requestId`: on a
 * user message, the request ID of the page's send it echoes. `thinking`: a reply's thinking summary (its blocks joined),
 * and `thinkingMs` how long the model thought, when it said.
 */
export type Message = {
  role: 'user' | 'assistant'; text: string; images?: HistoryImage[]; entryId?: string; requestId?: string; timestamp?: number;
  model?: string; provider?: string; thinking?: string; thinkingMs?: number;
};
/**
 * A history row that is neither prompt nor reply: background work (`background_task`) or a background sub-agent
 * (`subagent`) that ended and woke the agent. The round it opens has no prompt: it continues the turn before it, the
 * notice in place.
 */
export type HistoryNotice = { entryId: string; source: 'background_task' | 'subagent' | 'compaction' | 'wake'; text: string; timestamp?: number };
/** What an isolated sub-agent's worktree holds against the commit it started from (the host's live reading). */
export type WorktreeChanges = { commits: number; dirty: number; untracked: number; files: number; insertions: number; deletions: number; stat: string };
/**
 * A worktree as the host reads it now (`GET …/background/<agentId>/worktree`); after a removal also whether its branch
 * went (`branchDeleted`) or stays for its commits (`branchCommits`).
 */
export type SubagentWorktreeState = {
  agentId: string; path: string; branch: string; base: string; state: 'active' | 'kept' | 'removed'; changes?: WorktreeChanges;
  branchDeleted?: boolean; branchCommits?: number;
};
/** A background task's log (`detail: 'output'`): bytes `startByte`–`endByte` of the `totalBytes` it has written. */
export type BackgroundOutput = { text: string; startByte: number; endByte: number; totalBytes: number };
/** A row of a background sub-agent's own session (`detail: 'transcript'`): a prompt or reply, or one of its tool calls. */
export type TranscriptRow =
  | { kind: 'message'; message: Message }
  | { kind: 'tool'; name: string; args?: ToolArgs; status: 'running' | 'success' | 'error' | 'unknown' };
/** The latest rows of a background sub-agent's session, read only; `hasMore` when earlier rows were left out. */
export type BackgroundTranscript = { subagentType?: string; rows: TranscriptRow[]; hasMore: boolean };
/** `images`: the pictures of the call's result the host kept. */
export type ToolDetail = { args?: ToolArgs; diff?: ToolDiff; agent?: SubagentRun; worktree?: SubagentWorktree; images?: HistoryImage[] };
export type HistoryTool = {
  entryId: string;
  key: string;
  name: string;
  status: 'success' | 'error' | 'unknown';
  ended?: true;
  result?: string;
} & ToolDetail;
export type History = { messages: Message[]; tools: HistoryTool[]; notices?: HistoryNotice[]; entryIds: string[]; hasMore: boolean; before?: string };
/** `contextUsage` is the workstation's last report, also for an idle session; `background`: how much background work runs. */
export type Lease = { running: boolean; awaiting: boolean; contextUsage?: ContextUsage; background?: number };
/** `agent`: the sub-agent that asks, as the running list names it; none when the session's own agent asks. */
export type Dialog = { id: string; title: string; expiresAt?: number; agent?: string } & (
  | { method: 'confirm'; message: string }
  | { method: 'select'; options: string[] }
  | { method: 'input'; placeholder?: string }
  | { method: 'editor'; prefill?: string }
);
export type Answer = { confirmed: boolean } | { value: string } | { cancelled: true };
export type Availability = 'available' | 'unavailable' | 'unknown';
/** `claude`: whether Claude Code can run, by the harness snapshot read on connecting (`unknown` when that read failed). */
export type Connection = { key: string; address: string; claude: Availability; list: SessionList };
export type JobRow = {
  wi: string; slug: string; profile: string; status: string; project?: string; goal?: string; currentStep?: string;
  /** The first line of the open question. */
  question?: string;
  /** The in-flight dispatch's `<harness>:<model>[:<effort>]`. */
  model?: string;
  /** The running step session's context use: counts and a model id only. */
  context?: ContextUsage;
};
/** One task of `GET /api/polyforge/tasks` (a one-off `pf task`); `goal` is the prompt summary, `summary` its report tail. */
export type TaskRow = {
  id: string; profile: string; project: string; status: string; goal: string;
  summary?: string; model?: string; startedAt?: string; endedAt?: string; wallMs?: number;
};
/**
 * Why the host could not read (part of) a list: `reason` is its one line (which AIHub·项目 and why, pf's code and words
 * included), `detail` what 「复制详情」 copies after it (each failed pf call, its exit and the end of its output, masked).
 */
export type ListFailure = { reason: string; detail?: string };
/** A run note's kind, as the step recorded it. */
export type NoteKind = 'decision' | 'question' | 'notice' | 'out_of_scope' | 'risk';
/** One run note waiting for the owner (the 「待确认」 tab), of the AIHub `profile`; `wi`/`slug`/`goal` its work item. */
export type NoteRow = {
  profile: string; id: string; wi: string; slug: string; goal: string; ticketStatus: string; kind: NoteKind; title: string; body: string;
  evidence: string; step: string; round: number; notedAt: string; state: string;
};
/** The owner's conclusion of a note: agree; disagree, saying why (a follow-up work item is filed); defer to one target. */
export type NoteDecision = { decision: 'agree'; reason?: string } | { decision: 'disagree'; reason: string }
  | { decision: 'defer'; reason?: string; deferMilestone?: string; deferWi?: string };
/** `refused`: nothing was recorded; `unknown`: whether it was cannot be told (read the list again before retrying). */
export type NoteResolveResult = { kind: 'done'; state: string; followupWi?: string } | { kind: 'refused'; message: string }
  | { kind: 'unknown'; message: string };
export type JobQuestion = { id: string; question: string; step?: string; askedAt?: string };
type JobEvent = { at: string; kind: string; step?: string };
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
  /** The running step session's context use: counts and a model id only. */
  context?: ContextUsage;
  updatedAt?: string;
};
export type JobCandidate = { harness: 'pi' | 'claude'; model: string; effort?: string };
/** One step of `pf override <wi>`: the overlay aspects and what its next dispatch takes. */
export type JobDispatchStep = {
  id: string; status?: string; skippable: boolean; canOverrideModels: boolean;
  models?: string[]; skip?: boolean; effective?: string[]; source?: string; modelOverrideReason?: string; pending?: boolean;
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
  | { phase: 'start'; args?: ToolArgs; startedAt?: number }
  | { phase: 'update'; output: string | undefined }
  | { phase: 'end'; output: string | undefined; isError: boolean | undefined; args?: ToolArgs; diff?: ToolDiff; worktree?: SubagentWorktree;
    images?: HistoryImage[] }
  // A sub-agent snapshot can arrive after its call ended, when the agent runs in the background.
  | { phase: 'agent'; agent: SubagentRun }
);
/**
 * A streaming reply's identity: the harness stamps its message when the request starts (Pi; Claude's adapter when its
 * reply starts), with the model writing it. Tells the reply's tokens-per-second measurement apart (stream-token-rate.ts).
 */
export type ReplyStamp = { timestamp: number; provider?: string; model?: string };
export type Event =
  | ToolEvent
  /**
   * `resumed`: the watch caught up with what it missed while its connection was down; the view keeps what it shows.
   * `resumable`: the host keeps the session's journal, so this watch, if lost, may catch up the same way.
   */
  | { type: 'connected'; running: boolean; resumed?: true; resumable?: true }
  | { type: 'dialog'; dialog: Dialog; attempted?: true }
  | { type: 'dialog-closed'; id: string }
  | { type: 'compaction-end'; aborted: boolean }
  | { type: 'started' }
  // The texts are a bounded preview (at most 20 items, each clipped); the counts are complete.
  | { type: 'queue'; steeringCount: number; followUpCount: number; steering?: string[]; followUp?: string[] }
  // Sent on connect when known and after each model run; persists across workstation restarts.
  | { type: 'usage'; usage: ContextUsage }
  | { type: 'settled'; aborted: boolean }
  // Each report replaces the task's last one; a watch that joins later gets the running ones first.
  | { type: 'background'; task: BackgroundTask }
  // A reply's start (and a live snapshot of it): `reply` is its stamp, when its message carries a time.
  | { type: 'snapshot'; blocks: Record<number, string>; thinking?: Record<number, string>; reply?: ReplyStamp }
  | { type: 'message'; message: Message }
  | { type: 'delta' | 'text-end'; index: number; text: string }
  // A piece of the reply's thinking summary at its content index.
  | { type: 'thinking-delta'; index: number; text: string }
  // What the reply is at while it shows no text (workstation/service/adapters/call-progress.ts): a thinking block, or a
  // call whose arguments are being written, `bytes` of them so far; `activity-end` when that part of the reply is done.
  | { type: 'activity'; index: number; kind: 'thinking' }
  | { type: 'activity'; index: number; kind: 'toolcall'; toolName: string; id?: string; bytes: number }
  | { type: 'activity-end'; index: number }
  | { type: 'notice' | 'lost'; text: string }
  // A terminal channel (`openTerminal`): output is base64 bytes; `exit` is the host ending it, with its reason.
  // `ready` names the terminal's host id (to attach it again) and the byte offset of the output that follows.
  | { type: 'terminal-ready'; terminal?: string; offset?: number }
  | { type: 'terminal-output'; data: string }
  | { type: 'terminal-exit'; code: number | null; reason?: string };
/** `watch` is the channel on the page's event stream: a session view's watch token or a terminal's id. */
export type EventPacket = { watch: string; event: Event };
export type TerminalCommand = { type: 'input'; data: string } | { type: 'resize'; cols: number; rows: number };

type Operations = {
  connect: [Config, Connection];
  disconnect: [null, void];
  list: [{ key: string }, SessionList];
  /**
   * `unconfigured`: no workspace links an AIHub · 项目 yet, so there is nothing to list (an empty state, no failure).
   * `reason` is the sentence the pane shows; `failure` the host's own reason under it, when it reported one.
   */
  jobs: [{ key: string }, { jobs: JobRow[] | null; reason?: string; failure?: ListFailure; unconfigured?: true }];
  /** The run notes waiting for the signed-in owner across the workspaces' AIHubs (the 「待确认」 tab). */
  notes: [{ key: string }, { notes: NoteRow[] | null; reason?: string; failure?: ListFailure; unconfigured?: true }];
  /** How many notes wait for the owner; null when the host cannot tell. */
  pendingNotes: [{ key: string }, number | null];
  noteResolve: [{ key: string; profile: string; note: string; change: NoteDecision }, NoteResolveResult];
  /** How many of the jobs `jobs` lists are running or waiting for an answer; null when the workstation cannot tell. */
  runningJobs: [{ key: string }, number | null];
  /** Every task of the workspaces the host has registered; null with a reason when none could be read. */
  tasks: [{ key: string }, { tasks: TaskRow[] | null; reason?: string; failure?: ListFailure; unconfigured?: true }];
  jobDetail: [{ key: string; wi: string; profile: string }, JobDetail | null];
  jobAnswer: [{ key: string; wi: string; profile: string; expected: JobQuestion; text: string }, JobAnswerResult];
  jobDispatch: [{ key: string; wi: string; profile: string }, JobDispatchView];
  jobOverride: [{ key: string; wi: string; profile: string; step: string; change: JobDispatchChange }, JobDispatchResult];
  /** `tail`: how many rows the page holds (the host's default without it). */
  history: [{ key: string; id: string; before?: string; tail?: number }, History];
  create: [{ key: string; harness: Harness; cwd: string }, Session];
  /**
   * The workflow draft's workflow-author session (POST /api/sessions {kind: 'workflow-author', draftId}): the host's one
   * session of that draft, made on the first call. The host leaves it out of the session list; the connection keeps the
   * answer, so the session's actions (history, watch, send…) reach it.
   */
  authorSession: [{ key: string; draftId: string }, Session];
  /** Deletes a session nobody used (no message, nothing running); the workstation refuses any other. */
  deleteSession: [{ key: string; id: string }, void];
  /** Renames a session; '' drops the name, so it is named by its first message again. Answers the name it lists. */
  renameSession: [{ key: string; id: string; name: string }, string];
  /** 归档 (true) or restores (false) a session; the workstation refuses an archive while the session runs. */
  archiveSession: [{ key: string; id: string; archived: boolean }, void];
  /** Records on the host that the owner has seen the session's messages up to `at` (its `lastMessageAt`). */
  markSessionSeen: [{ key: string; id: string; at: number }, void];
  /**
   * Deletes a session for good: its history and the harness's own session file (Pi's session JSONL, Claude Code's
   * transcript); its working directory stays. A running one is stopped first (pi-web's delete). `removeWorktrees`: the
   * worktrees its Pi sub-agents kept (`sessionWorktrees`) go first; WriteRefused, nothing deleted, when one cannot.
   */
  deleteSessionWithHistory: [{ key: string; id: string; removeWorktrees?: boolean }, void];
  /** The worktrees a Pi session's sub-agents kept, still on the host, for its delete confirmation; [] on older hosts. */
  sessionWorktrees: [{ key: string; id: string }, SubagentWorktreeState[]];
  fork: [{ key: string; id: string; entryId: string }, Session];
  status: [{ key: string; id: string }, Lease];
  harnessOptions: [{ key: string; id: string; catalog?: boolean }, HarnessOptions];
  configureHarness: [{ key: string; id: string; change: HarnessPicks }, HarnessOptions];
  /**
   * What the composer's 「/」 palette lists besides the page's own commands: the Harness's commands and skills for this
   * session; `unavailable` says why it offers none (a hard point's restricted profile). A Pi session's own Pi answers,
   * so the host starts it for the question.
   */
  sessionCommands: [{ key: string; id: string }, SessionCommands];
  /** `editOf`: 「从此处编辑」, the history row id of the user message the session continues from before. */
  /**
   * `requestId`: the send's request ID (the host runs one request ID once); `retry`: the send went before and its outcome
   * is unknown, so it goes again with the same request ID without the state check (the host answers it as the first time).
   */
  send: [{ key: string; id: string; watch: string; text: string; images?: ImageAttachment[]; delivery?: DeliveryMode; editOf?: string;
    requestId?: string; retry?: true }, void];
  stop: [{ key: string; id: string }, 'requested' | 'idle'];
  /** A background task's log (`BackgroundTask.detail: 'output'`): its tail, or the bytes just before `before`. */
  backgroundOutput: [{ key: string; id: string; taskId: string; before?: number }, BackgroundOutput];
  /** Asks the host to stop a background task; its end arrives as a `background` event. */
  stopBackground: [{ key: string; id: string; taskId: string }, void];
  /**
   * Moves a Claude sub-agent running in the foreground to the background (`taskId` its agent id), where the main
   * session's SendMessage reaches it. Resolves once Claude moved it; WriteRefused when it did not.
   */
  detachAgent: [{ key: string; id: string; taskId: string }, void];
  /**
   * Queues a steer for a running Pi sub-agent (`BackgroundTask.steerable`): it reaches the agent after its current step,
   * before its next model call. Resolves once the agent's Pi queued it; WriteRefused when it was not delivered.
   */
  steerBackground: [{ key: string; id: string; taskId: string; message: string }, void];
  /** A background sub-agent's own session (`BackgroundTask.detail: 'transcript'`), its latest rows. */
  backgroundTranscript: [{ key: string; id: string; taskId: string }, BackgroundTranscript];
  /** An isolated Pi sub-agent's worktree now (`SubagentWorktree`): where, its state and what it holds. */
  subagentWorktree: [{ key: string; id: string; taskId: string }, SubagentWorktreeState];
  /**
   * Removes the kept worktree of an ended isolated sub-agent, uncommitted changes included; its branch goes too unless
   * it holds commits. WriteRefused while the agent runs or when git refuses.
   */
  removeSubagentWorktree: [{ key: string; id: string; taskId: string }, SubagentWorktreeState];
  resume: [{ key: string; id: string; watch: string }, void];
  answer: [{ key: string; id: string; watch: string; requestId: string; answer: Answer }, void];
  /** `resume`: the same token again after its watch was lost, to catch up from the last event it saw (README「Event stream」). */
  watch: [{ key: string; id: string; watch: string; resume?: true }, void];
  unwatch: [{ key: string; watch: string }, void];
  /**
   * Starts a terminal in the workspace root, or in session `id`'s directory; its events arrive as packets on channel
   * `terminal`. The host runs at most 4 on a page and 8 in all. With `attach` it takes the running terminal of that host
   * id (its stream dropped, the page reloaded) onto channel `terminal` instead, with its output from byte `since`;
   * `'gone'` when the host no longer runs it (detached too long, stopped, or the host restarted).
   */
  openTerminal: [{ key: string; id?: string; path?: string; terminal: string; cols: number; rows: number; attach?: { terminal: string; since: number } }, void | 'gone'];
  terminalInput: [{ key: string; terminal: string } & TerminalCommand, void];
  /** Stops the terminal; no exit event follows. `host` (its host id) stops it also when no channel holds it any more. */
  closeTerminal: [{ key: string; terminal: string; host?: string }, void];
  workspaces: [{ key: string }, WorkspaceIndex];
  /** The root's first-level folders the add dialog offers (no dot folder, none registered). */
  workspaceFolders: [{ key: string }, WorkspaceFolders];
  /** Adds a first-level folder of the root (made first when `create`), maps its Cell projects and runs pf init there. */
  addWorkspace: [{ key: string } & WorkspaceAddRequest, WorkspaceAdded];
  renameWorkspace: [{ key: string; path: string; name: string }, WorkspaceIndex];
  /** 停用 (true) or 启用 (false): the registry only; pf's mappings and the folder stay. */
  setWorkspaceDisabled: [{ key: string; path: string; disabled: boolean }, WorkspaceIndex];
  /** Deletes a workspace for good: unmaps it in every Cell, removes its folder, keeps its sessions read-only. */
  deleteWorkspace: [{ key: string; path: string; confirmName: string; expect: Record<string, string> }, WorkspaceDeleted];
  initWorkspace: [{ key: string; path: string; profile: string | null }, InitResult];
  workspaceProjects: [{ key: string; profile: string }, ProjectCandidates];
  bindWorkspace: [{ key: string } & WorkspaceBinding, BindingResult];
};
export type Action = keyof Operations;
export type Input<A extends Action> = Operations[A][0];
export type Output<A extends Action> = Operations[A][1];
/**
 * `outcome`: `refused` — the workstation refused the write and wrote nothing (`afterTurn`: until the running turn ends,
 * TurnRefused); `unknown` — it may have taken effect (`answerLost`: because its answer never came, AnswerLost);
 * `unavailable`: the request never got the host service's answer (HostUnavailable, or its own time ran out).
 */
export type Reply<T> = { ok: true; value: T } | { ok: false; error: string; outcome?: 'unknown' | 'refused'; answerLost?: true; afterTurn?: true; unavailable?: true };
export class CommandOutcomeUnknown extends Error {}
/**
 * A write whose answer never came (no connection, a proxy that could not reach the host, a timeout): it may have run. Sent
 * again with the same request ID, the host runs it at most once and answers as it did the first time.
 */
export class AnswerLost extends CommandOutcomeUnknown {}
/** A write the workstation refused (`outcome: 'refused'`): nothing was written; the message is its reason. */
export class WriteRefused extends Error {}
/** A message the runtime takes no message into until its current turn ends (`afterTurn`): it can go once that turn ended. */
export class TurnRefused extends WriteRefused {}
/**
 * No answer from the host service itself: the connection was refused or reset, or a proxy in front of the host (Caddy,
 * tailscale serve) answered 502/503/504 without the host's JSON — the network, or the host restarting. A read may go
 * again; whether a write took effect is unknown.
 */
export class HostUnavailable extends Error {}
export interface Transport {
  /** `signal` stops a read that takes one (the workspace index, folders and projects: their dialog closed). */
  call<A extends Action>(action: A, input: Input<A>, signal?: AbortSignal): Promise<Reply<Output<A>>>;
  onEvent(listener: (packet: EventPacket) => void): () => void;
  harnessInstallations(key: string, signal: AbortSignal, harness?: Harness, action?: 'update'): Promise<HarnessInstallations>;
  /** Chooses the host's npm registry (`npmmirror`, `npmjs` or an https address); rejects with the host's reason. */
  setHarnessRegistry(key: string, signal: AbortSignal, registry: string): Promise<HarnessInstallations>;
  /** What deleting a workspace would do, and why it cannot now: a read `signal` aborts (its dialog closed, owner 12-03). */
  workspaceDeletePlan(key: string, signal: AbortSignal, path: string): Promise<WorkspaceDeletePlan>;
}

export const harnessLabel = (harness: Session['harness']) => harness === 'pi' ? 'Pi' : harness === 'claude' ? 'Claude Code' : '未知';

/** A harness sessions can run on: installed, also while an update runs beside it (the host reports that as installing). */
export const harnessUsable = (row: HarnessInstallation) => row.state === 'ready' || row.updateStatus === 'updating';

/** Whether Claude Code can run, by the host's harness snapshot (GET /api/harnesses); `known` without a Claude Code row. */
export function effectiveClaude(known: Availability, harnesses?: readonly HarnessInstallation[]): Availability {
  const claude = harnesses?.find(row => row.id === 'claude');
  return claude ? (harnessUsable(claude) ? 'available' : 'unavailable') : known;
}

export function runtimeCapability(harness: Session['harness'], claude: Availability): string | null {
  if (harness === 'pi' || (harness === 'claude' && claude === 'available')) return null;
  if (harness === 'unknown') return '未知 Harness，仅支持查看历史。';
  return claude === 'unavailable'
    ? '主机没有可用的 Claude Code，仅支持查看历史。'
    : '无法确认 Claude Code 是否可用，仅支持查看历史。';
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败，请重试。';
}
