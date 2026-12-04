// spawn.ts — Go: internal/polyforge/driver/spawn.go (polyforge#286 dev.29 D2b): the production StepSpawner adapter.
// It bridges the driver's StepSpawn order onto the station's process derivation (spawn.Spawner) and owns:
//
//   - PROMPT ASSEMBLY: the six fixed parts of workflow contract 4 (assembleStepPrompt) — the dispatch, the
//     prohibited actions, the step header, the step definition, the skill and the continuation;
//   - PROCESS DERIVATION through spawn.Params → spawn.Spawner: the model pin rides argv, the resume session the
//     spawn journal's latest transcript; isolation and env sanitizing stay in the runtime's spawner;
//   - RESULT COLLECTION: the step ends with `pf step handoff`, which the station checks and records on the
//     capsule's call ledger; the run polls the ledger for the dispatch's accepted hand-off and tears the process
//     down. The record is keyed by the spawn ordinal, so another dispatch's hand-off is never this one's.
//
// `spawnToken` is the on-disk session file name (A1 S2), never a dispatch secret.

import type { capsule, workflow } from '@polyforge/pf-core';
import type { driver } from '../../seams/index.ts';
import type { Capability, Delivery, Handle, Message, Params, Spawner } from '../../spawn/index.ts';
import type { Link, Tracker, Translator } from '../../supervise/index.ts';
import type { Workflow } from '../state/index.ts';
import type { DeliveryWatch, RelayRun } from './relay.ts';
import type { FinalLookRun } from './supervision.ts';

/** Go: dirStepDefs — the step-definition directory inside a materialized bundle (steps/<id>.md). */
export const dirStepDefs = 'steps';
/** Go: defaultEnvelopePoll — the default hand-off collection cadence (the call ledger's poll). */
export const defaultEnvelopePollMs = 200;
/** Go: teardownBound — bounds the post-hand-off process teardown. */
export const teardownBoundMs = 5_000;

// ---------------------------------------------------------------------------
// The adapter.

/** The adapter's configuration (Go: the StepSpawnAdapter literal NewStepSpawnAdapter takes). */
export interface StepSpawnAdapterConfig {
  wi?: driver.WIInfo;
  /** The materialized workflow bundle root (workflow.yaml + steps/). Default: <capsuleDir>/workflows/<bundleName>. */
  bundleDir?: string;
  /** The parsed workflow, shared with the driver; null → loaded from bundleDir at construction. */
  workflow?: Workflow | null;
  /** Derives the step processes. Required (production binds the runtime's spawner). */
  spawner?: Spawner | null;
  /** The per-WI supervision link: every dispatch's harness translator folds stdout into its Tracker; null = none. */
  link?: Link | null;
  /** The step claude processes' config dir (the operator's ~/.claude): the claude resume decision looks there only. */
  claudeConfigDir?: string;
  /** The envelope-collection cadence in ms (0 = defaultEnvelopePollMs). */
  pollIntervalMs?: number;
  /** Overrides the clock for journal stamps (tests). */
  now?: (() => Date) | null;
  /** Answers the live agent language at dispatch time; null = the default. A resumed conversation keeps its own. */
  language?: (() => string) | null;
}

/**
 * Go: StepSpawnAdapter — the production StepSpawner. Build one per work item with newStepSpawnAdapter and hand it to
 * the driver's Config; the driver serializes, so the adapter keeps no locks. Fields are the resolved configuration
 * (mutable, as Go's struct fields are: tests swap the workflow or the language source).
 */
export class StepSpawnAdapter implements driver.StepSpawner {
  wi: Required<driver.WIInfo>;
  bundleDir: string;
  workflow: Workflow;
  spawner: Spawner;
  link: Link | null;
  claudeConfigDir: string;
  pollIntervalMs: number;
  now: (() => Date) | null;
  language: (() => string) | null;

