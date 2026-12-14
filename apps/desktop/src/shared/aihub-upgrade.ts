// Upgrading a shared AIHub from the Mac app (polyforge#302): the remote scripts the main process runs over SSH and the
// parsing of what they print. The page sends an AIHub address and a version only; every command is built here from
// values the main process checked (a signed channel envelope, a saved SSH target), so the page cannot run one of its own.
//
// On the server (root, Docker): the channel's image archive and deploy package are downloaded into AIHUB_WORK and
// checked against the envelope's sha256; the package is unpacked into AIHUB_WORK/<version>/ beside the archive
// (image.tar.zst) and a package.json the Mac writes from the envelope. Then .polyforge/deploy.sh runs there, detached
// from the SSH session (setsid, its output in AIHUB_WORK/runs/<UTC>-<kind>-<version>.log, "@exit <code>" appended when
// it ends): `deploy.sh v<version> --on-server --package <dir>` with `--dry-run` for the drill, or `--confirm v<version>`
// (and `--confirm-prune` naming the backups the drill listed) for the upgrade. AIHUB_WORK/current names the run
// (kind, version, log, pid), so a page opened later, or another Mac, sees it and follows its log; a second run while
// one is going is refused. Losing the SSH connection or quitting the app does not stop the run.
//
// What deploy.sh prints that the page uses (its --on-server contract): `== step N: <what> ==` per step, the drill's
// plan as `@plan<TAB><key><TAB><value>` lines, a refusal as `deploy: FAILED at step N: <reason>`, and the last line
// `deployed=<version> previous=<old>` (exit 0), `deployed=ROLLED_BACK …` (10) or `deployed=UNKNOWN …` (11).
import type { SshResult } from './client-app-bridge.ts';
import { releaseVersion } from '../../../../packages/contract/src/index.ts';
import { REMOTE_MARKER, shellQuote } from './workstation-install.ts';

/** The server directory of the upgrade's downloads, unpacked packages, run logs and the current run. */
export const AIHUB_WORK = '/var/lib/polyforge-aihub-upgrade';
const DOCKER = 'docker --host unix:///var/run/docker.sock';

export type AihubArch = 'amd64' | 'arm64';
const arches: Record<string, AihubArch> = { x86_64: 'amd64', amd64: 'amd64', aarch64: 'arm64', arm64: 'arm64' };
/** The channel series for the server's `uname -m`; undefined for a machine no AIHub image is built for. */
export const aihubArch = (machine: string | undefined): AihubArch | undefined => machine ? arches[machine] : undefined;

/** A version the channel publishes (SemVer without the v), and the tag deploy.sh takes for it: contract's `releaseVersion`. */
export const AIHUB_VERSION = releaseVersion;

/**
 * The key a shared AIHub's saved SSH target goes under: its address's origin (scheme, lower-case host, port when not
 * the default). Undefined for anything but an http(s) root address without credentials, path, query or fragment.
 */
export function aihubAddress(server: unknown): string | undefined {
  if (typeof server !== 'string' || server.length > 512 || /\s/.test(server)) return undefined;
  let url: URL;
  try { url = new URL(server); } catch { return undefined; }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.search || url.hash) return undefined;
  if (url.pathname !== '/' && url.pathname !== '') return undefined;
  return url.origin;
}

/** One file the server downloads: its channel URL, sha256 and size from the signed envelope. */
export type AihubFile = { url: string; sha256: string; size: number };
/** The channel's newest shared AIHub for one arch (main/aihub-source.ts, from aihub/<arch>/manifest.json). */
export type AihubSource = {
  version: string;
  arch: AihubArch;
  archive: AihubFile & { file: string };
  deploy: AihubFile & { file: string };
  imageId: string;
  manifestDigest: string;
};

/** An AIHub container found on the server: its name and the version its /aihub prints (empty when it printed none). */
export type AihubContainer = { name: string; version: string };
/** The run AIHUB_WORK/current names: `running`, `ended` (with its exit code) or `lost` (its process gone without one). */
export type AihubRun = { kind: AihubRunKind; version: string; log: string; state: 'running' | 'ended' | 'lost'; exit?: number };
export type AihubRunKind = 'drill' | 'upgrade';

/** What 「检查」 reads: the server's arch, its AIHub containers, the run in progress or last, and the channel's newest. */
export type AihubCheck = {
  arch?: AihubArch;
  containers: AihubContainer[];
  run?: AihubRun;
  /** The channel's newest for the server's arch; absent when the channel has none (or the arch has no image). */
  latest?: { version: string };
};

/** The drill's plan as deploy.sh prints it (@plan lines), in order; the page shows the keys it knows. */
export type AihubPlan = { key: string; value: string }[];

