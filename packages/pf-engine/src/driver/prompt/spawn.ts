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

import { constants as fsc } from 'node:fs';
import { mkdir, open, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type * as capsule from '../../../../execution/src/capsule/index.ts';
import type * as workflow from '@polyforge/pf-core/workflow';
import { writeAsync, WrappedError, errorText } from '@polyforge/kernel';
import {
  DirArtifacts,
  DirDownloads,
  DirRuntimeState,
  DirSession,
  DirWorkflows,
  MaxBlobBytes,
  OversizeManifest,
  SpawnJournalEntry,
  SpawnJournalFile,
  readSpawnJournal,
} from '../../../../execution/src/capsule/index.ts';
import * as gostd from '@polyforge/pf-core/gostd';
import { decode, go, marshal, type GoType } from '../../../../contract/index.ts';
import * as harness from '../../../../session/src/harness/index.ts';
import {
  SharedDir,
  readDefinition,
  readSkill,
  renderDefinition,
  sharedFragment,
  stepDefinitionPath,
} from '@polyforge/pf-core/workflow';
import { newClaude, newPi } from '../../../../session/src/parse/index.ts';
import type { driver } from '../../seams/index.ts';
import { copyReadonly } from '../../../../session/src/sessionjsonl/index.ts';
import type { Delivery } from '../../../../session/src/index.ts';
import { EnvParamPrefix, piSubagents, type Capability, type ExitReporter, type Handle, type Message, type Messenger, type Params, type Spawner } from '../../../../session/src/spawn/index.ts';
import { DefaultLanguage, LangZhCN, isLanguage, labelsOf } from '../../stepcall/index.ts';
import type { Translator } from '../../../../session/src/index.ts';
import { GranularityToken, TransientSwitchStreak, type Link, type Tracker } from '../../../../session/src/supervise/index.ts';
import { loadWorkflow, treeHashSeams, type Workflow } from '../state/index.ts';
import { accessFact, accessRestatement, sameAccessRecord, stepAccessRecord } from './access.ts';
import { ledgerHandoff, renderStepOrderLines } from './handoff.ts';
import { newDeliveryWatch, renderOwnerMessages, type DeliveryWatch, type RelayRun } from './relay.ts';
import { newPiSubagentRecorder } from './subagentrec.ts';
import { ExitedError, type FinalLookRun } from './supervision.ts';

/** An Error whose message is prefix + err's (Go's fmt.Errorf("…%w", err)), err as its cause. */
function wrap(prefix: string, err: unknown): Error {
  return new WrappedError(prefix, err);
}

/** A Go string's text: a byte string decoded (invalid UTF-8 as U+FFFD), a string as is. */
function goText(s: workflow.GoStr | Uint8Array): string {
  return typeof s === 'string' ? s : new TextDecoder().decode(s);
}

/** Writes one line to the station's stderr (Go: fmt.Fprintf(os.Stderr, …)). */
function stderr(line: string): void {
  process.stderr.write(line + '\n');
}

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
  async spawnStep(signal: AbortSignal, sp: driver.StepSpawn): Promise<AdapterStepRun> {
    const wi = this.wi;
    const stepID = sp.stepID ?? '';
    const spec = this.workflow.step(stepID);
    if (spec === null) throw new Error(`driver: step ${gostd.goQuote(stepID)} is not in the workflow bundle`);
    // the definition at this dispatch's final param values (polyforge#78): the prompt carries it, and the rendered
    // copy a sub-agent is pointed at is rewritten to match
    const def = await readStepDefinition(this.bundleDir, stepID, spec.vars, sp.params);
    try {
      await this.writeRenderedDefinition(stepID, spec.vars, sp.params);
    } catch (e) {
      throw wrap(`driver: ${wi.id}/${stepID}: `, e);
    }
    let header: string;
    try {
      header = await stepHeader(this.bundleDir);
    } catch (e) {
      throw wrap(`driver: ${wi.id}/${stepID}: `, e);
    }
    const parts: PromptParts = {
      wiID: wi.id,
      stepID,
      spawnN: sp.spawnN ?? 0,
      round: sp.round ?? 0,
      capsuleRoot: wi.capsuleDir,
      stepOrder: sp.stepOrder ?? null,
      stepHeader: header,
      definition: def,
      priorEndedWithoutResult: sp.priorEndedWithoutResult ?? false,
      language: this.liveLanguage(),
      harness: sp.harness ?? '',
    };
    // the step's access in effect on this harness (polyforge#286 dev.31): part 1 states it, the journal line records it
    try {
      parts.access = stepAccessRecord(spec.access, harness.of(sp.harness), wi.capsuleDir);
    } catch (e) {
      throw wrap(`driver: ${wi.id}/${stepID}: access: `, e);
    }
    // the step's skill (the lane snapshot's markdown, the loader judged it)
    if (spec.skill) {
      let sk: workflow.Skill;
      try {
        sk = readSkill(this.bundleDir, spec.skill);
      } catch (e) {
        throw wrap(`driver: ${wi.id}/${stepID}: skill ${spec.skill}: `, e);
      }
      parts.skill = renderSkill(sk);
    }
    const h = harness.of(sp.harness);
    try {
      piSubagents(sp.params ?? null);
    } catch (e) {
      throw wrap('driver: ', e);
    }
    let transcript = '';
    let hsession = '';
    let resume = sp.resume ?? false;
    // why a resume the driver ordered became a new conversation ("" = it resumed, or none was ordered)
    let degraded = '';
    if (resume) {
      // Same-step continuation resumes the previous dispatch's conversation only when it can; otherwise a new
      // conversation with the previous transcript as read-only reference: 1. another harness; 2. the session is
      // gone (no journal line, a claude native session not on disk, an unreadable pi transcript); 3. (rewind
      // re-entry only) the previous dispatch never handed off.
      const prev = await this.latestJournalEntry(stepID);
      if (harness.of(prev.harness) !== h) {
        resume = false;
        degraded = 'the candidate in effect runs on another harness than the previous dispatch';
      } else if (h === harness.Claude) {
        // claude resumes its NATIVE session by the uuid the station minted, looked up under the steps' claude
        // config dir only (polyforge#171/#292)
        if ((await harness.locateClaudeSession(prev.harness_session ?? '', this.claudeConfigDir, wi.capsuleDir)) !== '') {
          hsession = prev.harness_session ?? '';
        } else {
          resume = false;
          degraded = "the previous dispatch's session is gone";
        }
      } else if (!(await usableTranscript(prev.transcript ?? ''))) {
        resume = false;
        degraded = "the previous dispatch's session is gone";
      } else {
        transcript = prev.transcript ?? '';
      }
      if (resume && sp.rewindResume && !(await this.deliveredResult(stepID, Number(prev.spawn_n ?? 0)))) {
        resume = false;
        degraded = 'the previous dispatch delivered no result';
        transcript = '';
        hsession = '';
      }
      if (resume) {
        // the resumed conversation already holds its prompt: it keeps the language and the param values it was
        // told — a value changed since is stated in its first message
        parts.language = dispatchLanguage(prev.language);
        parts.paramsChanged = changedParams(prev.params, sp.params);
        // an access changed since is restated, as the pi capability is
        parts.accessChanged = !sameAccessRecord(prev.access, parts.access);
      } else {
        parts.reference = await this.referenceTranscript(prev);
      }
    }
    // the first ended_without_result retry that really resumes the same session sends only the short reminder
    parts.shortEwrResume = resume && (sp.priorEndedWithoutResult ?? false) && (sp.retryTriggered ?? false);
    // the owner messages this dispatch carries: alone on a resume of the conversation that ended handed off
    // blocked, as a section of the full prompt otherwise
    parts.ownerMessages = sp.ownerMessages ?? null;
    if ((sp.transientSwitchFrom ?? '') !== '') parts.transientSwitch = { from: sp.transientSwitchFrom!, to: sp.candidate ?? '' };
    parts.shortMessageResume = resume && (sp.messageResume ?? false) && (sp.ownerMessages?.length ?? 0) > 0;
    if (sp.fresh && !parts.reference) {
      // a retry starts a NEW conversation; the previous transcript, when readable, rides as read-only reference
      let prev: capsule.SpawnJournalEntry | null = null;
      try {
        prev = await this.latestJournalEntry(stepID);
      } catch {
        // unreadable journal: no reference
      }
      if (prev !== null) parts.reference = await this.referenceTranscript(prev);
    }
    if (sp.rewindResume && !resume) {
      stderr(`driver: ${wi.id}/${stepID}: the rewind re-entry starts a new conversation: ${degraded}`);
    }
    // the fast path: a new-conversation re-dispatch after a death whose tree hash equals the hash the latest failed
    // attempt archived continues in place (never across a re-claim, never on a hash error)
    if (
      (sp.fresh || (sp.resume && !resume)) &&
      sp.retryTriggered &&
      parts.reference &&
      sp.recordedTreeHash &&
      !(await capsuleReclaimed(wi.capsuleDir, sp.recordedAttemptAt ?? ''))
    ) {
      try {
        if ((await treeHashSeams.fn(wi.capsuleDir)) === sp.recordedTreeHash) parts.continueInPlace = true;
      } catch {
        // a hash error keeps today's wording
      }
    }
    return this.launch(signal, sp, parts, h, transcript, hsession, resume);
  }

  /**
   * Go: launch — derives the step process for an assembled prompt: the dispatch's transcript and native session,
   * the harness translator, the record taps, the spawn journal line, the process and the run.
   */
  async launch(
    signal: AbortSignal,
    sp: driver.StepSpawn,
    parts: PromptParts,
    h: string,
    transcript: string,
    hsession: string,
    resume: boolean,
  ): Promise<AdapterStepRun> {
    const wi = this.wi;
    const stepID = sp.stepID ?? '';
    const spawnN = sp.spawnN ?? 0;
    const handle = wi.sessionHandle;
    if (transcript === '') {
      // every claude dispatch copies its native session onto its OWN capsule file; pi writes a fresh dispatch's here
      transcript = join(wi.capsuleDir, DirSession, 'session-' + spawnToken(handle, spawnN) + '.jsonl');
    }
    if (h === harness.Claude && hsession === '') hsession = harness.newSessionID();
    const [translator, sink] = this.newTranslator(h, spawnN);
    let initialPrompt = assembleStepPrompt(parts);
    let finalPrompt: ((c: Capability) => Promise<string>) | null = null;
    if (h === harness.Pi && (await stepUsesSubagentsRules(this.bundleDir, stepID))) {
      // the fact is part of the prompt only after the runtime's gate: the callback receives the verified capability
      initialPrompt = '';
      finalPrompt = async (capability) =>
        assembleStepPrompt({
          ...parts,
          noSubagents: subagentsFact(capability),
          // every resume shape restates the CURRENT verified capability and revokes the old fact (owner ruling Q3)
          piCapability: resume ? piCapabilityFact(capability) : parts.piCapability,
        });
    }
    const p: Params = {
      workItemID: wi.id,
      capsuleDir: wi.capsuleDir,
      laneDir: this.bundleDir,
      sessionHandle: handle,
      spawnN,
      transcriptPath: transcript,
      resume,
      harness: h,
      harnessSession: hsession,
      initialPrompt,
      finalPrompt,
      model: sp.model ?? '',
      effort: sp.effort ?? '',
      round: sp.round ?? 0,
      stepID,
      toolWindowMs: sp.toolWindowMs ?? 0,
      params: sp.params ?? null,
    };
    const access = this.workflow.step(stepID)?.access;
    if (access !== undefined) p.access = access;
    const taps: ((line: string) => void)[] = [];
    if (translator !== null) taps.push((line) => translator.feed(line));
    // the owner-message relay's delivery proof rides the same stream
    const watch = newDeliveryWatch(h);
    taps.push((line) => watch.feed(line));
    if (h === harness.Pi) {
      // the subagent conversations ride the same stdout into the capsule, beside the conversation's transcript
      const rec = newPiSubagentRecorder(wi.capsuleDir, transcript);
      taps.push((line) => rec.feed(line));
    }
    p.onRecord = (line) => {
      for (const tap of taps) tap(line);
    };
    if (translator !== null) {
      p.onExit = (info) => translator.exit({ code: info.code, signal: info.signal, lastError: tailLine(info.stderrTail) });
    }
    const token = spawnToken(handle, spawnN);
    const language = parts.language ?? '';
    const accessRecord = parts.access ?? null;
    p.journal = (pid, startedAt) => this.appendSpawnJournal(p, stepID, token, language, pid, startedAt, accessRecord);
    let proc: Handle;
    try {
      proc = await this.spawner.spawn(signal, p);
    } catch (e) {
      throw wrap(`driver: step ${stepID} spawn ${spawnN} derivation failed: `, e);
    }
    const meta: driver.RunMeta = {
      pid: proc.pid(),
      startedAt: new Date(),
      transcriptPath: transcript,
      harness: h,
      harnessSession: hsession,
      granularity: translator !== null ? translator.granularity() : GranularityToken,
      resumed: resume,
    };
    return new AdapterStepRun({
      capsuleRoot: wi.capsuleDir,
      wiID: wi.id,
      sp,
      handle: proc,
      pollMs: this.pollIntervalMs,
      meta,
      sink,
      watch,
    });
  }

  /** Go: liveLanguage — the live agent language a new conversation takes. */
  liveLanguage(): string {
    return this.language === null ? DefaultLanguage : dispatchLanguage(this.language());
  }

  /** Go: newTranslator — the dispatch's harness translator over its Tracker ([null, null] without a link). */
  newTranslator(h: string, spawnN: number): [translator: Translator | null, tracker: Tracker | null] {
    if (this.link === null) return [null, null];
    const tr = this.link.tracker(spawnN);
    switch (h) {
      case harness.Pi:
        return [newPi(tr), tr];
      case harness.Claude:
        return [newClaude(tr), tr];
    }
    return [null, null];
  }

  /** Go: referenceTranscript — a previous dispatch's capsule transcript as read-only reference ("" when unreadable). */
  async referenceTranscript(prev: capsule.SpawnJournalEntry): Promise<string> {
    const t = prev.transcript ?? '';
    if (t === '') return '';
    if (harness.of(prev.harness) === harness.Claude) {
      // a claude dispatch's capsule file is an asynchronous copy of its native session: copy it here first, so the
      // reference never depends on whether the commit-boundary sync has run
      const src = await harness.locateClaudeSession(prev.harness_session ?? '', this.claudeConfigDir, this.wi.capsuleDir);
      if (src !== '') {
        try {
          await copyReadonly(src, t);
        } catch (e) {
          stderr(`driver: ${this.wi.id}: copy the previous claude session for reference: ${errorText(e)}`);
        }
      }
    }
    if (!(await usableTranscript(t))) return '';
    return t;
  }

  /** Go: writeRenderedDefinition — workflows/_rendered/<step>.md at this dispatch's param values (0444, atomic). */
  async writeRenderedDefinition(
    stepID: string,
    vars: ReadonlyMap<string, workflow.GoStr> | null | undefined,
    params: ReadonlyMap<string, string> | null | undefined,
  ): Promise<void> {
    let raw: Uint8Array;
    try {
      raw = renderDefinition(this.bundleDir, stepID, vars ?? null, params ?? null);
    } catch (e) {
      throw wrap(`rendering step ${stepID}: `, e);
    }
    const path = join(this.wi.capsuleDir, DirWorkflows, renderedDefinitionsDir, stepID + '.md');
    try {
      if (Buffer.from(raw).equals(await readFile(path))) return;
    } catch {
      // absent or unreadable: rewrite
    }
    await mkdir(dirname(path), { recursive: true, mode: 0o755 });
    await writeAsync(path, raw, 0o444);
  }

  /** Go: deliveredResult — the step's dispatch n handed off (the call ledger records its accepted hand-off). */
  async deliveredResult(stepID: string, n: number): Promise<boolean> {
    return (await ledgerHandoff(this.wi.capsuleDir, this.wi.id, stepID, n)) !== null;
  }

  /**
   * Go: latestJournalEntry — the step's highest-ordinal spawn-journal line declaring a transcript (the zero entry
   * {} when none). Rejects when the journal is unreadable.
   */
  async latestJournalEntry(stepID: string): Promise<capsule.SpawnJournalEntry> {
    let entries: capsule.SpawnJournalEntry[];
    try {
      entries = await readSpawnJournal(this.wi.capsuleDir);
    } catch (e) {
      throw wrap('driver: resume ordered but the capsule spawn journal is unreadable: ', e);
    }
    let best: capsule.SpawnJournalEntry | null = null;
    let bestN = -1n;
    for (const e of entries) {
      const n = BigInt(e.spawn_n ?? 0);
      if ((e.step_id ?? '') === stepID && (e.transcript ?? '') !== '' && n > bestN) {
        best = e;
        bestN = n;
      }
    }
    return best ?? {};
  }

  /**
   * Go: appendSpawnJournal — appends one spawn identity line (runtime-state/spawn-journal.jsonl, B3's
   * capsule.SpawnJournalEntry bytes), repairing a torn tail first, then fsyncs. access: the dispatch's access in
   * effect (stepAccessRecord; null — an undeclared step — writes no `access` key).
   */
  async appendSpawnJournal(
    p: Params, stepID: string, token: string, language: string, pid: number, startedAt: string,
    access: capsule.SpawnAccess | null = null,
  ): Promise<void> {
    const now = this.now !== null ? this.now() : new Date();
    const entry: capsule.SpawnJournalEntry = {
      at: gostd.formatRFC3339NanoUTC(BigInt(now.getTime()) * 1_000_000n),
      work_item: p.workItemID ?? '',
      step_id: stepID,
      spawn_token: token,
      pid,
      started_at: startedAt,
      session_handle: p.sessionHandle ?? '',
      spawn_n: p.spawnN ?? 0,
      resume: p.resume ?? false,
      transcript: p.transcriptPath ?? '',
      harness: harness.of(p.harness),
      harness_session: p.harnessSession ?? '',
      language,
      params: p.params ? Object.fromEntries(p.params) : null,
      round: p.round ?? 0,
      access,
    };
    const blob = Buffer.from(marshal(SpawnJournalEntry, entry) + '\n', 'utf8');
    const path = join(this.wi.capsuleDir, DirRuntimeState, SpawnJournalFile);
    await mkdir(dirname(path), { recursive: true, mode: 0o755 });
    // Torn-tail repair (astra r2 #2): a crash mid-append can leave the journal without its trailing newline;
    // appending then would GLUE the next record onto the half-written line. A missing trailing newline isolates the
    // torn tail as its own (skipped) line, written AT THE END (a positional write, never at offset 0).
    try {
      const f = await open(path, fsc.O_RDWR | fsc.O_CREAT, 0o644);
      try {
        const st = await f.stat();
        if (st.size > 0) {
          const buf = Buffer.alloc(1);
          const { bytesRead } = await f.read(buf, 0, 1, st.size - 1);
          if (bytesRead === 1 && buf[0] !== 0x0a) await f.write(Buffer.from('\n'), 0, 1, st.size);
        }
      } finally {
        await f.close();
      }
    } catch {
      // the append below reports a journal it cannot open
    }
    const f = await open(path, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_APPEND, 0o644);
    try {
      await f.write(blob);
      await f.sync();
    } finally {
      await f.close().catch(() => {});
    }
  }
}