  /** Takes a resolved configuration; use newStepSpawnAdapter, which validates and loads. */
  constructor(a: {
    wi: Required<driver.WIInfo>;
    bundleDir: string;
    workflow: Workflow;
    spawner: Spawner;
    link: Link | null;
    claudeConfigDir: string;
    pollIntervalMs: number;
    now: (() => Date) | null;
    language: (() => string) | null;
  }) {
    this.wi = a.wi;
    this.bundleDir = a.bundleDir;
    this.workflow = a.workflow;
    this.spawner = a.spawner;
    this.link = a.link;
    this.claudeConfigDir = a.claudeConfigDir;
    this.pollIntervalMs = a.pollIntervalMs;
    this.now = a.now;
    this.language = a.language;
  }

  /**
   * Go: SpawnStep — derives one step process for the driver's dispatch order (the resume and reference decisions,
   * the prompt, the spawn journal line, the harness translator). Rejects before deriving when the step, its
   * definition, its step header or its skill cannot be read.
   */
  spawnStep(signal: AbortSignal, sp: driver.StepSpawn): Promise<AdapterStepRun> {
    void signal, sp;
    throw new Error('unimplemented: StepSpawnAdapter.spawnStep');
  }

  /** Go: liveLanguage — the live agent language a new conversation takes. */
  liveLanguage(): string {
    throw new Error('unimplemented: StepSpawnAdapter.liveLanguage');
  }

  /** Go: newTranslator — the dispatch's harness translator over its Tracker ([null, null] without a link). */
  newTranslator(h: string, spawnN: number): [translator: Translator | null, tracker: Tracker | null] {
    void h, spawnN;
    throw new Error('unimplemented: StepSpawnAdapter.newTranslator');
  }

  /** Go: referenceTranscript — a previous dispatch's capsule transcript as read-only reference ("" when unreadable). */
  referenceTranscript(prev: capsule.SpawnJournalEntry): Promise<string> {
    void prev;
    throw new Error('unimplemented: StepSpawnAdapter.referenceTranscript');
  }

  /** Go: writeRenderedDefinition — workflows/_rendered/<step>.md at this dispatch's param values (0444, atomic). */
  writeRenderedDefinition(
    stepID: string,
    vars: ReadonlyMap<string, workflow.GoStr> | null | undefined,
    params: ReadonlyMap<string, string> | null | undefined,
  ): Promise<void> {
    void stepID, vars, params;
    throw new Error('unimplemented: StepSpawnAdapter.writeRenderedDefinition');
  }

  /** Go: deliveredResult — the step's dispatch n handed off (the call ledger records its accepted hand-off). */
  deliveredResult(stepID: string, n: number): Promise<boolean> {
    void stepID, n;
    throw new Error('unimplemented: StepSpawnAdapter.deliveredResult');
  }

  /**
   * Go: latestJournalEntry — the step's highest-ordinal spawn-journal line declaring a transcript (the zero entry
   * {} when none). Rejects when the journal is unreadable.
   */
  latestJournalEntry(stepID: string): Promise<capsule.SpawnJournalEntry> {
    void stepID;
    throw new Error('unimplemented: StepSpawnAdapter.latestJournalEntry');
  }

  /**
   * Go: appendSpawnJournal — appends one spawn identity line (runtime-state/spawn-journal.jsonl, B3's
   * capsule.SpawnJournalEntry bytes), repairing a torn tail first, then fsyncs.
   */
  appendSpawnJournal(p: Params, stepID: string, token: string, language: string, pid: number, startedAt: string): Promise<void> {
    void p, stepID, token, language, pid, startedAt;
    throw new Error('unimplemented: StepSpawnAdapter.appendSpawnJournal');
  }
}

/**
 * Go: NewStepSpawnAdapter — validates the configuration (a work item id, a capsule dir, a spawner, a bundle name or
 * dir), resolves the bundle directory and loads the workflow when none is given: fail fast at station assembly.
 */
export async function newStepSpawnAdapter(a: StepSpawnAdapterConfig): Promise<StepSpawnAdapter> {
  void a;
  throw new Error('unimplemented: newStepSpawnAdapter');
}

// ---------------------------------------------------------------------------
// The run.

/**
 * Go: stepRun — the StepRun face over one derived step process: wait polls the call ledger until the dispatch's
 * accepted `pf step handoff` is there (then tears the process down), the process exits without one (an
 * ExitedError), or the signal aborts (its reason). It also implements MetaRun, RelayRun and FinalLookRun.
 */
