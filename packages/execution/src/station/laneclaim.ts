import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { TICKET_ACTIONS, type LaneActionMeta, type LaneHeader, type LanePin } from '@polyforge/contract';
import { ERROR_CODES, type api } from '@polyforge/contract/host';
import type { AihubClient } from '@polyforge/hub';
import { asPfError, PfError, writeAsync } from '@polyforge/kernel';
import type { freezeSettings } from '@polyforge/workspace';
import { checkStepActions, LaneError } from '@polyforge/workflow/host';
import { placeCapsule } from '../guard/index.ts';
import { adoption } from './adopt.ts';

interface Frozen { header: LaneHeader; pin: LanePin; versionLabel?: string }
interface Lanes {
  read(name: string, pin?: LanePin): Promise<Frozen>;
  snapshot(name: string, dir: string, pin?: LanePin): Promise<Frozen>;
  frozen(dir: string, pin: LanePin): Promise<Frozen>;
}
type Settings = ReturnType<typeof freezeSettings>;
export type ClaimRepo = { name: string; source: string; target: string; branch?: string; adopt?: string; wip?: string };
export interface LaneClaimOptions {
  root: string;
  hub: Pick<AihubClient, 'getWorkItem' | 'getWorkItemRaw' | 'sessionClaim'>;
  machineID: string;
  workspace(project: string): string;
  lanes: Lanes;
  contentFactsOf(content: string): api.ContentFacts;
  settings(item: api.WorkItem): Settings | Promise<Settings>;
  actions?(): Readonly<Record<string, LaneActionMeta>>;
  repos?(item: api.WorkItem, claim: api.SessionClaim, signal?: AbortSignal): ClaimRepo[] | Promise<ClaimRepo[]>;
}
interface Intent {
  session: string;
  project: string;
  pin: LanePin;
  version?: string;
  settings: Settings;
}

// Go omits a zero version on the wire; a registry or factory pin never has version zero.
export function lanePin(raw: api.LanePin | null | undefined): LanePin | undefined {
  if (!raw) return;
  const { name, source, hash, version = 0 } = raw;
  if (!hash || !Number.isSafeInteger(version) || (source === 'workspace' ? version !== 0 : version < 1)
      || (source !== 'factory' && source !== 'registry' && source !== 'workspace')) throw new Error('Invalid lane_pin');
  return { source, name, version, hash };
}

function match(pin: LanePin, expected: LanePin | undefined) {
  if (!expected || pin.name !== expected.name || pin.source !== expected.source || pin.version !== expected.version || pin.hash !== expected.hash) {
    throw new Error(`lane_pin mismatch: ${pin.name}`);
  }
}