/**
 * Go: NewStepSpawnAdapter — validates the configuration (a work item id, a capsule dir, a spawner, a bundle name or
 * dir), resolves the bundle directory and loads the workflow when none is given: fail fast at station assembly.
 */
export async function newStepSpawnAdapter(a: StepSpawnAdapterConfig): Promise<StepSpawnAdapter> {
  const wi: Required<driver.WIInfo> = {
    id: a.wi?.id ?? '',
    capsuleDir: a.wi?.capsuleDir ?? '',
    bundleName: a.wi?.bundleName ?? '',
    sessionHandle: a.wi?.sessionHandle ?? '',
  };
  if (wi.id === '') throw new Error('driver: spawn adapter without a work item id');
  if (wi.capsuleDir === '') throw new Error('driver: spawn adapter without a capsule dir');
  if (!a.spawner) throw new Error('driver: spawn adapter without a runtime spawner');
  let bundleDir = a.bundleDir ?? '';
  if (bundleDir === '') {
    if (wi.bundleName === '') throw new Error('driver: spawn adapter without a bundle name or dir');
    bundleDir = join(wi.capsuleDir, DirWorkflows, wi.bundleName);
  }
  const wf = a.workflow ?? (await loadWorkflow(bundleDir));
  return new StepSpawnAdapter({
    wi,
    bundleDir,
    workflow: wf,
    spawner: a.spawner,
    link: a.link ?? null,
    claudeConfigDir: a.claudeConfigDir ?? '',
    pollIntervalMs: a.pollIntervalMs !== undefined && a.pollIntervalMs > 0 ? a.pollIntervalMs : defaultEnvelopePollMs,
    now: a.now ?? null,
    language: a.language ?? null,
  });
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
    return this.runMeta;
  }

  /** Go: SendMessage (relayRun) — rejects when the harness process takes no later message (no spawn.Messenger). */
  async sendMessage(signal: AbortSignal, m: Message): Promise<Delivery> {
    const ms = this.handle as Partial<Messenger>;
    if (typeof ms.sendMessage !== 'function') {
      throw new Error(`driver: step ${this.sp.stepID ?? ''} spawn ${this.sp.spawnN ?? 0}: the harness process takes no later message`);
    }
    return ms.sendMessage.call(this.handle, signal, m);
  }

  /** Go: deliveryWatch (relayRun). */
  deliveryWatch(): DeliveryWatch | null {
    return this.watch;
  }

  /** Go: carriedMessages (relayRun) — the owner messages the dispatch's first message carried. */
  carriedMessages(): capsule.AskLine[] | null {
    return this.sp.ownerMessages ?? null;
  }

  /**
   * Go: exited — the ExitedError of a process gone without a hand-off: exit status, stderr tail and the harness's
   * last signal (whether it ended on an error turn).
   */
  exited(): ExitedError {
    let exitCode = -1;
    let signal = '';
    let stderrIncomplete = false;
    let stdoutIncomplete = false;
    let turnError = false;
    let turnOK = false;
    const parts: string[] = [];
    const add = (t: string | undefined): void => {
      const s = gostd.trimSpace(t ?? '');
      if (s !== '' && !parts.includes(s)) parts.push(s);
    };
    const er = this.handle as Partial<ExitReporter>;
    if (typeof er.exitInfo === 'function') {
      const info = er.exitInfo.call(this.handle);
      exitCode = info.code;
      signal = info.signal;
      stderrIncomplete = info.stderrIncomplete;
      stdoutIncomplete = info.stdoutIncomplete;
      add(tailLine(info.stderrTail));
    }
    if (this.sink !== null) {
      const snap = this.sink.snapshot(new Date());
      turnError = snap.turnError;
      turnOK = snap.turnEnded && !snap.turnError;
      if (snap.exit !== null) {
        if (exitCode < 0) {
          exitCode = snap.exit.code;
          signal = snap.exit.signal ?? '';
        }
        add(snap.exit.lastError);
      }
      add(snap.lastError);
    }
    return new ExitedError({
      step: this.sp.stepID ?? '',
      spawnN: this.sp.spawnN ?? 0,
      exitCode,
      signal,
      lastError: parts.join(' | '),
      turnError,
      turnOK,
      stderrIncomplete,
      stdoutIncomplete,
    });
  }

  /** Go: Wait. */
  async wait(signal: AbortSignal): Promise<driver.StepResult> {
    for (;;) {
      const res = await this.collect();
      if (res !== null) return this.deliver(res);
      if (this.handle.done()) {
        // one last look: the hand-off may have landed between the collect above and the exit
        const last = await this.collect();
        if (last !== null) return this.deliver(last);
        throw this.exited();
      }
      await pollSleep(this.pollMs, signal);
    }
  }

  /** Go: Terminate. */
  terminate(boundMs: number): Promise<void> {
    return this.handle.terminate(boundMs);
  }

  /** Go: finalLook (supervision.go's finalLook face): a recorded hand-off is delivered (teardown included). */
  async finalLook(): Promise<driver.StepResult | null> {
    const res = await this.collect();
    if (res === null) return null;
    return this.deliver(res);
  }

  /** Go: deliver — the one delivery path of a collected hand-off: tear the process down (bounded), then answer it. */
  async deliver(res: driver.StepResult): Promise<driver.StepResult> {
    try {
      await this.handle.terminate(teardownBoundMs);
    } catch (e) {
      stderr(
        `driver: step ${this.sp.stepID ?? ''} spawn ${this.sp.spawnN ?? 0} teardown after its hand-off failed (the hand-off is recorded): ${errorText(e)}`,
      );
    }
    return res;
  }

  /** Go: collect — one ledger read for the dispatch's accepted hand-off (null when there is none yet). */
  collect(): Promise<driver.StepResult | null> {
    return ledgerHandoff(this.capsuleRoot, this.wiID, this.sp.stepID ?? '', this.sp.spawnN ?? 0);
  }
}

