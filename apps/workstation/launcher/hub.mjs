// The built-in AIHub (polyforge#286): the host's own `pf aihub` (the Go AIHub station/aihub/aihub that bin/pf hands
// over to, CONTRACT 附录 D2), the component beside the station and tailscaled, and its snapshot / migrate / restore
// transaction around a Bundle switch. Its data lives in
// <state>/aihub; only stage 1 writes state.json and upgrade.json. Ported unchanged from the dev.25 runtime.mjs (the
// journal format stays, so a dev.22–25 image taking the volume back can still settle it); new here: revertHub, what a
// revert or fallback target does with its own pf before it serves — keep a store that pf accepts, else restore the
// switch's snapshot (CONTRACT §I1.22 obligation 2, 附录 C1).
//
// dev.31 (polyforge#286, the built-in AIHub's recovery and lifecycle): restore from a snapshot with a precheck that
// tells a refusal before anything moved apart from a half swap; delete (data and snapshots move into one quarantine
// entry, a new empty store for the same administrator: `pf aihub init --user-id`); purge (quarantine entries renamed
// into trash/ and removed in the background, a killed removal finished at the next start); the running.json marker and
// `pf aihub check` after a start that did not end cleanly; the 401 reissue policy (keyVerdict); unique aside names.
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, openSync, rmSync } from 'node:fs';
import { appendFile, chmod, lstat, mkdir, open, readdir, readFile, rename, rm, stat, statfs } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { dirname, join, relative } from 'node:path';
import { diagnostic, Failure, internalHost, productEnv, readJson, release, syncPath, utcStamp, writeJson } from './common.mjs';
import { child, localRequest, untilReady } from './components.mjs';

const hubPort = 8420;
export const hubAddress = `${internalHost}:${hubPort}`;
// The default Cell's server: pf's own default. A daemon never changes a Cell's
// server in place, so the built-in AIHub keeps exactly this URL.
const hubServer = 'http://localhost:8420';
const hubEmail = 'owner@builtin.polyforge.local';
const hubKeyName = 'builtin-owner';
const hubReadyMs = 30_000;
export const hubStopMs = 15_000;
export const hubStartAnswerMs = 120_000;
const hubLogLimit = 10 * 1024 * 1024;
export const hubSnapshotsKept = 2;
const hubSpaceMargin = 64 * 1024 * 1024;
// A crash or a slow start is retried with backoff; any other code needs an action.
export const hubRetryable = new Set(['aihub-start-failed', 'aihub-not-ready']);
const journalPhases = ['snapshot', 'snapshotted', 'candidate-touched'];
// A bare repo's files git never rewrites in place: the snapshot hard-links them (internal/aihub/snapshot.go).
const immutableGitObject = /^git\/.+\/objects\/(?:[0-9a-f]{2}\/[0-9a-f]{38,62}|pack\/pack-[0-9a-f]{40,64}\.(?:pack|idx|rev|bitmap|mtimes))$/;
export const snapshotPattern = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-(?:enable-([0-9A-Za-z.+-]+)|([0-9A-Za-z.+-]+)-to-([0-9A-Za-z.+-]+))$/;
const userPattern = /\busr_[A-Za-z0-9]+\b/;
const userIdPattern = /^usr_[A-Za-z0-9]+$/;
// A quarantine entry's name: what dev.30's restore journal check accepts for an aside ([0-9A-Za-z.+-], up to 200), led
// by the UTC time its name starts with; `.partial` marks a delete still moving the store in.
const stampPrefix = /^(\d{8}T\d{6}Z)-([0-9A-Za-z.+-]+)$/;
export const quarantineNamePattern = /^[0-9A-Za-z][0-9A-Za-z_.+-]{0,199}$/;
// The check after a start that did not end cleanly is bounded (OD-AR D-5): past it the hub starts anyway.
export const hubCheckMs = 600_000;
// Stage 0's READY cap (boot/CONTRACT.md §I1.10): from spawn to READY at most 1800 s, the hub's start included.
const readyCapMs = 1_800_000;
// What a start before READY keeps for the steps after the check: one pf step (900 s, a snapshot or a migration) and
// a minute for the rest (the identity, the hub's readiness, the station).
const afterCheckMs = 960_000;

/**
 * The check's bound: 10 minutes (OD-AR D-5); before READY (`ready` false), at most what the READY cap leaves after
 * afterCheckMs, counted from this process's start (`elapsed`, as stage 0 counts from its spawn) — 0 when nothing is
 * left, and the hub then starts at once with notice aihub-check-timeout. After READY no cap applies.
 */
export function checkTimeout(elapsed, ready) {
  if (ready) return hubCheckMs;
  return Math.max(0, Math.min(hubCheckMs, readyCapMs - elapsed - afterCheckMs));
}

export function hubPaths(location) {
  const root = location.aihub;
  return { root, data: join(root, 'data'), db: join(root, 'data', 'aihub.db'), snapshots: join(root, 'snapshots'),
    quarantine: join(root, 'quarantine'), state: join(root, 'state.json'), journal: join(root, 'upgrade.json'),
    issue: join(root, '.issue'), key: join(root, '.issue', 'key'), log: join(root, 'aihub.log'),
    restore: join(root, 'restore.json'), staged: join(root, 'data.restore'), running: join(root, 'running.json'),
    trash: join(root, 'trash') };
}

export function releasePf(location, selected) {
  return join(location.releases, selected.id, 'bin/pf');
}

