#!/usr/bin/env node
// export-v02.mjs — packs one workspace's data for the v0.3 import (format pf-v02-export/2).
//
// Runs on the machine that holds the data, started by the export-v02 skill's AI, which only orchestrates: it runs
// `probe`, asks the user category by category (and scratch entry by entry) what to bring over, pauses the work items
// when their progress travels, then runs `build`. Three sources, one contract:
//   - a v0.2.4 workstation container (Node v24.22.2): the first-boot record, the Pi/Claude session stores of its HOME,
//     /workspace, the local AIHub at /var/lib/polyforge/aihub;
//   - a v0.3 host (PF_STATION_STATE set, as in every station session): the station session store
//     <state>/sessions/<uuid>/, the workspace the session runs in, the built-in AIHub at <state>/aihub/data;
//   - a bare-metal pf (pf and its daemon straight on the host: a pf data dir in the Cell layout, no workstation, no
//     station): one registered workspace, the sessions of the operator's Pi and Claude stores whose cwd lies in it, the
//     AIHub always external (its Cell's server and project from read-only pf).
// The AIHub's work items, comments, events, run notes, dependencies, memories and team messages travel as contract JSON records
// (aihub/*.jsonl), read inside ONE read-only transaction on the live database: in WAL mode that is a consistent snapshot
// that never waits for, blocks or joins the service's writes, and nothing is copied. No database file enters the package.
// This script does all reading and writing. Single file, Node standard library only, no network code; the only child
// processes are `pf --json version|ops status|cell list|config list|queue|watch` (read-only), `git` (read-only on
// the repositories, writing bundles/diffs into the staging dir only) and, for the environment snapshot, the read-only
// `mise ls --installed --json`, `dpkg-query -W`, `docker image ls -q --no-trunc` / `docker image inspect`, and the
// version flags of node, go, python3, rustc, java, pi and claude (a tool that is missing or fails is recorded as null).
//
// Package v2 (owner 12-06, MIGRATE-SLIM) carries only what must move: a repository travels as its remotes, branches and
// commits plus a bundle of the commits no remote has (with their prerequisites; the whole history only without a
// remote), repositories under capsules/ and scratch/ by those commits alone; a scratch entry travels whole or as its
// documents, never with what can be rebuilt (dependencies, build output, caches, archives and images, test temp dirs,
// logs, a repository's declared rebuild_dir); an environment snapshot and the names of the credentials to log in again
// go along. `build --dry-run` answers the expected size first.
//
// Package contract: manifest.schema.json beside this file (v1, lanes/D26-dist/MIG-EXP/interface.md, is what dev.28–dev.31
// write; import-v02.mjs reads both).
// Credential files never enter the package: collection only walks allowlisted roots (the session stores, Pi Web's
// Claude index, ~/.claude/projects, the workspace, the AIHub's aihub.db and git/<wi>.git, the harness items: the
// workspace's Claude memory, the rules files, the skills directories), and every candidate
// path is checked against the credential names a second time. Secrets inside chats or scratch are not scanned
// (owner ruling 4). stdout carries exactly one JSON object; progress goes to stderr; neither carries file contents.

import {
  closeSync, constants, createReadStream, createWriteStream, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  readSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, statfsSync, writeFileSync, writeSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createGunzip, createGzip, gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

export const FORMAT = 'pf-v02-export/2';
export const VERSION = '2.0.0';
export const SNAPSHOT_FORMAT = 'pf-environment-snapshot/1';
const SCRIPT = fileURLToPath(import.meta.url);

// A v0.2.4 AIHub and a v0.3.0-rc.1 one answer the old work-item status words, a later one the new: the store or hub
// read takes both, the package carries the new (currentStatus).
const OPEN_STATUSES = ['queued', 'running', 'paused', 'blocked', 'draft', 'needs_owner', 'ready', 'parked', 'wrapping'];
const CLOSED_STATUSES = ['wrapped', 'done', 'failed', 'canceled'];

/** A work item's status in the current words: queued is ready on a lane, else draft; blocked parked; wrapped done. */
export function currentStatus(status, lane) {
  if (status === 'queued') return lane ? 'ready' : 'draft';
  if (status === 'blocked') return 'parked';
  if (status === 'wrapped') return 'done';
  return status;
}
// Daemon job states that hold no live run (v0.2.4 runtime/state.go): everything else counts as running.
const SETTLED_JOB_STATES = new Set(['paused', 'done', 'end_pending']);
const SCRATCH_CATEGORIES = ['raw', 'tasks', 'sessions'];
const EXPORT_BATCH = /-v02-export-[0-9a-f]{8}$/;
// The fixed directory a v0.2.4 export writes under the export session's cwd; never workspace data itself.
const EXPORT_DIR = 'pf-v02-export';
const CLAUDE_ID = /^[A-Za-z0-9-]{1,128}$/;
const WI_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CHUNK = 1 << 20;
const MANIFEST_LIMIT = 512 * 1024 * 1024;
const SPACE_FACTOR = 2.2;

/** What the user chooses from, category by category (scratch is chosen entry by entry). */
export const CATEGORIES = ['sessions', 'files', 'repos', 'work-items', 'memories', 'messages', 'capsules'];
// Categories that only exist with a local AIHub; the first three travel as contract records (aihub/*.jsonl).
const RECORD_CATEGORIES = ['work-items', 'memories', 'messages'];
const LOCAL_ONLY = new Set([...RECORD_CATEGORIES, 'capsules']);
export const RECORDS_FORMAT = 'pf-v02-records/1';
const SNAPSHOT_PATH = 'environment/snapshot.json';
const camel = name => name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

export class ExportError extends Error {
  constructor(code, message, exit = 3) {
    super(message);
    this.code = code;
    this.exit = exit;
  }
}

const log = message => process.stderr.write(`[export-v02] ${message}\n`);
const sha256File = path => createHash('sha256').update(readFileSync(path)).digest('hex');
export const scriptSha256 = () => sha256File(SCRIPT);
const iso = ms => new Date(ms).toISOString();
const lstatOrNull = path => { try { return lstatSync(path); } catch { return null; } };
const statOrNull = path => { try { return statSync(path); } catch { return null; } };
const sortedNames = dir => readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

// ---------------------------------------------------------------------------------------------------------------------
// Arguments and context

const LOCATION_FLAGS = ['workspace', 'home', 'data-dir', 'aihub-dir', 'pi-agent-dir', 'claude-dir', 'state', 'project', 'system-root', 'pf'];
const COMMAND_FLAGS = {
  probe: { values: LOCATION_FLAGS, bools: [] },
  build: { values: [...LOCATION_FLAGS, 'expect-sha', 'categories', 'scratch', 'harness', 'out', 'test-mark'], bools: ['allow-running', 'dry-run'] },
};
// A test run's label: the new host's 数据迁移 page lists such packages apart, so test packages left on a machine never pass
// for the owner's data.
const TEST_MARK = /^[a-z0-9][a-z0-9-]{0,31}$/;
const LIST_FLAGS = new Set(['categories', 'scratch', 'harness']);
const USAGE = `usage:
  export-v02.mjs probe [location flags]
  export-v02.mjs build --expect-sha <hex> --categories <name,…|none> --scratch <id[:full|:docs],…|none> --harness <id,…|none> [--dry-run] [--allow-running] [--out <dir>] [--test-mark <label>] [location flags]
--test-mark: test runs only (a lowercase label, written to the manifest's test field)
location flags: --workspace --home --data-dir --aihub-dir --pi-agent-dir --claude-dir --state --project --system-root --pf
categories: ${CATEGORIES.join(', ')}`;

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!Object.hasOwn(COMMAND_FLAGS, command ?? '')) throw new ExportError('usage', USAGE, 2);
  const allowed = COMMAND_FLAGS[command];
  const opts = { scratch: [], categories: [], harness: [] };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith('--')) throw new ExportError('usage', `unexpected argument: ${arg}`, 2);
    let [name, value] = arg.slice(2).split(/=(.*)/s, 2);
    if (allowed.bools.includes(name) && value === undefined) { opts[name] = true; continue; }
    if (!allowed.values.includes(name)) throw new ExportError('usage', `${command} takes no --${name}\n${USAGE}`, 2);
    if (value === undefined) {
      if (i + 1 >= rest.length) throw new ExportError('usage', `--${name} needs a value`, 2);
      value = rest[++i];
    }
    if (LIST_FLAGS.has(name)) opts[name].push(...value.split(',').map(item => item.trim()).filter(Boolean));
    else opts[name] = value;
  }
  return { command, opts };
}

/** The categories the user chose (`none` = nothing), checked against what this mode offers. */
export function chosenCategories(list, mode) {
  if (!list.length) throw new ExportError('categories-unchosen', 'ask the user category by category, then pass --categories <name,…> or --categories none');
  if (list.includes('none')) {
    if (list.length > 1) throw new ExportError('usage', '--categories none cannot be combined with names', 2);
    return new Set();
  }
  const unknown = list.filter(name => !CATEGORIES.includes(name));
  if (unknown.length) throw new ExportError('category-unknown', `not a category: ${unknown.join(', ')} (known: ${CATEGORIES.join(', ')})`);
  const want = new Set(list);
  const unavailable = [...want].filter(name => mode !== 'local' && LOCAL_ONLY.has(name));
  if (unavailable.length) throw new ExportError('category-unavailable', `${unavailable.join(', ')} live on the team AIHub in external mode: nothing to pack`);
  if (want.has('capsules') && !want.has('work-items')) throw new ExportError('category-conflict', 'capsules (work item progress) need work-items too');
  return want;
}

/**
 * Where the data lives. A station state directory (--state, else PF_STATION_STATE, which every v0.3 station session
 * inherits) means a v0.3 host: the workspace defaults to the cwd (the export session runs in it) and the AIHub to the
 * built-in one at <state>/aihub/data. Otherwise a v0.2.4 workstation: /workspace and /var/lib/polyforge/aihub — or a
 * bare-metal pf, whose workspace `locate` fixes from pf's registration (`workspaceGiven`: --workspace was passed).
 */
export function resolveContext(opts, env = process.env) {
  const home = resolve(opts.home ?? homedir());
  const abs = (value, fallback) => resolve(value ?? fallback);
  const stateDir = opts.state ?? (env.PF_STATION_STATE || null);
  const state = stateDir ? resolve(stateDir) : null;
  return {
    home,
    state,
    project: opts.project ?? null,
    workspace: abs(opts.workspace, state ? process.cwd() : '/workspace'),
    workspaceGiven: opts.workspace !== undefined,
    dataDir: abs(opts['data-dir'], env.POLYFORGE_DATA_DIR || join(home, '.local', 'share', 'polyforge')),
    aihubDir: abs(opts['aihub-dir'], state ? join(state, 'aihub', 'data') : '/var/lib/polyforge/aihub'),
    piAgentDir: abs(opts['pi-agent-dir'], env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent')),
    claudeDir: abs(opts['claude-dir'], env.CLAUDE_CONFIG_DIR || join(home, '.claude')),
    // The root the image's own files are read under (/opt/polyforge/…, /components): `/` except in tests.
    systemRoot: abs(opts['system-root'], '/'),
    pf: opts.pf ?? 'pf',
  };
}

const VERSION_TEXT = /^[0-9A-Za-z.+-]{1,80}$/;
const versionText = value => (typeof value === 'string' && VERSION_TEXT.test(value) ? value : null);

function readSmallJson(path, limit = 64 * 1024) {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.size > limit) return null;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch { return null; }
}

/**
 * What the machine runs, read from files nothing here writes (null when not readable). v0.2.4 workstation: the image's
 * version is its read-only seed's (/opt/polyforge/seed/releases/<ver>), the running components the components volume's
 * `current` link. v0.3 host: the image's /opt/polyforge/bootstrap/base.json (version, base level, platform, stage 0 —
 * absent = 1) and the Bundle from <state>/components/selection.json, as the station's own settings read it. A bare-metal
 * pf runs no image, no components and no Bundle: all null (pf's own version is `pfVersion`).
 */
export function readVersions(ctx, environment) {
  const sys = (...parts) => join(ctx.systemRoot, ...parts);
  const out = { image: null, imageBaseLevel: null, imageStage0: null, imagePlatform: null, components: null, bundle: null };
  if (environment === 'bare-metal') return out;
  if (ctx.state) {
    const base = readSmallJson(sys('opt', 'polyforge', 'bootstrap', 'base.json'));
    if (versionText(base?.version)) {
      out.image = base.version;
      out.imageBaseLevel = Number.isInteger(base.level) ? base.level : null;
      out.imageStage0 = base.stage0 === undefined ? 1 : Number.isInteger(base.stage0) ? base.stage0 : null;
      out.imagePlatform = typeof base.platform === 'string' && base.platform.length <= 80 ? base.platform : null;
    }
    out.bundle = versionText(readSmallJson(join(ctx.state, 'components', 'selection.json'))?.current?.version);
    return out;
  }
  const seeds = sys('opt', 'polyforge', 'seed', 'releases');
  const names = statOrNull(seeds)?.isDirectory() ? sortedNames(seeds).filter(name => statOrNull(join(seeds, name))?.isDirectory()) : [];
  if (names.length === 1) out.image = versionText(names[0]);
  try { out.components = versionText(basename(readlinkSync(sys('components', 'current')))); } catch { /* no components volume */ }
  return out;
}

export function originOf(url) {
  if (typeof url !== 'string' || !url) return { server: null, serverHost: null };
  try {
    const parsed = new URL(url);
    return { server: `${parsed.protocol}//${parsed.host}`, serverHost: parsed.hostname || null };
  } catch {
    return { server: null, serverHost: null };
  }
}

/**
 * Which machine this is and what it holds. v0.3 host: the station session store must exist; a built-in AIHub database
 * makes it `local`, its one active project (or --project) the mapped one. v0.2.4 workstation: the first boot's record
 * (`<data-dir>/workstation/first-boot.json`) gives the mode, server and project. Neither, over a pf data dir in the Cell
 * layout: a bare-metal pf (readBareMetal). Never a key.
 */
export function readSource(ctx) {
  if (ctx.state) {
    if (!statOrNull(join(ctx.state, 'sessions'))?.isDirectory()) {
      throw new ExportError('not-workstation', `the station state ${ctx.state} holds no session store: this is not a v0.3 host`);
    }
    const local = !!lstatOrNull(join(ctx.aihubDir, 'aihub.db'))?.isFile();
    return { environment: 'v0.3-host', mode: local ? 'local' : 'external', project: ctx.project ?? (local ? soleProject(ctx) : null),
      server: null, serverHost: null };
  }
  const file = join(ctx.dataDir, 'workstation', 'first-boot.json');
  if (!lstatOrNull(file) && cellLayout(ctx.dataDir)) return readBareMetal(ctx);
  let record;
  try { record = JSON.parse(readFileSync(file, 'utf8')); }
  catch {
    throw new ExportError('not-workstation', `no readable first-boot record at ${file}, no station state and no pf data dir in the Cell layout at ${ctx.dataDir}: neither a v0.2.4 workstation, a v0.3 host nor a bare-metal pf`);
  }
  if (record?.mode !== 'local' && record?.mode !== 'external') {
    throw new ExportError('not-workstation', `the first-boot record at ${file} names no mode (local|external)`);
  }
  const project = ctx.project ?? (typeof record.project === 'string' && record.project ? record.project : (record.mode === 'local' ? 'workstation' : null));
  return { environment: 'v0.2-workstation', mode: record.mode, project, ...originOf(record.server) };
}

function soleProject(ctx) {
  const db = openReadOnly(join(ctx.aihubDir, 'aihub.db'));
  try {
    const rows = db.prepare("SELECT name FROM projects WHERE status = 'active' ORDER BY name").all();
    return rows.length === 1 ? rows[0].name : null;
  } finally { db.close(); }
}

/** A pf data dir in the Cell layout every current pf writes (cellcfg/layout.go): `layout-version` or `cells/<profile>/`. */
const cellLayout = dataDir => !!lstatOrNull(join(dataDir, 'layout-version'))?.isFile() || !!lstatOrNull(join(dataDir, 'cells'))?.isDirectory();
const realOr = path => { try { return realpathSync(path); } catch { return path; } };

/**
 * A bare-metal pf. Its AIHub is always external: the Cells' AIHubs keep the work items and memories; only the held
 * work items' metadata travels (externalWorkItems). The registered workspaces and their (Cell, server, project)
 * bindings come from read-only pf, never from the Cell files (they hold the api keys): `pf --json cell list`, then each
 * Cell's `config list` (`[workspace."<path>"]` = its projects, as the import reads them). The workspace is --workspace,
 * else the registered one the cwd lies in (the innermost); the project is its one binding's (or the --project one), the
 * server that binding's Cell's. `projects` lists the bindings' projects for the AI to ask about.
 */