/** Go: Wait's `select { case <-ctx.Done(): …; case <-time.After(poll): }` — rejects with the signal's reason. */
function pollSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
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
  /** send the owner messages alone (a resume of the conversation that ended handed off blocked) */
  shortMessageResume?: boolean;
  /** the previous attempt's transcript path (read-only reference); "" = none */
  reference?: string;
  /** the dispatch's agent language ("" reads as the default) */
  language?: string;
  harness?: string;
  /** the fast-path reference wording (the tree is byte-identical to the previous attempt's death) */
  continueInPlace?: boolean;
  /** the transient switch this dispatch follows (G9FIX): the model left and the one this dispatch runs; null = none */
  transientSwitch?: { from: string; to: string } | null;
  /** the step params whose value changed since the dispatch a resumed conversation continues (null = none) */
  paramsChanged?: ReadonlyMap<string, string> | null;
  /** the step's access in effect (stepAccessRecord; null = the step declares none: no access fact) */
  access?: capsule.SpawnAccess | null;
  /** a resume whose access differs from the one its conversation was told: restate it (accessRestatement) */
  accessChanged?: boolean;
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
  // a resume restates its verified pi capability and, when it changed, its access
  const restated = (p.piCapability ?? '') + (p.accessChanged ? accessRestatement(p.access) : '');
  if (p.shortMessageResume) {
    // the owner's words continue the conversation they were written to: exactly what a live delivery sends — and
    // the params that changed since, when any did
    const parts: string[] = [];
    const s = paramsChangedSection(p.paramsChanged);
    if (s !== '') parts.push(s);
    if (restated !== '') parts.push(restated);
    if (parts.length === 0) return renderOwnerMessages(p.ownerMessages);
    return renderOwnerMessages(p.ownerMessages) + '\n' + parts.join('\n');
  }
  if (p.shortEwrResume) {
    return ewrResumeReminder(p) + continuationPart({ ownerMessages: p.ownerMessages ?? null, paramsChanged: p.paramsChanged ?? null }) + restated;
  }
  let b = '';
  // 1. the dispatch
  b += dispatchPart(p);
  // 2. the prohibited actions, with the concise output-discipline rule (polyforge#101) as their closing `## `
  // subsection (a `## ` heading keeps the prompt's six level-1 parts six)
  b += '\n';
  b += harness.stepProhibitedActions(p.capsuleRoot ?? '');
  b += '\n';
  b += harness.conciseRule();
  // 3. how a step runs, and the hand-off body
  b += '\n';
  b += gostd.trimSpace(p.stepHeader ?? '');
  b += '\n';
  // 4. the step definition
  b += '\n' + definitionHeading + '\n\n';
  b += gostd.trimSpace(p.definition ?? '');
  b += '\n';
  // 5. the skill
  b += p.skill ?? '';
  // 6. the continuation
  b += continuationPart(p);
  // a resume of a pi dispatch that carries the sub-agent rules also restates its verified capability (and a changed
  // access)
  b += restated;
  return b;
}

