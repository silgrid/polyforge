// Go: internal/polyforge/simulate/scenario.go — a lane's test scenario (polyforge#286 dev.29 D2e): the scenario file
// (tests/<name>.yaml) as `pf workflows simulate` runs it and `pf workflows check` judges it — Load, LoadDir and
// the static judgement against the lane (Validate). Moved here from the CLI's temporary port (C7
// verbs/workflows/scenario.ts), which conformance/tables/c7-scenario-vectors.json pins against the Go reader.
//
// Go decodes a scenario with yaml.v3 (KnownFields) into a struct whose `project` and each `script` outcome carry
// their own UnmarshalYAML. The TS yaml port models no custom unmarshaler, so those slots decode as yaml nodes and
// are read here the way the Go methods read them: an error of theirs ends the decode (it wins over the type errors
// the rest of the document collected), the first one in document order. Go walks two maps in random order (a step
// of project.steps with two switches failing to decode; an outcome with several keys it does not allow): Go itself
// names either one, TS the first in document order.
//
// The reads are synchronous: simulate is reached from the `pf workflows` CLI only (no station or engine path), and
// `pf workflows check` judges the scenarios inside its synchronous op.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '@polyforge/pf-core';
import { GoPathError, type Lane } from '@polyforge/pf-core/workflow';
import {
  AliasNode, Decoder, decodeNode, MappingNode, nodeShortTag, ScalarNode, y, YAMLError, YAMLTypeError, type Node,
} from '@polyforge/pf-core/yaml';

const { compareGo, goQuote, trimSpace } = config.gotext;

// The outcomes a scripted dispatch hands off.
export const OutcomeDone = 'done';
export const OutcomeFail = 'fail';
export const OutcomeBlocked = 'blocked';
export const OutcomeAsk = 'ask';

// The owner's words a gate's fail on a spent rewind budget is carried out by (Outcome.owner).
export const OwnerWaive = 'waive';
export const OwnerRewind = 'rewind';
export const OwnerCancel = 'cancel';

// The final states of a run (Result.final).
export const FinalCompleted = 'completed';
export const FinalFailedGate = 'failed_gate';
export const FinalCancelled = 'cancelled';
export const FinalBlocked = 'blocked';
export const FinalAwaitingOwner = 'awaiting_owner';
export const FinalLimit = 'limit';

/** expectFinals: the final states an expect may name. */
export const expectFinals: readonly string[] = [FinalCompleted, FinalFailedGate, FinalCancelled, FinalBlocked, FinalAwaitingOwner];

/**
 * Outcome is one scripted dispatch: done (text = the hand-off summary), fail (text = the reason; owner = the owner's
 * word once the rewind budget is spent), blocked (text = the reason) or ask (text = the question; answer = the
 * owner's reply when hasAnswer).
 */
export interface Outcome {
  kind: string;
  text: string;
  owner: string;
  answer: string;
  hasAnswer: boolean;
}

/** ProjectStep is one step's switches. */
export interface ProjectStep {
  skip: boolean;
  by: string;
  params: Map<string, string> | null;
}

/** Project is the scenario's project switches: the workspace yaml's steps.<project>.<step> keys, under `project.steps`. */
export interface Project {
  steps: Map<string, ProjectStep> | null;
}

/** WorkItem is the scenario's sample work item. */
export interface WorkItem {
  goal: string;
  body: string;
  attrs: Map<string, unknown> | null;
}

/** Expect is what a run must come to; an unset field (null, '') is not judged. JSON keys as Go's tags. */
export interface Expect {
  steps: string[] | null;
  final: string;
  asks: bigint | null;
  rewinds: bigint | null;
}

/** Scenario is one test scenario of a lane. */
export interface Scenario {
  name: string;
  description: string;
  workItem: WorkItem;
  project: Project;
  script: Map<string, Outcome[] | null> | null;
  expect: Expect | null;
  /** the scenario's file ("" for a generated one) */
  file: string;
  /** the generator's kind ("" for a file's) */
  auto: string;
}