export function pfEnv(location, pf) {
  const env = { ...productEnv(), PATH: `${dirname(pf)}:${process.env.PATH}`, XDG_CONFIG_HOME: dirname(dirname(location.config)),
    POLYFORGE_DATA_DIR: location.data, PF_DAEMON_SOCKET: join(location.data, 'daemon.sock') };
  delete env.PF_STATION_PASSWORD;
  return env;
}

export function writeHubFile(path, value) {
  return writeJson(path, value);
}

const ownerText = value => typeof value === 'string' && /\S/.test(value) && !/\p{Cc}/u.test(value) &&
  Buffer.byteLength(value) <= 256 ? value.trim() : undefined;

function validIdentity(identity) {
  return typeof identity?.userId === 'string' && userIdPattern.test(identity.userId) &&
    ownerText(identity.displayName) !== undefined && (identity.login === undefined || ownerText(identity.login) !== undefined) &&
    typeof identity.createdAt === 'string';
}

// state.json: {enabled, identity?: {userId, displayName, login?, createdAt}}, never a key. Absent, the hub is enabled
// only when the image runs with PF_STATION_AIHUB_DEFAULT=on; nothing is written until a start or a stop.
export function readHubState(location) {
  let state;
  try { state = readJson(hubPaths(location).state); } catch { state = null; }
  if (state === undefined) return { enabled: process.env.PF_STATION_AIHUB_DEFAULT === 'on' };
  if (typeof state?.enabled !== 'boolean' || state.identity !== undefined && !validIdentity(state.identity)) {
    diagnostic('aihub-state-invalid');
    return { enabled: false };
  }
  return { enabled: state.enabled, ...(state.identity && { identity: state.identity }) };
}

// upgrade.json: one Bundle switch's journal around the store, {pending, from, phase, snapshot}; snapshot is null when
// the hub had no store yet. The candidate's start writes candidate-touched right before its pf migrates the store or
// creates one. While the phase is candidate-touched and the candidate did not commit, the store may carry the
// candidate's schema: no hub starts on it until the snapshot is restored (or, without one, the store is moved aside).
export function readJournal(location) {
  let journal;
  try { journal = readJson(hubPaths(location).journal); } catch { journal = null; }
  if (journal === undefined) return;
  if (!release(journal?.pending) || !release(journal.from) || !journalPhases.includes(journal.phase) ||
      journal.snapshot !== null && !(typeof journal.snapshot === 'string' && snapshotPattern.test(journal.snapshot)) ||
      journal.snapshot === null && journal.phase === 'snapshot') throw new Failure('aihub-restore-required');
  return journal;
}

// A journal left on disk is a switch whose restore has not happened yet; another switch would overwrite the only
// record of the snapshot to restore.
export function refuseUnsettledHub(location) {
  if (readJournal(location)) throw new Failure('aihub-restore-required');
}

// Runs one local pf command. Its output goes to aihub.log, which holds no key: pf never prints one.
export function pfRun(pf, args, env, { log, timeout = 900_000 } = {}) {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const proc = spawn(pf, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { timedOut = true; proc.kill('SIGKILL'); }, timeout);
    proc.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-65_536); });
    proc.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-65_536); });
    const settle = async code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (log) {
        const label = args.filter(arg => !arg.startsWith('-')).slice(0, 2).join(' ');
        await appendFile(log, `${new Date().toISOString()} pf ${label}: exit ${code}\n${stdout}${stderr}`, { mode: 0o600 })
          .catch(() => {});
      }
      resolve({ code, stdout, stderr, timedOut });
    };
    proc.once('error', () => settle(-1));
    proc.once('close', code => settle(code ?? -1));
  });
}

export function pfReason(stderr, codes, fallback) {
  return codes.find(code => stderr.includes(code)) ?? fallback;
}

async function snapshotSource(dir, base = dir) {
  let bytes = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) bytes += await snapshotSource(path, base);
    else if (entry.isFile() && !immutableGitObject.test(relative(base, path))) bytes += (await lstat(path)).size;
  }
  return bytes;
}

// Whether a snapshot and, should the candidate fail, the restore of it fit: 2.2 × (database + every file a snapshot
// copies) + 64 MiB free beside the store. The restore copies the snapshot back while the replaced store only moves to
// quarantine. Answers true when the hub is disabled or has no store yet, when no snapshot is taken.
export async function hubSnapshotFits(location) {
  const paths = hubPaths(location);
  if (!readHubState(location).enabled || !existsSync(paths.db)) return true;
  const need = Math.ceil(2.2 * await snapshotSource(paths.data)) + hubSpaceMargin;
  const { bavail, bsize } = await statfs(paths.root);
  return bavail * bsize >= need;
}

export async function takeSnapshot(location, pf, env, name) {
  const paths = hubPaths(location);
  await mkdir(paths.snapshots, { mode: 0o700, recursive: true });
  const taken = await pfRun(pf, ['aihub', 'snapshot', '--data-dir', paths.data, '--out', join(paths.snapshots, name)], env,
    { log: paths.log });
  if (taken.code !== 0) throw new Failure(pfReason(taken.stderr, ['aihub-integrity-failed'], 'aihub-snapshot-failed'));
}

/**
 * A free quarantine name for `preferred` (`<UTC>-<rest>`): itself, else `<UTC>-<n>-<rest>` for the first n of 2…99 that
 * neither quarantine (a delete's `.partial` included) nor the restore journal's aside takes. Every name keeps dev.30's
 * rules: the charset its restore journal check accepts, the UTC time first, at most 200 characters.
 */