/** Go: dispatchPart — part 1. */
export function dispatchPart(p: PromptParts): string {
  const root = p.capsuleRoot ?? '';
  let b = dispatchHeading + '\n\n';
  b += `You are step \`${p.stepID ?? ''}\` of polyforge work item \`${p.wiID ?? ''}\`: round ${p.round ?? 0}, dispatch ${p.spawnN ?? 0} (\`PF_STEP\`, \`PF_ROUND\`, \`PF_SPAWN\` in your environment).\n\n`;
  b += languageInstruction(p.language ?? '') + '\n\n';
  // the capsule-root anchor (polyforge#244): a `cd repos/<name>` can persist across the step's shell calls
  b +=
    `Capsule root: \`${root}\`. Every capsule-relative path (\`artifacts/…\`, \`runtime-state/…\`, \`workflows/…\`, \`repos/…\`) ` +
    'resolves against this root, NEVER against your current working directory — a `cd` can persist across your shell calls. ' +
    `Read and write them by absolute path: \`artifacts/<name>\` means \`${root}/artifacts/<name>\`.\n\n`;
  // where raw downloads go: the capsule IS the chain, and the hub refuses a blob over MaxBlobBytes
  b +=
    `Raw downloads (CI artifacts, traces, screenshots and video bundles) go under \`${DirDownloads}/\`, which the capsule chain never commits; ` +
    `\`${DirArtifacts}/\` keeps conclusions and small excerpts. A file over ${MaxBlobBytes >> 20} MiB elsewhere is left out of the chain too and listed in \`${OversizeManifest}\`.\n`;
  // the lane's step order as it stands for this dispatch (polyforge#47 AC1)
  if ((p.stepOrder?.length ?? 0) > 0) {
    b +=
      "\nThe lane's step order as it stands for this dispatch — a step marked skipped never dispatches, and the last-step note marks the step that owes the published delivery (and the work item's wrap summary, in a lane without a wrap step; a lane's wrap step comes after it). The opening of `artifacts/handoff.md` carries the claim-time copy; this one is current:\n\n";
    b += renderStepOrderLines(p.stepOrder, labelsOf(dispatchLanguage(p.language)));
  }
  // the step's access (polyforge#286 dev.31), so a refused call is not retried
  if (p.access) {
    b += '\n' + accessFact(p.access) + '\n';
  }
  if (p.noSubagents) {
    b += '\n' + p.noSubagents + '\n';
  }
  return b;
}