export function laneClaims(options: LaneClaimOptions) {
  const { root, hub, machineID, lanes } = options;
  const journal = join(root, '.claims');
  const file = (wi: string) => {
    if (!wi || wi === '.' || wi === '..' || wi !== basename(wi)) throw new Error('Invalid work item');
    return join(journal, wi);
  };
  const intent = (wi: string): Intent | undefined => existsSync(file(wi)) ? JSON.parse(readFileSync(file(wi), 'utf8')) : undefined;
  const sessionID = (wi: string) => intent(wi)?.session;
  const projectOf = (wi: string) => intent(wi)?.project;
  const forget = (wi: string) => rmSync(file(wi), { force: true });
  const models = (wi: string) => join(root, wi, 'submit-models.json');
  const staged = adoption(root, hub, lanes);
  const kept = (wi: string, pin?: LanePin) => pin && lanes.frozen(join(root, wi, 'lane'), pin).catch(() => undefined);

  async function prepare(item: api.WorkItem) {
    const name = item.bundle_name;
    if (!name) throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'Work item needs a lane');
    const adopted = staged.read(item.id);
    const bound = lanePin(item.lane_pin);
    if (bound && adopted) match(bound, adopted.pin);
    const requested = bound ?? adopted?.pin;
    const missingLane = () => new PfError(ERROR_CODES.ErrDaemonWorkspaceYaml,
      `WFC-123 the work item's lane ${name} is not in this daemon's lane set; nothing is claimed — ` +
      (requested ? 'restore the pinned lane' : 're-bind the queued work item to a lane it has (pf file edit <wi> --bundle <lane>)'));
    const readLane = () => lanes.read(name, requested).catch((err: NodeJS.ErrnoException) => {
      if (requested?.source === 'registry') throw err;
      if (err instanceof LaneError && err.code === 'lane-not-found') {
        if (requested) {
          throw new PfError(ERROR_CODES.ErrDaemonWorkspaceYaml,
            `lane_pin ${requested.source}/${requested.name}@${requested.version} (${requested.hash}) cannot be restored on this host: ${err.message}; nothing is claimed`);
        }
        throw missingLane();
      }
      if (err.code !== 'ENOENT' || !err.path || basename(err.path) !== 'LANE.md') throw err;
      const dir = dirname(err.path);
      if (basename(dir) !== name || lstatSync(dir, { throwIfNoEntry: false })) throw err;
      throw missingLane();
    });
    const { header, pin, versionLabel } = await kept(item.id, requested) ?? await readLane();
    checkStepActions(header.steps, options.actions?.() ?? TICKET_ACTIONS);
    if (!adopted && header.acceptance !== 'none') {
      const facts = options.contentFactsOf(item.content ?? '');
      const issue = !facts.acceptance ? 'missing acceptance' : !facts.analysis ? 'missing analysis' : '';
      if (issue) throw new PfError(ERROR_CODES.ErrDaemonBadInput, `${item.slug || item.id}: ${issue}`);
    }
    return { header, pin, ...(versionLabel ? { versionLabel } : {}) };
  }

  async function submit(ref: string, explicit?: readonly string[] | null) {
    const item = await hub.getWorkItem(ref);
    if (item.status !== 'ready') throw new PfError(ERROR_CODES.ErrDaemonConflict, `${item.id} is ${item.status}, not ready`);
    await prepare(item);
    placeCapsule(root, options.workspace(item.project), item);
    if (explicit) await writeAsync(models(item.id), Buffer.from(JSON.stringify(explicit)), 0o600);
    else rmSync(models(item.id), { force: true });
    return item;
  }

  async function stage(wi: string): Promise<Intent> {
    const item = await hub.getWorkItem(wi);
    if (item.id !== wi) throw new Error('Claim requires a canonical work item id');
    const { project } = item;
    const { pin, versionLabel } = await prepare(item);
    const settings = structuredClone(await options.settings(item));
    if (existsSync(models(wi))) {
      settings.models = JSON.parse(readFileSync(models(wi), 'utf8'));
      for (const step of Object.values(settings.step ?? {})) delete step.models;
    }
    placeCapsule(root, options.workspace(project), item);
    // Freeze before the CAS: a lost reply must not leave a held ticket dependent on mutable briefs.
    const frozen = await kept(wi, pin) ?? await lanes.snapshot(pin.name, join(root, wi, 'lane'), pin);
    const version = versionLabel ?? frozen.versionLabel;
    const pending = { project, settings, pin, ...(version && { version }), session: randomBytes(32).toString('hex') };
    await writeAsync(file(wi), Buffer.from(JSON.stringify(pending)), 0o600);
    return pending;
  }

  async function acquire(wi: string, pending: Intent) {
    const { session, pin } = pending;
    const reply = await hub.sessionClaim({ work_item_id: wi, session_id: session, machine_id: machineID, lane_pin: pin });
    match(pin, lanePin(reply.work_item.lane_pin));
    return reply;
  }

  async function claim(wi: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const pending = intent(wi) ?? await stage(wi);
    const { work_item: item, claim: held } = await acquire(wi, pending).catch(err => {
      const refusal = asPfError(err);
      if (refusal && refusal.httpStatus < 500) forget(wi);
      throw err;
    });
    const repos = options.repos ? await options.repos(item, held, signal)
      : (held.repos ?? []).map(({ name, url }) => ({ name, source: url, target: 'main' }));
    await staged.restore(wi, repos, signal);
    return { project: item.project, lane: pending.pin.name, pin: pending.pin, seq: item.seq, goal: item.goal, content: item.content ?? '', settings: pending.settings, repos };
  }

  async function snapshot(name: string, destination: string, pin?: LanePin, project?: string) {
    const wi = basename(dirname(destination));
    const pending = intent(wi);
    if (!pending || pending.pin.name !== name || (project && pending.project !== project)) throw new Error('Claim snapshot mismatch');
    match(pending.pin, pin);
    const frozen = await lanes.frozen(destination, pending.pin);
    const versionLabel = pending.version ?? frozen.versionLabel;
    return { header: frozen.header, pin: frozen.pin, ...(versionLabel ? { versionLabel } : {}) };
  }

  async function pin(wi: string, frozen: LanePin) {
    const pending = intent(wi);
    if (!pending) throw new Error(`No claim for ${wi}`);
    match(frozen, pending.pin);
    await lanes.frozen(join(root, wi, 'lane'), frozen);
    await acquire(wi, pending);
  }

  const intact = (wi: string) => lanes.frozen(join(root, wi, 'lane'), intent(wi)!.pin);
  function pending() {
    return existsSync(journal) ? readdirSync(journal).filter(id => !id.startsWith('.') && !existsSync(join(root, id, 'run.json'))) : [];
  }
  return { prepare, submit, adopt: staged.adopt, claim, snapshot, pin, intact, sessionID, projectOf, forget, pending };
}
