// types.ts — the unified authorization model's types (polyforge#286 dev.31 AUTH-CORE; design auth-model §1–§2).
//
// One authorization point = autonomy × files × network × confirm/deny actions, plus a strength switch (enforce). A
// session stores the whole normalized point (Access); a workflow step declares only files, network and deny
// (StepAccess). The compilers translate a point into each harness's own arguments; the capability matrix says how
// each value is enforced there. Everything here is data: no process, no I/O.

/** The harnesses a point compiles to. */
export type Harness = 'claude' | 'pi';

/** full: act directly; edits: edit files directly, ask before a command; ask: ask before an edit or a command (reads never ask). */
export type Autonomy = 'full' | 'edits' | 'ask';

/**
 * Where the file tools may write. workspace: the working directory only (a session: its cwd; a step: its capsule);
 * read-only: a session writes nothing, a step leaves its capsule's repos/ untouched (artifacts/ stays writable).
 */
export type Files = 'any' | 'workspace' | 'read-only';

/** off: no web tool (and no MCP tool on Claude); the model endpoint is not "network" here. */
export type Network = 'open' | 'off';

/** soft: the harness or a polyforge extension enforces it (a shell can go around it); hard: OS isolation, else no start. */
export type Enforce = 'soft' | 'hard';

/** The built-in action classes (actions.ts holds their versioned command globs). */
export type ActionClass = 'push' | 'destructive' | 'install';

/** A command glob action: `cmd:<glob>`, `*` the only wildcard, matched segment by segment. */
export type CommandAction = `cmd:${string}`;

/** An action name: a built-in class or `cmd:<glob>`. */
export type Action = ActionClass | CommandAction;

/** A whole authorization point, normalized: every key present, the lists canonical (normalize.ts). */
export interface Access {
  readonly autonomy: Autonomy;
  readonly files: Files;
  readonly network: Network;
  /** Actions asked before they run (sessions only; unattended they join deny). */
  readonly confirm: readonly Action[];
  /** Actions refused with a reason. */
  readonly deny: readonly Action[];
  readonly enforce: Enforce;
}

/**
 * What a workflow step may declare (auth-model §4.1): files, network and deny only. An absent key keeps the built-in
 * default (today's step tool surface: files any, network off, no deny). autonomy/confirm/enforce in a lane are the
 * loader's WFC-112.
 */
export interface StepAccess {
  readonly files?: Files;
  readonly network?: Network;
  readonly deny?: readonly Action[];
}

/** The five presets (auth-model §1.2); presetOf answers 'custom' for any other point. */
export type PresetId = 'allow-all' | 'ask' | 'guard' | 'workspace' | 'read-only';

// ---------------------------------------------------------------------------------------------------------------
// capability matrix

/** How a value is enforced on a harness: by the harness itself, by a polyforge extension, by OS isolation, or not at all. */
export type Strength = 'native' | 'extension' | 'isolation' | 'unsupported';

/**
 * The structured reasons and caveats (the host words them; no user-facing text lives here).
 *
 * - soft-not-shell: a soft files/network value binds the file and web tools only; a shell command goes around it.
 * - claude-block-writes-min-version: files workspace on Claude needs Claude Code ≥ 2.1.314
 *   (permissions.blockWritesOutsideWorkingDirectories).
 * - pi-no-network-tools: Pi has no web tool and starts with --offline --no-mcp; network off removes nothing more.
 * - commands-direct-only: confirm/deny match the usual direct command forms; an indirect run (a script, bash -c) is not
 *   seen.
 * - hard-no-shell: a hard point runs the existing isolated file tools only: no shell, confirm/deny compile to nothing.
 * - hard-needs-limited-files / hard-needs-network-off: enforce hard needs files ≠ any and network off (phases 1–2).
 * - unattended-confirm: nobody answers a confirmation in a step: confirm joins deny.
 * - step-no-hard: a step has no hard isolation (phase 2): files and network apply softly.
 * - step-pi-network-open: on a Pi step network open changes nothing (no web tool; its shell reaches the network anyway).
 */
export type ReasonCode =
  | 'soft-not-shell'
  | 'claude-block-writes-min-version'
  | 'pi-no-network-tools'
  | 'commands-direct-only'
  | 'hard-no-shell'
  | 'hard-needs-limited-files'
  | 'hard-needs-network-off'
  | 'unattended-confirm'
  | 'step-no-hard'
  | 'step-pi-network-open';