/** Go: continuationPart — part 6 ("" for a first dispatch). */
export function continuationPart(p: PromptParts): string {
  let b = paramsChangedSection(p.paramsChanged);
  if ((p.ownerMessages?.length ?? 0) > 0) {
    if (b.length > 0) b += '\n';
    b += '## Owner messages\n\n';
    b += "The owner wrote these to this step while it ran, in order; a reply names the question it answers by that question's stamp. ";
    b += "Each is verbatim; the bracketed `[pf-msg:…]` line after a message is the daemon's delivery marker, not the owner's words. ";
    b += "Act on them; one that decides more than this step's own work is carried out by the matching hand-off status citing it (`--per-owner <at>`).\n\n";
    b += renderOwnerMessages(p.ownerMessages);
    b += '\n';
  }
  if (p.priorEndedWithoutResult) {
    if (b.length > 0) b += '\n';
    b += '## Your previous turn ended without `pf step handoff`\n\n';
    b +=
      'The previous turn on this step ended without handing off. Finishing your reply is not handing off: the step only completes with one `pf step handoff`. Do the remaining work, then hand off before you stop.\n';
  }
  if (p.transientSwitch) {
    if (b.length > 0) b += '\n';
    b += '## Model switched\n\n';
    b +=
      `This step switched from model \`${p.transientSwitch.from}\` to \`${p.transientSwitch.to}\` after \`${p.transientSwitch.from}\` failed with a temporary upstream error ${TransientSwitchStreak} times in a row (a rate limit or an unavailable upstream). ` +
      'This is a new conversation: the capsule, the work item and what earlier dispatches wrote are as they left them.\n';
  }
  if (p.reference) {
    if (b.length > 0) b += '\n';
    b += '## Previous attempt (read-only reference)\n\n';
    if (p.continueInPlace) {
      // the tree matched the failed attempt's hash: the environment is intact — continue instead of re-laying it
      b +=
        `A previous attempt of this step ended without handing off. Its conversation transcript is at \`${p.reference}\` (JSONL, capsule path). ` +
        'The capsule tree is byte-identical to the moment that attempt died, so its environment is intact (dependencies installed, half-run work preserved). ' +
        "Read the transcript (start from the transcript tail to verify the resume point: the last unfinished action), then continue the previous attempt's work from where it stopped instead of starting over. " +
        'Do not redo environment setup that is already completed (for example `npm ci`). Do not modify the transcript.\n';
    } else {
      b +=
        `A previous attempt of this step ended without handing off. Its conversation transcript is at \`${p.reference}\` (JSONL, capsule path). ` +
        "Read it ONLY for context about what was already tried; do not modify it, and start this attempt's work from scratch rather than replaying it.\n";
    }
  }
  if (b.length === 0) return '';
  return '\n' + continuationHeading + '\n\n' + b;
}