/** The decode target: Go's Scenario with its custom-unmarshaled slots kept as nodes. */
const ScenarioT = y.struct('simulate.Scenario', () => [
  y.field('name', y.string),
  y.field('description', y.string),
  y.field('work_item', y.struct('simulate.WorkItem', () => [y.field('goal', y.string), y.field('body', y.string), y.field('attrs', y.map(y.any))])),
  y.field('project', y.node),
  y.field('script', y.map(y.slice(y.node, '[]simulate.Outcome'), 'map[string][]simulate.Outcome')),
  y.field('expect', y.ptr(y.struct('simulate.Expect', () => [
    y.field('steps', y.slice(y.string)), y.field('final', y.string), y.field('asks', y.ptr(y.int)), y.field('rewinds', y.ptr(y.int)),
  ]))),
]);

interface Decoded {
  name: string;
  description: string;
  work_item: { goal: string; body: string; attrs: Map<string, unknown> | null };
  project: Node;
  script: Map<string, Node[] | null> | null;
  expect: { steps: string[] | null; final: string; asks: bigint | null; rewinds: bigint | null } | null;
}

/** sortedKeys: a map's keys in Go string order. */
export function sortedKeys<V>(m: ReadonlyMap<string, V> | null | undefined): string[] {
  return m ? [...m.keys()].sort(compareGo) : [];
}

/** The node an alias stands for (yaml.v3's d.alias), or n itself. */
function deref(n: Node): Node {
  const seen = new Set<Node>();
  while (n.kind === AliasNode && n.alias !== null && !seen.has(n)) {
    seen.add(n);
    n = n.alias;
  }
  return n;
}

/** Whether yaml.v3's prepare would hand n to an UnmarshalYAML (a null node never is). */
function unmarshals(n: Node): boolean {
  return n.kind !== 0 && nodeShortTag(n) !== '!!null';
}

/** strictMapping: the value nodes of mapping n by key; a non-mapping, a repeated key or a key outside allowed is an error. */
function strictMapping(n: Node, where: string, ...allowed: string[]): Map<string, Node> {
  if (n.kind !== MappingNode) throw new Error(`line ${n.line}: ${where} is a mapping`);
  const out = new Map<string, Node>();
  for (let i = 0; i + 1 < n.content.length; i += 2) {
    const k = n.content[i]!;
    if (!allowed.includes(k.value)) throw new Error(`line ${k.line}: ${where} takes ${allowed.join(', ')}, not ${k.value}`);
    if (out.has(k.value)) throw new Error(`line ${k.line}: ${where} repeats ${k.value}`);
    out.set(k.value, n.content[i + 1]!);
  }
  return out;
}

/** Go: (*Project).UnmarshalYAML — `project.steps` maps each step id to its switches (skip, by, params), strictly. */
function unmarshalProject(n: Node): Map<string, ProjectStep> | null {
  const top = strictMapping(n, 'project', 'steps');
  const steps = top.get('steps');
  if (steps === undefined) return null;
  if (steps.kind !== MappingNode) throw new Error(`line ${steps.line}: project.steps maps each step id to its switches`);
  const out = new Map<string, ProjectStep>();
  for (let i = 0; i + 1 < steps.content.length; i += 2) {
    const id = steps.content[i]!.value;
    const keys = strictMapping(steps.content[i + 1]!, 'project.steps.' + id, 'skip', 'by', 'params');
    const ps: ProjectStep = { skip: false, by: '', params: null };
    for (const [k, node] of keys) {
      try {
        if (k === 'skip') ps.skip = decodeNode<boolean>(node, y.bool, { into: ps.skip });
        else if (k === 'by') ps.by = decodeNode<string>(node, y.string, { into: ps.by });
        else ps.params = decodeNode<Map<string, string> | null>(node, y.map(y.string), { into: ps.params });
      } catch (e) {
        if (!(e instanceof YAMLError)) throw e;
        throw new Error(`line ${node.line}: project.steps.${id}.${k}: ${e.message}`);
      }
    }
    out.set(id, ps);
  }
  return out;
}