export class AdapterStepRun implements driver.StepRun, driver.MetaRun, RelayRun, FinalLookRun {
  readonly capsuleRoot: string;
  readonly wiID: string;
  readonly sp: driver.StepSpawn;
  readonly handle: Handle;
  readonly pollMs: number;
  readonly runMeta: driver.RunMeta;
  readonly sink: Tracker | null;
  readonly watch: DeliveryWatch | null;

  constructor(r: {
    capsuleRoot: string;
    wiID: string;
    sp: driver.StepSpawn;
    handle: Handle;
    pollMs: number;
    meta: driver.RunMeta;
    sink: Tracker | null;
    watch: DeliveryWatch | null;
  }) {
    this.capsuleRoot = r.capsuleRoot;
    this.wiID = r.wiID;
    this.sp = r.sp;
    this.handle = r.handle;
    this.pollMs = r.pollMs;
    this.runMeta = r.meta;
    this.sink = r.sink;
    this.watch = r.watch;
  }

  /** Go: Meta (MetaRun). */
  meta(): driver.RunMeta {
    throw new Error('unimplemented: AdapterStepRun.meta');
  }

  /** Go: SendMessage (relayRun) — rejects when the harness process takes no later message (no spawn.Messenger). */
  sendMessage(signal: AbortSignal, m: Message): Promise<Delivery> {
    void signal, m;
    throw new Error('unimplemented: AdapterStepRun.sendMessage');
  }

  /** Go: deliveryWatch (relayRun). */
  deliveryWatch(): DeliveryWatch | null {
    throw new Error('unimplemented: AdapterStepRun.deliveryWatch');
  }

  /** Go: carriedMessages (relayRun) — the owner messages the dispatch's first message carried. */
  carriedMessages(): capsule.AskLine[] | null {
    throw new Error('unimplemented: AdapterStepRun.carriedMessages');
  }

  /** Go: Wait. */
  wait(signal: AbortSignal): Promise<driver.StepResult> {
    void signal;
    throw new Error('unimplemented: AdapterStepRun.wait');
  }

  /** Go: Terminate. */
  terminate(boundMs: number): Promise<void> {
    void boundMs;
    throw new Error('unimplemented: AdapterStepRun.terminate');
  }

  /** Go: finalLook (supervision.go's finalLook face): a recorded hand-off is delivered (teardown included). */
  finalLook(): Promise<driver.StepResult | null> {
    throw new Error('unimplemented: AdapterStepRun.finalLook');
  }
}

// ---------------------------------------------------------------------------
// Prompt assembly (pure).

/**
 * Go: promptParts — the assembled prompt's material: the six fixed parts of workflow contract 4 (design #483 §8).
 * Absent = Go's zero value.
 */
export interface PromptParts {
  wiID?: string;
  stepID?: string;
  spawnN?: number;
  /** the step round the dispatch belongs to (PF_ROUND) */
  round?: number;
  /** the capsule's absolute root: every capsule-relative path the prompt names resolves against it */
  capsuleRoot?: string;
  /** the lane's step order as it stands for this dispatch (null = none) */
  stepOrder?: readonly driver.StepOrderLine[] | null;
  /** _shared/step-header.md followed by _shared/handoff.md, verbatim (stepHeader) */
  stepHeader?: string;
  definition?: string;
  /** the fact that this dispatch dispatches no sub-agent (subagentsFact); "" = none */
  noSubagents?: string;
  /** a resume's restatement of the verified pi capability (piCapabilityFact); "" = none */
  piCapability?: string;
  /** the previous dispatch's turn ended without `pf step handoff` */
  priorEndedWithoutResult?: boolean;
  /** the rendered `# Skill` section (renderSkill); "" = none */
  skill?: string;
  /** send only the short ended-without-hand-off reminder (a same-session resume after one) */
  shortEwrResume?: boolean;
  /** the undelivered owner messages this dispatch's first message carries */
  ownerMessages?: readonly capsule.AskLine[] | null;
  /** send the owner messages alone (a resume of the conversation that ended awaiting the owner) */
  shortMessageResume?: boolean;
  /** the previous attempt's transcript path (read-only reference); "" = none */
  reference?: string;
  /** the dispatch's agent language ("" reads as the default) */
  language?: string;
  harness?: string;
  /** the fast-path reference wording (the tree is byte-identical to the previous attempt's death) */
  continueInPlace?: boolean;
  /** the step params whose value changed since the dispatch a resumed conversation continues (null = none) */
  paramsChanged?: ReadonlyMap<string, string> | null;
}