/** Go: paramsChangedSection — each changed param with its new value, sorted by name ("" when none). */
export function paramsChangedSection(changed: ReadonlyMap<string, string> | null | undefined): string {
  if (!changed || changed.size === 0) return '';
  let b = paramsChangedHeading + '\n\n';
  b +=
    'These step params changed since the dispatch this conversation continues. Their new values replace the ones your instructions were written with ' +
    '(they are also this dispatch\'s `' + EnvParamPrefix + '<NAME>` environment):\n\n';
  for (const name of gostd.sortedGo([...changed.keys()])) b += `- \`${name}\`: \`${changed.get(name)!}\`\n`;
  return b;
}

/**
 * Go: changedParams — the params of cur whose value differs from prev's (a name prev lacks counts), at cur's
 * values; null when none. prev is a journal line's params (a JSON object) or a map.
 */
export function changedParams(
  prev: ReadonlyMap<string, string> | Readonly<Record<string, string>> | null | undefined,
  cur: ReadonlyMap<string, string> | null | undefined,
): Map<string, string> | null {
  const old = (name: string): string | undefined => {
    if (!prev) return undefined;
    if (prev instanceof Map) return (prev as ReadonlyMap<string, string>).get(name);
    const rec = prev as Readonly<Record<string, string>>;
    return Object.hasOwn(rec, name) ? rec[name] : undefined;
  };
  let out: Map<string, string> | null = null;
  for (const [name, v] of cur ?? []) {
    const o = old(name);
    if (o !== undefined && o === v) continue;
    (out ??= new Map()).set(name, v);
  }
  return out;
}