/** Go: (*Outcome).UnmarshalYAML — `done`, or a one-outcome mapping ({done|fail|blocked|ask: <text>}, fail's owner, ask's answer). */
function unmarshalOutcome(n: Node): Outcome {
  const o: Outcome = { kind: '', text: '', owner: '', answer: '', hasAnswer: false };
  if (n.kind === ScalarNode) {
    if (n.value !== OutcomeDone) {
      throw new Error(`line ${n.line}: ${goQuote(n.value)} is no outcome (a bare outcome is done; the others are mappings: {fail: <reason>}, {blocked: <reason>}, {ask: <question>})`);
    }
    o.kind = OutcomeDone;
    return o;
  }
  if (n.kind !== MappingNode) throw new Error(`line ${n.line}: an outcome is done or a mapping`);
  const keys = new Map<string, string>();
  for (let i = 0; i + 1 < n.content.length; i += 2) {
    const k = n.content[i]!;
    const v = n.content[i + 1]!;
    if (v.kind !== ScalarNode) throw new Error(`line ${v.line}: ${k.value} takes one line of text`);
    if (keys.has(k.value)) throw new Error(`line ${k.line}: duplicate key ${k.value}`);
    keys.set(k.value, v.value);
  }
  const kinds = [OutcomeDone, OutcomeFail, OutcomeBlocked, OutcomeAsk].filter((k) => keys.has(k));
  if (kinds.length !== 1) throw new Error(`line ${n.line}: an outcome names exactly one of done, fail, blocked, ask (got ${sortedKeys(keys).join(', ')})`);
  o.kind = kinds[0]!;
  o.text = keys.get(o.kind)!;
  const allowed = new Set([o.kind]);
  if (o.kind === OutcomeFail) {
    allowed.add('owner');
    o.owner = keys.get('owner') ?? '';
  } else if (o.kind === OutcomeAsk) {
    allowed.add('answer');
    o.hasAnswer = keys.has('answer');
    o.answer = keys.get('answer') ?? '';
  }
  for (const k of keys.keys()) if (!allowed.has(k)) throw new Error(`line ${n.line}: ${k} is no key of a ${o.kind} outcome`);
  return o;
}

/** A Node fs error as Go's *PathError (open, or the read/stat syscall that failed). */
function pathError(op: string, path: string, e: unknown): Error {
  const err = e as NodeJS.ErrnoException;
  if (typeof err?.code !== 'string') return e as Error;
  const sys = err.syscall === 'read' || err.syscall === 'lstat' || err.syscall === 'stat' ? err.syscall : op;
  return new GoPathError(sys, path, err.code, err.errno);
}

/** filepath.Base of a non-empty path. */
function goBase(p: string): string {
  const t = p.replace(/\/+$/, '');
  if (t === '') return p === '' ? '.' : '/';
  return t.slice(t.lastIndexOf('/') + 1);
}

/** Go: scenarioName (cli) and Load's default — a scenario file's name: its stem (filepath.Ext trimmed). */
export function scenarioName(path: string): string {
  const base = goBase(path);
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(0, dot) : base;
}

/** Go: Load — one scenario file: strict YAML (every unknown key is an error); the name defaults to the file's stem. */
export function load(path: string): Scenario {
  let raw: Buffer;
  try {
    raw = readFileSync(path);
  } catch (e) {
    throw pathError('open', path, e);
  }
  const dec = new Decoder(raw);
  dec.knownFields(true);
  let d: Decoded | null = null;
  let typeErr: YAMLTypeError | null = null;
  try {
    d = dec.decodeValue<Decoded>(ScenarioT)?.value ?? null;
  } catch (e) {
    if (e instanceof YAMLTypeError) {
      typeErr = e;
      d = e.value as Decoded;
    } else if (e instanceof YAMLError) throw new Error(`${path}: ${e.message}`);
    else throw e;
  }
  // the custom unmarshalers, in document order: the first error ends the decode
  const calls: { at: Node; run: () => void }[] = [];
  let projectSteps: Map<string, ProjectStep> | null = null;
  const outcomes = new Map<Node, Outcome>();
  if (d !== null) {
    if (d.project.kind !== 0) {
      const p = deref(d.project);
      if (unmarshals(p)) calls.push({ at: d.project, run: () => (projectSteps = unmarshalProject(p)) });
    }
    for (const nodes of d.script?.values() ?? []) {
      for (const at of nodes ?? []) {
        const n = deref(at);
        if (unmarshals(n)) calls.push({ at, run: () => outcomes.set(at, unmarshalOutcome(n)) });
      }
    }
  }
  calls.sort((a, b) => a.at.line - b.at.line || a.at.column - b.at.column);
  try {
    for (const c of calls) c.run();
  } catch (e) {
    throw new Error(`${path}: ${(e as Error).message}`);
  }
  if (typeErr !== null) throw new Error(`${path}: ${typeErr.message}`);
  const sc: Scenario = {
    name: d?.name ?? '', description: d?.description ?? '',
    workItem: d?.work_item ?? { goal: '', body: '', attrs: null },
    project: { steps: projectSteps },
    script: null, expect: d?.expect ?? null, file: path, auto: '',
  };
  if (d?.script) {
    sc.script = new Map();
    // yaml.v3 drops a sequence element that decodes to nothing: a null into the Outcome struct
    for (const [id, nodes] of d.script) sc.script.set(id, nodes === null ? null : nodes.filter((at) => unmarshals(deref(at))).map((at) => outcomes.get(at)!));
  }
  if (sc.name === '') sc.name = scenarioName(path);
  return sc;
}