/** One cell of the matrix. */
export interface Capability {
  readonly strength: Strength;
  /** Why this strength (or why unsupported); empty when nothing needs saying. */
  readonly reasons: readonly ReasonCode[];
}

/** One harness's session row: each dimension's values (files/network as soft values; hard is its own cell). */
export interface SessionCapabilities {
  readonly autonomy: Readonly<Record<Autonomy, Capability>>;
  readonly files: Readonly<Record<Files, Capability>>;
  readonly network: Readonly<Record<Network, Capability>>;
  readonly confirm: Capability;
  readonly deny: Capability;
  /** enforce hard (with files ≠ any, network off): the existing restricted profile. */
  readonly hard: Capability;
}

/** The session matrix: harness × dimension. */
export type CapabilityMatrix = Readonly<Record<Harness, SessionCapabilities>>;

/** How one point's dimensions are enforced on one harness. */
export interface AccessStrengths {
  readonly autonomy: Strength;
  readonly files: Strength;
  readonly network: Strength;
  readonly confirm: Strength;
  readonly deny: Strength;
}

/** available(harness, access): whether the point can be chosen there, and how it would be enforced. */
export interface Availability {
  readonly available: boolean;
  /** Why it cannot be chosen (empty when available). */
  readonly reasons: readonly ReasonCode[];
  readonly strengths: AccessStrengths;
  /** Caveats worth showing next to an available point (soft-not-shell, hard-no-shell, …). */
  readonly notes: readonly ReasonCode[];
}

/** A validate() finding. */
export type AccessProblem = 'hard-needs-limited-files' | 'hard-needs-network-off';

// ---------------------------------------------------------------------------------------------------------------
// action expansion

/** An action with the command globs it stands for (actions.ts, the versioned table). */
export interface ExpandedAction {
  readonly action: Action;
  readonly globs: readonly string[];
}

/** matchCommand's answer for one action: the segment (its words joined by one space) and the glob that hit it. */
export interface ActionHit {
  readonly action: Action;
  readonly segment: string;
  readonly glob: string;
}

// ---------------------------------------------------------------------------------------------------------------
// the session compilers

/** Claude Code's permission modes a point compiles to (full → bypassPermissions, edits → acceptEdits, ask → default). */
export type ClaudePermissionMode = 'bypassPermissions' | 'acceptEdits' | 'default';

/** The `permissions` object of an inline `--settings` JSON (paths in rules are `//` absolute). */
export interface ClaudePermissionRules {
  readonly blockWritesOutsideWorkingDirectories?: true;
  readonly deny?: readonly string[];
  readonly ask?: readonly string[];
}

/** The Claude restricted profiles a hard point keeps using (adapters/claude-restricted.ts). */
export type ClaudeRestrictedProfile = 'workspace' | 'read-only';

/** What the init frame must echo for a compiled Claude session. */
export interface ClaudeEcho {
  readonly permissionMode: ClaudePermissionMode;
  /** Tools a deny removed: an entry ending in `*` is a name prefix (`mcp__*`). */
  readonly absentTools: readonly string[];
}

/** compileClaudeSession's result. */
export interface ClaudeSessionCompiled {
  /** Set for a hard point: start the existing restricted profile (no new isolation); permissions/args stay rule-free. */
  readonly restricted?: ClaudeRestrictedProfile;
  readonly permissionMode: ClaudePermissionMode;
  /** The rules the inline `--settings` carries; undefined: no `--settings` argument. */
  readonly permissions?: ClaudePermissionRules;
  /**
   * The permission part of the argv, in order: `--permission-mode <mode> --permission-prompts host
   * --permission-prompt-tool stdio` [`--settings <json>`] (the prompt flags on every mode, as dev.30 passes them).
   */
  readonly args: readonly string[];
  readonly expect: ClaudeEcho;
}

/** The Pi restricted profiles a hard point keeps using (adapters/pi-restricted.ts). */
export type PiRestrictedProfile = 'confirm' | 'workspace' | 'read-only';

/**
 * The policy extension's input (a session's Pi policy, passed in an environment variable — not a credential).
 * writeRoots: null = anywhere, [] = nowhere, else the absolute roots the file tools may write under.
 */
export interface PiPolicyConfig {
  readonly version: 1;
  readonly actionsVersion: number;
  readonly autonomy: Autonomy;
  readonly files: Files;
  readonly writeRoots: readonly string[] | null;
  readonly network: Network;
  readonly confirm: readonly ExpandedAction[];
  readonly deny: readonly ExpandedAction[];
  /** The tools that pass without a check; any other tool the extension does not handle is refused. */
  readonly readOnlyTools: readonly string[];
  readonly unknownTools: 'deny';
}