/** Go: ewrResumeReminder — the whole first message of a same-session resume after an ended-without-hand-off turn. */
export function ewrResumeReminder(p: PromptParts): string {
  let b = `You are resuming step \`${p.stepID ?? ''}\` of polyforge work item \`${p.wiID ?? ''}\` (round ${p.round ?? 0}, dispatch ${p.spawnN ?? 0}).\n\n`;
  b += 'Your previous turn on this step ended without `pf step handoff`. Handing off is the only way the step completes:\n\n';
  b += '- If the work is already done, hand off now with `pf step handoff` and end your turn.\n';
  b += '- Otherwise finish only the remaining work, then hand off.\n';
  b += '- Do not start over and do not redo work you already completed.\n\n';
  b += toolNameCorrection + '\n\n';
  b += 'The instructions you already have still apply.\n';
  return b;
}

/** Go: renderSkill — part 5, the `# Skill` section ("" when the step declares none or its body is blank). */
export function renderSkill(sk: workflow.Skill | null | undefined): string {
  if (!sk) return '';
  const body = gostd.trimSpace(goText(sk.body));
  if (body === '') return '';
  let b = '\n' + skillHeading + '\n\n';
  b +=
    'Follow this skill as written: run each command line exactly as given (never rewrite or add arguments, never pass a Bash timeout), route on the exit codes it names, and do nothing it forbids.';
  if ((sk.commands?.length ?? 0) > 0) b += ' Its commands: `' + sk.commands!.join('`, `') + '`.';
  b += '\n\n';
  b += body;
  b += '\n';
  return b;
}

/** Go: piCapabilityFact — a resume's restatement of the capability the runtime verified. */
export function piCapabilityFact(capability: Capability): string {
  if (capability.piSubagents) {
    return '\nPi subagents are enabled for this dispatch (the capability the runtime verified): use the daemon `subagent` tool with `agent: "worker"`, one task at a time. This dispatch\'s capability replaces the one stated in any earlier dispatch.';
  }
  return "\nPi subagents are disabled for this dispatch (the capability the runtime verified): keep `implemented_by: main` and do not dispatch a worker. This dispatch's capability replaces the one stated in any earlier dispatch.";
}