export async function asideName(location, preferred) {
  const paths = hubPaths(location);
  const [, stamp, rest] = stampPrefix.exec(preferred) ?? [];
  if (!stamp || preferred.length > 200) throw new Failure('aihub-quarantine-invalid');
  const taken = new Set((await readdir(paths.quarantine).catch(() => [])).map(name => name.replace(/\.partial$/, '')));
  const journal = readRestoreJournal(location);
  if (journal) taken.add(journal.aside);
  for (let n = 1; n <= 99; n++) {
    const name = n === 1 ? preferred : `${stamp}-${n}-${rest}`;
    if (name.length <= 200 && !taken.has(name)) return name;
  }
  throw new Failure('aihub-quarantine-invalid');
}

// What a restore pf refused before it moved anything says, as the launcher's failure (`untouched`): a snapshot from a
// newer pf (aihub-schema-newer, refused before the data dir is touched), a broken snapshot, a damaged copy; else a
// restore that failed for another reason (aihub-restore-failed).
function restoreRefusal(stderr) {
  const failure = stderr.includes('aihub-schema-newer') ? new Failure('aihub-snapshot-newer')
    : new Failure(pfReason(stderr, ['aihub-snapshot-invalid', 'aihub-integrity-failed'], 'aihub-restore-failed'));
  return Object.assign(failure, { untouched: true });
}

// pf aihub restore moves the current store to quarantine/<aside> (never deleted): `preferred` names it unless that
// name is taken (asideName). The same command finishes an interrupted restore: a restore journal of the same snapshot
// gives its aside again.
//
// A restore killed between its two renames leaves no store (data/) beside the staged one (data.restore/), and pf
// then refuses to open the store at all (aihub-restore-interrupted, G 50c1d190). So every restore first writes
// restore.json {snapshot, aside, phase:'restoring', startedAt} and deletes it once pf finished; the next start
// (resumeRestore) runs the same restore again from it. A failed restore is judged by what is on disk: the store in
// place, nothing staged and no aside means pf refused before it moved anything — the journal goes and the refusal is
// thrown with `untouched` (aihub-snapshot-newer, aihub-snapshot-invalid, aihub-integrity-failed, aihub-restore-failed);
// anything else keeps the journal (aihub-restore-required): the store may be half swapped. A restored store replaced
// the one the running.json marker spoke of: the marker goes. Returns the aside.
export async function restoreSnapshot(location, pf, env, name, preferred) {
  const paths = hubPaths(location);
  await mkdir(paths.quarantine, { mode: 0o700, recursive: true });
  const pending = readRestoreJournal(location);
  const aside = pending?.snapshot === name ? pending.aside : await asideName(location, preferred);
  await writeHubFile(paths.restore, { snapshot: name, aside, phase: 'restoring', startedAt: new Date().toISOString() });
  const restored = await pfRun(pf, ['aihub', 'restore', '--data-dir', paths.data, '--from', join(paths.snapshots, name),
    '--aside', join(paths.quarantine, aside)], env, { log: paths.log });
  if (restored.code !== 0) {
    if (existsSync(paths.data) && !existsSync(paths.staged) && !existsSync(join(paths.quarantine, aside))) {
      await rm(paths.restore, { force: true });
      await syncPath(paths.root);
      throw restoreRefusal(restored.stderr);
    }
    throw new Failure('aihub-restore-required');
  }
  await rm(paths.restore, { force: true });
  await rm(paths.running, { force: true });
  await syncPath(paths.root);
  return aside;
}

function readRestoreJournal(location) {
  let journal;
  try { journal = readJson(hubPaths(location).restore); } catch { journal = null; }
  if (journal === undefined) return;
  if (journal?.phase !== 'restoring' || typeof journal.snapshot !== 'string' || !snapshotPattern.test(journal.snapshot) ||
      typeof journal.aside !== 'string' || !/^[0-9A-Za-z.+-]{1,200}$/.test(journal.aside)) return null;
  return journal;
}

/**
 * Before a hub starts (every start, restart and start command): finish a restore its journal says was under way, with
 * `selected`'s pf. Finished already (the store is back, the old one aside, nothing staged) → only the journal goes.
 * Refused by pf before it moved anything (a snapshot from a newer pf, a broken one) → the journal goes and the hub
 * starts on the store it has (dev.31: no longer held). A store missing beside a staged one with no usable journal
 * cannot be finished here: aihub-restore-required (a manual `aihub restore <snapshot>` finishes it), never a new empty
 * store.
 */
export async function resumeRestore(location, selected) {
  const paths = hubPaths(location);
  const journal = readRestoreJournal(location);
  if (journal === undefined) {
    if (!existsSync(paths.data) && existsSync(paths.staged)) throw new Failure('aihub-restore-required');
    return false;
  }
  if (journal === null) throw new Failure('aihub-restore-required');
  if (existsSync(paths.data) && !existsSync(paths.staged) && existsSync(join(paths.quarantine, journal.aside))) {
    await rm(paths.restore, { force: true });
    return false;
  }
  const pf = releasePf(location, selected);
  try { await restoreSnapshot(location, pf, pfEnv(location, pf), journal.snapshot, journal.aside); }
  catch (error) {
    if (!error?.untouched) throw error;
    diagnostic('aihub-restore-dropped');
    return false;
  }
  diagnostic('aihub-restore-resumed');
  return true;
}

// pf's start gates as reasons: an interrupted restore is one to finish (aihub-restore-required), never an identity
// failure.
function startReason(stderr, fallback) {
  if (stderr.includes('aihub-restore-interrupted')) return 'aihub-restore-required';
  return pfReason(stderr, ['aihub-schema-newer', 'aihub-schema-pending'], fallback);
}