/** Part headings (the step header and the prohibited actions carry their own). */
export const dispatchHeading = '# This dispatch';
export const definitionHeading = '# Step definition';
export const continuationHeading = '# Continuing this step';
/** Go: skillHeading — part 5's heading. */
export const skillHeading = '# Skill';
/** Go: paramsChangedHeading. */
export const paramsChangedHeading = '## Step params changed';

/** Go: subagentsRulesVar — the shared fragment carrying the sub-agent rules ({{build_subagents}}). */
export const subagentsRulesVar = 'build_subagents';

/** Go: piNoSubagents — the fact a pi dispatch of a step with the sub-agent rules carries when it may not use one. */
export const piNoSubagents =
  'This dispatch runs on pi with the daemon-owned worker available, but pi_subagents is off: ' +
  'keep the current main-agent path, do the analysis and build every unit yourself, record each unit\'s ' +
  'implemented_by as main, and do not dispatch a sub-agent.';

/** The one instruction sentence per agent language part 1 carries. */
export const languageInstructionEN =
  'Language: English. Work in English throughout this step: your replies and narration, every question to the owner, ' +
  'the prose of the files you write, and your hand-off body under the English headings of the hand-off body template below.';
export const languageInstructionZhCN =
  'Language: Simplified Chinese (zh-CN). Work in Simplified Chinese (简体中文) throughout this step: your replies and narration, ' +
  'every question to the owner, the prose of the files you write, and your hand-off body under the Chinese headings of the hand-off body template below. ' +
  'Code, commands, identifiers and commit messages follow the project\'s conventions.';

/** Go: toolNameCorrection — the tool-name correction rule the short EWR reminder carries (polyforge#82). */
export const toolNameCorrection =
  'This environment runs no MCP server: no `mcp__…`-shaped tool name exists. ' +
  'The tools available to you are exactly the built-ins your harness opened this conversation with — ' +
  'on a pi dispatch `bash`, `read`, `edit`, `write` (plus `subagent`, when the daemon-owned ' +
  'worker extension is installed); on a claude dispatch `Bash`, `Read`, `Edit`, `Write`, `Glob`, ' +
  '`Grep`, `TodoWrite`, `Agent`. A `Tool … not found` reply means you wrote a wrong name: retry with ' +
  'the exact name from that list and keep working until `pf step handoff`. It is not an ' +
  'environment fault.';

/** Go: stepHeaderFiles — part 3 of every prompt: the shared step header and the hand-off body template. */
export const stepHeaderFiles: readonly string[] = ['step-header', 'handoff'];

/** Go: renderedDefinitionsDir — the capsule's rendered-definition directory (workflows/_rendered). */
export const renderedDefinitionsDir = '_rendered';

/** Go: materializeMarkerRel — the runtime's per-claim materialization marker. */
export const materializeMarkerRel = 'sync/materialized.json';

/** Go: assembleStepPrompt — the six fixed parts in order, or a resume's short forms. */
export function assembleStepPrompt(p: PromptParts): string {
  void p;
  throw new Error('unimplemented: assembleStepPrompt');
}

/** Go: dispatchPart — part 1. */
export function dispatchPart(p: PromptParts): string {
  void p;
  throw new Error('unimplemented: dispatchPart');
}

/** Go: continuationPart — part 6 ("" for a first dispatch). */
export function continuationPart(p: PromptParts): string {
  void p;
  throw new Error('unimplemented: continuationPart');
}

/** Go: paramsChangedSection — each changed param with its new value, sorted by name ("" when none). */
export function paramsChangedSection(changed: ReadonlyMap<string, string> | null | undefined): string {
  void changed;
  throw new Error('unimplemented: paramsChangedSection');
}

/**
 * Go: changedParams — the params of cur whose value differs from prev's (a name prev lacks counts), at cur's
 * values; null when none. prev is a journal line's params (a JSON object) or a map.
 */