function readBareMetal(ctx) {
  const cells = runPfJson(ctx, ['cell', 'list']);
  const profiles = Array.isArray(cells?.profiles)
    ? cells.profiles.filter(cell => typeof cell?.profile === 'string' && cell.profile && cell.state !== 'removed' && cell.state !== 'invalid') : null;
  const mapped = [];
  for (const cell of profiles ?? []) {
    const config = runPfJson(ctx, ['--profile', cell.profile, 'config', 'list']);
    for (const item of Array.isArray(config?.items) ? config.items : []) {
      const path = item?.section === true && typeof item.key === 'string' ? /^\[workspace\."(.+)"\]$/.exec(item.key)?.[1] : undefined;
      if (!path || !isAbsolute(path)) continue;
      for (const project of String(item.value ?? '').split(',').map(name => name.trim()).filter(Boolean)) {
        mapped.push({ workspace: realOr(resolve(path)), server: typeof cell.server === 'string' ? cell.server : null, project });
      }
    }
  }
  let workspace = ctx.workspaceGiven ? realOr(ctx.workspace) : null;
  if (!workspace) {
    const registered = [...new Set(mapped.map(binding => binding.workspace))].sort();
    const cwd = realOr(process.cwd());
    workspace = registered.filter(ws => isInside(ws, cwd)).sort((a, b) => b.length - a.length)[0] ?? null;
    if (!workspace) {
      throw new ExportError('workspace-unchosen', profiles === null
        ? 'pf did not list its Cells (is the daemon up? `pf daemon ensure`): start it and probe again, or pass --workspace <the workspace path>'
        : `the cwd ${cwd} lies in no workspace pf maps (${registered.join(', ') || 'none'}): run in the workspace to export, or pass --workspace <path>`);
    }
  }
  if (!statOrNull(workspace)?.isDirectory()) throw new ExportError('workspace-unchosen', `the workspace ${workspace} is not a directory`);
  const bindings = mapped.filter(binding => binding.workspace === workspace);
  const chosen = ctx.project === null ? bindings : bindings.filter(binding => binding.project === ctx.project);
  const project = !bindings.length ? ctx.project : new Set(chosen.map(binding => binding.project)).size === 1 ? chosen[0].project : null;
  const server = project !== null && bindings.length && new Set(chosen.map(binding => binding.server)).size === 1 ? chosen[0].server : null;
  return { environment: 'bare-metal', mode: 'external', project, ...originOf(server), workspace, projects: [...new Set(bindings.map(b => b.project))].sort() };
}

/** The source and the context it fixes (a bare-metal pf's workspace is its registered one); probe and build start here. */
export function locate(ctx) {
  const source = readSource(ctx);
  return { ctx: source.workspace ? { ...ctx, workspace: source.workspace } : ctx, source };
}

// ---------------------------------------------------------------------------------------------------------------------
// pf (read-only verbs only)

function runPfJson(ctx, args) {
  const result = spawnSync(ctx.pf, ['--json', ...args], { encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
  if (result.error || result.status !== 0) return null;
  try { return JSON.parse(result.stdout); } catch { return null; }
}

export function pfVersion(ctx) {
  const answer = runPfJson(ctx, ['version']);
  return typeof answer?.version === 'string' ? answer.version : null;
}

export function daemonStatus(ctx) {
  const status = runPfJson(ctx, ['ops', 'status']);
  if (!status || typeof status !== 'object') return { reachable: false };
  const jobs = (Array.isArray(status.jobs) ? status.jobs : []).map(job => ({
    workItemId: String(job?.work_item_id ?? ''),
    slug: typeof job?.slug === 'string' ? job.slug : null,
    status: String(job?.status ?? 'unknown'),
  }));
  const machineIds = [status.machine_id, ...(Array.isArray(status.cells) ? status.cells.map(cell => cell?.machine_id) : [])]
    .filter(id => typeof id === 'string' && id);
  return {
    reachable: true,
    auto: status.auto === true,
    running: jobs.filter(job => !SETTLED_JOB_STATES.has(job.status)).length,
    pending: Number.isInteger(status.queue?.pending) ? status.queue.pending : 0,
    jobs,
    machineIds,
  };
}

const printable = ({ machineIds, ...daemon }) => daemon;
const WATCH_LIMIT = 50;
// The largest `queue --limit` pf takes (v0.2.4 and v0.3 alike refuse anything over it, nothing sent). The list has no
// next page in v0.2.4 (no --after; its total is the page's length), and a merged list caps each project apart.
const QUEUE_LIMIT = 200;

/**
 * External mode: the unfinished work items this machine worked on, as metadata for the import's resume candidates (no
 * goal, no content). Read-only pf only: the team AIHub's running/paused/parked lists (`pf --json queue`; an AIHub
 * before the current words calls parked blocked, so both are asked and the one it does not know answers nothing), kept when
 * this daemon holds the session (its job or session_machine) or the workspace still has the capsule directory; the
 * current step from `pf --json watch <id> --once`. `hubQueried` is false when a list could not be read, or when one
 * project's list came back at pf's cap (it may hold more): the rows read still count, and stderr says which list.
 */
export function externalWorkItems(ctx, daemon) {
  const machines = new Set(daemon.machineIds ?? []);
  const jobs = new Map((daemon.jobs ?? []).map(job => [job.workItemId, job]));
  const capsuleRoot = join(ctx.workspace, 'capsules');
  const capsuleDirs = new Set(lstatOrNull(capsuleRoot)?.isDirectory() ? sortedNames(capsuleRoot) : []);
  let hubQueried = true;
  const items = [];
  const seen = new Set();
  const answers = [['running'], ['paused'], ['parked', 'blocked']].flatMap(group => {
    const got = group.map(status => ({ status, answer: runPfJson(ctx, ['queue', '--status', status, '--limit', String(QUEUE_LIMIT)]) }))
      .filter(({ answer }) => Array.isArray(answer?.items));
    if (!got.length) hubQueried = false;
    return got;
  });
  for (const { status, answer } of answers) {
    const perProject = new Map();
    for (const row of answer.items) {
      const project = String(row?.project ?? row?.project_id ?? '');
      perProject.set(project, (perProject.get(project) ?? 0) + 1);
    }
    if ([...perProject.values()].some(n => n >= QUEUE_LIMIT)) {
      hubQueried = false;
      log(`pf queue --status ${status} answered ${QUEUE_LIMIT} work items of one project, pf's cap: that list may hold more, ` +
        'so the import asks the team AIHub again (hubQueried=false)');
    }
    for (const row of answer.items) {
      if (typeof row?.id !== 'string' || !row.id || seen.has(row.id)) continue;
      const slug = typeof row.slug === 'string' && row.slug ? row.slug : null;
      const heldHere = jobs.has(row.id) || (typeof row.session_machine === 'string' && machines.has(row.session_machine));
      if (!heldHere && !(slug && capsuleDirs.has(slug.replace('#', '-')))) continue;
      seen.add(row.id);
      items.push({ workItemId: row.id, slug, project: typeof row.project === 'string' ? row.project : slug?.split('#')[0] ?? null,
        status: currentStatus(String(row.status ?? status), typeof row.bundle_name === 'string' ? row.bundle_name : null),
        lane: typeof row.bundle_name === 'string' ? row.bundle_name : null, step: null,
        paused: row.status === 'paused', heldHere });
    }
  }
  for (const job of jobs.values()) {
    if (!job.workItemId || seen.has(job.workItemId) || job.status === 'done') continue;
    items.push({ workItemId: job.workItemId, slug: job.slug, project: job.slug?.split('#')[0] ?? null, status: job.status, lane: null,
      step: null, paused: job.status === 'paused', heldHere: true });
  }
  for (const item of items.slice(0, WATCH_LIMIT)) {
    const step = runPfJson(ctx, ['watch', item.workItemId, '--once'])?.execution?.current_step;
    item.step = typeof step === 'string' && step ? step : null;
  }
  return { hubQueried, items };
}

// ---------------------------------------------------------------------------------------------------------------------
// Credentials

const CREDENTIAL_NAMES = new Set(['.git-credentials', '.netrc', '.npmrc', '.pypirc', '.claude.json', '.credentials.json',
  'machine-key', 'bootstrap-admin.key']);
const PI_AGENT_CREDENTIALS = new Set(['auth.json', 'models.json', 'mcp-auth.json', 'web-push.json']);

/** Whether a candidate (a relative POSIX path inside the workspace, scratch or a repository) is a credential file by name. */
export function isCredentialPath(rel) {
  const segs = rel.split('/');
  const base = segs[segs.length - 1];
  if (/\.(pem|key)$/i.test(base) || base === '.env' || base.startsWith('.env.')) return true;
  if (CREDENTIAL_NAMES.has(base) || /^id_(rsa|dsa|ecdsa|ed25519)/.test(base)) return true;
  if (segs.slice(0, -1).includes('.ssh')) return true;
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i] === '.config' && segs[i + 1] === 'gh') return true;
    if (segs[i] === '.config' && segs[i + 1] === 'polyforge' && /^cli.*\.toml$/.test(base)) return true;
    if (segs[i] === '.pi' && segs[i + 1] === 'agent' && PI_AGENT_CREDENTIALS.has(base)) return true;
  }
  const parent = segs[segs.length - 2];
  if (parent === '.claude' && (base === 'settings.json' || base === 'settings.local.json')) return true;
  if (parent === '.docker' && base === 'config.json') return true;
  return false;
}

function countFiles(dir) {
  let n = 0;
  const visit = d => {
    let names;
    try { names = readdirSync(d); } catch { return; }
    for (const name of names) {
      const st = lstatOrNull(join(d, name));
      if (st?.isDirectory()) visit(join(d, name));
      else if (st) n++;
    }
  };
  visit(dir);
  return n;
}

/** The credential files present on this machine, by name only (never opened). */
export function presentCredentials(ctx) {
  const found = [];
  const file = path => { if (lstatOrNull(path)) found.push({ path, reason: 'credential', count: null }); };
  const tree = path => { if (lstatOrNull(path)?.isDirectory()) found.push({ path, reason: 'credential', count: countFiles(path) }); else file(path); };
  const matching = (dir, test) => { try { for (const name of sortedNames(dir)) if (test(name)) file(join(dir, name)); } catch { /* absent */ } };
  const cells = (root, names) => { try { for (const cell of sortedNames(root)) for (const name of names) file(join(root, cell, name)); } catch { /* absent */ } };
  // a Cell's own credentials, in the data dir's root before the Cell layout and in cells/<profile>/ since (cellcfg/layout.go)
  const cellKeys = ['machine-key', 'step-agent/auth.json', 'step-agent/models.json', 'claude-config/settings.json', 'claude-config/.credentials.json'];
  for (const name of PI_AGENT_CREDENTIALS) file(join(ctx.piAgentDir, name));
  for (const name of ['.credentials.json', 'settings.json', 'settings.local.json']) file(join(ctx.claudeDir, name));
  file(join(ctx.home, '.claude.json'));
  matching(join(ctx.home, '.config', 'polyforge'), name => /^cli.*\.toml$/.test(name));
  cells(join(ctx.home, '.config', 'polyforge', 'cells'), ['machine-key']);
  tree(join(ctx.home, '.ssh'));
  tree(join(ctx.home, '.config', 'gh'));
  for (const name of ['.git-credentials', '.netrc', '.npmrc']) file(join(ctx.home, name));
  file(join(ctx.home, '.docker', 'config.json'));
  for (const name of cellKeys) file(join(ctx.dataDir, name));
  cells(join(ctx.dataDir, 'cells'), cellKeys);
  file(join(ctx.aihubDir, 'bootstrap-admin.key'));
  if (ctx.state) {
    file(join(dirname(ctx.aihubDir), '.issue', 'key'));
    // 设置 › Harness › Pi › 环境变量 (polyforge#326): the host keeps Pi's variables, a key among them perhaps.
    file(join(ctx.state, 'harness-env.json'));
  }
  return found;
}

/** What a credential file found here is for, by its place (never its content): [name, purpose]. */
function credentialKind(ctx, path) {
  const base = basename(path);
  if (isInside(ctx.piAgentDir, path)) return base === 'web-push.json' ? ['pi-web-push', 'Pi Web 的推送密钥'] : ['pi-provider', 'Pi 的模型服务登录'];
  if ((base === '.credentials.json' && isInside(ctx.claudeDir, path)) || base === '.claude.json') return ['claude', 'Claude Code 的登录'];
  if (isInside(ctx.claudeDir, path)) return ['claude-settings', 'Claude Code 的设置（settings.json 里可能有 key）'];
  if (base === '.ssh') return ['ssh', 'SSH 密钥（git 远端、登录别的机器）'];
  if (base === 'gh') return ['gh', 'GitHub CLI 的登录'];
  if (/^cli.*\.toml$/.test(base)) return ['aihub', 'pf 连接 AIHub 的 key'];
  if (base === '.git-credentials' || base === '.netrc') return ['git-https', 'git 走 https 时的用户名和 token'];
  if (base === '.npmrc') return ['npm', 'npm 源的 token'];
  if (base === 'config.json' && basename(dirname(path)) === '.docker') return ['docker-registry', '镜像仓库的登录'];
  if (base === 'bootstrap-admin.key' || base === 'key') return ['aihub-admin', '内置 AIHub 的管理员 key'];
  if (base === 'harness-env.json' && ctx.state && isInside(ctx.state, path)) return ['pi-env', 'Pi 的环境变量（可能含 key）'];
  return ['pf-cell', 'pf 的机器密钥和步骤代理的模型登录'];
}

// The host's rules for a declared credential (service/env-declaration.ts): a slug, and one line of 1–200 characters.
export const CREDENTIAL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const credentialPurposeOk = purpose => typeof purpose === 'string' && !!purpose.trim() && purpose.length <= 200 && !/[\x00-\x1f\x7f]/.test(purpose);

/**
 * The credentials the new host needs logged in again, by name and purpose only (v2): those the workspace's repositories
 * declare (`credentials` of <ws>/.repo/<name>/.polyforge/environment.json, format pf-environment/1), then the kinds of
 * credential file found on this machine. Nothing is opened but the declarations.
 */
