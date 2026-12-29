import type { CandidateHarness } from '@polyforge/contract';

export type Harness = CandidateHarness;
export type AccessHarness = Harness;

export type Autonomy = 'full' | 'edits' | 'ask';

export type Files = 'any' | 'workspace' | 'read-only';

export type Network = 'open' | 'off';

export type ActionClass = 'push' | 'destructive' | 'install';

export type CommandAction = `cmd:${string}`;

export type Action = ActionClass | CommandAction;

export interface Access {
  readonly autonomy: Autonomy;
  readonly files: Files;
  readonly network: Network;
  readonly confirm: readonly Action[];
  readonly deny: readonly Action[];
}

export interface StepAccess {
  readonly files?: Files;
  readonly network?: Network;
  readonly deny?: readonly Action[];
}

export type PresetId = 'allow-all' | 'ask' | 'guard' | 'look';

export type Strength = 'native' | 'extension';

/** pi-no-network-tools: Pi has no web tool and network off starts it without MCP, so nothing more is removed; its shell reaches the network either way. */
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

export interface ActionHit {
  readonly action: Action;
  readonly segment: string;
  readonly glob: string;
}

export type ClaudePermissionMode = 'bypassPermissions' | 'acceptEdits' | 'default';

export interface ClaudePermissionRules {
  readonly blockWritesOutsideWorkingDirectories?: true;
  readonly deny?: readonly string[];
  readonly ask?: readonly string[];
}

export interface ClaudeSessionCompiled {
  readonly permissionMode: ClaudePermissionMode;
  readonly permissions?: ClaudePermissionRules;
  readonly args: readonly string[];
}

export interface PiPolicyConfig {
  readonly version: 1;
  readonly actionsVersion: number;
  readonly autonomy: Autonomy;
  readonly files: Files;
  readonly writeRoots: readonly string[] | null;
  readonly network: Network;
  readonly confirm: readonly ExpandedAction[];
  readonly deny: readonly ExpandedAction[];
  readonly readOnlyTools: readonly string[];
  readonly unknownTools: 'deny';
}

export interface PiSessionContext {
  readonly cwd: string;
  readonly readOnlyTools?: readonly string[];
}

export interface PiSessionCompiled {
  readonly tools: readonly string[];
  readonly policy?: PiPolicyConfig;
}

export interface StepContext {
  readonly capsuleDir: string;
}

export interface ClaudeStepCompiled {
  readonly harness: 'claude';
  readonly permissions?: ClaudePermissionRules;
  readonly addTools: readonly string[];
}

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
  readonly env?: string;
}