/** 'connect' logging in and checking the server; 'download' the archive and package; then deploy.sh's steps. */
export type AihubUpgradePhase = 'connect' | 'download' | 'check' | 'backup' | 'switch' | 'verify';

/** How a drill or upgrade ended when it ran to deploy.sh's end. */
export type AihubOutcome = { kind: AihubRunKind; version: string; previous?: string; plan: AihubPlan };

/**
 * A shared AIHub's drill or upgrade, a job of the main process (one per AIHub address): it stays when Settings closes
 * or the window reloads; its outcome stays until dismissed and is lost when the app quits (the run's log on the server
 * keeps the record, and 「检查」 finds the run again).
 */
export type AihubUpgradeJob = {
  aihub: string;
  kind: AihubRunKind;
  version: string;
  phase: AihubUpgradePhase;
  /** The run's last 200 log lines. */
  lines: string[];
  plan: AihubPlan;
  started: number;
  finished?: number;
  /**
   * Present once it ended: ok with the outcome; 'rolled-back' (deploy.sh exit 10: the new version failed after the
   * switch and the previous one runs again); else why, with deploy.sh's last lines as `detail`.
   */
  result?: SshResult<AihubOutcome>;
};

/** What a drill or upgrade starts with: the version 「检查」 showed, the container when the server has several. */
export type AihubUpgradeInput = { kind: AihubRunKind; version: string; container?: string; confirmPrune?: string[] };

const backupName = /^aihub-backup-[A-Za-z0-9._+-]+-[0-9]{8}T[0-9]{6}Z$/;
const containerName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** Why an upgrade input is refused before anything runs; undefined when it is fine. */
export function aihubInputIssue(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return 'input';
  const value = input as Record<string, unknown>;
  if (value.kind !== 'drill' && value.kind !== 'upgrade') return 'kind';
  if (typeof value.version !== 'string' || !AIHUB_VERSION.test(value.version)) return 'version';
  if (value.container !== undefined && (typeof value.container !== 'string' || !containerName.test(value.container))) return 'container';
  if (value.confirmPrune !== undefined) {
    if (value.kind !== 'upgrade' || !Array.isArray(value.confirmPrune) || value.confirmPrune.length > 64 ||
      !value.confirmPrune.every(name => typeof name === 'string' && backupName.test(name))) return 'confirmPrune';
  }
  return undefined;
}

const say = `say() { printf '${REMOTE_MARKER.replace('\t', '\\t')}%s\\t%s\\n' "$1" "$(printf '%s' "$2" | tr '\\t\\r\\n' '   ')"; }`;

/** The run WORK/current names, as one '@pf run' line: kind, version, log, state, exit code. */
const runLines = (work: string) => [
  `if [ -f ${work}/current ]; then`,
  `  IFS="$(printf '\\t')" read -r kind ver log pid < ${work}/current || true`,
  `  code=$(sed -n 's/^@exit \\([0-9][0-9]*\\)$/\\1/p' "$log" 2>/dev/null | tail -n 1)`,
  '  if [ -n "$code" ]; then state=ended; elif [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then state=running; else state=lost; fi',
  `  printf '${REMOTE_MARKER.replace('\t', '\\t')}run\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$kind" "$ver" "$log" "$state" "$code"`,
  'fi',
];

/**
 * 「检查」: root or not, the server's arch, the current run, and every running container whose entrypoint is /aihub with
 * the version it prints. Read only.
 */
export function aihubCheckScript(work = AIHUB_WORK): string {
  return [
    'export LC_ALL=C',
    `D='${DOCKER}'`,
    say,
    'say uid "$(id -u)"',
    'say arch "$(uname -m)"',
    '[ "$(id -u)" = 0 ] || exit 0',
    ...runLines(work),
    'command -v docker >/dev/null 2>&1 || { say nodocker 1; exit 0; }',
    'for id in $($D ps -q --no-trunc 2>/dev/null); do',
    `  case "$($D inspect --type container --format '{{json .Config.Entrypoint}}' "$id" 2>/dev/null)" in '["/aihub"'*) ;; *) continue ;; esac`,
    `  name=$($D inspect --type container --format '{{.Name}}' "$id" 2>/dev/null); name=\${name#/}`,
    '  ver=$($D exec "$id" /aihub -version 2>/dev/null | tail -n 1 | tr -d "\\r\\t")',
    `  printf '${REMOTE_MARKER.replace('\t', '\\t')}aihub\\t%s\\t%s\\n' "$name" "$ver"`,
    'done',
  ].join('\n');
}

/** What aihubCheckScript printed: undefined `uid` is a script that did not run (banner only). */
export type AihubCheckReport = { uid?: string; machine?: string; docker: boolean; containers: AihubContainer[]; run?: AihubRun };