export function credentialList(ctx, excluded) {
  const out = [];
  const seen = new Set();
  const add = (name, purpose, source) => { if (!seen.has(name)) { seen.add(name); out.push({ name, purpose, source }); } };
  const repoRoot = join(ctx.workspace, '.repo');
  for (const name of lstatOrNull(repoRoot)?.isDirectory() ? sortedNames(repoRoot) : []) {
    const doc = readSmallJson(join(repoRoot, name, '.polyforge', 'environment.json'));
    if (doc?.format !== 'pf-environment/1' || !Array.isArray(doc.credentials)) continue;
    for (const item of doc.credentials) {
      if (CREDENTIAL_NAME.test(item?.name ?? '') && credentialPurposeOk(item.purpose)) add(item.name, item.purpose, 'declared');
    }
  }
  for (const item of excluded) if (item.reason === 'credential') add(...credentialKind(ctx, item.path), 'found');
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// The environment snapshot (v2): what this machine has installed, for the new host to compare against

function runTool(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 20_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  return result.error || result.status !== 0 ? null : result;
}

const firstLine = result => {
  const text = (result?.stdout ?? '').trim() || (result?.stderr ?? '').trim();
  const line = text.split('\n')[0].trim();
  return line ? line.slice(0, 200) : null;
};
const strings = value => (Array.isArray(value) ? value.filter(item => typeof item === 'string') : []);
/** The version number in a tool's version line (`v24.1.0`, `go version go1.26.11 linux/amd64`, `2.1.0 (Claude Code)`). */
const versionOf = line => /(\d+(?:\.\d+)+[0-9A-Za-z.+_~-]*)/.exec(line ?? '')?.[1] ?? null;

/**
 * Read-only, in the shape the new host's rebuild page reads (pf-environment-snapshot/1, service/env-declaration.ts
 * parseSnapshot, which shows each beside its item as 「旧主机：<版本>」): `tools` — mise's installed versions by tool, and
 * node, go, python, rust and java by their own version line; `systemPackages` — dpkg's packages and versions;
 * `images` — each tagged container image by tag, id and repo digests (nothing else of an image's config); `harnesses`
 * — the pi and claude versions. `unavailable` names the commands that did not answer (the page ignores it).
 */
export function environmentSnapshot() {
  const unavailable = new Set();
  const run = (command, args) => { const result = runTool(command, args); if (!result) unavailable.add(command); return result; };
  const tools = {};
  const listed = run('mise', ['ls', '--installed', '--json']);
  try {
    if (listed) {
      for (const [name, rows] of Object.entries(JSON.parse(listed.stdout))) {
        const versions = Array.isArray(rows) ? rows.map(row => row?.version).filter(v => typeof v === 'string') : [];
        if (versions.length) tools[name] = versions;
      }
    }
  } catch { unavailable.add('mise'); }
  for (const [name, command, args] of [['node', 'node', ['--version']], ['go', 'go', ['version']], ['python', 'python3', ['--version']],
    ['rust', 'rustc', ['--version']], ['java', 'java', ['-version']]]) {
    const found = versionOf(firstLine(run(command, args)));
    if (found && !tools[name]?.includes(found)) tools[name] = [...(tools[name] ?? []), found];
  }
  const systemPackages = {};
  const dpkg = run('dpkg-query', ['-W', '-f=${Package}\t${Version}\n']);
  for (const line of dpkg ? lines(dpkg.stdout) : []) {
    const [name, ver] = line.split('\t');
    if (name && ver) systemPackages[name] = ver;
  }
  const images = [];
  const ids = run('docker', ['image', 'ls', '-q', '--no-trunc']);
  if (ids) {
    const unique = [...new Set(lines(ids.stdout))].slice(0, 500);
    try {
      for (const image of unique.length ? JSON.parse(runTool('docker', ['image', 'inspect', ...unique])?.stdout ?? '[]') : []) {
        for (const ref of strings(image.RepoTags)) images.push({ ref, id: String(image.Id), repoDigests: strings(image.RepoDigests) });
      }
    } catch { unavailable.add('docker'); }
  }
  const harnesses = {};
  for (const name of ['pi', 'claude']) {
    const found = versionOf(firstLine(run(name, ['--version'])));
    if (found) harnesses[name] = found;
  }
  return { format: SNAPSHOT_FORMAT, takenAt: new Date().toISOString(), tools, systemPackages, images, harnesses, unavailable: [...unavailable].sort() };
}

/** What probe tells about the snapshot: counts, which harnesses answered, which commands did not. */
const snapshotSummary = snap => ({ tools: Object.keys(snap.tools).length, systemPackages: Object.keys(snap.systemPackages).length, images: snap.images.length,
  harnesses: Object.keys(snap.harnesses).sort(), unavailable: snap.unavailable });

// ---------------------------------------------------------------------------------------------------------------------
// Walking

const memberPathOk = path => !!path && !path.startsWith('/') && !path.endsWith('/') && !path.includes('\\') &&
  !path.includes('\0') && !path.includes('�') && path.split('/').every(seg => seg && seg !== '.' && seg !== '..');

/**
 * Regular files under `root` (relative POSIX paths, sorted), skipping what `skip(rel, isDir)` names. Symlinks, special
 * files, unreadable entries and credential files go to `excluded` (labelled with `label(rel)`); `onDir(rel, abs)` may
 * return false to keep a directory out of the walk. Only a configured top-level root (`followRoot`) may itself be a link.
 */
function walkFiles(root, { excluded, label = rel => rel, skip = () => false, onDir = () => true, prefix = '', followRoot = false }) {
  const files = [];
  const visit = (abs, rel) => {
    let names;
    try { names = sortedNames(abs); }
    catch { excluded.push({ path: label(rel || '.'), reason: 'unreadable', count: null }); return; }
    for (const name of names) {
      const childAbs = join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      const st = lstatOrNull(childAbs);
      if (!st) { excluded.push({ path: label(childRel), reason: 'unreadable', count: null }); continue; }
      if (skip(childRel, st.isDirectory())) continue;
      if (st.isSymbolicLink()) { excluded.push({ path: label(childRel), reason: 'symlink', count: null }); continue; }
      if (st.isDirectory()) { if (onDir(childRel, childAbs) !== false) visit(childAbs, childRel); continue; }
      if (!st.isFile()) { excluded.push({ path: label(childRel), reason: 'special-file', count: null }); continue; }
      if (isCredentialPath(prefix + childRel)) { excluded.push({ path: label(childRel), reason: 'credential', count: null }); continue; }
      if (!memberPathOk(childRel)) { excluded.push({ path: label(childRel), reason: 'unsupported-name', count: null }); continue; }
      files.push({ abs: childAbs, rel: childRel, size: st.size, mtimeMs: st.mtimeMs });
    }
  };
  if ((followRoot ? statOrNull(root) : lstatOrNull(root))?.isDirectory()) visit(root, '');
  return files;
}

const sumSizes = files => files.reduce((n, f) => n + f.size, 0);
const isRepoClone = dir => { const st = lstatOrNull(join(dir, '.git')); return !!st && (st.isDirectory() || st.isFile()); };

// ---------------------------------------------------------------------------------------------------------------------
// Sessions

function readHead(path, limit = 1024 * 1024, raw = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buf = Buffer.alloc(Math.min(limit, fstatSync(fd).size));
    const n = buf.length ? readSync(fd, buf, 0, buf.length, 0) : 0;
    return raw ? buf.subarray(0, n) : buf.subarray(0, n).toString('utf8');
  } finally { closeSync(fd); }
}

function piHeader(path) {
  try {
    const first = readHead(path).split('\n', 1)[0];
    const header = JSON.parse(first);
    if (header?.type !== 'session' || typeof header.id !== 'string' || !header.id) return null;
    return header;
  } catch { return null; }
}

function claudeFacts(path) {
  let cwd = null, created = null, head = '';
  try { head = readHead(path); } catch { /* unreadable now: the add reports it */ }
  for (const line of head.split('\n')) {
    if (cwd && created) break;
    try {
      const value = JSON.parse(line);
      if (!cwd && typeof value?.cwd === 'string') cwd = value.cwd;
      if (!created && typeof value?.timestamp === 'string') created = value.timestamp;
    } catch { /* a partial or foreign line */ }
  }
  return { cwd, created };
}

function piWebIndex(ctx) {
  try {
    const raw = JSON.parse(readFileSync(join(ctx.piAgentDir, 'claude-sessions.json'), 'utf8'));
    const records = Array.isArray(raw?.sessions) ? raw.sessions : [];
    return new Map(records.filter(r => r && typeof r.id === 'string').map(r => [r.id, r]));
  } catch { return new Map(); }
}

/** User sessions: Pi's session store and Claude's projects dir. Step transcripts live under the data dir: counted only. */
export function collectSessions(ctx, excluded) {
  const sessions = [];
  const piRoot = join(ctx.piAgentDir, 'sessions');
  for (const file of walkFiles(piRoot, { excluded, label: rel => join(piRoot, rel), followRoot: true })) {
    const header = file.rel.endsWith('.jsonl') ? piHeader(file.abs) : null;
    if (!header) { excluded.push({ path: file.abs, reason: 'not-a-session', count: null }); continue; }
    sessions.push({
      kind: 'pi', id: header.id, abs: file.abs, path: `sessions/pi/${file.rel}`,
      cwd: typeof header.cwd === 'string' ? header.cwd : null,
      created: typeof header.timestamp === 'string' ? header.timestamp : null,
      mtimeMs: file.mtimeMs, size: file.size, sidecars: [], piWeb: null, station: null,
    });
  }
  const index = piWebIndex(ctx);
  const projects = join(ctx.claudeDir, 'projects');
  const projectDirs = statOrNull(projects)?.isDirectory() ? sortedNames(projects) : [];
  for (const enc of projectDirs) {
    const encAbs = join(projects, enc);
    const encSt = lstatOrNull(encAbs);
    if (!encSt?.isDirectory()) { excluded.push({ path: encAbs, reason: encSt?.isSymbolicLink() ? 'symlink' : 'not-a-session', count: null }); continue; }
    if (!memberPathOk(enc)) { excluded.push({ path: encAbs, reason: 'unsupported-name', count: null }); continue; }
    const names = sortedNames(encAbs);
    const ids = new Set();
    for (const name of names) {
      const abs = join(encAbs, name);
      const st = lstatOrNull(abs);
      const id = name.endsWith('.jsonl') ? name.slice(0, -6) : null;
      if (!id || !st?.isFile() || !CLAUDE_ID.test(id)) continue;
      ids.add(id);
      const facts = claudeFacts(abs);
      const sidecarRoot = join(encAbs, id);
      const sidecars = walkFiles(sidecarRoot, { excluded, label: rel => join(sidecarRoot, rel) }).map(f => ({
        abs: f.abs, path: `sessions/claude/projects/${enc}/${id}/${f.rel}`,
      }));
      sessions.push({
        kind: 'claude', id, abs, path: `sessions/claude/projects/${enc}/${name}`, cwd: facts.cwd, created: facts.created,
        mtimeMs: st.mtimeMs, size: st.size, sidecars, piWeb: index.get(id) ?? null, station: null,
      });
    }
    for (const name of names) {
      const abs = join(encAbs, name);
      const st = lstatOrNull(abs);
      if (ids.has(name.endsWith('.jsonl') ? name.slice(0, -6) : name)) continue;
      excluded.push({ path: abs, reason: st?.isSymbolicLink() ? 'symlink' : 'not-a-session', count: st?.isDirectory() ? countFiles(abs) : null });
    }
  }
  let stepTranscripts = 0;
  const cellRoot = join(ctx.dataDir, 'cells');
  const cells = lstatOrNull(cellRoot)?.isDirectory() ? sortedNames(cellRoot).map(cell => join(cellRoot, cell)) : [];
  for (const dir of [ctx.dataDir, ...cells].flatMap(root => [join(root, 'step-agent-sessions'), join(root, 'claude-config', 'projects')])) {
    if (!lstatOrNull(dir)?.isDirectory()) continue;
    const count = countFiles(dir);
    stepTranscripts += count;
    excluded.push({ path: dir, reason: 'step-transcripts', count });
  }
  return { sessions, stepTranscripts };
}

/**
 * A bare-metal pf's sessions of the exported workspace. The operator's Pi and Claude stores hold the sessions of every
 * directory: only those whose cwd lies in the workspace are this export's. A Claude session whose cwd is a capsule's
 * root (<ws>/capsules/<name>) is a step's — claude steps run there on the operator's ~/.claude (runtime/spawn.go,
 * claudespawn.go); pi steps keep theirs in the data dir's Cells, tasks keep none — and counts as a step transcript; a
 * session deeper in a capsule is the operator's own. Any other directory's session counts per store as
 * `other-workspace`, never listed, nor anything beside it (only exclusions inside a directory holding an exported
 * session are kept).
 */
export function collectHostSessions(ctx, excluded) {
  const seen = [];
  const { sessions: all, stepTranscripts: dataDirSteps } = collectSessions(ctx, seen);
  const stores = { pi: join(ctx.piAgentDir, 'sessions'), claude: join(ctx.claudeDir, 'projects') };
  const forms = path => (typeof path === 'string' && isAbsolute(path) ? [path, realOr(path)] : []);
  const capsules = join(ctx.workspace, 'capsules');
  const capsuleRoot = path => { const rel = relative(capsules, path); return !!rel && !isAbsolute(rel) && !rel.startsWith('..') && !rel.includes(sep); };
  let steps = 0;
  const other = { pi: 0, claude: 0 };
  const sessions = [];
  for (const session of all) {
    if (!forms(session.cwd).some(path => isInside(ctx.workspace, path))) other[session.kind]++;
    else if (session.kind === 'claude' && forms(session.cwd).some(capsuleRoot)) steps++;
    else sessions.push(session);
  }
  const dirs = [...new Set(sessions.map(session => dirname(session.abs)))].filter(dir => dir !== stores.pi && dir !== stores.claude);
  excluded.push(...seen.filter(item => item.reason === 'step-transcripts' || dirs.some(dir => isInside(dir, item.path))));
  if (steps) excluded.push({ path: stores.claude, reason: 'step-transcripts', count: steps });
  for (const kind of ['pi', 'claude']) if (other[kind]) excluded.push({ path: stores[kind], reason: 'other-workspace', count: other[kind] });
  return { sessions, stepTranscripts: dataDirSteps + steps };
}

const STATION_SESSION = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

/** Claude's transcript of a v0.3 session: `<claude>/projects/<enc>/<station id>.jsonl` (the station id is Claude's). */
function claudeTranscript(ctx, id) {
  const projects = join(ctx.claudeDir, 'projects');
  for (const enc of statOrNull(projects)?.isDirectory() ? sortedNames(projects) : []) {
    const abs = join(projects, enc, `${id}.jsonl`);
    if (lstatOrNull(join(projects, enc))?.isDirectory() && lstatOrNull(abs)?.isFile() && memberPathOk(enc)) return { enc, abs };
  }
  return null;
}

/**
 * A v0.3 host's sessions of the exported workspace: <state>/sessions/<uuid>/meta.json whose cwd lies inside it. A Pi
 * session's transcript is the one .jsonl of its runtime/ directory; a Claude session's is in the station HOME's
 * ~/.claude/projects. meta.json travels verbatim as `station`; history.jsonl (the station's own projection) does not.
 * Sessions of other workspaces are not this export's and are not listed; special kinds (workflow-author) are.
 */