export async function snapshotNames(location) {
  try {
    return (await readdir(hubPaths(location).snapshots)).filter(name => snapshotPattern.test(name) && !name.endsWith('.partial')).sort();
  }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

export async function pruneSnapshots(location) {
  const paths = hubPaths(location);
  let journal;
  try { journal = readJournal(location); } catch { /* Keep everything for a manual restore. */ return; }
  for (const name of (await snapshotNames(location)).slice(0, -hubSnapshotsKept)) {
    if (name !== journal?.snapshot) await rm(join(paths.snapshots, name), { recursive: true, force: true });
  }
}

export async function listSnapshots(location) {
  return (await snapshotNames(location)).map(name => {
    const [, y, mo, d, h, mi, s, enabled, from, to] = snapshotPattern.exec(name);
    const createdAt = `${y}-${mo}-${d}T${h}:${mi}:${s}Z`;
    return enabled ? { name, createdAt, kind: 'enable', to: enabled } : { name, createdAt, kind: 'upgrade', from, to };
  });
}

// Before a candidate release starts: the current pf snapshots the store (the hub is stopped). Nothing when the hub
// is disabled; a journal without a snapshot when it has no store yet. An integrity failure changes nothing and
// refuses the switch.
export async function snapshotForUpgrade(location, current, candidate) {
  const paths = hubPaths(location);
  if (!readHubState(location).enabled) return;
  const journal = { pending: candidate, from: current, phase: 'snapshotted', snapshot: null };
  if (existsSync(paths.db)) {
    const name = `${utcStamp()}-${current.version}-to-${candidate.version}`;
    await writeHubFile(paths.journal, { ...journal, phase: 'snapshot', snapshot: name });
    const pf = releasePf(location, current);
    try { await takeSnapshot(location, pf, pfEnv(location, pf), name); }
    catch (error) {
      await rm(paths.journal, { force: true });
      throw error;
    }
    journal.snapshot = name;
  }
  await writeHubFile(paths.journal, journal);
  return journal;
}

// Written by the candidate's start right before its pf migrates the store or creates one. Until then a failed
// candidate left the store as it was, and its rollback only drops the snapshot.
export async function touchStore(location, selected, journal) {
  if (journal?.pending.id !== selected.id || journal.phase === 'candidate-touched') return;
  await writeHubFile(hubPaths(location).journal, { ...journal, phase: 'candidate-touched' });
}

// After the selection committed: the snapshot stays as this switch's, older ones beyond the newest two go.
export async function commitHub(location, journal) {
  if (!journal) return;
  await rm(hubPaths(location).journal, { force: true });
  await pruneSnapshots(location);
}

// After the candidate failed (or a restart interrupted it), by the journal on disk: a touched store is restored from
// the snapshot by the current pf, or, when the hub had no store before the switch, the one the candidate created is
// moved to quarantine (the current release creates its own at its next start). An untouched store keeps its data and
// loses the unused snapshot. A failed restore keeps the journal, which holds the hub stopped (aihub-restore-required)
// and is retried at the next start.
export async function rollbackHub(location, current) {
  const journal = readJournal(location);
  if (!journal) return;
  const paths = hubPaths(location);
  if (journal.phase === 'candidate-touched' && journal.snapshot) {
    // Restored already — a kill came after the restore and its journal went, before this switch's journal did: the
    // store is back, the replaced one in quarantine under the snapshot's name, nothing staged. Only the journal goes.
    const done = readRestoreJournal(location) === undefined && existsSync(paths.data) && !existsSync(paths.staged) &&
      existsSync(join(paths.quarantine, journal.snapshot));
    const pf = releasePf(location, current);
    // Whatever stopped it, the switch's journal stays and holds the hub until a later start restores the snapshot.
    if (!done) {
      try { await restoreSnapshot(location, pf, pfEnv(location, pf), journal.snapshot, journal.snapshot); }
      catch { throw new Failure('aihub-restore-required'); }
    }
    diagnostic('aihub-restored');
  } else if (journal.phase === 'candidate-touched') {
    if (existsSync(paths.data)) {
      await mkdir(paths.quarantine, { mode: 0o700, recursive: true });
      await rename(paths.data, join(paths.quarantine, await asideName(location,
        `${utcStamp()}-${journal.from.version}-to-${journal.pending.version}`)));
      await syncPath(paths.root);
    }
    diagnostic('aihub-restored');
  } else if (journal.snapshot) {
    for (const name of [journal.snapshot, `${journal.snapshot}.partial`]) {
      await rm(join(paths.snapshots, name), { recursive: true, force: true });
    }
    diagnostic('aihub-snapshot-discarded');
  }
  await rm(paths.journal, { force: true });
}

// At a start without a transition (CONTRACT §I1.8 mode normal): settle a journal a killed container left behind.
// `current` is the running release; a journal whose candidate it is has committed.
export async function repairHub(location, current) {
  const paths = hubPaths(location);
  await mkdir(paths.root, { mode: 0o700, recursive: true });
  for (const name of await readdir(paths.root)) {
    if (name.startsWith('.tmp-')) await rm(join(paths.root, name), { force: true });
  }
  let journal;
  try { journal = readJournal(location); }
  catch { diagnostic('aihub-restore-required'); return; }
  if (journal?.pending.id === current.id) {
    await commitHub(location, journal);
    diagnostic('aihub-upgrade-committed');
  } else if (journal) {
    try { await rollbackHub(location, current); }
    catch { diagnostic('aihub-restore-required'); return; }
  }
  for (const name of await readdir(paths.snapshots).catch(() => [])) {
    if (name.endsWith('.partial')) await rm(join(paths.snapshots, name), { recursive: true, force: true });
  }
}

// The default Cell (cli.toml's root table) is the built-in AIHub's when it names pf's default server, and holds a
// key only once this hub issued one.
async function defaultCell(pf, env) {
  const listed = await pfRun(pf, ['--json', 'config', 'list'], env, { timeout: 15_000 });
  let items;
  try { items = JSON.parse(listed.stdout).items; } catch { /* Checked below. */ }
  const server = Array.isArray(items) ? items.find(item => item?.key === 'server') : undefined;
  const key = Array.isArray(items) ? items.find(item => item?.key === 'api_key') : undefined;
  if (listed.code !== 0 || typeof server?.value !== 'string' || typeof key?.source !== 'string') {
    throw new Failure('aihub-identity-failed');
  }
  let ours = false;
  try {
    const url = new URL(server.value);
    ours = url.origin === hubServer && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password;
  } catch { /* Not a URL: not ours. */ }
  return { ours, keyed: key.source !== 'default' };
}

// The administrator: the owner's full name (else login) from the host, an admin with no project and one key,
// issued into .issue/key (0600). A rerun finds the same user by the fixed email and reissues the key. With the
// recorded identity's `userId` (dev.31) the user keeps that id on a new empty store (a delete's), and a store whose
// user has another id is refused aihub-identity-mismatch: a Cell never changes its user in place.
export async function issueIdentity(location, pf, env, keep) {
  const paths = hubPaths(location);
  await mkdir(paths.issue, { mode: 0o700, recursive: true });
  await chmod(paths.issue, 0o700);
  const login = ownerText(process.env.PF_STATION_OWNER_LOGIN);
  const displayName = ownerText(process.env.PF_STATION_OWNER_NAME) ?? login ?? 'Polyforge';
  const init = await pfRun(pf, ['aihub', 'init', '--data-dir', paths.data, '--key-out', paths.key, `--email=${hubEmail}`,
    `--display-name=${displayName}`, '--role=admin', '--project=', `--key-name=${hubKeyName}`,
    ...keep ? [`--user-id=${keep}`] : []], env, { log: paths.log });
  const userId = init.code === 0 ? userPattern.exec(init.stdout)?.[0] : undefined;
  if (init.stderr.includes('aihub-identity-mismatch')) throw new Failure('aihub-identity-mismatch');
  if (!userId || !existsSync(paths.key)) {
    throw new Failure(startReason(init.stderr, 'aihub-identity-failed'));
  }
  return { userId, displayName, ...(login && { login }), createdAt: new Date().toISOString() };
}

// Brings the store to this release's schema. Pending migrations outside a Bundle switch (a later start, or a
// switch made while the hub was off) are snapshotted first; a failed migration restores that snapshot.
async function prepareStore(location, selected, pf, env, journal) {
  const paths = hubPaths(location);
  if (!existsSync(paths.db)) return;
  const check = await pfRun(pf, ['aihub', 'migrate', '--data-dir', paths.data, '--check'], env, { log: paths.log });
  if (check.code === 0) return;
  if (check.code !== 3) throw new Failure(startReason(check.stderr, 'aihub-migrate-failed'));
  let taken;
  // A switch to `selected` took its snapshot before it started.
  if (journal?.pending.id === selected.id) await touchStore(location, selected, journal);
  else {
    if (!await hubSnapshotFits(location)) throw new Failure('aihub-snapshot-space');
    taken = `${utcStamp()}-enable-${selected.version}`;
    await takeSnapshot(location, pf, env, taken);
  }
  const migrated = await pfRun(pf, ['aihub', 'migrate', '--data-dir', paths.data], env, { log: paths.log });
  if (migrated.code !== 0) {
    // A restore pf refused before it moved anything leaves the store the failed migration left (its versions are
    // each one transaction): the next start migrates again.
    if (taken) await restoreSnapshot(location, pf, env, taken, taken).catch(error => { if (!error?.untouched) throw error; });
    throw new Failure(startReason(migrated.stderr, 'aihub-migrate-failed'));
  }
  if (taken) await pruneSnapshots(location);
}

async function hubAnswers() {
  const answer = await localRequest({ host: internalHost, port: hubPort, path: '/api/v1/me' });
  return answer.status === 401 && answer.data?.code === 'AUTH-401';
}

/**
 * A store whose last hub did not end cleanly (running.json left: SIGKILL, a crash, a power loss) is checked before it is
 * migrated or served: `pf aihub check` (quick_check, under the store's lock) with `selected`'s own pf, bounded by
 * `timeout` (checkTimeout: hubCheckMs, less before READY). Damaged → aihub-integrity-failed (the hub stays stopped, the marker stays: the next start checks again);
 * past the bound → the start goes on with notice aihub-check-timeout (OD-AR D-5). A fostered dev.22–25 release's pf
 * does not know `check` (an unknown subcommand there starts a server): skipped (aihub-check-unsupported).
 * `events.checking(on)` and `events.notice(code)` tell the supervisor's status.
 */
export async function checkStore(location, selected, pf, env, events = {}, timeout = hubCheckMs) {
  const paths = hubPaths(location);
  if (!existsSync(paths.running) || !existsSync(paths.db)) return;
  if (selected.foster) return diagnostic('aihub-check-unsupported');
  if (timeout <= 0) {
    // No time left before stage 0's READY cap (checkTimeout): started at once, as past the bound.
    diagnostic('aihub-check-timeout');
    events.notice?.('aihub-check-timeout');
    return;
  }
  events.checking?.(true);
  let checked;
  try { checked = await pfRun(pf, ['aihub', 'check', '--data-dir', paths.data], env, { log: paths.log, timeout }); }
  finally { events.checking?.(false); }
  if (checked.timedOut) {
    diagnostic('aihub-check-timeout');
    events.notice?.('aihub-check-timeout');
    return;
  }
  events.notice?.(undefined);
  if (checked.code === 4) throw new Failure('aihub-integrity-failed');
  if (checked.code !== 0) throw new Failure(startReason(checked.stderr, 'aihub-start-failed'));
  diagnostic('aihub-check-ok');
}

// Starts the hub with the selected release's pf: refusals first, then the check after an unclean stop, the schema, the
// identity, the running.json marker, the process and its readiness (an unauthenticated /api/v1/me answering the typed
// 401). `attach` receives the process at once. `reissue` (the 401 policy) has init revoke and reissue the same-named
// key for the recorded administrator before the hub starts.
export async function startHub(location, selected, attach, { reissue = false, ...events } = {}) {
  const paths = hubPaths(location);
  const pf = releasePf(location, selected);
  const env = pfEnv(location, pf);
  await mkdir(paths.root, { mode: 0o700, recursive: true });
  const journal = readJournal(location);
  // A switch's restore still owed (repairHub/rollbackHub retry it at the next start) holds the hub before anything else.
  if (journal?.phase === 'candidate-touched' && journal.pending.id !== selected.id) throw new Failure('aihub-restore-required');
  await resumeRestore(location, selected);
  let state = readHubState(location);
  const cell = await defaultCell(pf, env);
  if (!cell.ours || cell.keyed && !state.identity) throw new Failure('aihub-default-cell-taken');
  await checkStore(location, selected, pf, env, events, events.checkTimeout?.() ?? hubCheckMs);
  await prepareStore(location, selected, pf, env, journal);
  // Never serve a store without this identity: the server would seed a bootstrap admin of its own.
  if (!state.identity || !existsSync(paths.db)) {
    if (!existsSync(paths.db)) await touchStore(location, selected, journal);
    state = { enabled: true, identity: await issueIdentity(location, pf, env, state.identity?.userId) };
    await writeHubFile(paths.state, state);
  } else if (reissue || !cell.keyed && !existsSync(paths.key)) {
    await issueIdentity(location, pf, env, state.identity.userId);
  }
  // Removed when this hub exits 0 (a SIGTERM's clean stop); a SIGKILL, a crash or a power loss leaves it.
  await writeHubFile(paths.running, { release: selected.version, startedAt: new Date().toISOString() });
  try {
    if ((await stat(paths.log)).size > hubLogLimit) await rename(paths.log, `${paths.log}.1`);
  } catch { /* No log yet. */ }
  const log = openSync(paths.log, 'a', 0o600);
  let task;
  try { task = child(pf, ['aihub', '--data-dir', paths.data, '--listen', hubAddress], { env }, ['ignore', log, log]); }
  finally { closeSync(log); }
  // Synchronous: gone before task.done settles, so a stop that awaits it finds no marker of this run.
  task.proc.once('exit', code => { if (code === 0) rmSync(paths.running, { force: true }); });
  attach(task);
  try { await untilReady(hubAnswers, () => !task.exited, performance.now() + hubReadyMs); }
  catch { throw new Failure(task.exited ? 'aihub-start-failed' : 'aihub-not-ready'); }
}

/**
 * The pf library bindHubKey calls: station/hub-key.mjs of this launcher's own release, beside station/launcher/
 * (bundle/build-station.mjs builds it from service/hub-key.ts; package.mjs requires it). For a fostered dev.22–25
 * release (附录 B3) that is the candidate's, the only one there is.
 */
export const hubKeyModule = new URL('../hub-key.mjs', import.meta.url);

// Once the station runs: the issued key goes into the default Cell, then the only other copy is deleted. The pf
// library does it in this process (O-a: `pf cell rotate-key` has no CLI verb any more): server and user_id set as
// `pf config set` sets them, then the key verified by the station against the hub and written as `cell rotate-key
// default` wrote it. The key never reaches an argv, a log or an error; aihub.log gets one line of the outcome.
export async function bindHubKey(location, selected, identity) {
  const paths = hubPaths(location);
  if (!existsSync(paths.key)) return false;
  const pf = releasePf(location, selected);
  const env = pfEnv(location, pf);
  const key = (await readFile(paths.key, 'utf8')).trim();
  let line;
  try {
    const { bindHubKey: bind } = await import(hubKeyModule.href);
    const bound = await bind({ config: location.config, socket: env.PF_DAEMON_SOCKET, env, server: hubServer, userId: identity.userId,
      apiKey: key, signal: AbortSignal.timeout(60_000) });
    line = `hub-key: bound ${identity.userId} (api_key ${bound?.status})`;
  } catch (error) {
    line = `hub-key: failed: ${String(error?.message ?? error).split('\n')[0].replaceAll(key, '<key>').slice(0, 500)}`;
    throw new Failure('aihub-identity-failed');
  } finally {
    await appendFile(paths.log, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }).catch(() => {});
  }
  await rm(paths.issue, { recursive: true, force: true });
  return true;
}