export function parseAihubCheck(lines: readonly string[], work = AIHUB_WORK): AihubCheckReport {
  const report: AihubCheckReport = { docker: true, containers: [] };
  for (const line of lines) {
    if (!line.startsWith(REMOTE_MARKER)) continue;
    const [key, ...rest] = line.slice(REMOTE_MARKER.length).split('\t');
    if (key === 'uid') report.uid = rest.join('\t');
    else if (key === 'arch') report.machine = rest.join('\t');
    else if (key === 'nodocker') report.docker = false;
    else if (key === 'aihub' && rest[0] && containerName.test(rest[0])) report.containers.push({ name: rest[0], version: (rest[1] ?? '').trim() });
    else if (key === 'run') report.run = parseRun(rest, work);
  }
  return report;
}

function parseRun([kind, version, log, state, code]: string[], work: string): AihubRun | undefined {
  if ((kind !== 'drill' && kind !== 'upgrade') || !version || !log?.startsWith(`${work}/runs/`)) return undefined;
  if (state !== 'running' && state !== 'ended' && state !== 'lost') return undefined;
  return { kind, version, log, state, ...(state === 'ended' && /^\d+$/.test(code ?? '') && { exit: Number(code) }) };
}

/** The deploy.sh tag of a channel version. */
export const aihubTag = (version: string) => `v${version}`;

/**
 * Downloads (or reuses) the archive and package of `source`, checks them, unpacks the package and starts deploy.sh
 * detached for `input`; prints '@pf log <path>' when it started, or '@pf error <code>' (not-root, busy, download, sha,
 * package) and nothing started. `stamp`: the run's UTC time (YYYYMMDDTHHMMSSZ).
 */
export function aihubStartScript(source: AihubSource, input: AihubUpgradeInput, stamp: string, work = AIHUB_WORK): string {
  if (aihubInputIssue(input) || input.version !== source.version || !/^\d{8}T\d{6}Z$/.test(stamp)) throw new Error('Invalid AIHub upgrade input.');
  const dir = `${work}/${source.version}`;
  const log = `${work}/runs/${stamp}-${input.kind}-${source.version}.log`;
  const tag = aihubTag(source.version);
  const args = input.kind === 'drill' ? [tag, '--on-server', '--package', dir, '--dry-run']
    : [tag, '--on-server', '--package', dir, '--confirm', tag, ...(input.confirmPrune?.length ? ['--confirm-prune', input.confirmPrune.join(',')] : [])];
  const pkg = JSON.stringify({ version: source.version, arch: source.arch, imageId: source.imageId, manifestDigest: source.manifestDigest, archive: 'image.tar.zst' });
  const fetch = (file: AihubSource['archive']) =>
    `fetch ${shellQuote(file.url)} ${shellQuote(file.sha256)} ${shellQuote(file.file)}`;
  return [
    'set -u',
    'export LC_ALL=C',
    say,
    `W=${shellQuote(work)}`,
    `[ "$(id -u)" = 0 ] || { say error not-root; exit 0; }`,
    'umask 077',
    'mkdir -p "$W/downloads" "$W/runs" || { say error package; exit 0; }',
    ...runLines(work).map(line => line.replace(/^ {2}printf .*$/, '  [ "$state" != running ] || { say error busy; exit 0; }')),
    'fetch() {',
    '  f="$W/downloads/$3"',
    `  if [ -f "$f" ] && printf '%s  %s\\n' "$2" "$f" | sha256sum -c --status; then return 0; fi`,
    '  say phase download',
    `  curl --proto '=https' -fsSL --retry 3 -o "$f.part" "$1" || { rm -f "$f.part"; say error download; exit 0; }`,
    '  mv -f "$f.part" "$f"',
    `  printf '%s  %s\\n' "$2" "$f" | sha256sum -c --status || { rm -f "$f"; say error sha; exit 0; }`,
    '}',
    fetch(source.archive),
    fetch(source.deploy),
    `K=${shellQuote(dir)}`,
    'rm -rf "$K" && mkdir -p "$K" || { say error package; exit 0; }',
    `tar -xzf "$W/downloads/"${shellQuote(source.deploy.file)} -C "$K" && [ -f "$K/deploy.sh" ] || { say error package; exit 0; }`,
    `ln -f "$W/downloads/"${shellQuote(source.archive.file)} "$K/image.tar.zst" || { say error package; exit 0; }`,
    `printf '%s\\n' ${shellQuote(pkg)} > "$K/package.json"`,
    `log=${shellQuote(log)}`,
    'cd "$K"',
    // Before the log is named: the job's first read may come before the detached run is scheduled to open it.
    ': > "$log" || { say error package; exit 0; }',
    `${input.container ? `AIHUB_CONTAINER=${shellQuote(input.container)} ` : ''}setsid sh -c 'sh ./deploy.sh "$@" > "$0" 2>&1; echo "@exit $?" >> "$0"' "$log" ${args.map(shellQuote).join(' ')} < /dev/null > /dev/null 2>&1 &`,
    'pid=$!',
    `printf '%s\\t%s\\t%s\\t%s\\n' ${shellQuote(input.kind)} ${shellQuote(source.version)} "$log" "$pid" > "$W/current"`,
    'say log "$log"',
  ].join('\n');
}