export function changedParams(
  prev: ReadonlyMap<string, string> | Readonly<Record<string, string>> | null | undefined,
  cur: ReadonlyMap<string, string> | null | undefined,
): Map<string, string> | null {
  void prev, cur;
  throw new Error('unimplemented: changedParams');
}

/** Go: ewrResumeReminder — the whole first message of a same-session resume after an ended-without-hand-off turn. */
export function ewrResumeReminder(p: PromptParts): string {
  void p;
  throw new Error('unimplemented: ewrResumeReminder');
}

/** Go: renderSkill — part 5, the `# Skill` section ("" when the step declares none or its body is blank). */
export function renderSkill(sk: workflow.Skill | null | undefined): string {
  void sk;
  throw new Error('unimplemented: renderSkill');
}

/** Go: piCapabilityFact — a resume's restatement of the capability the runtime verified. */
export function piCapabilityFact(capability: Capability): string {
  void capability;
  throw new Error('unimplemented: piCapabilityFact');
}

/** Go: subagentsFact — the sub-agent fact of one dispatch from the verified capability ("" when it may use one). */
export function subagentsFact(capability: Capability): string {
  void capability;
  throw new Error('unimplemented: subagentsFact');
}

/** Go: languageInstruction — part 1's sentence for a dispatch language. */
export function languageInstruction(lang: string): string {
  void lang;
  throw new Error('unimplemented: languageInstruction');
}

/** Go: dispatchLanguage — a recorded or live language normalized: anything outside the vocabulary is the default. */
export function dispatchLanguage(v: string | undefined): string {
  void v;
  throw new Error('unimplemented: dispatchLanguage');
}

// ---------------------------------------------------------------------------
// Capsule reads.

/**
 * Go: stepHeader — part 3: the lane snapshot's _shared/step-header.md followed by its _shared/handoff.md, each
 * trimmed, blank-line joined. A missing or unreadable file rejects ("the step header _shared/<name>.md: …").
 */
export async function stepHeader(bundleDir: string): Promise<string> {
  void bundleDir;
  throw new Error('unimplemented: stepHeader');
}

/**
 * Go: readStepDefinition — the step's definition body through the one definition read (the lane's steps/<id>.md,
 * else _shared/steps/<id>.md, rendered with vars and params). Rejects naming the expected paths when it is absent,
 * or when it is defective or empty.
 */
export async function readStepDefinition(
  bundleDir: string,
  stepID: string,
  vars: ReadonlyMap<string, workflow.GoStr> | null | undefined,
  params: ReadonlyMap<string, string> | null | undefined,
): Promise<string> {
  void bundleDir, stepID, vars, params;
  throw new Error('unimplemented: readStepDefinition');
}

/** Go: stepUsesSubagentsRules — the step's definition includes {{build_subagents}}. */
export async function stepUsesSubagentsRules(bundleDir: string, stepID: string): Promise<boolean> {
  void bundleDir, stepID;
  throw new Error('unimplemented: stepUsesSubagentsRules');
}

/**
 * Go: capsuleReclaimed — the capsule was (re-)materialized after the recorded failure attempt (its claim marker's
 * completed_at is later). A missing or unparsable marker or stamp answers true; an empty recordedAt false.
 */
export async function capsuleReclaimed(capsuleRoot: string, recordedAt: string): Promise<boolean> {
  void capsuleRoot, recordedAt;
  throw new Error('unimplemented: capsuleReclaimed');
}

/** Go: usableTranscript — path names a non-empty regular file. */
export async function usableTranscript(path: string): Promise<boolean> {
  void path;
  throw new Error('unimplemented: usableTranscript');
}

/** Go: tailLine — a stderr tail reduced to its last three non-empty lines, " | "-joined, at most its last 500 bytes. */
export function tailLine(tail: string): string {
  void tail;
  throw new Error('unimplemented: tailLine');
}

/**
 * Go: spawnToken — the public display token of one derivation and the capsule transcript's name: the session
 * handle, "#<n-1>"-suffixed from the second derivation on ("spawn-<n>" without a handle). Never a dispatch secret.
 */
export function spawnToken(handle: string, n: number): string {
  void handle, n;
  throw new Error('unimplemented: spawnToken');
}