/** Go: subagentsFact — the sub-agent fact of one dispatch from the verified capability ("" when it may use one). */
export function subagentsFact(capability: Capability): string {
  return capability.piSubagents ? '' : piNoSubagents;
}

/** Go: languageInstruction — part 1's sentence for a dispatch language. */
export function languageInstruction(lang: string): string {
  return dispatchLanguage(lang) === LangZhCN ? languageInstructionZhCN : languageInstructionEN;
}

/** Go: dispatchLanguage — a recorded or live language normalized: anything outside the vocabulary is the default. */
export function dispatchLanguage(v: string | undefined): string {
  return v !== undefined && isLanguage(v) ? v : DefaultLanguage;
}

// ---------------------------------------------------------------------------
// Capsule reads.

/**
 * Go: stepHeader — part 3: the lane snapshot's _shared/step-header.md followed by its _shared/handoff.md, each
 * trimmed, blank-line joined. A missing or unreadable file rejects ("the step header _shared/<name>.md: …").
 */
export async function stepHeader(bundleDir: string): Promise<string> {
  const parts: string[] = [];
  for (const name of stepHeaderFiles) {
    const path = sharedFragment(bundleDir, name);
    let raw: Buffer;
    try {
      raw = await readFile(path);
    } catch (e) {
      throw wrap(`the step header ${SharedDir}/${name}.md: `, gostd.fsError('open', path, e));
    }
    parts.push(gostd.trimSpace(goText(raw)));
  }
  return parts.join('\n\n');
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
  let def: workflow.Definition;
  try {
    def = readDefinition(bundleDir, stepID, vars ?? null, params ?? null);
  } catch (e) {
    if (gostd.isNotExist(e)) {
      throw wrap(
        `driver: step definition for ${gostd.goQuote(stepID)} unreadable (expected ${dirStepDefs + '/' + stepID + '.md'} under the bundle, or ${'../' + SharedDir + '/' + dirStepDefs + '/' + stepID + '.md'} beside it): `,
        e,
      );
    }
    throw wrap(`driver: step definition for ${gostd.goQuote(stepID)}: `, e);
  }
  const body = goText(def.body);
  if (body === '') throw new Error(`driver: step definition for ${gostd.goQuote(stepID)} is empty`);
  return body;
}

/** Go: stepUsesSubagentsRules — the step's definition includes {{build_subagents}}. */
export async function stepUsesSubagentsRules(bundleDir: string, stepID: string): Promise<boolean> {
  try {
    const raw = await readFile(stepDefinitionPath(bundleDir, stepID));
    return raw.includes('{{' + subagentsRulesVar + '}}');
  } catch {
    return false;
  }
}

/** The part of the claim marker capsuleReclaimed reads. */
interface MaterializeMarker {
  completed_at?: string;
}
const MaterializeMarker: GoType<MaterializeMarker> = go.struct('driver.materializeMarker', () => [go.field('completed_at', go.string)]);

/**
 * Go: capsuleReclaimed — the capsule was (re-)materialized after the recorded failure attempt (its claim marker's
 * completed_at is later). A missing or unparsable marker or stamp answers true; an empty recordedAt false.
 */
export async function capsuleReclaimed(capsuleRoot: string, recordedAt: string): Promise<boolean> {
  if (recordedAt === '') return false;
  let raw: Buffer;
  try {
    raw = await readFile(join(capsuleRoot, materializeMarkerRel));
  } catch {
    return true;
  }
  let m: MaterializeMarker | undefined;
  try {
    m = decode(MaterializeMarker, raw.toString('utf8'));
  } catch {
    return true;
  }
  if (!m?.completed_at) return true;
  const claim = gostd.parseRFC3339Nano(m.completed_at);
  const attempt = gostd.parseRFC3339Nano(recordedAt);
  if (claim === null || attempt === null) return true;
  return claim > attempt;
}

/** Go: usableTranscript — path names a non-empty regular file. */
export async function usableTranscript(path: string): Promise<boolean> {
  if (path === '') return false;
  try {
    const st = await stat(path);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

/** Go: tailLine — a stderr tail reduced to its last three non-empty lines, " | "-joined, at most its last 500 bytes. */
export function tailLine(tail: string): string {
  const lines = gostd.trimSpace(tail).split('\n');
  const keep: string[] = [];
  for (let i = lines.length - 1; i >= 0 && keep.length < 3; i--) {
    const l = gostd.trimSpace(lines[i]!);
    if (l !== '') keep.unshift(l);
  }
  const out = keep.join(' | ');
  const bytes = Buffer.from(out, 'utf8');
  // Go cuts the last 500 BYTES (a rune cut in two reads as U+FFFD per byte)
  if (bytes.length > 500) return new TextDecoder().decode(bytes.subarray(bytes.length - 500));
  return out;
}

/**
 * Go: spawnToken — the public display token of one derivation and the capsule transcript's name: the session
 * handle, "#<n-1>"-suffixed from the second derivation on ("spawn-<n>" without a handle). Never a dispatch secret.
 */
export function spawnToken(handle: string, n: number): string {
  if (handle === '') return 'spawn-' + n;
  if (n > 1) return `${handle}#${n - 1}`;
  return handle;
}
