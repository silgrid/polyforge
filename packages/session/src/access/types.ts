// A session stores a whole point (Access); a workflow step declares only files, network and deny (StepAccess).

import type { CandidateHarness } from '@polyforge/contract';

export type Harness = CandidateHarness;
export type AccessHarness = Harness;

/** full: act directly; edits: edit files directly, ask before a command; ask: ask before an edit or a command (reads never ask). */
export type Autonomy = 'full' | 'edits' | 'ask';

/**
 * Where the file tools may write. workspace: the working directory only (a session: its cwd; a step: its capsule);
 * read-only: a session writes nothing, a step leaves its capsule's repos/ untouched (artifacts/ stays writable).
 */
export type Files = 'any' | 'workspace' | 'read-only';

/** off: no web tool (and no MCP tool on Claude); the model endpoint is not "network" here. */
export type Network = 'open' | 'off';

export type ActionClass = 'push' | 'destructive' | 'install';

/** `*` is the only wildcard; the glob is matched segment by segment. */
export type CommandAction = `cmd:${string}`;

export type Action = ActionClass | CommandAction;

/** Normalized: every key present, the lists canonical (normalize.ts). */
export interface Access {
  readonly autonomy: Autonomy;
  readonly files: Files;
  readonly network: Network;
  /** Sessions only; unattended they join deny. */
  readonly confirm: readonly Action[];
  readonly deny: readonly Action[];
}

/** An absent key keeps the step default: files any, network off, no deny. */
export interface StepAccess {
  readonly files?: Files;
  readonly network?: Network;
  readonly deny?: readonly Action[];
}

/** presetOf answers 'custom' for any other point. */
export type PresetId = 'allow-all' | 'ask' | 'guard';

/** By the harness itself or by a polyforge extension. */
export type Strength = 'native' | 'extension';

/**
 * The host words them; no user-facing text lives here.
 * - soft-not-shell: the value binds the file and web tools only; a shell command goes around it.
 * - claude-block-writes-min-version: files workspace needs Claude Code ≥ 2.1.314.
 * - pi-no-network-tools: Pi has no web tool and starts with --offline --no-mcp; network off removes nothing more.
 * - commands-direct-only: the usual direct command forms match; an indirect run (a script, bash -c) is not seen.
 * - step-pi-network-open: Pi has no web tool and its shell reaches the network anyway, so open changes nothing.
 */
export type ReasonCode =
  | 'soft-not-shell'
  | 'claude-block-writes-min-version'
  | 'pi-no-network-tools'
  | 'commands-direct-only'
  | 'step-pi-network-open'
  | 'agy-no-network-off';

export interface Capability {
  readonly strength: Strength;
  readonly reasons: readonly ReasonCode[];
}

export interface SessionCapabilities {
  readonly autonomy: Readonly<Record<Autonomy, Capability>>;
  readonly files: Readonly<Record<Files, Capability>>;
  readonly network: Readonly<Record<Network, Capability>>;
  readonly confirm: Capability;
  readonly deny: Capability;
}

export type CapabilityMatrix = Readonly<Record<AccessHarness, SessionCapabilities>>;

export interface AccessStrengths {
  readonly autonomy: Strength;
  readonly files: Strength;
  readonly network: Strength;
  readonly confirm: Strength;
  readonly deny: Strength;
}

export interface Enforcement {
  readonly strengths: AccessStrengths;
}

export interface ExpandedAction {
  readonly action: Action;
  readonly globs: readonly string[];
}

/** `segment`: its words joined by one space. */
export interface ActionHit {
  readonly action: Action;
  readonly segment: string;
  readonly glob: string;
}

export type ClaudePermissionMode = 'bypassPermissions' | 'acceptEdits' | 'default';

/** Paths in rules are `//` absolute. */
export interface ClaudePermissionRules {
  readonly blockWritesOutsideWorkingDirectories?: true;
  readonly deny?: readonly string[];
  readonly ask?: readonly string[];
}

export interface ClaudeSessionCompiled {
  readonly permissionMode: ClaudePermissionMode;
  /** undefined: no `--settings` argument. */
  readonly permissions?: ClaudePermissionRules;
  /** Only the permission part of the argv, in order. */
  readonly args: readonly string[];
}

/** Passed in an environment variable. writeRoots: null = anywhere, [] = nowhere. */
export interface PiPolicyConfig {
  readonly version: 1;
  readonly actionsVersion: number;
  readonly autonomy: Autonomy;
  readonly files: Files;
  readonly writeRoots: readonly string[] | null;
  readonly network: Network;
  readonly confirm: readonly ExpandedAction[];
  readonly deny: readonly ExpandedAction[];
  /** These pass without a check; any other tool the extension does not handle is refused. */
  readonly readOnlyTools: readonly string[];
  readonly unknownTools: 'deny';
}

export interface PiSessionContext {
  readonly cwd: string;
  /** Of the loaded extensions, added to the built-in read-only set. */
  readonly readOnlyTools?: readonly string[];
}

export interface PiSessionCompiled {
  /** The adapter adds the loaded extensions' tools. */
  readonly tools: readonly string[];
  /** undefined: allow-all, no policy extension. */
  readonly policy?: PiPolicyConfig;
}

export interface StepContext {
  readonly capsuleDir: string;
}

export interface ClaudeStepCompiled {
  readonly harness: 'claude';
  /** undefined: the step's settings stay as they are. */
  readonly permissions?: ClaudePermissionRules;
  /** Appended to `--tools` and `--allowedTools`. */
  readonly addTools: readonly string[];
}

/** What PF_STEP_ACCESS holds. writeRoots: null = anywhere; readOnlyRoots: no write may fall under them. */
export interface PiStepPolicy {
  readonly version: 1;
  readonly actionsVersion: number;
  readonly files: Files;
  readonly writeRoots: readonly string[] | null;
  readonly readOnlyRoots: readonly string[];
  readonly deny: readonly ExpandedAction[];
}

export interface PiStepCompiled {
  readonly harness: 'pi';
  readonly policy?: PiStepPolicy;
  /** undefined: PF_STEP_ACCESS is not set. */
  readonly env?: string;
}