/**
 * The lines of run `log` after line `from`, each as '@pf line <text>', then '@pf total <lines so far>' and
 * '@pf alive 1' while its process lives. '@pf gone 1' for a log that is not there.
 */
export function aihubFollowScript(log: string, from: number, work = AIHUB_WORK): string {
  if (!log.startsWith(`${work}/runs/`) || /[^A-Za-z0-9._/-]/.test(log) || !Number.isSafeInteger(from) || from < 0) {
    throw new Error('Invalid AIHub run log.');
  }
  return [
    'export LC_ALL=C',
    say,
    `log=${shellQuote(log)}`,
    '[ -f "$log" ] || { say gone 1; exit 0; }',
    'total=$(wc -l < "$log" | tr -d " ")',
    `awk -v a=${from + 1} -v b="$total" 'NR>=a && NR<=b { print "${REMOTE_MARKER.replace('\t', '\\t')}line\\t" $0 }' "$log"`,
    'say total "$total"',
    `if IFS="$(printf '\\t')" read -r _k _v l pid < ${work}/current 2>/dev/null && [ "$l" = "$log" ] && kill -0 "$pid" 2>/dev/null; then say alive 1; fi`,
  ].join('\n');
}

export type AihubFollowReport = { gone: boolean; lines: string[]; total?: number; alive: boolean };

export function parseAihubFollow(lines: readonly string[]): AihubFollowReport {
  const report: AihubFollowReport = { gone: false, lines: [], alive: false };
  for (const line of lines) {
    if (!line.startsWith(REMOTE_MARKER)) continue;
    const rest = line.slice(REMOTE_MARKER.length);
    const tab = rest.indexOf('\t');
    const key = tab < 0 ? rest : rest.slice(0, tab);
    const value = tab < 0 ? '' : rest.slice(tab + 1);
    if (key === 'line') report.lines.push(value);
    else if (key === 'total' && /^\d+$/.test(value)) report.total = Number(value);
    else if (key === 'alive') report.alive = true;
    else if (key === 'gone') report.gone = true;
  }
  return report;
}

/** deploy.sh's steps (its header) by the page's phases. */
const stepPhase: Record<string, AihubUpgradePhase> = { 0: 'check', 1: 'check', 2: 'backup', 3: 'backup', 4: 'backup', 5: 'backup', 6: 'switch', 7: 'verify', 8: 'verify' };

/** What one log line says to the job: a phase, a plan entry, the exit code, or nothing. */
export type DeployLine = { phase: AihubUpgradePhase } | { plan: { key: string; value: string } } | { exit: number } | undefined;

export function deployLine(line: string): DeployLine {
  const step = /^== step (\d+): /.exec(line);
  if (step) return stepPhase[step[1]] ? { phase: stepPhase[step[1]] } : undefined;
  const plan = /^@plan\t([a-z][a-z0-9-]{0,31})\t(.*)$/.exec(line);
  if (plan) return { plan: { key: plan[1], value: plan[2].slice(0, 2000) } };
  const exit = /^@exit (\d+)$/.exec(line);
  return exit ? { exit: Number(exit[1]) } : undefined;
}

/** Why deploy.sh stopped, from its log: the `FAILED at step` reason, else its last `deploy:` line. */
export function deployReason(lines: readonly string[]): string | undefined {
  const failed = lines.map(line => /^deploy: FAILED at step [^:]*: (.+)$/.exec(line)?.[1]).find(Boolean);
  if (failed) return failed;
  return [...lines].reverse().map(line => /^deploy: (.+)$/.exec(line)?.[1]).find(Boolean);
}

/** The last `deployed=<version> previous=<old>` line's previous version, when deploy.sh printed one. */
export function deployPrevious(lines: readonly string[]): string | undefined {
  for (const line of [...lines].reverse()) {
    const match = /^deployed=\S+ previous=(\S+)/.exec(line);
    if (match) return match[1];
  }
  return undefined;
}

/**
 * The old backups a drill's plan says the upgrade will delete (its `prune` entry, names separated by commas or spaces):
 * what the upgrade passes as confirmPrune, so it deletes exactly what the drill showed.
 */
export function planPrune(plan: AihubPlan): string[] {
  const value = plan.find(entry => entry.key === 'prune')?.value ?? '';
  return value.split(/[\s,]+/).filter(name => backupName.test(name)).sort();
}