export function collectStationSessions(ctx, excluded) {
  const root = join(ctx.state, 'sessions');
  const sessions = [];
  for (const name of statOrNull(root)?.isDirectory() ? sortedNames(root) : []) {
    const dir = join(root, name);
    if (!STATION_SESSION.test(name) || !lstatOrNull(dir)?.isDirectory()) continue;
    let meta;
    try { meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')); } catch { meta = null; }
    if (!meta || meta.id !== name || typeof meta.cwd !== 'string' || !isAbsolute(meta.cwd)) {
      excluded.push({ path: dir, reason: 'not-a-session', count: null });
      continue;
    }
    if (!isInside(ctx.workspace, meta.cwd)) continue;
    if (meta.kind !== undefined) { excluded.push({ path: dir, reason: 'session-kind', count: null }); continue; }
    const created = Number.isFinite(meta.createdAt) ? iso(meta.createdAt) : null;
    if (meta.harness === 'pi') {
      const runtime = join(dir, 'runtime');
      const files = statOrNull(runtime)?.isDirectory()
        ? sortedNames(runtime).filter(file => file.endsWith('.jsonl') && lstatOrNull(join(runtime, file))?.isFile() && memberPathOk(file)) : [];
      const header = files.length === 1 ? piHeader(join(runtime, files[0])) : null;
      if (!header) { excluded.push({ path: dir, reason: 'not-a-session', count: null }); continue; }
      const st = lstatSync(join(runtime, files[0]));
      sessions.push({ kind: 'pi', id: header.id, abs: join(runtime, files[0]), path: `sessions/pi/${name}/${files[0]}`,
        cwd: typeof header.cwd === 'string' ? header.cwd : meta.cwd, created: typeof header.timestamp === 'string' ? header.timestamp : created,
        mtimeMs: st.mtimeMs, size: st.size, sidecars: [], piWeb: null, station: meta });
    } else if (meta.harness === 'claude') {
      const found = claudeTranscript(ctx, name);
      if (!found) { excluded.push({ path: dir, reason: 'not-a-session', count: null }); continue; }
      const facts = claudeFacts(found.abs);
      const sidecarRoot = join(ctx.claudeDir, 'projects', found.enc, name);
      const sidecars = walkFiles(sidecarRoot, { excluded, label: rel => join(sidecarRoot, rel) })
        .map(file => ({ abs: file.abs, path: `sessions/claude/projects/${found.enc}/${name}/${file.rel}` }));
      const st = lstatSync(found.abs);
      sessions.push({ kind: 'claude', id: name, abs: found.abs, path: `sessions/claude/projects/${found.enc}/${name}.jsonl`,
        cwd: facts.cwd ?? meta.cwd, created: facts.created ?? created, mtimeMs: st.mtimeMs, size: st.size, sidecars, piWeb: null, station: meta });
    } else excluded.push({ path: dir, reason: 'not-a-session', count: null });
  }
  return { sessions, stepTranscripts: 0 };
}

// ---------------------------------------------------------------------------------------------------------------------
// Git

const GIT_SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false'];

function git(args, { cwd, allowFail = false, encoding = 'utf8' } = {}) {
  const result = spawnSync('git', [...GIT_SAFE, ...args], {
    cwd, encoding, maxBuffer: 1024 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
  if (result.error) throw new ExportError('git-failed', `git ${args[0]}: ${result.error.message}`, 1);
  if (result.status !== 0) {
    if (allowFail) return null;
    throw new ExportError('git-failed', `git ${args.join(' ')} failed (exit ${result.status})`, 1);
  }
  return result.stdout;
}

/** A remote URL without its secret part: http(s) loses the whole userinfo (tokens ride there), other schemes the password. */
export function stripUserinfo(url) {
  if (typeof url !== 'string') return '';
  const match = url.match(/^([a-z][a-z0-9+.-]*:\/\/)([^/@]*)@(.*)$/is);
  if (!match) return url;
  const [, scheme, userinfo, rest] = match;
  if (/^https?:\/\/$/i.test(scheme)) return `${scheme}${rest}`;
  const user = userinfo.split(':')[0];
  return user ? `${scheme}${user}@${rest}` : `${scheme}${rest}`;
}

function gitBytes(dir) {
  const out = git(['count-objects', '-v'], { cwd: dir, allowFail: true }) ?? '';
  const kib = key => Number(out.match(new RegExp(`^${key}: (\\d+)$`, 'm'))?.[1] ?? 0);
  return (kib('size') + kib('size-pack')) * 1024;
}

const lines = text => (text ?? '').split('\n').filter(Boolean);
const nul = text => (text ?? '').split('\0').filter(Boolean);

/**
 * A repository's facts (read-only git calls) and what of its history travels (v2): with a remote, a bundle of the commits
 * no remote-tracking ref reaches (every branch, the tags on such commits, and a detached HEAD); without one, the whole
 * history; nothing when every commit is on a remote. `bundleArgs` are the rev-list arguments of that bundle (null: no
 * bundle). Stashes never travel (a v2 bundle names branches and tags only): `stashes` counts them for the report. The
 * remote-tracking refs are trusted as they are: the export never fetches (it stays read-only on the old machine).
 */
export function inspectRepo(abs, rel, location, workspace = null) {
  const refs = lines(git(['for-each-ref', '--format=%(refname)'], { cwd: abs, allowFail: true }));
  const commit = git(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], { cwd: abs, allowFail: true })?.trim() || null;
  const hasHead = commit !== null;
  const symbolic = git(['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: abs, allowFail: true })?.trim() || null;
  const head = symbolic ?? commit;
  const remotes = lines(git(['config', '--get-regexp', '^remote\\..*\\.url$'], { cwd: abs, allowFail: true })).map(line => {
    const space = line.indexOf(' ');
    return { name: line.slice('remote.'.length, space).replace(/\.url$/, ''), url: stripUserinfo(line.slice(space + 1)) };
  });
  const branches = lines(git(['for-each-ref', '--format=%(refname:short)%00%(upstream:short)%00%(objectname)', 'refs/heads'], { cwd: abs, allowFail: true }))
    .map(line => {
      const [name, upstream, oid] = line.split('\0');
      const count = git(['rev-list', '--count', `refs/heads/${name}`, '--not', '--remotes', '--'], { cwd: abs, allowFail: true });
      return { name, upstream: upstream || null, unpushed: Number(count?.trim() ?? 0), commit: oid };
    });
  const detachedUnpushed = !symbolic && hasHead
    ? Number(git(['rev-list', '--count', 'HEAD', '--not', '--remotes', '--branches', '--'], { cwd: abs, allowFail: true })?.trim() ?? 0)
    : 0;
  const tagsUnpushed = refs.some(ref => ref.startsWith('refs/tags/'))
    ? Number(git(['rev-list', '--count', '--tags', '--not', '--remotes', '--'], { cwd: abs, allowFail: true })?.trim() ?? 0)
    : 0;
  // tags on commits no branch and no remote-tracking ref holds: offline, a pushed one and a never-pushed one look the
  // same, so they travel (in the bundle, with --tags) and are named with their size (owner ruling 12-06)
  const offBranchTags = { count: 0, bytes: 0 };
  if (tagsUnpushed > 0) {
    const loose = new Set(lines(git(['rev-list', '--tags', '--not', '--branches', '--remotes', '--'], { cwd: abs, allowFail: true })));
    if (loose.size) {
      const peeled = lines(git(['for-each-ref', '--format=%(objectname) %(*objectname)', 'refs/tags'], { cwd: abs, allowFail: true }));
      offBranchTags.count = peeled.filter(line => { const [oid, deref] = line.split(' '); return loose.has(deref || oid); }).length;
      const size = git(['rev-list', '--objects', '--disk-usage', '--tags', '--not', '--branches', '--remotes', '--'], { cwd: abs, allowFail: true });
      offBranchTags.bytes = size && /^\d+\s*$/.test(size) ? Number(size.trim()) : 0;
    }
  }
  const stashes = refs.includes('refs/stash') ? lines(git(['reflog', 'show', '--format=%H', 'refs/stash', '--'], { cwd: abs, allowFail: true })).length : 0;
  const status = git(['status', '--porcelain=v1', '-z', '--untracked-files=no'], { cwd: abs, allowFail: true }) ?? '';
  const untracked = nul(git(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: abs, allowFail: true }));
  const tracked = status.length > 0;
  const dirty = tracked || untracked.length > 0;
  const dir = name => { const out = git(['rev-parse', name], { cwd: abs, allowFail: true })?.trim(); return out ? realOr(resolve(abs, out)) : null; };
  const gitDir = dir('--git-dir');
  const commonDir = dir('--git-common-dir');
  // the other worktrees of this repository (the first entry of the list is this one), workspace-relative when inside it
  const ws = workspace ? realOr(workspace) : null;
  const worktrees = [];
  if (gitDir && gitDir === commonDir) {
    let entry = null;
    for (const line of [...lines(git(['worktree', 'list', '--porcelain'], { cwd: abs, allowFail: true })), 'worktree ']) {
      if (line.startsWith('worktree ')) {
        if (entry && entry.path !== realOr(abs)) worktrees.push({ path: ws && isInside(ws, entry.path) ? relative(ws, entry.path).split(sep).join('/') : entry.path, branch: entry.branch, commit: entry.commit });
        entry = { path: line.slice(9), branch: null, commit: null };
      } else if (line.startsWith('HEAD ') && entry) entry.commit = line.slice(5);
      else if (line.startsWith('branch refs/heads/') && entry) entry.branch = line.slice(18);
    }
  }
  let reason;
  if (!refs.length && !hasHead) reason = 'empty';
  else if (remotes.length === 0) reason = 'no-remote';
  else if (branches.some(b => b.unpushed > 0) || detachedUnpushed > 0 || tagsUnpushed > 0) reason = 'unpushed';
  else if (dirty) reason = 'dirty';
  else reason = 'all-pushed-clean';
  const bundleArgs = reason === 'no-remote' ? ['--all'] : reason === 'unpushed' ? ['--branches', ...(tagsUnpushed > 0 ? ['--tags'] : []), ...(detachedUnpushed > 0 ? ['HEAD'] : []), '--not', '--remotes'] : null;
  return { abs, path: rel, location, head, commit, hasHead, remotes, branches, worktrees, tracked, untracked, dirty, reason, detachedUnpushed, stashes, offBranchTags, of: null,
    gitDir, commonDir, linked: !!gitDir && !!commonDir && gitDir !== commonDir, bundleArgs, bundleScope: bundleArgs ? (reason === 'no-remote' ? 'all' : 'unpushed') : null, into: null };
}

/**
 * A repository under capsules/ or scratch/ (owner ruling ⑤): only its unpushed commits travel, never its worktree,
 * diff or untracked files. One bundle per repository (its git common dir), however many worktrees it has: a worktree of
 * a repository in OWNERS (the workspace's repositories, the capsule and scratch clones, then the first worktree of a
 * repository none of those is) has its branch in that one's bundle — `worktree`, `of` naming it, no bundle of its own —
 * unless it sits on a detached HEAD nothing else reaches. `into` is the workspace's .repo/<name> clone the import
 * fetches these commits into: the owner's (a .repo clone itself, else its `into`), else the one sharing a remote URL (or
 * whose directory is its remote).
 */
function placeRepo(repo, owners) {
  const main = repo.linked ? owners.find(m => m.commonDir === repo.commonDir && m.path !== repo.path) : null;
  const repoDirs = owners.filter(m => m.location === 'repo-dir');
  const local = url => { try { return realOr(url.startsWith('file://') ? fileURLToPath(url) : resolve(url)); } catch { return null; } };
  const into = main ? (main.location === 'repo-dir' ? main.path : main.into)
    : repoDirs.find(m => repo.remotes.some(r => m.remotes.some(x => x.url === r.url) || (isAbsolute(r.url) || r.url.startsWith('file://')) && local(r.url) === realOr(m.abs)))?.path ?? null;
  const out = { ...repo, into, tracked: false, untracked: [], worktrees: [] };
  if (main && repo.reason !== 'empty') {
    const detached = repo.detachedUnpushed > 0;
    return { ...out, of: main.path, reason: detached ? 'unpushed' : 'worktree', bundleArgs: detached ? ['HEAD', '--not', '--remotes', '--branches'] : null, bundleScope: detached ? 'unpushed' : null };
  }
  return out.reason === 'dirty' ? { ...out, reason: 'all-pushed-clean' } : out;
}

// Directories a repository search never descends into: what can be rebuilt, and git's own.
const searchPruned = name => name === '.git' || REBUILDABLE_DIRS.has(name) || LOG_DIRS.has(name);

/**
 * The repositories under capsules/ and scratch/, at most 8 levels deep. A repository is searched further: a capsule
 * directory is itself a repository (its chain) holding the task repositories under repos/<name>.
 */
export function findNestedRepos(ctx, outDir) {
  const found = [];
  const visit = (abs, rel, location, depth) => {
    let names;
    try { names = sortedNames(abs); } catch { return; }
    for (const name of names) {
      const childAbs = join(abs, name);
      const childRel = `${rel}/${name}`;
      if (searchPruned(name) || !lstatOrNull(childAbs)?.isDirectory()) continue;
      if (outDir && isInside(outDir, childAbs)) continue;
      if (/^scratch\/raw\/[^/]+$/.test(childRel) && EXPORT_BATCH.test(name)) continue;
      if (isRepoClone(childAbs)) found.push({ abs: childAbs, rel: childRel, location });
      if (depth < 8) visit(childAbs, childRel, location, depth + 1);
    }
  };
  for (const [top, location] of [['capsules', 'capsule'], ['scratch', 'scratch']]) {
    const root = join(ctx.workspace, top);
    if (lstatOrNull(root)?.isDirectory()) visit(root, top, location, 1);
  }
  return found;
}

/** The prerequisite commits a bundle names (its header's `-<oid>` lines): the receiving clone must already have them. */
function bundlePrerequisites(path) {
  const head = readHead(path, 4 * 1024 * 1024);
  const end = head.indexOf('\n\n');
  return (end >= 0 ? head.slice(0, end) : head).split('\n').map(line => /^-([0-9a-f]{40,64})/.exec(line)?.[1]).filter(Boolean);
}

/** The bytes a repository's bundle will take, about: the objects it carries as stored on disk. */
function bundleBytes(repo) {
  if (!repo.bundleArgs) return 0;
  const out = git(['rev-list', '--objects', '--disk-usage', ...repo.bundleArgs], { cwd: repo.abs, allowFail: true });
  return out && /^\d+\s*$/.test(out) ? Number(out.trim()) : gitBytes(repo.abs);
}

/** Repositories: the clones under .repo/ and any other directory of the workspace that carries a .git. */
export function collectWorkspace(ctx, excluded, outDir) {
  const ws = ctx.workspace;
  const outRel = outDir && isInside(ws, outDir) ? relative(ws, outDir).split(sep).join('/') : null;
  const repos = [];
  const files = [];
  if (lstatOrNull(join(ws, '.git'))) excluded.push({ path: join(ws, '.git'), reason: 'git-internals', count: null });
  const skip = rel => rel === '.git' || rel.endsWith('/.git') || rel === outRel;
  const onDir = (rel, abs) => {
    if (basename(abs) === EXPORT_DIR) { excluded.push({ path: abs, reason: 'export-output', count: null }); return false; }
    if (isRepoClone(abs)) repos.push({ abs, rel, location: 'nested' });
    return true;
  };
  files.push(...walkFiles(ws, {
    excluded, label: rel => join(ws, rel), onDir, followRoot: true,
    skip: (rel, isDir) => skip(rel) || (isDir && (rel === 'capsules' || rel === 'scratch' || rel === '.repo')),
  }));
  const repoRoot = join(ws, '.repo');
  if (lstatOrNull(repoRoot)?.isDirectory()) {
    for (const name of sortedNames(repoRoot)) {
      const abs = join(repoRoot, name);
      const rel = `.repo/${name}`;
      const st = lstatOrNull(abs);
      if (st?.isDirectory() && isRepoClone(abs)) { repos.push({ abs, rel, location: 'repo-dir' }); continue; }
      if (st?.isDirectory()) {
        files.push(...walkFiles(abs, { excluded, label: r => join(abs, r), onDir: (r, a) => onDir(`${rel}/${r}`, a), skip: r => skip(`${rel}/${r}`), prefix: `${rel}/` })
          .map(f => ({ ...f, rel: `${rel}/${f.rel}` })));
      } else if (st?.isSymbolicLink()) excluded.push({ path: abs, reason: 'symlink', count: null });
      else if (st?.isFile() && !isCredentialPath(rel)) files.push({ abs, rel, size: st.size, mtimeMs: st.mtimeMs });
      else if (st?.isFile()) excluded.push({ path: abs, reason: 'credential', count: null });
      else excluded.push({ path: abs, reason: 'special-file', count: null });
    }
  }
  repos.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { files, repos };
}

function isInside(root, path) {
  const rel = relative(root, path);
  return rel === '' || (!!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

// ---------------------------------------------------------------------------------------------------------------------
// Scratch

// What can be rebuilt never travels, whatever the user chose (owner 12-06, ruling ⑥): counted by reason, never packed.
const REBUILDABLE_DIRS = new Map(Object.entries({
  node_modules: 'dependencies', '.venv': 'dependencies', '.next': 'build-output', dist: 'build-output', build: 'build-output', target: 'build-output',
  'go-build': 'build-output', '.cache': 'cache', __pycache__: 'cache', '.gradle': 'cache', 'ms-playwright': 'cache',
  tmp: 'test-temp', '.tmp': 'test-temp', 'test-results': 'test-temp', 'playwright-report': 'test-temp',
}));
const REBUILDABLE_FILES = [[/\.(tar(\.[A-Za-z0-9]+)?|tgz|zst|img|apk|aab|dmg)$/i, 'archive'], [/\.log$/i, 'log']];
// Under a logs/ directory the raw output is rebuildable (`log`), but a report written there is not: these stay.
const LOG_DIRS = new Set(['logs']);
const REPORT_EXTENSIONS = new Set(['md', 'html', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf', 'drawio']);
// A scratch entry chosen as `docs` carries only these.
const DOC_EXTENSIONS = new Set(['md', 'html', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf', 'txt', 'csv', 'tsv', 'json', 'yaml', 'yml', 'toml', 'drawio']);
export const SCRATCH_MODES = Object.freeze(['full', 'docs']);
const isDoc = rel => { const name = rel.slice(rel.lastIndexOf('/') + 1); const dot = name.lastIndexOf('.'); return dot > 0 && DOC_EXTENSIONS.has(name.slice(dot + 1).toLowerCase()); };
const rebuildableFile = name => REBUILDABLE_FILES.find(([test]) => test.test(name))?.[1] ?? null;
const extension = name => { const dot = name.lastIndexOf('.'); return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''; };
/** A file's rebuildable reason by its path inside a scratch entry: its name, else raw output under a logs/ directory. */
const rebuildablePath = rel => {
  const name = rel.slice(rel.lastIndexOf('/') + 1);
  return rebuildableFile(name) ?? (rel.split('/').slice(0, -1).some(dir => LOG_DIRS.has(dir)) && !REPORT_EXTENSIONS.has(extension(name)) ? 'log' : null);
};

/** The rebuild_dir lines of the workspace's repositories (<ws>/.repo/<name>/.polyforge/capsule-gc.conf, repo-root relative). */
export function rebuildDirs(ctx) {
  const out = new Set();
  const repoRoot = join(ctx.workspace, '.repo');
  for (const name of lstatOrNull(repoRoot)?.isDirectory() ? sortedNames(repoRoot) : []) {
    let text = '';
    try { text = readFileSync(join(repoRoot, name, '.polyforge', 'capsule-gc.conf'), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      const dir = /^rebuild_dir=(.+)$/.exec(line.trim())?.[1];
      if (dir && memberPathOk(dir)) out.add(dir);
    }
  }
  return [...out];
}

/** Files, bytes and the newest mtime under a directory (links not followed). */
function usage(dir) {
  const out = { files: 0, bytes: 0, newest: 0 };
  const visit = d => {
    let names;
    try { names = readdirSync(d); } catch { return; }
    for (const name of names) {
      const st = lstatOrNull(join(d, name));
      if (st?.isDirectory()) visit(join(d, name));
      else if (st) { out.files++; out.bytes += st.size; out.newest = Math.max(out.newest, st.mtimeMs); }
    }
  };
  visit(dir);
  return out;
}

/** {files, bytes, reasons: {reason: {files, bytes}}} summed over tallies. */
function sumRebuildable(tallies) {
  const reasons = {};
  for (const tally of tallies) {
    for (const [reason, n] of Object.entries(tally)) {
      const r = (reasons[reason] ??= { files: 0, bytes: 0 });
      r.files += n.files;
      r.bytes += n.bytes;
    }
  }
  const all = Object.values(reasons);
  return { files: all.reduce((n, r) => n + r.files, 0), bytes: all.reduce((n, r) => n + r.bytes, 0), reasons: Object.fromEntries(Object.entries(reasons).sort()) };
}

/**
 * One scratch entry's walk: its files (each marked `doc` or not) and what was left out as rebuildable, by reason — a
 * rebuildable directory or file name, a logs/ directory's raw output (its reports stay), a repository inside (its unpushed commits travel with the repositories), a
 * directory a repository declares rebuildable (matched as a path suffix).
 */
function walkScratch(abs, id, dirs) {
  const rebuildable = {};
  const inside = [];
  let newest = 0;
  const tally = (reason, n) => {
    const r = (rebuildable[reason] ??= { files: 0, bytes: 0 });
    r.files += n.files;
    r.bytes += n.bytes;
    newest = Math.max(newest, n.newest);
  };
  if (isRepoClone(abs)) { tally('repository', usage(abs)); return { files: [], rebuildable, excluded: inside, newest }; }
  const skip = (rel, isDir) => {
    const name = rel.slice(rel.lastIndexOf('/') + 1);
    const childAbs = join(abs, rel);
    const reason = isDir ? (isRepoClone(childAbs) ? 'repository' : REBUILDABLE_DIRS.get(name) ?? (dirs.some(dir => rel === dir || rel.endsWith(`/${dir}`)) ? 'rebuild-dir' : null))
      : rebuildablePath(rel);
    if (!reason) return false;
    const st = isDir ? null : lstatOrNull(childAbs);
    tally(reason, isDir ? usage(childAbs) : { files: 1, bytes: st?.size ?? 0, newest: st?.mtimeMs ?? 0 });
    return true;
  };
  const files = walkFiles(abs, { excluded: inside, label: rel => join(abs, rel), prefix: `${id}/`, skip }).map(file => ({ ...file, doc: isDoc(file.rel) }));
  for (const file of files) newest = Math.max(newest, file.mtimeMs);
  return { files, rebuildable, excluded: inside, newest };
}

/**
 * Every scratch entry the user may choose: each child of a category, and each other top-level entry of scratch/. Each
 * answers both modes' size (`files`/`bytes` for full, `docs` for documents only), what is rebuildable in it, and the
 * suggested mode: documents only for a raw batch (ruling ⑥), else full.
 */
export function listScratch(ctx, excluded, outDir) {
  const root = join(ctx.workspace, 'scratch');
  const entries = [];
  if (!lstatOrNull(root)?.isDirectory()) return entries;
  const dirs = rebuildDirs(ctx);
  const now = Date.now();
  const add = (id, abs) => {
    const st = lstatOrNull(abs);
    if (!st) return;
    if (outDir && (abs === outDir || isInside(abs, outDir))) return;
    if (st.isSymbolicLink()) { excluded.push({ path: abs, reason: 'symlink', count: null }); return; }
    if (!st.isDirectory() && !st.isFile()) { excluded.push({ path: abs, reason: 'special-file', count: null }); return; }
    if (id.startsWith('raw/') && EXPORT_BATCH.test(id) && st.isDirectory()) { excluded.push({ path: abs, reason: 'export-output', count: null }); return; }
    if (!memberPathOk(id)) { excluded.push({ path: abs, reason: 'unsupported-name', count: null }); return; }
    let walk;
    if (st.isDirectory()) walk = walkScratch(abs, id, dirs);
    else {
      const reason = rebuildableFile(basename(abs));
      walk = reason ? { files: [], rebuildable: { [reason]: { files: 1, bytes: st.size } }, excluded: [], newest: st.mtimeMs }
        : { files: [{ abs, rel: '', size: st.size, mtimeMs: st.mtimeMs, doc: isDoc(id) }], rebuildable: {}, excluded: [], newest: st.mtimeMs };
    }
    // A batch's age is its newest file's (a directory's own mtime moves whenever an entry is added or removed).
    const newest = walk.newest || st.mtimeMs;
    const docs = walk.files.filter(file => file.doc);
    entries.push({ id, abs, kind: st.isDirectory() ? 'dir' : 'file', bytes: sumSizes(walk.files), files: walk.files.length,
      docs: { files: docs.length, bytes: sumSizes(docs) }, rebuildable: sumRebuildable([walk.rebuildable]), suggested: id.startsWith('raw/') ? 'docs' : 'full',
      newestMtime: iso(newest), ageDays: Math.max(0, Math.floor((now - newest) / 86_400_000)), walk });
  };
  for (const name of sortedNames(root)) {
    const abs = join(root, name);
    if (SCRATCH_CATEGORIES.includes(name) && lstatOrNull(abs)?.isDirectory()) {
      for (const child of sortedNames(abs)) add(`${name}/${child}`, join(abs, child));
    } else add(name, abs);
  }
  return entries;
}

// ---------------------------------------------------------------------------------------------------------------------
// The harness's local memory, user-level rules and skills (owner 12-04)

// The skills the station links from its Bundle (service/session-skills.ts bundledSkills): the new host brings its own,
// and a copy in ~/.claude/skills or ~/.pi/agent/skills would be the operator's own entry there, which the station keeps
// instead of linking its Bundle's (session-skills.ts SkillLink `kept`). The export kit installs as export-v02 too.
export const BUNDLE_SKILLS = Object.freeze(['polyforge', 'output-format', 'import-v02', 'export-v02']);
// Pi reads the first of its names that exists (AGENTS.override.md, AGENTS.md, …, CLAUDE.md): each one is an item.
const RULE_FILES = [['claude/AGENTS.md', 'claudeDir', 'AGENTS.md'], ['claude/CLAUDE.md', 'claudeDir', 'CLAUDE.md'],
  ['pi/AGENTS.override.md', 'piAgentDir', 'AGENTS.override.md'], ['pi/AGENTS.md', 'piAgentDir', 'AGENTS.md'], ['pi/CLAUDE.md', 'piAgentDir', 'CLAUDE.md']];

/** Claude Code's project directory name for a cwd, as the host's session import writes it (service/import-v02-sessions.ts). */
export function claudeProjectDir(cwd) {
  const name = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  if (name.length <= 200) return name;
  let hash = 0;
  for (let index = 0; index < cwd.length; index++) hash = (hash << 5) - hash + cwd.charCodeAt(index) | 0;
  return `${name.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

/**
 * The harness items the user chooses from one by one, like scratch (no default set): the workspace's Claude auto-memory
 * (`claude/memory`: <claude>/projects/<enc(workspace)>/memory/), the user-level rules (`claude/AGENTS.md`,
 * `claude/CLAUDE.md`, `pi/AGENTS.override.md`, `pi/AGENTS.md`, `pi/CLAUDE.md`) and the user's own skills (`claude/skills/<name>`, `pi/skills/<name>`). A link is
 * followed only onto another rules file or into a skills root; a skill named like a Bundle skill, a link elsewhere (a
 * Bundle's, the harness home's) and a loose file stay out. settings.json and the credential files are never items, and
 * every file inside an item passes the credential names too. Sorted by id; `root` is the item's place on this machine.
 */
export function listHarness(ctx, excluded) {
  const entries = [];
  const add = (id, kind, root, items) => { if (items.length) entries.push({ id, kind, root, items, files: items.length, bytes: sumSizes(items) }); };
  for (const ws of [...new Set([ctx.workspace, realOr(ctx.workspace)])]) {
    const enc = claudeProjectDir(ws);
    const dir = join(ctx.claudeDir, 'projects', enc, 'memory');
    if (!lstatOrNull(dir)?.isDirectory()) continue;
    add('claude/memory', 'memory', dir, walkFiles(dir, { excluded, label: rel => join(dir, rel), prefix: `.claude/projects/${enc}/memory/` }));
    break;
  }
  const plainRules = new Set(RULE_FILES.map(([, home, name]) => join(realOr(ctx[home]), name)).filter(path => lstatOrNull(path)?.isFile()));
  for (const [id, home, name] of RULE_FILES) {
    const abs = join(ctx[home], name);
    const st = lstatOrNull(abs);
    if (!st) continue;
    const src = st.isSymbolicLink() ? realOr(abs) : abs;
    if (st.isSymbolicLink() && !plainRules.has(src)) { excluded.push({ path: abs, reason: 'symlink', count: null }); continue; }
    const real = lstatOrNull(src);
    if (!real?.isFile()) { excluded.push({ path: abs, reason: 'special-file', count: null }); continue; }
    add(id, 'rules', abs, [{ abs: src, rel: name, size: real.size, mtimeMs: real.mtimeMs }]);
  }
  const stores = [['claude', join(ctx.claudeDir, 'skills'), '.claude/skills'], ['pi', join(ctx.piAgentDir, 'skills'), '.pi/agent/skills']];
  const skillRoots = stores.map(([, root]) => realOr(root));
  for (const [store, root, prefix] of stores) {
    if (!statOrNull(root)?.isDirectory()) continue;
    for (const name of sortedNames(root)) {
      const abs = join(root, name);
      const st = lstatOrNull(abs);
      if (!st) continue;
      if (BUNDLE_SKILLS.includes(name)) { excluded.push({ path: abs, reason: 'bundle-skill', count: null }); continue; }
      if (!memberPathOk(name)) { excluded.push({ path: abs, reason: 'unsupported-name', count: null }); continue; }
      let dir = abs;
      if (st.isSymbolicLink()) {
        dir = realOr(abs);
        if (!skillRoots.some(skills => dir !== skills && isInside(skills, dir)) || !lstatOrNull(dir)?.isDirectory()) {
          excluded.push({ path: abs, reason: 'skill-link', count: null });
          continue;
        }
      } else if (!st.isDirectory()) { excluded.push({ path: abs, reason: 'not-a-skill', count: null }); continue; }
      add(`${store}/skills/${name}`, 'skill', abs, walkFiles(dir, { excluded, label: rel => join(abs, rel), prefix: `${prefix}/${name}/` }));
    }
  }
  return entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** An item's package member for one of its files: harness/<id> for a rules file, harness/<id>/<rel> otherwise. */
const harnessMember = (item, file) => (item.kind === 'rules' ? `harness/${item.id}` : `harness/${item.id}/${file.rel}`);

// ---------------------------------------------------------------------------------------------------------------------
// The local AIHub

function openReadOnly(path) {
  return new DatabaseSync(path, { readOnly: true });
}

const placeholders = list => list.map(() => '?').join(',');
const count = (db, sql, ...args) => Number(db.prepare(sql).get(...args).n);

export function dbCounts(db) {
  return {
    projects: count(db, 'SELECT count(*) n FROM projects'),
    workItemsOpen: count(db, `SELECT count(*) n FROM work_items WHERE status IN (${placeholders(OPEN_STATUSES)})`, ...OPEN_STATUSES),
    workItemsClosed: count(db, `SELECT count(*) n FROM work_items WHERE status IN (${placeholders(CLOSED_STATUSES)})`, ...CLOSED_STATUSES),
    comments: count(db, 'SELECT count(*) n FROM wi_comments'),
    memoriesActive: count(db, "SELECT count(*) n FROM memories WHERE status = 'active'"),
    conversations: count(db, 'SELECT count(*) n FROM conversations'),
    messages: count(db, 'SELECT count(*) n FROM messages'),
  };
}

/** The mapped project's unfinished work items (the ones the import re-creates and may resume). */
export function openWorkItems(db, project) {
  const rows = db.prepare(`SELECT w.id, w.seq, p.name AS project, w.status, w.bundle_name FROM work_items w
    JOIN projects p ON p.id = w.project_id WHERE w.status IN (${placeholders(OPEN_STATUSES)}) ORDER BY p.name, w.seq`).all(...OPEN_STATUSES);
  // CASE fixes the evaluation order: json_type on a payload that is not JSON would raise.
  const step = db.prepare(`SELECT step FROM (SELECT id, CASE WHEN json_valid(payload) THEN
    CASE WHEN json_type(payload, '$.step') = 'text' THEN json_extract(payload, '$.step') END END AS step FROM wi_events WHERE work_item_id = ?) WHERE step IS NOT NULL ORDER BY id DESC LIMIT 1`);
  const mine = rows.filter(row => project === null || row.project === project);
  return {
    open: mine.map(row => ({
      id: row.id, slug: `${row.project}#${row.seq}`, status: currentStatus(row.status, row.bundle_name ?? null), lane: row.bundle_name ?? null,
      step: step.get(row.id)?.step ?? null,
    })),
    otherProjectsOpen: rows.length - mine.length,
  };
}

const parsedJson = text => {
  if (text === null || text === undefined) return null;
  try { return JSON.parse(text); } catch { return text; }
};

/** The record files, in package order: name in manifest `records.files` → the category that carries it. */
const RECORD_FILES = [['projects', null], ['users', null], ['workItems', 'work-items'], ['dependencies', 'work-items'],
  ['comments', 'work-items'], ['events', 'work-items'], ['notes', 'work-items'], ['memories', 'memories'], ['conversations', 'messages'], ['messages', 'messages']];
export const recordPath = name => `records/${name.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}.jsonl`;
export const RECORDS_SCHEMA_PATH = 'records/schema.json';

// records/schema.json's field catalogue: [name, type, nullable, meaning], in the order every record carries its keys.
// Types: string, integer, array / object (a stored JSON column, parsed; the stored text when it is not JSON),
// json (any stored JSON value, likewise), string[] (built here, never stored).
const F = (name, type, nullable, meaning) => ({ name, type, nullable, meaning });
const TIME = '时间（AIHub 存的 ISO-8601 文本）';
export const RECORD_FIELDS = {
  projects: [F('id', 'string', false, '原项目 id'), F('name', 'string', false, '项目名（其他记录的 project 字段引用它）'),
    F('status', 'string', false, 'active 或 deactivated'), F('repos', 'array', false, '项目的仓库清单（库里的 JSON 原样解析）')],
  users: [F('id', 'string', false, '原用户 id（只含被其他记录引用的用户）'), F('display_name', 'string', false, '显示名'),
    F('kind', 'string', false, 'human 或 machine')],
  workItems: [F('id', 'string', false, '原工单 id'), F('project', 'string', false, '所属项目名'), F('seq', 'integer', false, '项目内编号（slug = project#seq）'),
    F('goal', 'string', false, '目标（标题）'), F('content', 'string', true, '正文'), F('parent_id', 'string', true, '父工单 id'),
    F('status', 'string', false, 'the source AIHub\'s own word: draft/needs_owner/ready/running/paused/parked/wrapping/done/failed/canceled (queued/blocked/wrapped from an older one)'), F('priority', 'string', false, 'low/normal/high/urgent'),
    F('milestone', 'string', true, '里程碑'), F('labels', 'array', false, '标签'), F('attrs', 'object', false, '属性（嵌套对象）'),
    F('reporter', 'string', false, '创建者用户 id'), F('assignee', 'string', true, '指派用户 id'), F('waiting_on', 'string', true, '等待对象'),
    F('bundle_name', 'string', true, 'lane（执行方案）名；null = 登记工单'), F('repo_inventory', 'json', true, '创建时冻结的仓库清单；null = 不限'),
    F('step', 'string', true, '当前步：该工单最后一条带 step 的事件里的值'), F('created_at', 'string', false, `创建${TIME}`),
    F('updated_at', 'string', false, `更新${TIME}`), F('closed_at', 'string', true, `关闭${TIME}`)],
  dependencies: [F('blocking_wi_id', 'string', false, '阻塞方工单 id'), F('blocked_wi_id', 'string', false, '被阻塞工单 id'),
    F('kind', 'string', false, 'blocks/supersedes/related'), F('created_at', 'string', false, `建立${TIME}`)],
  comments: [F('seq', 'integer', false, '全库插入顺序'), F('id', 'string', false, '原评论 id'), F('work_item_id', 'string', false, '所属工单 id'),
    F('author', 'string', false, '作者用户 id'), F('body', 'string', false, '评论正文'), F('reply_to', 'string', true, '回复的评论 id'),
    F('created_at', 'string', false, `发表${TIME}`)],
  events: [F('id', 'integer', false, '全库事件序号'), F('work_item_id', 'string', false, '所属工单 id'), F('created_at', 'string', false, `发生${TIME}`),
    F('actor', 'string', true, '触发者用户 id'), F('event_type', 'string', false, '事件类型'), F('payload', 'json', false, '事件内容（JSON 解析后；非 JSON 时为原文）')],
  notes: [F('id', 'string', false, '原运行记录 id'), F('work_item_id', 'string', false, '所属工单 id'),
    F('kind', 'string', false, 'decision/question/notice/out_of_scope/risk'), F('title', 'string', false, '一行标题'), F('body', 'string', false, '理由'),
    F('evidence', 'string', false, '证据'), F('step', 'string', false, '记录时的步骤'), F('round', 'integer', false, '步骤的轮次'),
    F('spawn', 'integer', false, '派发序号'), F('machine_id', 'string', false, '会话所在机器'), F('noted_at', 'string', false, `记录${TIME}（主机的时间戳）`),
    F('created_at', 'string', false, `写入${TIME}`),
    F('state', 'string', false, 'open/handled/follow_up/dropped（旧库还可能有 pending/agreed/disagreed/deferred）'), F('mark_reason', 'string', true, '收尾标记的理由'),
    F('marked_at', 'string', true, `收尾标记${TIME}`), F('resolution_reason', 'string', true, '处理结论的理由'),
    F('resolved_by', 'string', true, '处理人用户 id'), F('resolved_at', 'string', true, `处理${TIME}`),
    F('resolved_basis', 'string', true, 'reporter/maintainer/admin'), F('followup_wi_id', 'string', true, '不同意时建的后续工单 id'),
    F('defer_milestone', 'string', true, '延后到的里程碑'), F('defer_wi_id', 'string', true, '延后到的工单 id')],
  memories: [F('id', 'string', false, '原记忆 id'), F('project', 'string', false, '所属项目名'), F('owner_user_id', 'string', false, '作者用户 id'),
    F('work_item_id', 'string', true, '关联工单 id'), F('type', 'string', false, '记忆类型（如 doc.design、fact.x）'), F('title', 'string', true, '标题'),
    F('visibility', 'string', false, '可见范围'), F('tags', 'array', false, '标签'), F('related', 'array', false, '相关记忆 id'),
    F('content', 'string', true, '库里存的整篇文档（含 frontmatter）'), F('content_sha', 'string', false, 'content 的 sha256'),
    F('writer_kind', 'string', true, 'session 或 step；早于 v0.2.3 的为 null'), F('writer_details', 'json', true, '写入者详情'),
    F('created_at', 'string', false, `创建${TIME}`), F('updated_at', 'string', false, `更新${TIME}`)],
  conversations: [F('id', 'string', false, '原会话 id'), F('kind', 'string', false, 'direct 或 group（v0.3）'), F('name', 'string', true, '群组名（只有 v0.3 的 group 有）'),
    F('created_at', 'string', false, `创建${TIME}`), F('members', 'string[]', false, '成员用户 id')],
  messages: [F('seq', 'integer', false, '全库消息序号'), F('id', 'string', false, '原消息 id'), F('conversation_id', 'string', false, '所属会话 id'),
    F('sender_id', 'string', false, '发送者用户 id'), F('text', 'string', false, '消息正文'), F('about_wi', 'string', true, '相关工单 id'),
    F('reply_to', 'string', true, '回复的消息 id'), F('created_at', 'string', false, `发送${TIME}`)],
};

/** The tables each record file is read from (their DDL goes into records/schema.json). */
const RECORD_TABLES = { projects: ['projects'], users: ['users'], workItems: ['work_items'], dependencies: ['wi_dependencies'],
  comments: ['wi_comments'], events: ['wi_events'], notes: ['wi_notes'], memories: ['memories'], conversations: ['conversations', 'conversation_members'], messages: ['messages'] };

// deploy/sql/<version>/probe.sql, verbatim (v0.2.x at tag v0.2.4, v0.3.0 at G HEAD): 0 = the version is applied.
const SCHEMA_PROBES = [
  ['v0.2.1', `SELECT 1 - (SELECT COUNT(*) FROM pragma_table_info('projects') WHERE name='status')`],
  ['v0.2.3', `SELECT 2 - (SELECT COUNT(*) FROM pragma_table_info('memories') WHERE name IN ('writer_kind','writer_details'))`],
  ['v0.2.4', `SELECT (SELECT COUNT(*) FROM work_items WHERE json_type(attrs, '$."split.origin"') IS NOT NULL OR json_type(attrs, '$."split.unit"') IS NOT NULL)
     + (3 - (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('leases', 'lease_waiters', 'repo_aliases')))`],
  ['v0.3.0', `SELECT CASE WHEN (SELECT COUNT(*) FROM pragma_table_info('conversations') WHERE name IN ('name','created_by')) = 2 THEN 0 ELSE 1 END`],
];

/**
 * The AIHub's data as contract records (pf-v02-records/1: the v0.2.4 column names; `project` is the project's name; the
 * JSON columns parsed — a value that is not JSON stays the stored string). Everything is read inside ONE read-only
 * transaction on the live database: in WAL mode that is one consistent snapshot, the service's writes neither wait nor
 * show. `between` runs after the first read (the snapshot test).
 */
export function readAihub(dbPath, want, { between = () => {} } = {}) {
  const db = openReadOnly(dbPath);
  try {
    db.exec('BEGIN');
    const all = (sql, ...args) => db.prepare(sql).all(...args).map(row => ({ ...row }));
    const columns = table => new Set(all('SELECT name FROM pragma_table_info(?)', table).map(row => row.name));
    const projectRows = all('SELECT id, name, status, repos FROM projects ORDER BY name');
    between();
    const names = new Map(projectRows.map(row => [row.id, row.name]));
    const users = new Set();
    const user = id => { if (typeof id === 'string' && id) users.add(id); return id ?? null; };
    const out = Object.fromEntries(RECORD_FILES.map(([name]) => [name, null]));
    out.projects = projectRows.map(row => ({ id: row.id, name: row.name, status: row.status, repos: parsedJson(row.repos) }));
    if (want.has('work-items')) {
      const events = all('SELECT id, work_item_id, created_at, actor, event_type, payload FROM wi_events ORDER BY id')
        .map(row => ({ ...row, actor: user(row.actor), payload: parsedJson(row.payload) }));
      const step = new Map();
      for (const event of events) if (typeof event.payload?.step === 'string' && event.payload.step) step.set(event.work_item_id, event.payload.step);
      out.workItems = all(`SELECT w.id, w.project_id, w.seq, w.goal, w.content, w.parent_id, w.status, w.priority, w.milestone, w.labels, w.attrs,
        w.reporter, w.assignee, w.waiting_on, w.bundle_name, w.repo_inventory, w.created_at, w.updated_at, w.closed_at
        FROM work_items w JOIN projects p ON p.id = w.project_id ORDER BY p.name, w.seq`).map(({ project_id: projectId, ...row }) => ({
        id: row.id, project: names.get(projectId), seq: row.seq, goal: row.goal, content: row.content, parent_id: row.parent_id, status: row.status,
        priority: row.priority, milestone: row.milestone, labels: parsedJson(row.labels), attrs: parsedJson(row.attrs), reporter: user(row.reporter),
        assignee: user(row.assignee), waiting_on: row.waiting_on, bundle_name: row.bundle_name, repo_inventory: parsedJson(row.repo_inventory),
        step: step.get(row.id) ?? null, created_at: row.created_at, updated_at: row.updated_at, closed_at: row.closed_at }));
      out.dependencies = all('SELECT blocking_wi_id, blocked_wi_id, kind, created_at FROM wi_dependencies ORDER BY created_at, blocking_wi_id, blocked_wi_id, kind');
      out.comments = all('SELECT seq, id, work_item_id, author, body, reply_to, created_at FROM wi_comments ORDER BY seq')
        .map(row => ({ ...row, author: user(row.author) }));
      out.events = events;
      // a store from before run notes has no table, and its package no notes file; a store whose notes take no
      // person's conclusion (deploy/sql/v0.3.16) exports those fields empty
      const noteColumns = columns('wi_notes');
      if (noteColumns.size) {
        const concluded = ['resolution_reason', 'resolved_by', 'resolved_at', 'resolved_basis', 'followup_wi_id', 'defer_milestone', 'defer_wi_id']
          .map(name => noteColumns.has(name) ? name : `NULL AS ${name}`).join(', ');
        out.notes = all(`SELECT id, work_item_id, kind, title, body, evidence, step, round, spawn, machine_id, noted_at, created_at, state, mark_reason,
          marked_at, ${concluded}
          FROM wi_notes ORDER BY noted_at, id`).map(row => ({ ...row, resolved_by: user(row.resolved_by) }));
      }
    }
    if (want.has('memories')) {
      const writer = columns('memories').has('writer_kind');
      out.memories = all(`SELECT id, project_id, owner_user_id, work_item_id, type, title, visibility, tags, related, content, content_sha,
        ${writer ? 'writer_kind, writer_details' : 'NULL AS writer_kind, NULL AS writer_details'}, created_at, updated_at
        FROM memories WHERE status = 'active' ORDER BY created_at, id`).map(row => ({
        id: row.id, project: names.get(row.project_id), owner_user_id: user(row.owner_user_id), work_item_id: row.work_item_id, type: row.type,
        title: row.title, visibility: row.visibility, tags: parsedJson(row.tags), related: parsedJson(row.related), content: row.content,
        content_sha: row.content_sha, writer_kind: row.writer_kind, writer_details: parsedJson(row.writer_details), created_at: row.created_at,
        updated_at: row.updated_at }));
    }
    if (want.has('messages')) {
      // v0.3 added group conversations (kind 'group', a name); a v0.2.4 database has direct ones only.
      const named = columns('conversations').has('name');
      const members = new Map();
      for (const row of all('SELECT conversation_id, user_id FROM conversation_members ORDER BY conversation_id, user_id')) {
        if (!members.has(row.conversation_id)) members.set(row.conversation_id, []);
        members.get(row.conversation_id).push(user(row.user_id));
      }
      out.conversations = all(`SELECT id, kind, ${named ? 'name' : 'NULL AS name'}, created_at FROM conversations ORDER BY created_at, id`)
        .map(row => ({ ...row, members: members.get(row.id) ?? [] }));
      out.messages = all('SELECT seq, id, conversation_id, sender_id, text, about_wi, reply_to, created_at FROM messages ORDER BY seq')
        .map(row => ({ ...row, sender_id: user(row.sender_id) }));
    }
    out.users = all('SELECT id, display_name, kind FROM users ORDER BY id').filter(row => users.has(row.id));
    // The source's schema, from the same snapshot: the exported tables' DDL as stored, and which deploy/sql versions the
    // probes find applied (a probe that cannot run counts as not applied); the data dir's schema.json when there is one.
    const tables = RECORD_FILES.filter(([name]) => out[name]).flatMap(([name]) => RECORD_TABLES[name]);
    const ddl = Object.fromEntries(all(`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders(tables)}) ORDER BY name`, ...tables)
      .map(row => [row.name, row.sql]));
    const probed = Object.fromEntries(SCHEMA_PROBES.map(([version, sql]) => {
      try { return [version, Object.values(db.prepare(sql).get())[0] === 0]; } catch { return [version, false]; }
    }));
    db.exec('COMMIT');
    const recorded = readSmallJson(join(dirname(dbPath), 'schema.json'))?.versions;
    out.schemaSource = { tables: ddl, schemaVersions: { probed, recorded: Array.isArray(recorded) && recorded.every(v => typeof v === 'string') ? recorded : null } };
    return out;
  } finally { db.close(); }
}

function capsuleRepo(ctx, wiId) {
  return join(ctx.aihubDir, 'git', `${wiId}.git`);
}

function capsuleFacts(ctx, wiId) {
  const dir = capsuleRepo(ctx, wiId);
  if (!WI_ID.test(wiId) || !lstatOrNull(dir)?.isDirectory()) return { exists: false, refs: 0, bytes: 0 };
  const refs = lines(git(['--git-dir', dir, 'for-each-ref', '--format=%(refname)'], { allowFail: true })).length;
  return { exists: true, refs, bytes: gitBytes(dir) };
}

// ---------------------------------------------------------------------------------------------------------------------
// tar (the package's subset, the same in v1 and v2: ustar headers, typeflag 0 and x only)

function octal(block, offset, length, value) {
  const digits = value.toString(8).padStart(length - 1, '0');
  if (digits.length > length - 1) throw new Error(`tar: ${value} does not fit ${length - 1} octal digits`);
  block.write(`${digits}\0`, offset, length, 'latin1');
}

function ustar(name, size, mode, mtime, type) {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, 'utf8');
  octal(block, 100, 8, mode);
  octal(block, 108, 8, 0);
  octal(block, 116, 8, 0);
  octal(block, 124, 12, size);
  octal(block, 136, 12, mtime);
  block.fill(0x20, 148, 156);
  block.write(type, 156, 1, 'latin1');
  block.write('ustar\0', 257, 6, 'latin1');
  block.write('00', 263, 2, 'latin1');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1');
  return block;
}

export function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  const bodyLength = Buffer.byteLength(body);
  let total = bodyLength + String(bodyLength).length;
  if (String(total).length !== String(bodyLength).length) total = bodyLength + String(total).length;
  return Buffer.from(`${total}${body}`, 'utf8');
}

const MAX_USTAR_SIZE = 0o77777777777;
const padding = size => (512 - (size % 512)) % 512;

/** The header blocks of one regular-file member (a pax `x` header first when the path or the size needs one). */
export function headerBlocks(path, size, mode, mtime) {
  const longName = Buffer.byteLength(path) > 100 || /[^\x20-\x7e]/.test(path);
  const bigSize = size > MAX_USTAR_SIZE;
  const blocks = [];
  if (longName || bigSize) {
    const data = Buffer.concat([...(longName ? [paxRecord('path', path)] : []), ...(bigSize ? [paxRecord('size', String(size))] : [])]);
    blocks.push(ustar(`PaxHeaders/${createHash('sha256').update(path).digest('hex').slice(0, 32)}`, data.length, 0o644, mtime, 'x'));
    blocks.push(data, Buffer.alloc(padding(data.length)));
  }
  const name = longName ? `pf-long-name-${createHash('sha256').update(path).digest('hex').slice(0, 32)}` : path;
  blocks.push(ustar(name, bigSize ? 0 : size, mode, mtime, '0'));
  return blocks;
}

/** Writes members into a file descriptor, hashing each member's content; the end-of-archive blocks are not written. */
class TarBody {
  constructor(fd) { this.fd = fd; this.entries = []; }
  write(buffer) { for (let off = 0; off < buffer.length;) off += writeSync(this.fd, buffer, off, buffer.length - off); }

  /**
   * Adds `abs` as `path`. `jsonl`: only the complete lines present now (a live session may be mid-append).
   * `optional`: a user file that vanished or stopped being a regular file since the walk answers null (nothing written).
   */
  addFile(path, abs, kind, { jsonl = false, optional = false } = {}) {
    if (!memberPathOk(path)) throw new ExportError('internal', `bad member path ${path}`, 1);
    let fd;
    try { fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) {
      if (optional && (error.code === 'ENOENT' || error.code === 'ELOOP')) return null;
      throw error;
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) {
        if (optional) return null;
        throw new ExportError('source-changed', `${abs} is no longer a regular file`, 4);
      }
      const size = jsonl ? completeLinesEnd(fd, st.size) : st.size;
      const mtime = Math.floor(st.mtimeMs / 1000);
      for (const block of headerBlocks(path, size, st.mode & 0o111 ? 0o755 : 0o644, mtime)) this.write(block);
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(CHUNK);
      for (let pos = 0; pos < size;) {
        const n = readSync(fd, buffer, 0, Math.min(CHUNK, size - pos), pos);
        if (n === 0) throw new ExportError('source-changed', `${abs} shrank during the export; run build again`, 4);
        hash.update(buffer.subarray(0, n));
        this.write(buffer.subarray(0, n));
        pos += n;
      }
      this.write(Buffer.alloc(padding(size)));
      const entry = { path, size, sha256: hash.digest('hex'), kind };
      this.entries.push(entry);
      return { ...entry, truncated: size < st.size, mtimeMs: st.mtimeMs };
    } finally { closeSync(fd); }
  }
}

function completeLinesEnd(fd, size) {
  const window = 64 * 1024;
  const buffer = Buffer.allocUnsafe(window);
  for (let end = size; end > 0;) {
    const start = Math.max(0, end - window);
    const n = readSync(fd, buffer, 0, end - start, start);
    const at = buffer.subarray(0, n).lastIndexOf(0x0a);
    if (at >= 0) return start + at + 1;
    end = start;
  }
  return 0;
}

/** Streaming reader of the subset above, checking the package against its own manifest. */
class PackageChecker {
  constructor() {
    this.header = Buffer.alloc(0);
    this.state = 'header';
    this.index = 0;
    this.zeroBlocks = 0;
    this.pax = null;
    this.manifest = null;
  }

  push(chunk) {
    let off = 0;
    while (off < chunk.length) {
      if (this.state === 'data') {
        const take = Math.min(this.remaining, chunk.length - off);
        this.feed(chunk.subarray(off, off + take));
        this.remaining -= take;
        off += take;
        if (this.remaining === 0) { this.finishMember(); this.state = this.pad ? 'pad' : 'header'; }
      } else if (this.state === 'pad') {
        const take = Math.min(this.pad, chunk.length - off);
        this.pad -= take;
        off += take;
        if (this.pad === 0) this.state = 'header';
      } else {
        const take = Math.min(512 - this.header.length, chunk.length - off);
        this.header = Buffer.concat([this.header, chunk.subarray(off, off + take)]);
        off += take;
        if (this.header.length === 512) { const block = this.header; this.header = Buffer.alloc(0); this.onHeader(block); }
      }
    }
  }

  onHeader(block) {
    if (block.every(byte => byte === 0)) { this.zeroBlocks++; this.state = 'end'; return; }
    if (this.state === 'end') throw new Error('data after the end-of-archive blocks');
    const stored = parseInt(block.subarray(148, 156).toString('latin1').replace(/\0.*$/s, '').trim(), 8);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i];
    if (stored !== sum) throw new Error('tar header checksum mismatch');
    if (block.subarray(257, 263).toString('latin1') !== 'ustar\0') throw new Error('not a ustar header');
    const field = (o, l) => block.subarray(o, o + l).toString('utf8').replace(/\0.*$/s, '');
    const type = String.fromCharCode(block[156]);
    let size = parseInt(field(124, 12).trim() || '0', 8);
    if (type === 'x') {
      if (this.pax || size > 64 * 1024) throw new Error('bad pax header');
      this.begin({ kind: 'pax', size });
      return;
    }
    if (type !== '0') throw new Error(`unsupported tar typeflag ${JSON.stringify(type)}`);
    const pax = this.pax ?? {};
    this.pax = null;
    if (pax.size !== undefined) size = Number(pax.size);
    const prefix = field(345, 155);
    const path = pax.path ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    this.begin({ kind: 'member', path, size });
  }

  begin(member) {
    this.member = member;
    this.remaining = member.size;
    this.pad = padding(member.size);
    if (member.kind === 'pax') this.chunks = [];
    else if (this.index === 0) {
      if (member.path !== 'manifest.json') throw new Error(`the first member is ${member.path}, not manifest.json`);
      if (member.size > MANIFEST_LIMIT) throw new Error('manifest.json is too large');
      this.chunks = [];
    } else {
      const expected = this.manifest.entries[this.index - 1];
      if (!expected) throw new Error(`member ${member.path} is not in the manifest`);
      if (expected.path !== member.path || expected.size !== member.size) throw new Error(`member ${this.index} is ${member.path} (${member.size} B), the manifest says ${expected.path} (${expected.size} B)`);
      this.hash = createHash('sha256');
    }
    this.state = 'data';
    if (member.size === 0) { this.finishMember(); this.state = this.pad ? 'pad' : 'header'; }
  }

  feed(data) {
    if (this.chunks) this.chunks.push(Buffer.from(data));
    else this.hash.update(data);
  }

  finishMember() {
    const member = this.member;
    if (member.kind === 'pax') {
      const pax = {};
      const data = Buffer.concat(this.chunks);
      this.chunks = null;
      for (let at = 0; at < data.length;) {
        const space = data.indexOf(0x20, at);
        const length = Number(data.subarray(at, space).toString('latin1'));
        if (space < 0 || !Number.isInteger(length) || length <= space - at + 2 || at + length > data.length || data[at + length - 1] !== 0x0a) {
          throw new Error('bad pax record');
        }
        const record = data.subarray(space + 1, at + length - 1).toString('utf8');
        const eq = record.indexOf('=');
        if (eq <= 0) throw new Error('bad pax record');
        pax[record.slice(0, eq)] = record.slice(eq + 1);
        at += length;
      }
      this.pax = pax;
      return;
    }
    if (this.index === 0) {
      this.manifest = JSON.parse(Buffer.concat(this.chunks).toString('utf8'));
      this.chunks = null;
      if (this.manifest?.format !== FORMAT || !Array.isArray(this.manifest.entries)) throw new Error(`manifest.json is not ${FORMAT}`);
    } else {
      const expected = this.manifest.entries[this.index - 1];
      if (this.hash.digest('hex') !== expected.sha256) throw new Error(`sha256 mismatch for ${member.path}`);
      this.hash = null;
    }
    this.index++;
  }

  finish() {
    if (this.state !== 'end' || this.zeroBlocks < 2 || this.header.length) throw new Error('the archive is truncated');
    if (this.index - 1 !== this.manifest.entries.length) throw new Error(`the archive holds ${this.index - 1} members, the manifest lists ${this.manifest.entries.length}`);
  }
}

/** Reads the package back: its sha256, and every member against the manifest (order, paths, sizes, sha256). */
export async function verifyPackage(path) {
  const hash = createHash('sha256');
  const checker = new PackageChecker();
  await pipeline(
    createReadStream(path),
    new Transform({ transform(chunk, _enc, done) { hash.update(chunk); done(null, chunk); } }),
    createGunzip(),
    new Writable({
      write(chunk, _enc, done) { try { checker.push(chunk); done(); } catch (error) { done(error); } },
      final(done) { try { checker.finish(); done(); } catch (error) { done(error); } },
    }),
  );
  return { sha256: hash.digest('hex'), manifest: checker.manifest };
}

/**
 * How well these files compress, from a sample (`build --dry-run`): up to 32 of them spread over the list, the first MiB
 * of each, 8 MiB at most, gzip level 6 like the package. ratio = compressed / raw (1 with nothing to sample).
 */
function compressionSample(paths) {
  const step = Math.max(1, Math.floor(paths.length / 32));
  let raw = 0, packed = 0;
  for (let i = 0; i < paths.length && raw < 8 * CHUNK; i += step) {
    let data;
    try { data = readHead(paths[i], CHUNK, true); } catch { continue; }
    raw += data.length;
    packed += gzipSync(data, { level: 6 }).length;
  }
  return { ratio: raw ? Math.min(1, Math.round((packed / raw) * 1000) / 1000) : 1, bytes: raw };
}

async function writePackage(target, manifestBytes, bodyPath, mtime) {
  const hash = createHash('sha256');
  async function* members() {
    for (const block of headerBlocks('manifest.json', manifestBytes.length, 0o644, mtime)) yield block;
    yield manifestBytes;
    yield Buffer.alloc(padding(manifestBytes.length));
    for await (const chunk of createReadStream(bodyPath, { highWaterMark: CHUNK })) yield chunk;
    yield Buffer.alloc(1024);
  }
  await pipeline(
    Readable.from(members()),
    createGzip({ level: 6 }),
    new Transform({ transform(chunk, _enc, done) { hash.update(chunk); done(null, chunk); } }),
    createWriteStream(target, { mode: 0o600 }),
  );
  return hash.digest('hex');
}

// ---------------------------------------------------------------------------------------------------------------------
// Probe and build

/** Everything the export could carry (`want` = null) or only what the chosen categories need (ctx and source: locate's). */
function survey(ctx, source, outDir, want = null) {
  const wants = name => want === null || want.has(name);
  const excluded = presentCredentials(ctx);
  const collect = ctx.state ? collectStationSessions : source.environment === 'bare-metal' ? collectHostSessions : collectSessions;
  const { sessions, stepTranscripts } = wants('sessions') ? collect(ctx, excluded) : { sessions: [], stepTranscripts: 0 };
  const walked = wants('files') || wants('repos') ? collectWorkspace(ctx, wants('files') ? excluded : [], outDir) : { files: [], repos: [] };
  const files = wants('files') ? walked.files : [];
  let repos = [];
  if (wants('repos')) {
    const mains = walked.repos.map(r => inspectRepo(r.abs, r.rel, r.location, ctx.workspace));
    const found = findNestedRepos(ctx, outDir).map(r => inspectRepo(r.abs, r.rel, r.location, ctx.workspace));
    // clones first, then worktrees: a repository carrying its own commits may own the worktrees placed after it
    const owners = [...mains];
    const nested = [];
    for (const repo of [...found.filter(r => !r.linked), ...found.filter(r => r.linked)]) {
      const placed = placeRepo(repo, owners);
      if (!placed.of) owners.push(placed);
      nested.push(placed);
    }
    repos = [...mains, ...nested].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }
  const scratch = listScratch(ctx, excluded, outDir);
  const harness = listHarness(ctx, excluded);
  // the offered memory directory is no longer "not a session" beside the transcripts: it is a harness item
  const memory = harness.find(item => item.id === 'claude/memory');
  const listed = memory ? excluded.findIndex(item => item.reason === 'not-a-session' && item.path === memory.root) : -1;
  if (listed >= 0) excluded.splice(listed, 1);
  return { source, excluded, sessions, stepTranscripts, files, repos, scratch, harness, credentials: credentialList(ctx, excluded) };
}

function sourceBlock(ctx, source) {
  return { environment: source.environment, mode: source.mode, project: source.project, server: source.server, serverHost: source.serverHost,
    pfVersion: pfVersion(ctx), versions: readVersions(ctx, source.environment), workspace: ctx.workspace, home: ctx.home };
}

export async function probe(context) {
  const { ctx, source } = locate(context);
  const s = survey(ctx, source, null);
  const sessionBytes = s.sessions.reduce((n, x) => n + x.size, 0);
  let workItems = null, memories = null, counts = null, projects = null, dbBytes = 0, capsuleBytes = 0;
  if (s.source.mode === 'local') {
    const dbPath = join(ctx.aihubDir, 'aihub.db');
    if (!lstatOrNull(dbPath)?.isFile()) throw new ExportError('db-missing', `local mode but no AIHub database at ${dbPath}`);
    dbBytes = lstatSync(dbPath).size;
    const db = openReadOnly(dbPath);
    try {
      counts = dbCounts(db);
      const { open, otherProjectsOpen } = openWorkItems(db, s.source.project);
      workItems = { open: open.map(wi => ({ ...wi, capsule: capsuleFacts(ctx, wi.id) })), closed: counts.workItemsClosed, otherProjectsOpen };
      memories = { active: counts.memoriesActive };
      projects = db.prepare("SELECT name FROM projects WHERE status = 'active' ORDER BY name").all().map(row => row.name);
      capsuleBytes = workItems.open.reduce((n, wi) => n + wi.capsule.bytes, 0);
    } finally { db.close(); }
  }
  // bare-metal: the projects pf maps the workspace to (the AI asks which one when source.project is null)
  if (source.environment === 'bare-metal') projects = source.projects;
  const repos = s.repos.map(r => ({ path: r.path, location: r.location, unpushed: r.branches.reduce((n, b) => n + b.unpushed, 0) + r.detachedUnpushed,
    dirty: r.dirty, reason: r.reason, into: r.into, of: r.of, stashes: r.stashes, offBranchTags: r.offBranchTags, bytes: bundleBytes(r) }));
  // One row per category the AI asks about; the database categories share one copy (`bytes` null, see estimate).
  const local = s.source.mode === 'local';
  const daemon = daemonStatus(ctx);
  const row = (name, count, bytes) => (local || !LOCAL_ONLY.has(name) ? { name, available: true, count, bytes } : { name, available: false, count: 0, bytes: 0 });
  const resumable = workItems?.open.filter(wi => wi.status !== 'running' && wi.capsule.refs > 0) ?? [];
  const categories = [
    row('sessions', s.sessions.length, sessionBytes),
    row('files', s.files.length, sumSizes(s.files)),
    row('repos', repos.length, repos.reduce((n, r) => n + r.bytes, 0)),
    row('work-items', counts ? counts.workItemsOpen + counts.workItemsClosed : 0, null),
    row('memories', counts?.memoriesActive ?? 0, null),
    row('messages', counts?.messages ?? 0, null),
    row('capsules', resumable.length, resumable.reduce((n, wi) => n + wi.capsule.bytes, 0)),
  ];
  return {
    ok: true, command: 'probe', format: FORMAT, exporter: { version: VERSION, sha256: scriptSha256() },
    source: sourceBlock(ctx, s.source),
    daemon: printable(daemon),
    categories,
    externalWorkItems: local ? null : externalWorkItems(ctx, daemon),
    sessions: { pi: s.sessions.filter(x => x.kind === 'pi').length, claude: s.sessions.filter(x => x.kind === 'claude').length,
      bytes: sessionBytes, stepTranscripts: s.stepTranscripts },
    projects, workItems, memories,
    messages: counts && { conversations: counts.conversations, messages: counts.messages },
    files: { count: s.files.length, bytes: sumSizes(s.files) },
    repos,
    scratch: s.scratch.map(({ abs, walk, ...entry }) => entry),
    harness: s.harness.map(({ id, kind, files, bytes }) => ({ id, kind, files, bytes })),
    credentials: s.credentials,
    environment: snapshotSummary(environmentSnapshot()),
    excluded: excludedSummary(s.excluded),
    rebuildable: sumRebuildable(s.scratch.map(entry => entry.walk.rebuildable)),
    estimate: { bytes: sessionBytes + sumSizes(s.files) + dbBytes + capsuleBytes + repos.reduce((n, r) => n + r.bytes, 0), dbBytes },
  };
}

function liveCapsuleBytes(ctx, dbPath, project) {
  const db = openReadOnly(dbPath);
  try { return openWorkItems(db, project).open.reduce((n, wi) => n + capsuleFacts(ctx, wi.id).bytes, 0); }
  finally { db.close(); }
}

/**
 * What the AI relays: every credential file by name, the other exclusions as counts and a few examples per reason (what
 * was left out as rebuildable is `rebuildable` beside it, the manifest's key path).
 */
export function excludedSummary(excluded) {
  const counts = {};
  const examples = {};
  for (const item of excluded) {
    counts[item.reason] = (counts[item.reason] ?? 0) + 1;
    const list = (examples[item.reason] ??= []);
    if (list.length < 5) list.push(item.path);
  }
  return { credentials: excluded.filter(item => item.reason === 'credential').map(item => item.path), counts, examples };
}

/**
 * Where the package goes without --out. v0.2.4: Pi Web's file browser shows only directories that are some session's
 * cwd (or that it registered under HOME) — /workspace is not one until a session runs there — while the export
 * session's own cwd always is one; so the package goes beneath that cwd, in <cwd>/pf-v02-export/<UTC>-<8hex>/.
 * v0.3 host and bare-metal pf: the workspace's own scratch/raw/<UTC>-v02-export-<8hex>/ (a raw batch of the workspace
 * layout; the export session runs in the workspace).
 */
function defaultOutDir(ctx, source) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const id = randomBytes(4).toString('hex');
  if (source.environment === 'v0.2-workstation') return join(process.cwd(), EXPORT_DIR, `${stamp}-${id}`);
  return join(ctx.workspace, 'scratch', 'raw', `${stamp}-v02-export-${id}`);
}

function checkDaemon(ctx, allowRunning) {
  const daemon = daemonStatus(ctx);
  if (!daemon.reachable || allowRunning) return daemon;
  if (daemon.auto) throw new ExportError('auto-on', 'auto-pull is on: run `pf ops auto off` first');
  if (daemon.running > 0) {
    const live = daemon.jobs.filter(job => !SETTLED_JOB_STATES.has(job.status)).map(job => job.slug ?? job.workItemId);
    throw new ExportError('jobs-running', `work items still running here: ${live.join(', ')} — pause them (pf pause <id>) and wait until pf ops status shows none running`);
  }
  if (daemon.pending > 0) throw new ExportError('queue-pending', `${daemon.pending} submitted work item(s) wait to start: cancel or pause them first`);
  return daemon;
}

export async function build(context, opts) {
  const own = scriptSha256();
  if (!opts['expect-sha']) throw new ExportError('sha-mismatch', 'build needs --expect-sha <the sha256 probe printed>');
  if (opts['expect-sha'].toLowerCase() !== own) throw new ExportError('sha-mismatch', `this script's sha256 is ${own}, not ${opts['expect-sha']}: the script changed since it was pinned`);
  if (opts['test-mark'] !== undefined && !TEST_MARK.test(opts['test-mark'])) throw new ExportError('usage', `--test-mark must match ${TEST_MARK.source}`, 2);
  const { ctx, source } = locate(context);
  const want = chosenCategories(opts.categories, source.mode);
  if (source.environment === 'bare-metal' && source.projects.length && source.project === null) {
    throw new ExportError('project-unchosen', `pf maps this workspace to ${source.projects.join(', ')}: ask the user which project the work continues in, then pass --project <name>`);
  }
  if (!opts.scratch.length) throw new ExportError('scratch-unchosen', 'ask the user about every scratch entry, then pass --scratch <id,…> or --scratch none');
  if (opts.scratch.includes('none') && opts.scratch.length > 1) throw new ExportError('usage', '--scratch none cannot be combined with ids', 2);
  if (!opts.harness.length) throw new ExportError('harness-unchosen', 'ask the user about every harness item (memory, rules, skills), then pass --harness <id,…> or --harness none');
  if (opts.harness.includes('none') && opts.harness.length > 1) throw new ExportError('usage', '--harness none cannot be combined with ids', 2);
  const outDir = resolve(opts.out ?? defaultOutDir(ctx, source));
  const s = survey(ctx, source, outDir, want);
  // --scratch <id>[:full|:docs]: a bare id takes the entry's suggested mode (documents only for a raw batch)
  const byId = new Map(s.scratch.map(entry => [entry.id, entry]));
  const modes = new Map();
  const unknown = [];
  for (const item of opts.scratch.includes('none') ? [] : opts.scratch) {
    const at = item.lastIndexOf(':');
    const [id, mode] = byId.has(item) || at <= 0 || !byId.has(item.slice(0, at)) ? [item, byId.get(item)?.suggested] : [item.slice(0, at), item.slice(at + 1)];
    if (!byId.has(id)) { unknown.push(item); continue; }
    if (!SCRATCH_MODES.includes(mode)) throw new ExportError('scratch-mode', `${item}: a scratch entry is chosen as <id>, <id>:full or <id>:docs`);
    modes.set(id, mode);
  }
  if (unknown.length) throw new ExportError('scratch-unknown', `not a scratch entry probe offers: ${unknown.join(', ')}`);
  const selectedIds = [...modes.keys()];
  const harnessIds = opts.harness.includes('none') ? [] : [...new Set(opts.harness)];
  const harnessById = new Map(s.harness.map(item => [item.id, item]));
  const unknownHarness = harnessIds.filter(id => !harnessById.has(id));
  if (unknownHarness.length) throw new ExportError('harness-unknown', `not a harness item probe offers: ${unknownHarness.join(', ')}`);
  const harness = harnessIds.map(id => harnessById.get(id));
  const local = s.source.mode === 'local';
  const withRecords = local && RECORD_CATEGORIES.some(name => want.has(name));
  const dbPath = join(ctx.aihubDir, 'aihub.db');
  if (withRecords && !lstatOrNull(dbPath)?.isFile()) throw new ExportError('db-missing', `local mode but no AIHub database at ${dbPath}`);
  if (want.has('capsules') && !s.source.project) {
    throw new ExportError('project-unchosen', 'the AIHub holds several projects: ask the user which one this workspace maps to, then pass --project <name>');
  }
  // each chosen entry's files in its mode; what the mode leaves out (not a document) and what is rebuildable is counted
  const selected = selectedIds.map(id => ({ ...byId.get(id), mode: modes.get(id) }));
  const scratchFiles = selected.map(entry => entry.walk.files.filter(file => entry.mode === 'full' || file.doc));
  const notDocs = selected.flatMap(entry => (entry.mode === 'docs' ? entry.walk.files.filter(file => !file.doc) : []));
  const rebuildable = sumRebuildable(selected.map(entry => entry.walk.rebuildable));
  const sizes = {
    text: s.sessions.reduce((n, x) => n + x.size, 0) + sumSizes(s.files) + scratchFiles.reduce((n, files) => n + sumSizes(files), 0) + harness.reduce((n, h) => n + h.bytes, 0) +
      (withRecords ? lstatSync(dbPath).size : 0),
    packed: s.repos.reduce((n, r) => n + bundleBytes(r), 0) + (local && want.has('capsules') ? liveCapsuleBytes(ctx, dbPath, s.source.project) : 0),
  };
  const estimate = sizes.text + sizes.packed;
  if (opts['dry-run']) {
    // git bundles and capsule chains are packed already; the rest compresses about like a sample of it
    const sample = compressionSample([...s.sessions.map(x => x.abs), ...s.files.map(f => f.abs), ...scratchFiles.flat().map(f => f.abs), ...harness.flatMap(h => h.items.map(f => f.abs))]);
    return { ok: true, command: 'build', dryRun: true,
      estimate: { bytes: estimate, compressedBytes: Math.min(estimate, Math.ceil(sizes.text * sample.ratio) + sizes.packed), ratio: sample.ratio, sampleBytes: sample.bytes },
      counts: { sessions: s.sessions.length, files: s.files.length, repos: s.repos.length, scratch: selectedIds.length, harness: harnessIds.length },
      selection: Object.fromEntries(CATEGORIES.map(name => [camel(name), local || !LOCAL_ONLY.has(name) ? want.has(name) : null])),
      excluded: excludedSummary(s.excluded), rebuildable };
  }
  // Only a work item whose progress travels has to stand still; otherwise the v0.2 machine may keep working.
  // External mode reads the daemon only to list the work items the new host may resume.
  const daemon = local && want.has('capsules') ? checkDaemon(ctx, opts['allow-running'] === true)
    : local ? { reachable: false } : daemonStatus(ctx);
  const createdOut = !existsSync(outDir);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const fsStat = statfsSync(outDir);
  if (fsStat.bavail * fsStat.bsize < estimate * SPACE_FACTOR) {
    if (createdOut) rmdirSync(outDir);
    throw new ExportError('no-space', `about ${Math.ceil(estimate * SPACE_FACTOR / 1048576)} MiB free needed in ${outDir}; choose another --out`);
  }

  const createdAt = new Date();
  const exportId = randomBytes(8).toString('hex');
  const stamp = createdAt.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const packageName = `pf-v02-export-${stamp}-${exportId.slice(0, 8)}.tar.gz`;
  const packagePath = join(outDir, packageName);
  const staging = join(outDir, `.staging-${exportId}`);
  mkdirSync(staging, { mode: 0o700 });
  const bodyPath = join(staging, 'body.tar');
  const bodyFd = openSync(bodyPath, 'w', 0o600);
  const body = new TarBody(bodyFd);
  const excluded = s.excluded;
  let recordsBlock = null;
  const capsules = [];
  const sessions = [];
  const repos = [];
  let packageSha;
  const addUser = (path, abs, kind, options = {}) => {
    const added = body.addFile(path, abs, kind, { ...options, optional: true });
    if (!added) excluded.push({ path: abs, reason: 'unreadable', count: null });
    return added;
  };
  try {
    if (withRecords) {
      log('reading the AIHub records (one read-only snapshot)');
      const records = readAihub(dbPath, want);
      const files = {};
      const counts = {};
      for (const [name] of RECORD_FILES) {
        if (!records[name]) continue;
        const tmp = join(staging, 'records.jsonl');
        writeFileSync(tmp, records[name].map(row => `${JSON.stringify(row)}\n`).join(''), { mode: 0o600 });
        files[name] = body.addFile(recordPath(name), tmp, 'records').path;
        counts[name] = records[name].length;
        rmSync(tmp, { force: true });
      }
      const schemaDoc = {
        format: RECORDS_FORMAT,
        files: Object.fromEntries(Object.keys(counts).map(name => [name, { fields: RECORD_FIELDS[name] }])),
        source: { environment: s.source.environment, ...records.schemaSource },
      };
      const tmpSchema = join(staging, 'schema.json');
      writeFileSync(tmpSchema, `${JSON.stringify(schemaDoc, null, 2)}\n`, { mode: 0o600 });
      files.schema = body.addFile(RECORDS_SCHEMA_PATH, tmpSchema, 'records').path;
      rmSync(tmpSchema, { force: true });
      recordsBlock = { format: RECORDS_FORMAT, files, counts };
      const open = (records.workItems ?? []).filter(wi => OPEN_STATUSES.includes(wi.status) && (!s.source.project || wi.project === s.source.project))
        .map(wi => ({ id: wi.id, slug: `${wi.project}#${wi.seq}`, status: currentStatus(wi.status, wi.bundle_name ?? null), lane: wi.bundle_name ?? null }));
      const live = new Set(daemon.reachable ? daemon.jobs.filter(j => !SETTLED_JOB_STATES.has(j.status)).map(j => j.workItemId) : []);
      for (const wi of want.has('capsules') ? open : []) {
        const repo = capsuleRepo(ctx, wi.id);
        if (wi.status === 'running' || wi.status === 'wrapping' || live.has(wi.id)) { excluded.push({ path: repo, reason: 'capsule-running', count: null }); continue; }
        if (!WI_ID.test(wi.id) || !lstatOrNull(repo)?.isDirectory()) { excluded.push({ path: repo, reason: 'capsule-missing', count: null }); continue; }
        const bundle = join(staging, `${wi.id}.bundle`);
        if (git(['--git-dir', repo, 'bundle', 'create', bundle, '--all'], { allowFail: true }) === null || !existsSync(bundle)) {
          excluded.push({ path: repo, reason: 'capsule-empty', count: null });
          continue;
        }
        const refs = lines(git(['bundle', 'list-heads', bundle])).map(line => {
          const [oid, name] = line.split(' ');
          return { name, oid };
        }).filter(ref => ref.name?.startsWith('refs/'));
        if (!refs.length) { excluded.push({ path: repo, reason: 'capsule-empty', count: null }); rmSync(bundle, { force: true }); continue; }
        const path = `capsules/${wi.id}.bundle`;
        body.addFile(path, bundle, 'capsule');
        rmSync(bundle, { force: true });
        capsules.push({ workItemId: wi.id, slug: wi.slug, status: wi.status, lane: wi.lane, path, refs });
      }
      log(`${Object.keys(files).length} record file(s) written; ${capsules.length} capsule chain(s) bundled`);
    }

    for (const session of s.sessions) {
      const added = addUser(session.path, session.abs, 'session', { jsonl: true });
      if (!added) continue;
      const sidecars = session.sidecars.map(sc => addUser(sc.path, sc.abs, 'session-sidecar')).filter(Boolean).map(a => a.path);
      sessions.push({ kind: session.kind, id: session.id, path: session.path, cwd: session.cwd, created: session.created,
        modified: iso(added.mtimeMs), bytes: added.size, truncated: added.truncated, sidecars, piWeb: session.piWeb, station: session.station });
    }
    log(`${sessions.length} session(s) packed`);

    let fileBytes = 0, fileCount = 0;
    for (const file of s.files) {
      const added = addUser(`files/${file.rel}`, file.abs, 'file');
      if (added) { fileBytes += added.size; fileCount++; }
    }
    log(`${fileCount} workspace file(s) packed`);

    for (const repo of s.repos) {
      const base = `repos/${repo.path}`;
      let bundle = null, diff = null, refs = [], prerequisites = [];
      if (repo.bundleArgs) {
        const tmp = join(staging, 'repo.bundle');
        git(['bundle', 'create', tmp, ...repo.bundleArgs], { cwd: repo.abs });
        refs = lines(git(['bundle', 'list-heads', tmp])).map(line => { const [oid, name] = line.split(' '); return { name, oid }; }).filter(ref => ref.name);
        prerequisites = bundlePrerequisites(tmp);
        bundle = body.addFile(`${base}/repo.bundle`, tmp, 'repo-bundle').path;
        rmSync(tmp, { force: true });
      }
      if (repo.tracked) {
        const against = repo.hasHead ? 'HEAD' : git(['hash-object', '-t', 'tree', '/dev/null'], { cwd: repo.abs }).trim();
        const patch = git(['-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', 'diff', '--binary', '--no-color',
          '--no-ext-diff', '--no-textconv', against, '--'], { cwd: repo.abs, encoding: 'buffer' });
        if (patch.length) {
          const tmp = join(staging, 'worktree.diff');
          writeFileSync(tmp, patch, { mode: 0o600 });
          diff = body.addFile(`${base}/worktree.diff`, tmp, 'repo-diff').path;
          rmSync(tmp, { force: true });
        }
      }
      const untracked = [];
      for (const rel of repo.untracked) {
        const abs = join(repo.abs, rel);
        const st = lstatOrNull(abs);
        const label = join(repo.abs, rel);
        if (!st) continue;
        if (st.isSymbolicLink()) { excluded.push({ path: label, reason: 'symlink', count: null }); continue; }
        if (!st.isFile()) { excluded.push({ path: label, reason: 'special-file', count: null }); continue; }
        if (isCredentialPath(`${repo.path}/${rel}`)) { excluded.push({ path: label, reason: 'credential', count: null }); continue; }
        if (!memberPathOk(rel)) { excluded.push({ path: label, reason: 'unsupported-name', count: null }); continue; }
        const added = addUser(`${base}/untracked/${rel}`, abs, 'repo-untracked');
        if (added) untracked.push(added.path);
      }
      repos.push({ path: repo.path, location: repo.location, head: repo.head, commit: repo.commit, remotes: repo.remotes, branches: repo.branches,
        worktrees: repo.worktrees, dirty: repo.dirty, bundle, bundleScope: bundle ? repo.bundleScope : null, refs, prerequisites, diff, untracked,
        reason: repo.reason, into: repo.into, of: repo.of });
    }
    log(`${repos.length} repositor(y|ies) recorded`);

    for (const [i, entry] of selected.entries()) {
      if (entry.kind === 'file') {
        if (isCredentialPath(entry.id)) { excluded.push({ path: entry.abs, reason: 'credential', count: null }); continue; }
        for (const file of scratchFiles[i]) addUser(`scratch/${entry.id}`, file.abs, 'scratch');
        continue;
      }
      excluded.push(...entry.walk.excluded);
      for (const file of scratchFiles[i]) addUser(`scratch/${entry.id}/${file.rel}`, file.abs, 'scratch');
    }
    for (const item of harness) for (const file of item.items) addUser(harnessMember(item, file), file.abs, `harness-${item.kind}`);
    if (harness.length) log(`${harness.length} harness item(s) packed`);
    log('taking the environment snapshot (read-only)');
    const snapshotTmp = join(staging, 'snapshot.json');
    writeFileSync(snapshotTmp, `${JSON.stringify(environmentSnapshot(), null, 2)}\n`, { mode: 0o600 });
    const environment = body.addFile(SNAPSHOT_PATH, snapshotTmp, 'environment').path;
    rmSync(snapshotTmp, { force: true });
    closeSync(bodyFd);

    const manifest = {
      format: FORMAT,
      exportId,
      createdAt: createdAt.toISOString(),
      exporter: { name: 'export-v02.mjs', version: VERSION, sha256: own, node: process.version },
      source: sourceBlock(ctx, s.source),
      totals: { entries: body.entries.length, bytes: body.entries.reduce((n, e) => n + e.size, 0) },
      entries: body.entries,
      records: recordsBlock,
      capsules,
      sessions,
      repos,
      files: { count: fileCount, bytes: fileBytes },
      scratch: { offered: s.scratch.map(e => e.id), selected: selectedIds, modes: Object.fromEntries(modes),
        docsSkipped: { files: notDocs.length, bytes: sumSizes(notDocs) } },
      harness: { offered: s.harness.map(item => item.id), selected: harnessIds },
      environment,
      credentials: s.credentials,
      rebuildable,
      selection: { categories: Object.fromEntries(CATEGORIES.map(name => [camel(name), local || !LOCAL_ONLY.has(name) ? want.has(name) : null])) },
      externalWorkItems: local ? null : externalWorkItems(ctx, daemon),
      excluded,
      ...(opts['test-mark'] !== undefined && { test: opts['test-mark'] }),
    };
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    log('writing the package');
    const partial = `${packagePath}.partial`;
    packageSha = await writePackage(partial, manifestBytes, bodyPath, Math.floor(createdAt.getTime() / 1000));
    renameSync(partial, packagePath);
    rmSync(staging, { recursive: true, force: true });

    log('reading the package back');
    let check;
    try { check = await verifyPackage(packagePath); }
    catch (error) { throw new ExportError('verify-failed', `read-back failed: ${error.message}`, 4); }
    if (check.sha256 !== packageSha) throw new ExportError('verify-failed', 'the package on disk differs from what was written', 4);
    writeFileSync(`${packagePath}.sha256`, `${packageSha}  ${packageName}\n`, { mode: 0o644 });
    return {
      ok: true, command: 'build', package: packagePath, sha256: packageSha, bytes: lstatSync(packagePath).size, verify: 'ok',
      counts: { sessions: sessions.length, files: fileCount, repos: repos.length, capsules: capsules.length,
        scratch: selectedIds.length, harness: harnessIds.length, entries: body.entries.length },
      selection: manifest.selection.categories,
      records: recordsBlock && recordsBlock.counts,
      excluded: excludedSummary(excluded),
      rebuildable,
      offBranchTags: repos.length ? s.repos.filter(r => r.offBranchTags?.count > 0).map(r => ({ path: r.path, ...r.offBranchTags })) : [],
    };
  } catch (error) {
    try { closeSync(bodyFd); } catch { /* already closed */ }
    rmSync(staging, { recursive: true, force: true });
    rmSync(`${packagePath}.partial`, { force: true });
    rmSync(packagePath, { force: true });
    rmSync(`${packagePath}.sha256`, { force: true });
    if (createdOut) { try { rmdirSync(outDir); } catch { /* holds other files */ } }
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------------

export async function main(argv = process.argv.slice(2)) {
  let command = argv[0] ?? null;
  try {
    const parsed = parseArgs(argv);
    command = parsed.command;
    const ctx = resolveContext(parsed.opts);
    const result = command === 'probe' ? await probe(ctx) : await build(ctx, parsed.opts);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    const known = error instanceof ExportError;
    process.stdout.write(`${JSON.stringify({ ok: false, command, error: { code: known ? error.code : 'internal', message: error.message } })}\n`);
    return known ? error.exit : 1;
  }
}

if (import.meta.main) process.exitCode = await main();