/** compilePiSession's context: the session's working directory (absolute) and extra read-only tool names. */
export interface PiSessionContext {
  readonly cwd: string;
  /** Read-only tools of the loaded extensions (the Bundle's), added to the built-in read-only set. */
  readonly readOnlyTools?: readonly string[];
}

/** compilePiSession's result. */
export interface PiSessionCompiled {
  /** Set for a hard point: start the existing restricted Pi with this profile; tools/policy then do not apply. */
  readonly restricted?: PiRestrictedProfile;
  /** The built-in tools for `--tools` (the loaded extensions' tools are the adapter's to add). */
  readonly tools: readonly string[];
  /** The policy extension's input; undefined: no policy extension (allow-all: the dev.30 argv). */
  readonly policy?: PiPolicyConfig;
}

// ---------------------------------------------------------------------------------------------------------------
// the step compiler

/** compileStep's context: the capsule directory (absolute). */
export interface StepContext {
  readonly capsuleDir: string;
}

/** A value a harness cannot carry for a step: kept, recorded, not refused (OD-WD10 "降级并记录"). */
export interface Degradation {
  readonly key: 'files' | 'network' | 'deny' | 'confirm' | 'autonomy' | 'enforce';
  readonly value: string;
  readonly reason: ReasonCode;
}

/** compileStep on Claude: what joins the step's `--settings` and tool surface. Nothing set = today's argv. */
export interface ClaudeStepCompiled {
  readonly harness: 'claude';
  /** Rules merged into the step's `--settings` JSON; undefined: the settings stay as they are. */
  readonly permissions?: ClaudePermissionRules;
  /** Tools appended to `--tools` and `--allowedTools`. */
  readonly addTools: readonly string[];
  readonly degraded: readonly Degradation[];
}

/**
 * The PF_STEP_ACCESS value a Pi step's guard reads (JSON). writeRoots: null = anywhere, else the roots writes must
 * fall under; readOnlyRoots: roots no write may fall under (read-only: <capsule>/repos).
 */
export interface PiStepPolicy {
  readonly version: 1;
  readonly actionsVersion: number;
  readonly files: Files;
  readonly writeRoots: readonly string[] | null;
  readonly readOnlyRoots: readonly string[];
  readonly deny: readonly ExpandedAction[];
}

/** compileStep on Pi. Nothing set = today's environment. */
export interface PiStepCompiled {
  readonly harness: 'pi';
  readonly policy?: PiStepPolicy;
  /** The PF_STEP_ACCESS value (JSON of policy); undefined: the variable is not set. */
  readonly env?: string;
  readonly degraded: readonly Degradation[];
}

export type StepCompiled = ClaudeStepCompiled | PiStepCompiled;

// ---------------------------------------------------------------------------------------------------------------
// relaxations (OD-AM15: the publish summary and the claim-time confirmation)

/** A step key against the built-in default: tighter, the default, or looser (today only network open). */
export type Relaxation = 'tighter' | 'default' | 'looser';

export interface StepRelaxations {
  readonly files: Relaxation;
  readonly network: Relaxation;
  readonly deny: Relaxation;
}

/** One looser key of one step. */
export interface LooserKey {
  readonly step: string;
  readonly key: keyof StepAccess;
  readonly value: string;
}

/** summarizeLane's result: per step its declared access and relaxations, then every looser key. */
export interface LaneAccessSummary {
  readonly version: 1;
  readonly steps: readonly { readonly id: string; readonly access?: StepAccess; readonly relaxations: StepRelaxations }[];
  readonly looser: readonly LooserKey[];
}

// ---------------------------------------------------------------------------------------------------------------
// the function signatures (implemented in the modules index.ts exports)

export type CompileClaudeSession = (access: Access) => ClaudeSessionCompiled;
export type CompilePiSession = (access: Access, ctx: PiSessionContext) => PiSessionCompiled;
export interface CompileStep {
  (access: StepAccess | undefined, harness: 'claude', ctx: StepContext): ClaudeStepCompiled;
  (access: StepAccess | undefined, harness: 'pi', ctx: StepContext): PiStepCompiled;
  (access: StepAccess | undefined, harness: Harness, ctx: StepContext): StepCompiled;
}