export async function logTail(path) {
  let file;
  try { file = await open(path, 'r'); } catch { return []; }
  try {
    const { size } = await file.stat();
    const length = Math.min(size, 16_384);
    const { buffer } = await file.read(Buffer.alloc(length), 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n');
    if (length < size) lines.shift();
    return lines.filter(Boolean).slice(-50);
  } finally { await file.close(); }
}

// ---------------------------------------------------------------------------
// Remote access (polyforge#286 D25): tailscaled in userspace networking, the fourth supervised component. It runs
// under this launcher, not the station, so a Bundle switch (a station swap) never cuts the tailnet connection the
// owner may be using to make it. The station's installer puts the binaries in <state>/tailscale/bin/<version>/ and
// names the one to run in <state>/tailscale/current (the version as text). This launcher alone writes remote.json
// ({enabled, hostname?}, never a secret), and writes current only to fall back from a failed update. The station
// reads Tailscale's own state through `tailscale --socket=<state>/tailscale/tailscaled.sock`.
// ---------------------------------------------------------------------------


// The newest snapshot an upgrade from `from` to `to` took (`<UTC>-<from>-to-<to>`), else undefined.
export async function upgradeSnapshot(location, from, to) {
  return (await snapshotNames(location)).filter(name => name.endsWith(`-${from.version}-to-${to.version}`)).at(-1);
}

// What `release`'s own pf says of the store (`migrate --check`, which changes nothing): `accepts` (0, or 3 = it would
// migrate first), `newer` (exit 1 with aihub-schema-newer: schema.json records a version it does not know — the same
// gate its server opens with), else `unknown` (no schema.json, an unreadable one, a held lock, a crash). The store
// exists (the caller checked).
export async function storeVerdict(location, release) {
  const paths = hubPaths(location);
  const pf = releasePf(location, release);
  const check = await pfRun(pf, ['aihub', 'migrate', '--data-dir', paths.data, '--check'], pfEnv(location, pf), { log: paths.log });
  if (check.code === 0 || check.code === 3) return 'accepts';
  return check.stderr.includes('aihub-schema-newer') ? 'newer' : 'unknown';
}

// A revert or fallback target (`self`, the older release) before its hub serves (CONTRACT §I1.13 X5, §I1.14, 附录 C1).
// Nothing to do while the hub is disabled or has no store. Self's own pf judges the store first (storeVerdict):
// - accepts → the data stays (aihub-kept): only the switch's journal goes, which would otherwise hold the hub
//   (startHub); no snapshot is used up;
// - newer or unknown → the store goes back to the snapshot the switch from `self` to `from` took, with self's pf, the
//   replaced store moving to quarantine/<UTC>-before-<snapshot> (never deleted). `snapshot` names it (an online revert
//   recorded it); without one the newest matching snapshot is used; with none at all, aihub-restore-required and
//   nothing changes. The restore supersedes the switch's journal.
// Returns the snapshot restored, or null.
export async function revertHub(location, self, from, snapshot) {
  const paths = hubPaths(location);
  if (!readHubState(location).enabled || !existsSync(paths.db)) return null;
  if (await storeVerdict(location, self) === 'accepts') {
    await rm(paths.journal, { force: true });
    diagnostic('aihub-kept');
    return null;
  }
  const name = snapshot && snapshotPattern.test(snapshot) && existsSync(join(paths.snapshots, snapshot, 'manifest.json'))
    ? snapshot : await upgradeSnapshot(location, self, from);
  if (!name) throw new Failure('aihub-restore-required');
  const pf = releasePf(location, self);
  try { await restoreSnapshot(location, pf, pfEnv(location, pf), name, `${utcStamp()}-before-${name}`); }
  catch { throw new Failure('aihub-restore-required'); }
  await rm(paths.journal, { force: true });
  diagnostic('aihub-reverted');
  return name;
}

// aihub status's quarantine list: each store moved aside (aihub/quarantine/<name>/, never deleted but by a purge) by
// name, with the UTC time its name starts with (the switch's, the restore's or the delete's) when it has one. A delete
// still moving the store in (`<name>.partial`) is not listed.
export async function listQuarantine(location) {
  let entries;
  try { entries = await readdir(hubPaths(location).quarantine, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return entries.filter(entry => entry.isDirectory() && !entry.name.endsWith('.partial')).map(entry => entry.name).sort().map(name => {
    const stamp = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-/.exec(name);
    return stamp ? { name, createdAt: `${stamp[1]}-${stamp[2]}-${stamp[3]}T${stamp[4]}:${stamp[5]}:${stamp[6]}Z` } : { name };
  });
}

// ---------------------------------------------------------------------------
// Delete and purge (polyforge#286 dev.31, OD-AR D-1–D-4). Both are the launcher's own renames under its operation lock;
// neither runs a pf command. A delete moves everything the store is — data/, a staged data.restore/, snapshots/ (D-1),
// the switch and restore journals — into one quarantine entry, built as `<name>.partial` and renamed whole; a plaintext
// key left in .issue/ for the old store is removed, never carried along. A purge renames the chosen quarantine entries
// into trash/ and removes them in the background. A kill at any point is finished by the next start (settleQuarantine).
// trash/ is never named `.tmp-*`: dev.30's repairHub removes aihub/.tmp-* without recursion and would fail on a
// directory.
// ---------------------------------------------------------------------------

// What a delete moves, by its name inside the quarantine entry.
const deleted = paths => [['data', paths.data], ['data.restore', paths.staged], ['snapshots', paths.snapshots],
  ['upgrade.json', paths.journal], ['restore.json', paths.restore]];

// Moves what is left into the delete's `<name>.partial` and publishes it as `<name>`.
async function finishDelete(location, name) {
  const paths = hubPaths(location);
  const partial = join(paths.quarantine, `${name}.partial`);
  for (const [entry, path] of deleted(paths)) {
    if (existsSync(path)) await rename(path, join(partial, entry));
  }
  await rm(paths.issue, { recursive: true, force: true });
  await rm(paths.running, { force: true });
  await syncPath(partial);
  await syncPath(paths.root);
  await rename(partial, join(paths.quarantine, name));
  await syncPath(paths.quarantine);
}

/** Whether a delete has anything to move. */
export function hubHasData(location) {
  return deleted(hubPaths(location)).some(([, path]) => existsSync(path));
}

/**
 * The delete's moves (the hub stopped, its lock free): everything the store is into quarantine/<UTC>-deleted (unique by
 * asideName). Returns the entry's name, or null when there was nothing to move.
 */
export async function deleteHub(location) {
  const paths = hubPaths(location);
  if (!hubHasData(location)) return null;
  await mkdir(paths.quarantine, { mode: 0o700, recursive: true });
  const name = await asideName(location, `${utcStamp()}-deleted`);
  await mkdir(join(paths.quarantine, `${name}.partial`), { mode: 0o700 });
  await syncPath(paths.quarantine);
  await finishDelete(location, name);
  return name;
}

/** Removes everything under trash/ (a purge's renamed entries); what a kill left is removed by the next sweep. */
export async function sweepTrash(location) {
  const paths = hubPaths(location);
  for (const name of await readdir(paths.trash).catch(() => [])) {
    await rm(join(paths.trash, name), { recursive: true, force: true });
  }
}

/**
 * At every start, before any other hub step: a delete a kill interrupted is finished (its `.partial` filled and
 * published; the next hub start creates the empty store), and trash/ is swept in the background (`sweep` runs it).
 */
export async function settleQuarantine(location, sweep = sweepTrash) {
  const paths = hubPaths(location);
  for (const name of await readdir(paths.quarantine).catch(() => [])) {
    if (!name.endsWith('.partial')) continue;
    await finishDelete(location, name.slice(0, -'.partial'.length));
    diagnostic('aihub-delete-resumed');
  }
  if (existsSync(paths.trash)) void Promise.resolve(sweep(location)).catch(() => {});
}

/**
 * A purge's renames: every name must be a quarantine entry (a directory, no `.partial`), 1–20 of them, each once —
 * else aihub-quarantine-invalid and nothing moves. Each goes to trash/<name>-<random>; returns the names moved. The
 * caller sweeps trash/ afterwards.
 */
export async function purgeQuarantine(location, names) {
  const paths = hubPaths(location);
  if (!Array.isArray(names) || names.length < 1 || names.length > 20 || new Set(names).size !== names.length) {
    throw new Failure('aihub-quarantine-invalid');
  }
  for (const name of names) {
    if (typeof name !== 'string' || !quarantineNamePattern.test(name) || name.endsWith('.partial')) {
      throw new Failure('aihub-quarantine-invalid');
    }
    const info = await lstat(join(paths.quarantine, name)).catch(() => null);
    if (!info?.isDirectory()) throw new Failure('aihub-quarantine-invalid');
  }
  await mkdir(paths.trash, { mode: 0o700, recursive: true });
  for (const name of names) await rename(join(paths.quarantine, name), join(paths.trash, `${name}-${randomBytes(4).toString('hex')}`));
  await syncPath(paths.trash);
  await syncPath(paths.quarantine);
  return names;
}

// ---------------------------------------------------------------------------
// The 401 reissue policy (OD-AR D-9): a probe after each hub start and every 10 minutes asks whether the hub accepts the
// default Cell's key (station/hub-key.mjs probeHubKey). A typed *-401 reissues the same-named key for the same
// administrator (startHub's `reissue`): at most 3 times in 24 hours of one supervisor run, the first at once, the next
// ones at least 10 minutes apart. After 3 the hub shows failed with aihub-key-rejected until a probe answers ok (or the
// owner starts it again, which counts afresh).
// ---------------------------------------------------------------------------

export const keyProbe = { afterStartMs: 5_000, everyMs: 600_000, afterReissueMs: 30_000, gapMs: 600_000, limit: 3,
  windowMs: 86_400_000 };

/**
 * What a probe's answer leads to, given the times of this run's reissues: {clear} (ok), {reissue: n} (the n-th), {wait}
 * (too soon after the last), {rejected} (the limit reached), or {} (no verdict: unknown).
 */
export function keyVerdict(answer, reissues, now) {
  if (answer === 'ok') return { clear: true };
  if (answer !== 'rejected') return {};
  const recent = reissues.filter(at => now - at < keyProbe.windowMs);
  if (recent.length >= keyProbe.limit) return { rejected: true };
  if (recent.length && now - recent.at(-1) < keyProbe.gapMs) return { wait: true };
  return { reissue: recent.length + 1 };
}

/** The probe through this launcher's release's pf library; `unknown` when it cannot run. Never sees the key. */
export async function probeHubKey(location) {
  try {
    const { probeHubKey: probe } = await import(hubKeyModule.href);
    return await probe({ socket: join(location.data, 'daemon.sock') });
  } catch { return 'unknown'; }
}

/** One line in aihub.log (the page's log tail), never a key. */
export async function hubLogLine(location, line) {
  await appendFile(hubPaths(location).log, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }).catch(() => {});
}

/** Whether the snapshot `name`'s restore fits: what it copies (all but the linked git objects) + 64 MiB free. */
export async function restoreFits(location, name) {
  const paths = hubPaths(location);
  const need = await snapshotSource(join(paths.snapshots, name)) + hubSpaceMargin;
  const { bavail, bsize } = await statfs(paths.root);
  return bavail * bsize >= need;
}