/** Go: LoadDir — the scenarios of a directory, its *.yaml files by name; a missing directory holds none. */
export function loadDir(dir: string): string[] {
  let ents;
  try {
    ents = readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw pathError('open', dir, e);
  }
  return ents.filter((e) => !e.isDirectory() && e.name.endsWith('.yaml')).map((e) => join(dir, e.name)).sort(compareGo);
}

/**
 * Go: (*Scenario).Validate — judges the scenario against the lane it runs on: every step it names is a step of the
 * lane, a fail is a gate's, an owner's word is one of waive, rewind and cancel on a gate with on_fail (waive on a
 * waivable one), skip is a skippable step's, by is human on a human-mergeable step, a param is one the step
 * declares, and expect names steps of the lane and a known final state. It answers every problem.
 */
export function validate(sc: Scenario, lane: Lane): string[] {
  const out: string[] = [];
  const bad = (s: string): void => {
    out.push(s);
  };
  for (const id of sortedKeys(sc.script)) {
    const s = lane.step(id);
    if (s === null) {
      bad(`script.${id}: ${id} is no step of lane ${lane.name}`);
      continue;
    }
    (sc.script!.get(id) ?? []).forEach((o, i) => {
      const where = `script.${id}[${i}]`;
      if (o.kind === OutcomeFail) {
        if (!s.gate) bad(`${where}: fail is a gate's verdict and ${id} is no gate (a step that cannot go on hands off blocked)`);
        switch (o.owner) {
          case '':
            break;
          case OwnerWaive:
          case OwnerRewind:
          case OwnerCancel:
            if (s.onFailTarget === '') bad(`${where}: owner applies to a gate with on_fail (its rewind budget can be spent); ${id} declares none — its fail ends the work item`);
            if (o.owner === OwnerWaive && !s.waivable) bad(`${where}: owner: waive needs a waivable gate and ${id} is not one`);
            break;
          default:
            bad(`${where}: owner ${goQuote(o.owner)} is none of waive, rewind, cancel`);
        }
      } else if (o.kind === OutcomeAsk) {
        if (trimSpace(o.text) === '') bad(`${where}: the ask has no question`);
      }
    });
  }
  for (const id of sortedKeys(sc.project.steps)) {
    const ps = sc.project.steps!.get(id)!;
    const s = lane.step(id);
    if (s === null) {
      bad(`project.steps.${id}: ${id} is no step of lane ${lane.name}`);
      continue;
    }
    if (ps.skip && !s.skippable) bad(`project.steps.${id}.skip: ${id} is not skippable in lane ${lane.name}`);
    if (ps.by !== '') {
      if (ps.by !== 'human') bad(`project.steps.${id}.by: ${goQuote(ps.by)} is not a step mode (want human)`);
      else if (!s.humanMergeable) bad(`project.steps.${id}.by: ${id} is not human_mergeable in lane ${lane.name}`);
    }
    for (const name of sortedKeys(ps.params)) {
      if (!(s.params?.has(name) ?? false)) bad(`project.steps.${id}.params.${name}: step ${id} declares no param ${name}`);
    }
  }
  const e = sc.expect;
  if (e !== null) {
    (e.steps ?? []).forEach((id, i) => {
      if (lane.step(id) === null) bad(`expect.steps[${i}]: ${id} is no step of lane ${lane.name}`);
    });
    if (e.final !== '' && !expectFinals.includes(e.final)) bad(`expect.final: ${goQuote(e.final)} is none of ${expectFinals.join(', ')}`);
  }
  return out;
}
