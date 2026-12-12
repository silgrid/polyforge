// Installing a remote host over SSH, for the add dialog (shared/client-app-bridge.ts RemoteInstall). The page sends
// structured values only: every remote script is built here or in shared/workstation-install.ts from values checked
// again with the shared rules, so the page cannot run a command of its own. A session is a server this page logged
// in to; each request logs in again with the app key (the server's key must still be the remembered one), and a run
// (installing Docker or the host) keeps its own connection until it ends. A host key read from a container stays in
// this process: it goes to addHost / updateHost, never to the page or a log. ssh2 loads on first use.
// The image upgrade of a saved host is not the page's: it is a job of this process (image-upgrade-jobs.ts, one per host)
// with a session of its own (owner jobOwner), so closing Settings or reloading the window leaves it running.
// A saved HTTP host the installer moved to HTTPS on the same host and port (install-workstation.sh, dev.31: a host
// published on a non-loopback address is HTTPS only) is followed: after its image upgrade the job reads the front's
// CA and moves the saved host to the new address; a host upgraded otherwise moves when it is connected over SSH once.
import { randomBytes } from 'node:crypto';
import type { App, IpcMain, IpcMainInvokeEvent, WebContents } from 'electron';
import { NATIVE_SETUP } from '../launcher/bridge.ts';
import { aihubAddress } from '../shared/aihub-upgrade.ts';
import type { AihubArch, AihubCheck, AihubSource, AihubUpgradeJob } from '../shared/aihub-upgrade.ts';
import { CLIENT_REMOTE_INSTALL } from '../shared/client-app-bridge.ts';
import { NATIVE_REMOTE_IPC } from '../shared/native-remote-bridge.ts';
import { NativeClientError, nativeStart } from '../shared/native-remote.ts';
import type { NativePreflight, NativeProgress } from '../shared/native-remote.ts';
import type {
  DockerInstallOffer, DockerInstallOptions, ExistingHost, HostCheck, HostFacts, ImageUpgradeJob, ImageUpgradePhase, InstallPlan,
  PrecheckResult, RemoteInstallEvent, RemoteRunKind, SshAuth, SshFailure, SshFailureCode, SshHostKey, SshIdentity, SshResult, SshTarget,
  InstallerSource, WorkstationId, WorkstationInstall, WorkstationResult,
} from '../shared/client-app-bridge.ts';
import {
  authorizedKeyCommand, compareHostVersions, dockerInstallOffer, dockerInstallScript, hostVersion, httpsMove,
  installAddressIssue, installerError, installerOutcome, installPathIssue, installPlanIssue, keyIssue, loopbackHost, nameIssue, normalizeInstallPath,
  osFamily, parseOrigin,
  parseOsRelease, parseRemoteMarker, parseSshTarget, REMOTE_MARKER, remoteIssueFailure, resourceIssue, ROOT_AUTHORIZED_KEYS,
  shellPath, shellQuote, sshAuthIssue, sshImageUpgradeScript, sshInstallScript, validAihubOwner,
} from '../shared/workstation-install.ts';
import { memoryText, WORKSTATION_COPY } from '../shared/workstation-copy.ts';
import { isRecord, record } from '../shared/wire.ts';
import { AihubUpgrader } from './aihub-upgrade.ts';
import { hostCa } from './host-trust.ts';
import { ImageUpgradeJobs, imageUpgradeQuitGate } from './image-upgrade-jobs.ts';
import type { ImageJobSink } from './image-upgrade-jobs.ts';
import { macOwner } from './mac-owner.ts';
import { nativeIntentKey } from './native-ordinary-install.ts';
import { nativeUIFlow, startOrdinaryFromLauncher } from './remote-install-native.ts';
import type { LauncherSetupOrigin, LauncherSetupPolicy, NativeDesktop } from './remote-install-native.ts';
import type { PromptScope } from './native-sudo-prompt.ts';
import type { AppKey, SshStore } from './ssh-identity.ts';
import type { ExecEnd, Execution, LoginAuth, LoginOptions, LoginResult, SshConnection } from './ssh-session.ts';

const { ssh: sshCopy, check: checkCopy, existing: existingCopy, installer: installerCopy, resources: resourcesCopy } = WORKSTATION_COPY;

/** The installer's Docker endpoint (install-workstation.sh): every remote docker call uses it too. */
const DOCKER = 'docker --host unix:///var/run/docker.sock';
/**
 * The repository the installer tags the host image with: polyforge-base:<version> (install-workstation.sh obtain, from
 * dev.26 on); the image is loaded from the channel, not pulled.
 */
export const HOST_IMAGE_REPO = 'polyforge-base';
/** The image the installers up to dev.25 pulled (--version); hosts they installed still carry its tag. */
export const LEGACY_HOST_IMAGE = 'ghcr.io/silgrid/polyforge-workstation';
const project = /^pf-station-[0-9a-f]{24}$/;
const containerId = /^[0-9a-f]{64}$/;
const stationTarget = '/var/lib/polyforge/station';
/**
 * How long a run's Ctrl-C may take: a migration stops the old station with a 90 s grace. Transition code of the volume
 * to directory migration: shrink it with install-workstation.sh's migration block, under that block's deletion condition.
 */
const cancelWait = 100_000;
/** How long a report or another short Docker query may take on the server: a hung dockerd ends as 'timeout'. */
const reportWait = 60_000;
const logLines = 200;
const maxSessions = 4;
/** A failed docker update's stderr kept as the failure's detail: its last lines. */
const maxDetailLines = 20;

// ---- Remote scripts (POSIX sh, run through ssh-session's remoteCommand) ----

/** say KEY VALUE prints '@pf<TAB>KEY<TAB>VALUE' on one line (tabs and newlines in VALUE become spaces). */
const reportHead = [
  'export LC_ALL=C',
  `D='${DOCKER}'`,
  `say() { printf '@pf\\t%s\\t%s\\n' "$1" "$(printf '%s' "$2" | tr '\\t\\r\\n' '   ')"; }`,
  'say uid "$(id -u)"',
  'say uname "$(uname -s) $(uname -m)"',
  'say os "$(base64 < /etc/os-release 2>/dev/null)"',
  'say cpus "$(nproc 2>/dev/null)"',
  `say memory "$(sed -n 's/^MemTotal:[[:space:]]*\\([0-9]*\\) kB$/\\1/p' /proc/meminfo 2>/dev/null)"`,
  // Phase one installs as root: nothing more for anyone else.
  '[ "$(id -u)" = 0 ] || exit 0',
];

const infoFormat = '{{.OSType}}|{{.Architecture}}|{{.ServerVersion}}|{{.DockerRootDir}}|{{json .SecurityOptions}}|{{.CgroupVersion}}';
const hostFormat = [
  '{{json .Id}}',
  '{{json (index .Config.Labels "com.docker.compose.project")}}',
  '{{json (index .Config.Labels "com.docker.compose.project.working_dir")}}',
  '{{json .Image}}',
  '{{json .State.Status}}',
  // inspect templates run on the JSON map: a container without a health check has no Health key at all.
  '{{with index .State "Health"}}{{json .Status}}{{else}}null{{end}}',
  '{{json .Mounts}}',
  '{{json .HostConfig.NanoCpus}}',
  '{{json .HostConfig.Memory}}',
  // Only the origin: the key (PF_STATION_PASSWORD) never leaves the server while hosts are listed.
  '{{range .Config.Env}}{{if eq (index (split . "=") 0) "PF_STATION_ORIGIN"}}{{json .}}{{end}}{{end}}',
].join('{{"\\t"}}');

/** Every station container of a Compose project, one '@pf host' line each, and the tags of their images. */
const hostLines = [
  'ids=$($D ps -aq --no-trunc --filter label=com.docker.compose.service=station 2>/dev/null)',
  'if [ -n "$ids" ]; then',
  `  $D inspect --type container --format '${hostFormat}' $ids 2>/dev/null | while IFS= read -r line; do printf '@pf\\thost\\t%s\\n' "$line"; done`,
  `  images=$($D inspect --type container --format '{{.Image}}' $ids 2>/dev/null | sort -u)`,
  `  [ -z "$images" ] || $D image inspect --format '{{json .Id}}{{"\\t"}}{{json .RepoTags}}' $images 2>/dev/null | ` +
    `while IFS= read -r line; do printf '@pf\\ttag\\t%s\\n' "$line"; done`,
  'fi',
];

const dockerLines = [
  '[ -x /snap/bin/docker ] && say snap 1',
  'docker=$(command -v docker 2>/dev/null)',
  'say docker "$docker"',
  '[ -n "$docker" ] || exit 0',
  'say dockerversion "$(docker --version 2>&1 | head -n 1)"',
  '[ -S /var/run/docker.sock ] && say socket 1',
  'for s in /run/user/*/docker.sock; do [ -S "$s" ] && { say rootless 1; break; }; done',
  `if ! info=$($D info --format '${infoFormat}' 2>/dev/null); then`,
  '  say infoerror "$($D info 2>&1 >/dev/null | head -n 1)"',
  '  exit 0',
  'fi',
  'say info "$info"',
  'if compose=$($D compose version --short 2>/dev/null); then say compose "$compose"; else say composefail 1; fi',
];

export type PrecheckInput = { plan: InstallPlan; source?: InstallerSource };

/** The read-only checks for `plan`: facts for root only, then the tools, directories, port, Docker and the hosts. */
export function precheckScript({ plan, source }: PrecheckInput): string {
  const port = String(plan.port);
  return [
    ...reportHead,
    '[ -d /run/systemd/system ] && say systemd 1',
    `command -v bash >/dev/null 2>&1 && say bash "$(bash -c 'echo "\${BASH_VERSINFO[0]}"' 2>/dev/null)"`,
    'missing=',
    'for tool in base64 cmp curl find flock gzip mktemp realpath sha256sum stat tar; do',
    '  command -v "$tool" >/dev/null 2>&1 || missing="$missing $tool"',
    'done',
    // The installer needs the GNU forms.
    'command -v realpath >/dev/null 2>&1 && ! realpath -zm / >/dev/null 2>&1 && missing="$missing realpath"',
    'command -v stat >/dev/null 2>&1 && ! stat -c %u / >/dev/null 2>&1 && missing="$missing stat"',
    'say missing "$missing"',
    'near() { p=$1; while [ ! -e "$p" ] && [ "$p" != / ]; do p=$(dirname -- "$p"); done; printf \'%s\' "$p"; }',
    "avail() { df -Pk -- \"$1\" 2>/dev/null | tail -n 1 | tr -s ' ' | cut -d' ' -f4; }",
    // 'dir UID MODE FULL' (FULL 1 when it has an entry), 'other' (a link or a file), 'absent' (can be made) or 'readonly'.
    'dirinfo() {',
    '  if [ -L "$1" ] || { [ -e "$1" ] && [ ! -d "$1" ]; }; then printf other',
    '  elif [ -d "$1" ]; then',
    '    full=1; [ -z "$(find "$1" -mindepth 1 -maxdepth 1 -print -quit 2>&1)" ] && full=0',
    `    printf 'dir %s %s' "$(stat -c '%u %a' -- "$1")" "$full"`,
    '  else p=$(near "$1"); if [ -d "$p" ] && [ -w "$p" ]; then printf absent; else printf readonly; fi',
    '  fi',
    '}',
    // The installer resolves both directories the same way (realpath -m) and names the project after the data one.
    `data=$(realpath -m -- ${shellPath(plan.dataDir)} 2>/dev/null)`,
    `ws=$(realpath -m -- ${shellPath(plan.workspaceDir)} 2>/dev/null)`,
    'say data "$data"',
    'say workspace "$ws"',
    'if [ -n "$data" ] && [ -n "$ws" ]; then',
    `  say project "pf-station-$(printf '%s' "$data" | sha256sum | cut -c1-24)"`,
    '  say dirdata "$(dirinfo "$data")"',
    '  say dirstation "$(dirinfo "$data/station")"',
    '  say dirworkspace "$(dirinfo "$ws")"',
    '  say diskdata "$(avail "$(near "$data")")"',
    '  say diskworkspace "$(avail "$(near "$ws")")"',
    'fi',
    `if command -v ss >/dev/null 2>&1; then say port "$(ss -tlnp 'sport = :${port}' 2>/dev/null | tail -n +2 | head -n 1)"; else say noss 1; fi`,
    // Every TCP port something listens on (the last ':' part of each local address), for the free port 「改用 N」 offers.
    `command -v ss >/dev/null 2>&1 && say listening "$(ss -tln 2>/dev/null | tail -n +2 | tr -s ' ' | cut -d' ' -f4 | sed 's/.*://' | sort -un)"`,
    // The installer and the images it loads come from the channel host: one probe of the installer covers all three.
    ...source ? [
      `command -v curl >/dev/null 2>&1 && { curl --proto =https -fsS -o /dev/null -r 0-0 --max-time 15 ${shellQuote(source.url)} </dev/null >/dev/null 2>&1; say download "$?"; }`,
    ] : [],
    'command -v getenforce >/dev/null 2>&1 && say selinux "$(getenforce 2>/dev/null)"',
    ...dockerLines,
    'root=${info#*|*|*|}; root=${root%|*|*}',
    'say diskroot "$(avail "$root")"',
    `say portowner "$($D ps --filter publish=${port} --format '{{.Label "com.docker.compose.project"}}|{{.Names}}' 2>/dev/null | head -n 1)"`,
    ...hostLines,
    '',
  ].join('\n');
}

/** The server's facts and its Polyforge hosts (settings, the resource limits, and before a run that needs them). */
export function hostsScript(): string {
  return [...reportHead, ...dockerLines, ...hostLines, ''].join('\n');
}

function container(id: string) {
  if (!containerId.test(id)) throw new TypeError('Not a container id.');
  return id;
}

/** Prints 'PF_STATION_PASSWORD=<key>' from the container's environment, nothing else. */
export function readKeyScript(id: string): string {
  const format = '{{range .Config.Env}}{{if eq (index (split . "=") 0) "PF_STATION_PASSWORD"}}{{.}}{{"\\n"}}{{end}}{{end}}';
  return ['export LC_ALL=C', `${DOCKER} inspect --type container --format '${format}' ${container(id)}`, ''].join('\n');
}

/** docker start for the station and its project's HTTPS front, then up to 180 s (the installer's wait) for health. */
export function startScript(id: string, compose: string): string {
  if (!project.test(compose)) throw new TypeError('Not a host project.');
  return [
    'export LC_ALL=C',
    `D='${DOCKER}'`,
    `$D start ${container(id)} >/dev/null || exit 1`,
    `for c in $($D ps -aq --filter label=com.docker.compose.project=${compose} --filter label=com.docker.compose.service=caddy 2>/dev/null); do`,
    '  $D start "$c" >/dev/null 2>&1',
    'done',
    'i=0',
    'while [ "$i" -lt 60 ]; do',
    `  case $($D inspect --type container --format '{{.State.Status}}/{{with index .State "Health"}}{{.Status}}{{end}}' ${id} 2>/dev/null) in`,
    '    running/healthy|running/) exit 0 ;;',
    '    exited/*|dead/*) exit 1 ;;',
    '  esac',
    '  sleep 3',
    '  i=$((i + 1))',
    'done',
    'exit 1',
    '',
  ].join('\n');
}

/** docker update: CPUs and memory at once, swap capped at the memory limit, as the installer writes them. */
export function updateScript(id: string, limits: { cpus: number; memoryMiB: number }): string {
  if (!Number.isSafeInteger(limits.cpus) || !Number.isSafeInteger(limits.memoryMiB)) throw new TypeError('Limits must be integers.');
  const memory = `${limits.memoryMiB}m`;
  return ['export LC_ALL=C', `${DOCKER} update --cpus ${limits.cpus} --memory ${memory} --memory-swap ${memory} ${container(id)}`, ''].join('\n');
}

const projectFilter = (compose: string) => `label=com.docker.compose.project=${compose}`;

/**
 * Right before a host install: the Compose project the installer will use for `plan` (named after the resolved data
 * directory, as install-workstation.sh and precheckScript name it) as '@pf project NAME', then '@pf absent 1' when
 * Docker has no container, network or volume of it yet. Exits non-zero when it cannot tell.
 */
export function projectScript(plan: Pick<InstallPlan, 'dataDir'>): string {
  return [
    'export LC_ALL=C',
    `D='${DOCKER}'`,
    `data=$(realpath -m -- ${shellPath(plan.dataDir)} 2>/dev/null) && [ -n "$data" ] || exit 1`,
    `p=pf-station-$(printf '%s' "$data" | sha256sum | cut -c1-24)`,
    `printf '@pf\\tproject\\t%s\\n' "$p"`,
    `f=${projectFilter('$p')}`,
    'c=$($D ps -aq --filter "$f") && n=$($D network ls -q --filter "$f") && v=$($D volume ls -q --filter "$f") || exit 1',
    `if [ -z "$c$n$v" ]; then printf '@pf\\tabsent\\t1\\n'; fi`,
    '',
  ].join('\n');
}

/**
 * After a cancelled install, for the Compose project it created (projectScript found none of it before): removes the
 * project's containers, networks and volumes, then looks again a second later, since a request Compose sent before
 * it stopped may still land; at most 5 rounds. Directories are never touched. One line for the log when it removed
 * something; exits non-zero when something is left.
 */
export function cleanupScript(compose: string): string {
  if (!project.test(compose)) throw new TypeError('Not a host project.');
  return [
    'export LC_ALL=C',
    `D='${DOCKER}'`,
    `f=${projectFilter(compose)}`,
    'round=0',
    'while :; do',
    '  c=$($D ps -aq --filter "$f") && n=$($D network ls -q --filter "$f") && v=$($D volume ls -q --filter "$f") || exit 1',
    '  [ -n "$c$n$v" ] || break',
    '  [ "$round" -lt 5 ] || exit 1',
    '  round=$((round + 1))',
    '  [ -z "$c" ] || $D rm --force $c >/dev/null 2>&1',
    '  [ -z "$n" ] || $D network rm $n >/dev/null 2>&1',
    '  [ -z "$v" ] || $D volume rm $v >/dev/null 2>&1',
    '  sleep 1',
    'done',
    `[ "$round" = 0 ] || printf 'Removed what the cancelled install had created in Docker (Compose project %s); the directories were kept.\\n' ${compose}`,
    '',
  ].join('\n');
}

/** Where Caddy keeps the root certificate of its internal CA in the HTTPS front's data volume (README of apps/workstation). */
export const CADDY_ROOT = '/data/caddy/pki/authorities/local/root.crt';

/**
 * Prints the root certificate of the internal CA of a host's HTTPS front: the running caddy container of the Compose
 * project `project`, or of the project the installer names after `dataDir` (as projectScript does). Exits 3 when the
 * project has no running front. Read-only: `docker exec … cat`, never a key.
 */
export function caScript(where: { project: string } | Pick<InstallPlan, 'dataDir'>): string {
  let name: string[];
  if ('project' in where) {
    if (!project.test(where.project)) throw new TypeError('Not a host project.');
    name = [`p=${where.project}`];
  } else {
    name = [`data=$(realpath -m -- ${shellPath(where.dataDir)} 2>/dev/null) && [ -n "$data" ] || exit 1`,
      `p=pf-station-$(printf '%s' "$data" | sha256sum | cut -c1-24)`];
  }
  return [
    'export LC_ALL=C',
    `D='${DOCKER}'`,
    ...name,
    `c=$($D ps -q --filter ${projectFilter('$p')} --filter label=com.docker.compose.service=caddy 2>/dev/null | head -n 1)`,
    '[ -n "$c" ] || exit 3',
    `$D exec "$c" cat ${CADDY_ROOT}`,
    '',
  ].join('\n');
}

/** After a password login: root only, then authorizedKeyCommand and the SELinux labels where there are any. */
export function authorizeScript(publicKey: string): string {
  const dir = ROOT_AUTHORIZED_KEYS.slice(0, ROOT_AUTHORIZED_KEYS.lastIndexOf('/'));
  return [
    'export LC_ALL=C',
    `[ "$(id -u)" = 0 ] || { printf '@pf\\terror\\tnot-root\\n'; exit 3; }`,
    `{ ${authorizedKeyCommand(publicKey)}; } || exit 1`,
    `if command -v restorecon >/dev/null 2>&1; then restorecon -R ${dir} || true; fi`,
    '',
  ].join('\n');
}

/** Ctrl-C to a run's process group (sshd starts each command in its own session). */
export function cancelScript(pgid: number): string {
  if (!Number.isSafeInteger(pgid) || pgid < 2) throw new TypeError('Not a process group.');
  return `kill -INT -${pgid}\n`;
}

/**
 * The host's login route seen from the server itself: the HTTP status, or 000. A name resolves to the server's own
 * loopback; an IPv6 address (in brackets) is reached as it is, curl's --resolve taking no IPv6 name.
 */
export function probeScript(plan: Pick<WorkstationInstall, 'scheme' | 'host' | 'port'>): string {
  const authority = `${plan.host}:${plan.port}`;
  const resolve = plan.host.startsWith('[') ? '' : `--resolve ${shellQuote(`${authority}:127.0.0.1`)} `;
  return [
    'export LC_ALL=C',
    `curl -${plan.scheme === 'https' ? 'k' : ''}sS -o /dev/null -w '%{http_code}' --max-time 10 ${resolve}` +
      `${shellQuote(`${plan.scheme}://${authority}/api/web-auth`)} </dev/null 2>/dev/null`,
    '',
  ].join('\n');
}

/**
 * The SSH tunnel to a host published on its server's loopback (`host`:`port`), through the login of `target`: the same
 * port on this Mac, so the address the page signs in at is the host's own origin (its Host check).
 */
export function tunnelCommand(target: SshTarget, host: string, port: number): string {
  const server = target.host.startsWith('[') ? target.host.slice(1, -1) : target.host;
  const login = `${target.user}@${server}`;
  return `ssh -N -L ${port}:${host}:${port}${target.port === 22 ? '' : ` -p ${target.port}`} ` +
    (/^[A-Za-z0-9._@:-]+$/.test(login) ? login : shellQuote(login));
}

// ---- Reading a report ----

export type Report = { values: Map<string, string>; hosts: string[][]; tags: string[][] };

/** The '@pf' lines of a report script's stdout; anything else (a login banner, a ~/.bashrc echo) is ignored. */
export function parseReport(lines: readonly string[]): Report {
  const report: Report = { values: new Map(), hosts: [], tags: [] };
  for (const line of lines) {
    if (!line.startsWith(REMOTE_MARKER)) continue;
    const [key, ...rest] = line.slice(REMOTE_MARKER.length).split('\t');
    if (key === 'host') report.hosts.push(rest);
    else if (key === 'tag') report.tags.push(rest);
    else if (!report.values.has(key)) report.values.set(key, rest.join('\t'));
  }
  return report;
}

function json(text: string | undefined): unknown {
  if (!text) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

type DockerInfo = { os: string; arch: string; version: string; root: string; security: string[]; cgroup: string };

function dockerInfo(text: string | undefined): DockerInfo | undefined {
  if (!text) return undefined;
  const parts = text.split('|');
  if (parts.length < 6) return undefined;
  const [os, arch, version] = parts;
  const cgroup = parts.at(-1)!;
  const security = json(parts.at(-2));
  return {
    os, arch, version, cgroup, root: parts.slice(3, -2).join('|'),
    security: Array.isArray(security) ? security.filter((item): item is string => typeof item === 'string') : [],
  };
}

function os(report: Report) {
  const text = Buffer.from((report.values.get('os') ?? '').replace(/\s+/g, ''), 'base64').toString('utf8');
  return parseOsRelease(text);
}

function count(text: string | undefined): number {
  return /^\d{1,15}$/.test(text ?? '') ? Number(text) : 0;
}

export function reportFacts(report: Report): HostFacts {
  const info = dockerInfo(report.values.get('info'));
  const compose = report.values.get('compose');
  return {
    system: os(report).name,
    cpus: count(report.values.get('cpus')),
    memoryMiB: Math.floor(count(report.values.get('memory')) / 1024),
    ...(info?.version && { docker: info.version }),
    ...(compose && { compose: compose.replace(/^v/, '') }),
  };
}

type SavedHost = { id: WorkstationId; name: string; origin: string };

/** The saved host at `origin`: the one saved there, else the HTTP one the installer moved there (httpsMove). */
function savedAt<T extends SavedHost>(saved: readonly T[], origin: string): T | undefined {
  return saved.find(row => row.origin === origin) ?? saved.find(row => httpsMove(row.origin, origin));
}
/** The hosts, and each one's Compose project by container (for startExisting). */
type FoundHosts = { hosts: ExistingHost[]; projects: Map<string, string> };

const states: Record<string, ExistingHost['state']> = { running: 'running', restarting: 'restarting' };

/** The host version (v and a release, hostVersion) an image tag names: polyforge-base:<release>, or an older ghcr.io tag. */
export function hostTagVersion(tag: string): string | undefined {
  const version = tag.startsWith(`${HOST_IMAGE_REPO}:`) ? `v${tag.slice(HOST_IMAGE_REPO.length + 1)}`
    : tag.startsWith(`${LEGACY_HOST_IMAGE}:`) ? tag.slice(LEGACY_HOST_IMAGE.length + 1) : '';
  return hostVersion(version) ? version : undefined;
}
const healths = new Set(['healthy', 'unhealthy', 'starting']);

/** The Polyforge hosts among a report's station containers: a pf-station-<24 hex> project with an origin and the station mount. */
export function reportHosts(report: Report, appVersion: string | undefined, saved: readonly SavedHost[]): FoundHosts {
  const tags = new Map<string, string[]>();
  for (const [id, list] of report.tags) {
    const value = json(list);
    const image = json(id);
    if (typeof image === 'string' && Array.isArray(value)) tags.set(image, value.filter((tag): tag is string => typeof tag === 'string'));
  }
  const hosts: ExistingHost[] = [];
  const projects = new Map<string, string>();
  for (const fields of report.hosts) {
    if (fields.length !== 10) continue;
    const [id, name, workingDir, image, status, health, mounts, nanoCpus, memory, originEnv] = fields.map(json);
    const origin = typeof originEnv === 'string' && originEnv.startsWith('PF_STATION_ORIGIN=') ? originEnv.slice(18) : '';
    const address = parseOrigin(origin);
    if (typeof id !== 'string' || !containerId.test(id) || typeof name !== 'string' || !project.test(name) || !address.ok ||
        address.origin !== origin || !Array.isArray(mounts)) continue;
    const mount = (target: string) => (mounts as Record<string, unknown>[]).find(item => item?.Destination === target);
    const station = mount(stationTarget);
    if (!station) continue;
    const workspace = mount('/workspace');
    // A station in a Docker volume (a pre-dev.19 install): transition code of the volume to directory migration
    // (install-workstation.sh's migration block); delete with that block, after the first formal v0.3.0 tag is released
    // and every owner machine has migrated.
    const bind = station.Type === 'bind' && typeof station.Source === 'string' && station.Source.endsWith('/station');
    const dataDir = bind ? (station.Source as string).slice(0, -'/station'.length)
      : typeof workingDir === 'string' ? workingDir.replace(/\/\.pf-station$/, '') : '';
    if (!dataDir) continue;
    const version = (tags.get(typeof image === 'string' ? image : '') ?? []).map(hostTagVersion).find(Boolean);
    const savedId = savedAt(saved, origin)?.id;
    hosts.push({
      container: id, origin, dataDir,
      ...(bind && workspace?.Type === 'bind' && typeof workspace.Source === 'string' && { workspaceDir: workspace.Source }),
      storage: bind ? 'directories' : 'volumes',
      state: states[typeof status === 'string' ? status : ''] ?? 'stopped',
      ...(typeof health === 'string' && healths.has(health) && { health: health as ExistingHost['health'] }),
      ...(version && { version }),
      compare: appVersion ? compareHostVersions(version, appVersion) : 'unknown',
      // Compose stores CPUs with a rounding error (22 → 22000001024 NanoCpus): read to 0.01 CPU.
      ...(typeof nanoCpus === 'number' && nanoCpus > 0 && { cpus: Math.round(nanoCpus / 1e7) / 100 }),
      ...(typeof memory === 'number' && memory > 0 && { memoryMiB: Math.floor(memory / 1048576) }),
      ...(savedId && { savedId }),
    });
    projects.set(id, name);
  }
  hosts.sort((a, b) => a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0);
  return { hosts, projects };
}

const gib = 1024 * 1024;
const freeText = (kib: number) => memoryText(Math.floor(kib / 1024));

/** The precheck's lines for `plan` from its report: 'root' first, and nothing that needs Docker while it is missing. */
export function precheckResult(report: Report, input: PrecheckInput, saved: readonly SavedHost[]): PrecheckResult & { projects: Map<string, string> } {
  const value = (key: string) => report.values.get(key);
  const facts = reportFacts(report);
  const checks: HostCheck[] = [];
  const fail = (id: HostCheck['id'], message: string, fix?: string, extra?: Partial<HostCheck>) =>
    checks.push({ id, status: 'fail', message, ...(fix && { fix }), ...extra });
  if (value('uid') !== '0') {
    fail('root', checkCopy.root.fail);
    return { checks, facts, hosts: [], projects: new Map() };
  }
  checks.push({ id: 'root', status: 'pass', message: checkCopy.root.pass });
  const release = os(report);
  const family = osFamily(release);
  const familyFix = (fix: { deb: string; rpm: string }) => family === 'other' ? undefined : fix[family];
  const [kernel = '', arch = ''] = (value('uname') ?? '').split(' ');
  if (kernel === 'Linux' && arch === 'x86_64') {
    checks.push({ id: 'os', status: 'pass', message: checkCopy.os.pass(facts.system, facts.cpus, memoryText(facts.memoryMiB)) });
  } else fail('os', checkCopy.os.fail(kernel || '?', arch || '?'));
  if (count(value('bash')) < 4) fail('bash', checkCopy.bash.fail, familyFix(checkCopy.bash.fix));
  const missing = (value('missing') ?? '').trim().split(/\s+/).filter(Boolean);
  if (missing.length) fail('tools', checkCopy.tools.fail([...new Set(missing)].join('、')), familyFix(checkCopy.tools.fix));

  const docker = value('docker') ?? '';
  const replace = checkCopy.docker.replace;
  let dockerInstall: DockerInstallOffer | undefined;
  let info: DockerInfo | undefined;
  if (!docker) {
    if (value('snap') === '1') fail('docker', `${checkCopy.docker.snap}${replace}`);
    else {
      dockerInstall = dockerInstallOffer(release, value('systemd') === '1');
      if (dockerInstall.auto) fail('docker', checkCopy.docker.missingAuto, undefined, { action: 'install-docker' });
      else fail('docker', checkCopy.docker.missing);
    }
  } else if (/podman/i.test(value('dockerversion') ?? '')) fail('docker', `${checkCopy.docker.podman}${replace}`);
  else if (docker.startsWith('/snap/')) fail('docker', `${checkCopy.docker.snap}${replace}`);
  else {
    info = dockerInfo(value('info'));
    if (!info) {
      if (value('socket') !== '1' && value('rootless') === '1') fail('docker', `${checkCopy.docker.rootless}${replace}`);
      else {
        const client = /\d+\.\d+\.\d+/.exec(value('dockerversion') ?? '')?.[0];
        if (client) checks.push({ id: 'docker', status: 'pass', message: checkCopy.docker.pass(client) });
        fail('docker-service', checkCopy.dockerService.fail, checkCopy.dockerService.fix);
      }
    } else if (info.security.some(option => option.includes('name=rootless'))) {
      fail('docker', `${checkCopy.docker.rootless}${replace}`);
      info = undefined;
    } else {
      checks.push({ id: 'docker', status: 'pass', message: checkCopy.docker.pass(info.version) });
      if (info.os !== 'linux' || (info.arch !== 'x86_64' && info.arch !== 'amd64')) fail('engine', checkCopy.engine.fail);
      const compose = value('compose');
      const major = /^v?(\d+)\./.exec(compose ?? '')?.[1];
      if (compose && major && Number(major) >= 2) checks.push({ id: 'compose', status: 'pass', message: checkCopy.compose.pass(compose.replace(/^v/, '')) });
      else fail('compose', checkCopy.compose.fail, familyFix(checkCopy.compose.fix));
    }
  }

  const found = info ? reportHosts(report, input.source?.version, saved) : { hosts: [], projects: new Map<string, string>() };
  const port = input.plan.port;
  const own = value('project');
  // The host in the plan's data directory (the installer's project for it): installing reinstalls it.
  const target = own ? found.hosts.find(host => found.projects.get(host.container) === own) : undefined;
  // A host holds its origin's port (install-workstation.sh publishes --port, the origin's), stopped ones too: `docker ps
  // --filter publish` and ss see only what runs.
  const hostPort = (host: ExistingHost) => {
    const address = parseOrigin(host.origin);
    return address.ok ? address.port : undefined;
  };
  const portHost = found.hosts.find(host => host !== target && hostPort(host) === port);
  // 「改用 N」: the first port above the taken one that nothing listens on and no host holds, within 100.
  const suggestion = (): Partial<HostCheck> => {
    if (value('noss') === '1') return {};
    const taken = new Set<number | undefined>([...(value('listening') ?? '').split(/\s+/).filter(Boolean).map(Number), ...found.hosts.map(hostPort)]);
    for (let next = port + 1; next <= Math.min(port + 100, 65535); next++) if (!taken.has(next)) return { action: 'use-port', port: next };
    return {};
  };
  if (portHost) fail('port', checkCopy.port.takenHost(port, portHost.dataDir), checkCopy.port.fix(port), suggestion());
  else if (value('noss') === '1') checks.push({ id: 'port', status: 'warn', message: checkCopy.port.unchecked(port) });
  else {
    const listener = value('port') ?? '';
    const [ownerProject = '', ownerName = ''] = (value('portowner') ?? '').split('|');
    if (!listener && !ownerProject && !ownerName) checks.push({ id: 'port', status: 'pass', message: checkCopy.port.pass(port) });
    else if (ownerProject && ownerProject === own) checks.push({ id: 'port', status: 'pass', message: checkCopy.port.reuse(port) });
    else if (project.test(ownerProject)) {
      const other = found.hosts.find(host => found.projects.get(host.container) === ownerProject);
      fail('port', checkCopy.port.takenHost(port, other?.dataDir ?? ownerProject), checkCopy.port.fix(port), suggestion());
    } else {
      const process = /users:\(\("([^"]+)"/.exec(listener)?.[1];
      fail('port', checkCopy.port.taken(port, ownerName || process || '?'), checkCopy.port.fix(port), suggestion());
    }
  }

  const disks: { path: string; kib: number; failBelow: number }[] = [];
  const disk = (path: string | undefined, key: string, failBelow: number) => {
    const kib = value(key);
    if (path && kib && /^\d+$/.test(kib)) disks.push({ path, kib: Number(kib), failBelow });
  };
  disk(info?.root, 'diskroot', 2 * gib);
  disk(value('data'), 'diskdata', gib);
  disk(value('workspace'), 'diskworkspace', gib);
  const short = disks.find(item => item.kib < item.failBelow) ?? disks.find(item => item.kib < 5 * gib);
  if (short && short.kib < short.failBelow) fail('disk', checkCopy.disk.fail(short.path, freeText(short.kib)), checkCopy.disk.fix);
  else if (short) checks.push({ id: 'disk', status: 'warn', message: checkCopy.disk.warn(short.path, freeText(short.kib)) });
  else if (disks.length) checks.push({ id: 'disk', status: 'pass', message: checkCopy.disk.pass(freeText(disks[0].kib)) });

  const overlap = overlapCheck(value('data'), value('workspace'), found.hosts.filter(host => host !== target));
  if (overlap) checks.push(overlap);
  else checks.push(...dirsChecks(value('uid') ?? '0', value('data'), value('workspace'), value('dirdata'), value('dirstation'), value('dirworkspace')));

  const download = value('download');
  if (download !== undefined && download !== '0' && input.source) fail('download', checkCopy.download.fail(new URL(input.source.url).host));
  if (info && value('selinux') === 'Enforcing' && info.security.some(option => option.includes('name=selinux'))) {
    checks.push({
      id: 'selinux', status: 'warn', message: checkCopy.selinux.warn,
      fix: checkCopy.selinux.fix(shellQuote(value('data') ?? ''), shellQuote(value('workspace') ?? '')),
    });
  }
  if (info && info.cgroup !== '2') checks.push({ id: 'cgroup', status: 'warn', message: checkCopy.cgroup.warn });
  return { checks, facts, hosts: found.hosts, projects: found.projects, ...(dockerInstall && { dockerInstall }), ...(target && { target: target.container }) };
}

/**
 * Each host keeps its own two directories (several hosts on one server, owner 12-05): the plan's data or workspace
 * directory inside one of another host's, or holding one, fails — a host named `workspace` would put its data in the
 * first host's /workspace, say. `others` leaves out the host the plan reinstalls (PrecheckResult.target).
 */
function overlapCheck(data: string | undefined, workspace: string | undefined, others: readonly ExistingHost[]): HostCheck | undefined {
  const inside = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  for (const [kind, dir] of [['数据目录', data], ['工作空间目录', workspace]] as const) {
    if (!dir) continue;
    const other = others.find(host => [host.dataDir, host.workspaceDir].some(own => own && inside(dir, own)));
    if (other) return { id: 'dirs', status: 'fail', message: checkCopy.dirs.overlap(kind, dir, other.origin) };
  }
}

/**
 * install-workstation.sh's directory rules, as root: the first one broken, or a pass and the user the host will run as —
 * the user who runs the installer, here this SSH login (`login`, its uid). station/ of any owner is handed to that user.
 */
function dirsChecks(login: string, data?: string, workspace?: string, dataInfo?: string, stationInfo?: string,
  workspaceInfo?: string): HostCheck[] {
  if (!data || !workspace) return [];
  const copy = checkCopy.dirs;
  const fail = (message: string, fix?: string): HostCheck[] => [{ id: 'dirs', status: 'fail', message, ...(fix && { fix }) }];
  const parse = (text = '') => {
    const [kind, uid, mode, full] = text.split(' ');
    return { kind, uid, mode, empty: full === '0' };
  };
  const d = parse(dataInfo);
  if (d.kind === 'readonly') return fail(copy.parent(data));
  if (d.kind === 'other' || (d.kind === 'dir' && (d.uid !== '0' || d.mode !== '700'))) return fail(copy.data(data), copy.dataFix(shellQuote(data)));
  const s = parse(stationInfo);
  if (s.kind === 'other') return fail(copy.station(`${data}/station`));
  const w = parse(workspaceInfo);
  if (w.kind === 'readonly') return fail(copy.parent(workspace));
  if (w.kind === 'other') return fail(copy.workspace(workspace));
  const user = checkCopy.user;
  const handOver = s.kind === 'dir' && !s.empty && s.uid !== login ? user.handOver : '';
  return [
    { id: 'dirs', status: 'pass', message: copy.pass },
    { id: 'user', status: 'pass', message: `${user.login(login)}${handOver}` },
  ];
}

// ---- Log lines for the page ----

// CSI and OSC sequences, then any other control character but a tab.
const ansi = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/** A line as the page shows it: escape sequences dropped, the text after the last '\r' (a progress bar), `secret` masked. */
function logLine(line: string, secret?: string): string {
  let text = line.replace(ansi, '');
  text = text.slice(text.lastIndexOf('\r') + 1).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  return secret ? text.split(secret).join('••••') : text;
}

// ---- Sessions and runs ----

export type RemoteInstallDeps = {
  userData: string;
  installerSource(): Promise<InstallerSource | null>;
  /** The channel's newest installer (installer-source.ts latestInstallerSource), for the image upgrade; throws when unreadable. */
  latestInstallerSource?(): Promise<InstallerSource | null>;
  saved(): readonly SavedHost[];
  /**
   * main/index.ts addHost: checks, signs in, saves and opens (the calling page is detached and kept); `open: false`
   * saves without switching to it. `ca`: an HTTPS host's internal CA (PEM), which its partition trusts from the sign-in on.
   */
  addHost(input: { name: string; origin: string; key: string; install?: WorkstationInstall; ca?: string }, options?: { open?: boolean }):
    Promise<WorkstationResult<{ id: WorkstationId }>>;
  /**
   * main/index.ts updateHost: a new key (and an HTTPS host's CA) for a saved host, then open it (`open: true`) or not.
   * `origin`: the HTTPS address the installer moved an HTTP host to (httpsMove), with its CA; the key may stay.
   */
  updateHost(id: WorkstationId, change: { key?: string; origin?: string; ca?: string }, options: { open: boolean }): Promise<WorkstationResult>;
  /** main/index.ts: saves `ca` as the saved host `id`'s CA and applies it to its partition at once (fetchHostCa). */
  trustCa?(id: WorkstationId, ca: string): Promise<WorkstationResult>;
  /** Sends a run's event to the page that started it. */
  emit(owner: number, event: RemoteInstallEvent): void;
  /** A host's image upgrade job changed (null: dismissed); for every host page. */
  notifyImageUpgrade?(host: WorkstationId, job: ImageUpgradeJob | null): void;
  /** The channel's newest shared AIHub for an arch (aihub-source.ts), for its 「升级…」; null for none, throws when unreadable. */
  aihubSource?(arch: AihubArch): Promise<AihubSource | null>;
  /** A shared AIHub's upgrade job changed (null: dismissed); for every host page. */
  notifyAihubUpgrade?(aihub: string, job: AihubUpgradeJob | null): void;
  login?: LoginOptions;
  native?: NativeDesktop;
  /** Between the tries of the first sign-in after an install, and of reading its CA (Caddy may still be getting its certificate). */
  retryDelay?: number;
  /** How long a report script may run (default reportWait). */
  reportWait?: number;
  /**
   * The built-in AIHub administrator's name for a host this Mac installs (the installer's --aihub-owner, sent with
   * every host install so a later start from the host's settings uses it too); default macOwner()'s name. Undefined
   * leaves the installer's default, the host user's login name.
   */
  aihubOwner?: () => Promise<string | undefined>;
};

type Session = {
  id: string;
  owner: number;
  target: SshTarget;
  hostKey: SshHostKey;
  busy: boolean;
  facts?: HostFacts;
  found?: FoundHosts;
  /** From the last precheck: 'present' once Docker is there. */
  docker?: DockerInstallOffer | 'present';
  run?: Run;
  /** The request in flight before it has a run: close() aborts it, which drops its login or connection at once. */
  abort?: AbortController;
};

/** A page's own id for a login still running (connect's `attempt`): what close() abandons before there is a session. */
const attemptId = /^[A-Za-z0-9_-]{16,64}$/;

/**
 * What a host install needs after the installer: the key, the name, the address and the plan it was given, and the
 * Compose project it creates when Docker had none of it before (a cancel removes that project, cleanupScript).
 */
type HostRun = { secret: string; name: string; origin: string; plan: InstallPlan; url: string; created?: string };
/** What an image upgrade needs after the installer: the key (masked in its log), the installer's URL and version. */
type ImageRun = { secret: string; url: string; version: string };

/** What a run does: the add dialog's (RemoteRunKind) or an image upgrade job's. */
type RunKind = RemoteRunKind | 'image';
/** An image upgrade run's events: they go to its job, never to a page. */
type ImageRunEvent =
  | { run: string; kind: 'image'; type: 'phase'; phase: ImageUpgradePhase }
  | { run: string; kind: 'image'; type: 'log'; stream: 'out' | 'err'; lines: string[] }
  | { run: string; kind: 'image'; type: 'done'; result: SshResult<{ version: string }> };
type RunEvent = RemoteInstallEvent | ImageRunEvent;

/** The owner of the image upgrade jobs' sessions and runs: no page (WebContents ids start at 1), so closeOwner never ends them. */
const jobOwner = 0;

type Run = {
  id: string;
  owner: number;
  kind: RunKind;
  /** Where its events go instead of the owner's page (an image upgrade job). */
  sink?: (event: RunEvent) => void;
  session: Session;
  connection: SshConnection;
  secret?: string;
  pgid?: number;
  phase?: string;
  cancelled: boolean;
  /** Ctrl-C has gone out (or the connection was ended for want of a process group): once per run. */
  interrupted?: boolean;
  tail: string[];
  pending: { out: string[]; err: string[] };
  timer?: NodeJS.Timeout;
  ended: Promise<void>;
};

const failure = (code: SshFailureCode, extra: Partial<SshFailure> = {}): SshFailure => ({ ok: false, code, message: sshCopy.fail[code], ...extra });
const timedOut = () => failure('timeout', { message: sshCopy.commandTimeout });
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms).unref?.());
const newId = () => randomBytes(8).toString('hex');
/** `signal` aborting drops `connection` at once; nothing once the connection has ended. */
function dropOnAbort(signal: AbortSignal, connection: SshConnection) {
  const drop = () => connection.destroy();
  signal.addEventListener('abort', drop, { once: true });
  void connection.closed.then(() => signal.removeEventListener('abort', drop));
}

/** Only the plan's own fields, whatever else the page sent; `aihub` only when it is exactly true (else no --aihub). */
function planOf(value: unknown): InstallPlan {
  const plan = record(value);
  return {
    scheme: plan.scheme, host: plan.host, port: plan.port, dataDir: plan.dataDir, workspaceDir: plan.workspaceDir,
    ...(plan.cpus !== undefined && { cpus: plan.cpus }), ...(plan.memoryMiB !== undefined && { memoryMiB: plan.memoryMiB }),
    ...(plan.aihub === true && { aihub: true }),
  } as InstallPlan;
}

/** This Mac's account name for --aihub-owner (macOwner); undefined when it cannot be read. */
async function macOwnerName(): Promise<string | undefined> {
  return (await macOwner().catch(() => undefined))?.name;
}

/**
 * What remote-workstations.json keeps: exactly the five install fields, the directories as the command carries them.
 * No resource limits: they live in the station container's Compose configuration, and the list refuses other keys.
 */
export function savedInstall(plan: InstallPlan): WorkstationInstall {
  return {
    scheme: plan.scheme, host: plan.host, port: plan.port,
    dataDir: normalizeInstallPath(plan.dataDir), workspaceDir: normalizeInstallPath(plan.workspaceDir),
  };
}

function planOrigin(plan: Pick<WorkstationInstall, 'scheme' | 'host' | 'port'>): string {
  const parsed = parseOrigin(`${plan.scheme}://${plan.host}:${plan.port}`);
  return parsed.ok ? parsed.origin : '';
}

export class RemoteInstaller {
  private readonly sessions = new Map<string, Session>();
  private readonly runs = new Map<string, Run>();
  private readonly nativeBusy = new Set<string>();
  /** Logins still running, by the page's attempt id. */
  private readonly attempts = new Map<string, { owner: number; abort: AbortController }>();
  private store?: Promise<SshStore>;
  private readonly deps: RemoteInstallDeps;
  private readonly jobs: ImageUpgradeJobs;
  private readonly aihub: AihubUpgrader;

  constructor(deps: RemoteInstallDeps) {
    this.deps = deps;
    this.jobs = new ImageUpgradeJobs((host, job) => deps.notifyImageUpgrade?.(host, job));
    this.aihub = new AihubUpgrader({
      target: async aihub => (await (await this.sshStore()).aihubTargets())[aihub],
      login: target => this.appKeyLogin(target),
      source: async arch => deps.aihubSource ? deps.aihubSource(arch) : null,
      notify: (aihub, job) => deps.notifyAihubUpgrade?.(aihub, job),
    });
  }

  /** A run's event: to its job, or to the page that started it. */
  private send(run: Run, event: RunEvent) {
    if (run.sink) run.sink(event);
    else this.deps.emit(run.owner, event as RemoteInstallEvent);
  }

  private ssh() {
    return import('./ssh-session.ts');
  }

  private sshStore(): Promise<SshStore> {
    return this.store ??= import('./ssh-identity.ts').then(({ SshStore: Store }) => new Store(this.deps.userData));
  }

  get running(): boolean {
    return this.runs.size > 0;
  }

  /** An image upgrade job runs (quitting would interrupt it). */
  get imageUpgradeRunning(): boolean {
    return this.jobs.running;
  }

  async identity(): Promise<SshIdentity> {
    const key = await (await this.sshStore()).appKey();
    return {
      publicKey: key.publicKey, fingerprint: key.fingerprint, appendCommand: authorizedKeyCommand(key.publicKey),
      ...(key.regenerated && { regenerated: true }),
    };
  }

  async targets(): Promise<Record<WorkstationId, SshTarget>> {
    return (await this.sshStore()).targets();
  }

  async forget(id: WorkstationId): Promise<void> {
    await (await this.sshStore()).forgetTarget(id);
  }

  private loginFailure(result: Exclude<LoginResult, { ok: true }>, auth: 'key' | 'password'): SshFailure {
    const { code, hostKey, knownHostKey } = result;
    if (code === 'cancelled') return failure(code);
    if (code === 'auth-rejected') {
      return auth === 'key' ? failure(code, { message: sshCopy.keyNotOnServer })
        : failure(code, { message: sshCopy.passwordRejected, field: 'password' });
    }
    if (code === 'unreachable' || code === 'timeout') return failure(code, { field: 'sshHost' });
    return failure(code, { ...(hostKey && { hostKey }), ...(knownHostKey && { knownHostKey }) });
  }

  /**
   * Logs in to `target`; a key the user confirmed is remembered once the key exchange has passed. `signal` abandons it
   * ('cancelled'), and drops the connection if it aborts after the login.
   */
  private async login(target: SshTarget, auth: LoginAuth, trust?: string, replace?: boolean, signal?: AbortSignal): Promise<LoginResult> {
    const store = await this.sshStore();
    const { login } = await this.ssh();
    const known = await store.knownHost(target);
    const result = await login(target, auth, { known, trust, replace }, this.deps.login, signal);
    if (result.learn) await store.rememberHost(target, result.learn);
    if (result.ok && signal) {
      if (signal.aborted) {
        result.connection.destroy();
        return { ok: false, code: 'cancelled' };
      }
      dropOnAbort(signal, result.connection);
    }
    return result;
  }

  /** A login to a saved target with the app key; its server key must be the remembered one. */
  private async appKeyLogin(target: SshTarget): Promise<{ ok: true; connection: SshConnection } | SshFailure> {
    const key = await (await this.sshStore()).appKey();
    const result = await this.login(target, { privateKey: key.privateKey });
    return result.ok ? { ok: true, connection: result.connection } : this.loginFailure(result, 'key');
  }

  private async keyLogin(session: Session, pinSessionKey = false): Promise<{ ok: true; connection: SshConnection } | SshFailure> {
    const key = await (await this.sshStore()).appKey();
    const result = await this.login(session.target, { privateKey: key.privateKey }, undefined, undefined, session.abort?.signal);
    if (!result.ok) return this.loginFailure(result, 'key');
    if (pinSessionKey && result.hostKey.fingerprint !== session.hostKey.fingerprint) {
      result.connection.end();
      return failure('host-changed', { hostKey: result.hostKey, knownHostKey: session.hostKey });
    }
    return { ok: true, connection: result.connection };
  }

  /** Whether the page that opened `session` still has it: closeOwner and close drop it while a request awaits. */
  private live(session: Session): boolean {
    return this.sessions.get(session.id) === session;
  }

  private async withLogin<T extends object>(session: Session, task: (connection: SshConnection) => Promise<T | SshFailure>, pinSessionKey = false): Promise<T | SshFailure> {
    const login = await this.keyLogin(session, pinSessionKey);
    if (!login.ok) return login;
    try { return this.live(session) ? await task(login.connection) : failure('cancelled'); }
    finally { login.connection.end(); }
  }

  /**
   * A request on `id` from `owner`, one at a time per session. Closing the session meanwhile aborts it: its login or
   * connection is dropped at once (whatever it ran on the server loses its channel) and it ends as 'cancelled'.
   */
  private async request<T extends object>(owner: number, id: unknown, task: (session: Session) => Promise<T | SshFailure>): Promise<T | SshFailure> {
    const session = typeof id === 'string' ? this.sessions.get(id) : undefined;
    if (!session || session.owner !== owner) return failure('not-found');
    if (session.busy) return failure('busy');
    session.busy = true;
    const abort = new AbortController();
    session.abort = abort;
    try {
      const result = await task(session);
      return abort.signal.aborted && (result as { ok?: boolean }).ok === false ? failure('cancelled') : result;
    } catch (error) {
      if (abort.signal.aborted) return failure('cancelled');
      console.error('SSH request failed:', (error as Error).message);
      return failure('remote-failed');
    } finally {
      if (session.abort === abort) session.abort = undefined;
      if (!session.run) session.busy = false;
    }
  }

  /** Logs in; with the page's `attempt` id, close(owner, attempt) abandons the login while it runs. */
  async connect(owner: number, input: unknown): Promise<SshResult<{ session: string; hostKey: SshHostKey; keyAdded: boolean }>> {
    const attempt = isRecord(input) && typeof input.attempt === 'string' && attemptId.test(input.attempt) && !this.attempts.has(input.attempt)
      ? input.attempt : undefined;
    const abort = new AbortController();
    if (attempt) this.attempts.set(attempt, { owner, abort });
    try {
      const result = await this.openSession(owner, input, abort.signal);
      if (!abort.signal.aborted) return result;
      if (result.ok) this.sessions.delete(result.session);
      return failure('cancelled');
    } catch (error) {
      if (abort.signal.aborted) return failure('cancelled');
      console.error('SSH login failed:', (error as Error).message);
      return failure('remote-failed');
    } finally { if (attempt && this.attempts.get(attempt)?.abort === abort) this.attempts.delete(attempt); }
  }

  private async openSession(owner: number, input: unknown, signal: AbortSignal): Promise<SshResult<{ session: string; hostKey: SshHostKey; keyAdded: boolean }>> {
    const value = record(input);
    const target = parseSshTarget({ host: value.host, port: value.port, user: value.user });
    if (!target.ok) return remoteIssueFailure(target);
    const authIssue = sshAuthIssue(value.auth);
    if (authIssue) return remoteIssueFailure(authIssue);
    const auth = value.auth as SshAuth;
    const trust = typeof value.trust === 'string' ? value.trust : undefined;
    const replace = value.replace === true;
    const where: SshTarget = { host: target.host, port: target.port, user: target.user };
    const key = await (await this.sshStore()).appKey();
    const first = await this.login(where, auth.method === 'key' ? { privateKey: key.privateKey } : { password: auth.password }, trust, replace, signal);
    if (!first.ok) return this.loginFailure(first, auth.method);
    let keyAdded = false;
    if (auth.method === 'password') {
      const added = await this.authorize(first.connection, key).finally(() => first.connection.end());
      if (!added.ok) return added;
      const check = await this.login(where, { privateKey: key.privateKey }, undefined, undefined, signal);
      if (!check.ok) return check.code === 'auth-rejected' ? failure('key-not-accepted') : this.loginFailure(check, 'key');
      check.connection.end();
      keyAdded = true;
    } else first.connection.end();
    // A session holds no connection, so a page may keep a few (the add dialog, the settings' resource row); the
    // oldest idle ones go beyond that.
    const idle = [...this.sessions.values()].filter(other => other.owner === owner && !other.busy);
    for (const other of idle.slice(0, Math.max(0, idle.length - maxSessions + 1))) this.sessions.delete(other.id);
    const session: Session = { id: newId(), owner, target: where, hostKey: first.hostKey, busy: false };
    this.sessions.set(session.id, session);
    return { ok: true, session: session.id, hostKey: first.hostKey, keyAdded };
  }

  private async authorize(connection: SshConnection, key: AppKey): Promise<SshResult> {
    const result = await connection.run(authorizeScript(key.publicKey));
    if (result.stdout.some(line => parseRemoteMarker(line)?.type === 'error')) return failure('not-root');
    return result.code === 0 ? { ok: true } : failure('remote-failed');
  }

  nativeAvailable(): boolean {
    return this.deps.native !== undefined;
  }

  // A shown desktop surface acts on its own pinned SSH session. Lifecycle mutations also need app confirmation.
  async nativeAction(owner: number, id: unknown, action: unknown, launcher = false,
    uninstall?: { scope: Omit<PromptScope, 'signal'>; prompt: LauncherSetupPolicy['prompt'] }): Promise<SshResult<{
    check?: NativePreflight; progress?: NativeProgress | null; opened?: { origin: string; version: string }; requested?: boolean; uninstallVersion?: string | null;
  }>> {
    const desktop = this.deps.native;
    const input = record(action);
    if (!desktop || typeof input.action !== 'string' || !['check', 'start', 'poll', 'open', 'check-uninstall', 'uninstall', 'request', 'retry'].includes(input.action)) return failure('not-found');
    return this.request(owner, id, session => this.withLogin(session, async connection => {
      const key = nativeIntentKey(session.target, session.hostKey);
      if (this.nativeBusy.has(key)) return failure('busy');
      this.nativeBusy.add(key);
      try {
        if (session.target.user === 'root' && input.action === 'retry') return failure('not-found');
        const { root: flow, ordinary, ordinaryManagement, ordinaryProgress, ordinaryUninstall, hasOrdinaryUninstall } = nativeUIFlow({ desktop, connection, userData: this.deps.userData,
          target: session.target, hostKey: session.hostKey,
          open: async (origin, name, key) => {
            if (!this.live(session)) throw new NativeClientError('SSH 会话已关闭。');
            if (this.deps.saved().some(row => row.origin === origin)) throw new NativeClientError('该地址已保存，请从主机列表打开。');
            const added = await this.deps.addHost({ name, origin, key });
            if (!added.ok) throw new NativeClientError('HTTPS 登录或保存失败，请核对主机名称与服务状态。');
            await (await this.sshStore()).saveTarget(added.id, session.target);
          },
        });
        if (ordinary) {
          if (launcher && input.action === 'check') return { ok: true as const,
            check: await flow.preflight({ ...await ordinary.account(), user: session.target.user }) };
          if (!launcher && input.action === 'open') return failure('not-found');
          if (input.action === 'check-uninstall') return { ok: true as const, uninstallVersion: !launcher && uninstall && ordinaryUninstall ?
            await ordinaryUninstall.version() : null };
          if (input.action === 'uninstall' || (input.action === 'retry' && await hasOrdinaryUninstall())) {
            if (!uninstall || !ordinaryUninstall || (input.action === 'uninstall' && (launcher || typeof input.version !== 'string'))) return failure('not-found');
            const scope = { ...uninstall.scope, signal: session.abort!.signal, live: () => this.live(session) && uninstall.scope.live() };
            const version = input.action === 'retry' ? undefined : input.version as string;
            const started = await ordinaryUninstall.uninstall(version, scope, uninstall.prompt,
              version => desktop.confirm(session.target, { kind: 'uninstall', version }));
            return started ? { ok: true as const } : failure('cancelled');
          }
          if (input.action === 'poll') return { ok: true as const, progress: await ordinaryProgress() ?? null };
          const start = nativeStart(input.start);
          if (input.action === 'start' && (launcher || !start || start.kind === 'install')) return failure('not-found');
          if (input.action !== 'open') {
            const management = await ordinaryManagement();
            const confirm = async (op: NonNullable<typeof start>) => await desktop.confirm(session.target, op) && this.live(session);
            if (input.action === 'check') return { ok: true as const, check: await management.preflight() };
            if (input.action === 'retry') return await management.retry(confirm) ? { ok: true as const } : failure('cancelled');
            if (input.action === 'start' && start) return await management.start(start, () => confirm(start)) ? { ok: true as const } : failure('cancelled');
            if (input.action === 'request' && !launcher) {
              const { id, attempt } = record(input.target);
              const { request } = input;
              if (typeof id !== 'string' || typeof attempt !== 'number' || !Number.isSafeInteger(attempt) || attempt <= 0 ||
                  (request !== 'force' && request !== 'cancel')) return failure('not-found');
              const operation = { id, attempt };
              if (!await desktop.confirmRequest(session.target, request, operation) || !this.live(session)) return failure('cancelled');
              return { ok: true as const, requested: await management.sendRequest(operation, request) };
            }
            return failure('not-found');
          }
        }
        if (input.action === 'check') return { ok: true as const, check: await flow.preflight() };
        if (input.action === 'poll') return { ok: true as const, progress: await flow.poll() };
        if (input.action === 'open' && typeof input.name === 'string') return { ok: true as const,
          opened: await flow.connect(input.name, ordinary ? await ordinary.installed() : undefined) };
        if (input.action === 'check-uninstall') {
          return { ok: true as const, uninstallVersion: session.target.user === 'root' ? await flow.uninstallVersion() : null };
        }
        if (input.action === 'uninstall') {
          if (typeof input.version !== 'string' || session.target.user !== 'root') return failure('remote-failed');
          const started = await flow.uninstall(input.version, async version =>
            await desktop.confirm(session.target, { kind: 'uninstall', version }) && this.live(session));
          return started ? { ok: true as const } : failure('cancelled');
        }
        if (input.action === 'request') {
          const { id, attempt } = record(input.target);
          const { request } = input;
          if (session.target.user !== 'root' || typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(id) ||
              typeof attempt !== 'number' || !Number.isSafeInteger(attempt) || attempt <= 0 || (request !== 'force' && request !== 'cancel')) {
            return failure('remote-failed');
          }
          const operation = { id, attempt };
          if (!await desktop.confirmRequest(session.target, request, operation) || !this.live(session)) return failure('cancelled');
          return { ok: true as const, requested: await flow.sendRequest(operation, request) };
        }
        const start = nativeStart(input.start);
        if (input.action !== 'start' || !start) return failure('remote-failed');
        if (!await desktop.confirm(session.target, start) || !this.live(session)) return failure('cancelled');
        await flow.start(start);
        return { ok: true as const };
      } catch (error) {
        return failure('remote-failed', { message: error instanceof NativeClientError ? error.message : '原生主机操作未收到确认；请重新连接并查看进度。' });
      } finally { this.nativeBusy.delete(key); }
    }, true));
  }

  /** Main only: the launcher sender and policy are supplied by the desktop, never by an IPC payload. */
  async ordinaryFirstInstall(owner: number, id: unknown, source: LauncherSetupOrigin, policy: LauncherSetupPolicy): Promise<SshResult> {
    const desktop = this.deps.native;
    if (!desktop || source.contents.id !== owner || !source.shown()) return failure('not-found');
    return this.request(owner, id, session => this.withLogin(session, async connection => {
      const key = nativeIntentKey(session.target, session.hostKey);
      if (this.nativeBusy.has(key)) return failure('busy');
      this.nativeBusy.add(key);
      try {
        const started = await startOrdinaryFromLauncher({ desktop, connection, userData: this.deps.userData, target: session.target, hostKey: session.hostKey,
          async open() { throw new NativeClientError('此入口仅用于首装。'); },
        }, { ...source, shown: () => this.live(session) && source.shown() }, session.abort!.signal, policy);
        return started ? { ok: true as const } : failure('cancelled');
      } catch (error) {
        return failure('remote-failed', { message: error instanceof NativeClientError ? error.message : '普通账户安装未收到确认，请核对主机状态。' });
      } finally { this.nativeBusy.delete(key); }
    }, true));
  }

  /** Runs a short query on the server, within reportWait. */
  private query(connection: SshConnection, script: string) {
    return connection.run(script, this.deps.reportWait ?? reportWait);
  }

  private async report(connection: SshConnection, script: string): Promise<Report | SshFailure> {
    const result = await this.query(connection, script);
    if (result.timedOut) return timedOut();
    if (result.lost) return failure('disconnected');
    return result.code === 0 ? parseReport(result.stdout) : failure('remote-failed');
  }

  async precheck(owner: number, id: unknown, plan: unknown): Promise<SshResult<PrecheckResult>> {
    const wanted = planOf(plan);
    const issue = installPlanIssue(wanted);
    if (issue) return remoteIssueFailure(issue);
    return this.request(owner, id, session => this.withLogin(session, async connection => {
      const source = await this.deps.installerSource() ?? undefined;
      const report = await this.report(connection, precheckScript({ plan: wanted, source }));
      if ('ok' in report) return report;
      const { projects, ...result } = precheckResult(report, { plan: wanted, source }, this.deps.saved());
      session.facts = result.facts;
      session.found = { hosts: result.hosts, projects };
      session.docker = result.dockerInstall ?? (report.values.get('docker') ? 'present' : undefined);
      return { ok: true as const, ...result };
    }));
  }

  /** The facts and hosts of the session's server, fresh. */
  private async found(session: Session, connection: SshConnection): Promise<{ facts: HostFacts; found: FoundHosts } | SshFailure> {
    const report = await this.report(connection, hostsScript());
    if ('ok' in report) return report;
    if (report.values.get('uid') !== '0') return failure('not-root');
    const source = await this.deps.installerSource();
    session.facts = reportFacts(report);
    session.found = reportHosts(report, source?.version, this.deps.saved());
    return { facts: session.facts, found: session.found };
  }

  async hosts(owner: number, id: unknown): Promise<SshResult<{ facts: HostFacts; hosts: ExistingHost[] }>> {
    return this.request(owner, id, session => this.withLogin(session, async connection => {
      const found = await this.found(session, connection);
      return 'ok' in found ? found : { ok: true as const, facts: found.facts, hosts: found.found.hosts };
    }));
  }

  /** The key of a station container found on the server; never logged, never sent to the page. */
  private async readKey(connection: SshConnection, id: string): Promise<string | SshFailure> {
    const result = await this.query(connection, readKeyScript(id));
    if (result.timedOut) return timedOut();
    const line = result.stdout.find(text => text.startsWith('PF_STATION_PASSWORD='));
    const key = line?.slice('PF_STATION_PASSWORD='.length);
    return result.code === 0 && key !== undefined && !keyIssue(key) ? key : failure('remote-failed');
  }

  /**
   * The internal CA of a host's HTTPS front (caScript), checked to be one CA certificate: `tries` reads, retryDelay apart,
   * since Caddy writes it once it has started. Lines around the certificate (a shell's echo) are ignored.
   */
  private async readCa(connection: SshConnection, where: Parameters<typeof caScript>[0], tries = 1):
    Promise<{ pem: string; fingerprint: string } | SshFailure> {
    for (let attempt = 1; ; attempt++) {
      if (!connection.alive) return failure('disconnected');
      const result = await this.query(connection, caScript(where));
      if (result.timedOut) return timedOut();
      if (result.lost) return failure('disconnected');
      const begin = result.stdout.findIndex(line => line.trim() === '-----BEGIN CERTIFICATE-----');
      const end = result.stdout.findLastIndex(line => line.trim() === '-----END CERTIFICATE-----');
      const ca = result.code === 0 && begin >= 0 && end > begin ? hostCa(result.stdout.slice(begin, end + 1).join('\n')) : undefined;
      if (ca) return ca;
      if (attempt >= tries) return failure('remote-failed', { message: installerCopy.noCa, fix: installerCopy.noCaFix });
      await delay(this.deps.retryDelay ?? 5000);
    }
  }

  /**
   * Adds the host (or gives a saved one the key) and opens it, unless `open` is false; remembers the SSH target for the
   * settings. An HTTPS host's `ca` goes with it. A saved HTTP host the installer moved to this address moves with it.
   */
  private async open(session: Session, input: { name: string; origin: string; key: string; install?: WorkstationInstall; ca?: string },
    open = true) {
    const saved = savedAt(this.deps.saved(), input.origin);
    let result: WorkstationResult<{ id: WorkstationId }>;
    if (saved) {
      const moved = saved.origin !== input.origin ? { origin: input.origin } : {};
      const updated = await this.deps.updateHost(saved.id, { key: input.key, ...moved, ...(input.ca && { ca: input.ca }) }, { open });
      result = updated.ok ? { ok: true, id: saved.id } : updated;
    } else result = await this.deps.addHost(input, { open });
    if (result.ok) {
      await (await this.sshStore()).saveTarget(result.id, session.target)
        .catch(error => console.error('Cannot save the SSH target:', (error as Error).message));
    }
    return result;
  }

  private existing(session: Session, id: unknown): ExistingHost | undefined {
    return typeof id === 'string' ? session.found?.hosts.find(host => host.container === id) : undefined;
  }

  async connectExisting(owner: number, id: unknown, input: unknown): Promise<WorkstationResult<{ id: WorkstationId }> | SshFailure> {
    const { container: wanted, name } = record(input);
    return this.request(owner, id, session => this.withLogin(session, connection => this.connectFound(session, connection, wanted, name)));
  }

  private async connectFound(session: Session, connection: SshConnection, wanted: unknown, name: unknown) {
    const found = await this.found(session, connection);
    if ('ok' in found) return found;
    if (!this.live(session)) return failure('cancelled');
    const host = this.existing(session, wanted);
    if (!host) return failure('remote-failed');
    if (host.state !== 'running' || (host.health && host.health !== 'healthy')) {
      const health = host.health ? `，${existingCopy.health[host.health]}` : '';
      return failure('remote-failed', { message: `${existingCopy.state[host.state]}${health}` });
    }
    const key = await this.readKey(connection, host.container);
    if (typeof key !== 'string') return key;
    if (!this.live(session)) return failure('cancelled');
    const address = parseOrigin(host.origin);
    const install = address.ok && host.workspaceDir && !installAddressIssue(address, address.port) &&
      !installPathIssue(host.dataDir, host.workspaceDir)
      ? { scheme: address.scheme, host: address.host, port: address.port, dataDir: host.dataDir, workspaceDir: host.workspaceDir }
      : undefined;
    // An HTTPS host's internal CA, when its front has one to read; without it the sign-in needs a certificate this Mac
    // trusts (an outer proxy's, say), as before.
    const compose = found.found.projects.get(host.container);
    const ca = address.ok && address.scheme === 'https' && compose ? await this.readCa(connection, { project: compose }) : undefined;
    if (ca && 'ok' in ca && ca.code !== 'remote-failed') return ca;
    if (!this.live(session)) return failure('cancelled');
    const opened = await this.open(session, {
      name: typeof name === 'string' ? name : '', origin: host.origin, key, ...(install && { install }), ...(ca && !('ok' in ca) && { ca: ca.pem }),
    });
    // The new host's page is shown and this one detached: the session ends here, not by the page's close.
    if (opened.ok) this.sessions.delete(session.id);
    if (opened.ok || (opened.code !== 'unreachable' && opened.code !== 'timeout')) return opened;
    if (address.ok && loopbackHost(address.host)) {
      return failure('unreachable', { message: installerCopy.loopbackOnly(host.origin), fix: tunnelCommand(session.target, address.host, address.port) });
    }
    return this.unreachable(session, connection, host.origin, true);
  }

  async startExisting(owner: number, id: unknown, input: unknown): Promise<WorkstationResult<{ id: WorkstationId }> | SshFailure> {
    const { container: wanted, name } = record(input);
    return this.request(owner, id, session => this.withLogin(session, async connection => {
      const found = await this.found(session, connection);
      if ('ok' in found) return found;
      const host = this.existing(session, wanted);
      const compose = host && found.found.projects.get(host.container);
      if (!host || !compose) return failure('remote-failed');
      const started = await connection.run(startScript(host.container, compose));
      if (started.lost) return failure('disconnected');
      if (started.code !== 0) {
        return failure('remote-failed', { message: installerCopy.noResponse, fix: installerCopy.noResponseFix(host.container) });
      }
      if (!this.live(session)) return failure('cancelled');
      return this.connectFound(session, connection, wanted, name);
    }));
  }

  async updateResources(owner: number, id: unknown, input: unknown): Promise<SshResult> {
    const { container: wanted, cpus, memoryMiB } = record(input);
    // Both limits, always: docker update sets exactly these.
    const limits = { cpus: cpus ?? Number.NaN, memoryMiB: memoryMiB ?? Number.NaN };
    const formIssue = resourceIssue(limits);
    if (formIssue) return remoteIssueFailure(formIssue);
    return this.request(owner, id, session => this.withLogin(session, async connection => {
      const found = await this.found(session, connection);
      if ('ok' in found) return found;
      const issue = resourceIssue(limits, { cpus: found.facts.cpus, memoryMiB: found.facts.memoryMiB });
      if (issue) return remoteIssueFailure(issue);
      const host = this.existing(session, wanted);
      if (!host) return failure('remote-failed');
      const result = await this.query(connection, updateScript(host.container, { cpus: cpus as number, memoryMiB: memoryMiB as number }));
      if (result.timedOut) return timedOut();
      // docker update may or may not have run on the server.
      if (result.lost) return failure('disconnected', { message: resourcesCopy.lost });
      if (result.code === 0) return { ok: true as const };
      const lines = result.stderr.map(line => logLine(line)).filter(line => line.trim()).slice(-maxDetailLines);
      const reason = lines.at(-1);
      return failure('remote-failed', reason ? { message: `${sshCopy.fail['remote-failed']}${reason}`, detail: lines.join('\n') } : {});
    }));
  }

  /**
   * Starts the image upgrade job of the saved host `id` (owner 2026-12-03; a job since IMGUPD2), or attaches to the one
   * running for it. Refused at once: an id that is no remote host's, or a host without a saved SSH target. Everything
   * after that (the login, the channel, the container, the run) is the job's and ends in its outcome.
   */
  async startImageUpgrade(id: unknown): Promise<SshResult<{ job: ImageUpgradeJob; attached: boolean }>> {
    if (typeof id !== 'string' || !/^r-[0-9a-f]{16}$/.test(id)) return failure('invalid');
    const running = this.jobs.get(id);
    if (running && !running.result) return { ok: true, job: running, attached: true };
    const host = this.deps.saved().find(row => row.id === id);
    const target = host && (await this.targets())[id];
    if (!host || !target) return failure('not-found', { message: WORKSTATION_COPY.fail.notFound });
    return { ok: true, ...this.jobs.start(id, sink => this.upgradeImage(host, target, sink)) };
  }

  /** The shared AIHubs' saved SSH targets, by AIHub address. */
  async aihubTargets(): Promise<Record<string, SshTarget>> {
    return (await this.sshStore()).aihubTargets();
  }

  /**
   * 「设置 SSH 登录…」 of a shared AIHub: saves the target of `owner`'s session `id` (connect logged in with the app key,
   * or put it on the server with the password, and remembered the server's key) for the AIHub at `aihub`.
   */
  async saveAihubTarget(owner: number, id: unknown, aihub: unknown): Promise<SshResult<{ target: SshTarget }>> {
    const address = aihubAddress(aihub);
    if (!address) return failure('invalid');
    const session = typeof id === 'string' ? this.sessions.get(id) : undefined;
    if (!session || session.owner !== owner) return failure('not-found');
    await (await this.sshStore()).saveAihubTarget(address, session.target);
    return { ok: true, target: { ...session.target } };
  }

  async forgetAihubTarget(aihub: unknown): Promise<void> {
    const address = aihubAddress(aihub);
    if (address) await (await this.sshStore()).forgetAihubTarget(address);
  }

  checkAihubUpgrade(aihub: unknown): Promise<SshResult<AihubCheck>> {
    return this.aihub.check(aihub);
  }

  startAihubUpgrade(aihub: unknown, input: unknown): Promise<SshResult<{ job: AihubUpgradeJob; attached: boolean }>> {
    return this.aihub.start(aihub, input);
  }

  aihubUpgradeJob(aihub: unknown): AihubUpgradeJob | null {
    return this.aihub.job(aihub);
  }

  dismissAihubUpgrade(aihub: unknown): boolean {
    return this.aihub.dismiss(aihub);
  }

  imageUpgradeJob(id: unknown): ImageUpgradeJob | null {
    return typeof id === 'string' ? this.jobs.get(id) : null;
  }

  dismissImageUpgrade(id: unknown): boolean {
    return typeof id === 'string' && this.jobs.dismiss(id);
  }

  /**
   * Reads the saved HTTPS host `id`'s internal CA again over its saved SSH target (RemoteInstall.fetchHostCa): its
   * station found by address, the caddy front of the same Compose project, then trustCa saves and applies it.
   */
  async fetchHostCa(owner: number, id: unknown): Promise<SshResult<{ fingerprint: string }>> {
    if (typeof id !== 'string' || !/^r-[0-9a-f]{16}$/.test(id)) return failure('invalid');
    const host = this.deps.saved().find(row => row.id === id);
    const target = host && (await this.targets())[id];
    if (!host || !target || !this.deps.trustCa) return failure('not-found', { message: WORKSTATION_COPY.fail.notFound });
    if (!host.origin.startsWith('https://')) return failure('invalid', { message: installerCopy.caHttp });
    const session: Session = { id: newId(), owner, target, hostKey: { algorithm: '', fingerprint: '' }, busy: true };
    this.sessions.set(session.id, session);
    try {
      return await this.withLogin(session, async connection => {
        const found = await this.found(session, connection);
        if ('ok' in found) return found;
        const station = found.found.hosts.find(item => item.origin === host.origin);
        const compose = station && found.found.projects.get(station.container);
        if (!compose) return failure('remote-failed', { message: WORKSTATION_COPY.fail.notFound });
        const ca = await this.readCa(connection, { project: compose });
        if ('ok' in ca) return ca;
        if (!this.live(session)) return failure('cancelled');
        const trusted = await this.deps.trustCa!(host.id, ca.pem);
        return trusted.ok ? { ok: true as const, fingerprint: ca.fingerprint } : failure('remote-failed', { message: trusted.message });
      });
    } finally { this.sessions.delete(session.id); }
  }

  /**
   * The image upgrade of `host`, found on the server by its address: the chosen channel's newest installer from its
   * signed envelope when newer than the host's image, checked by sha256 on the server, then install-workstation.sh --upgrade on the host's data directory with
   * the key read from its container on stdin. The installer keeps the address, port and workspace of the earlier
   * install. Resolves with the outcome, a refusal before the run included.
   */
  private async upgradeImage(host: SavedHost, target: SshTarget, sink: ImageJobSink): Promise<SshResult<{ version: string }>> {
    const session: Session = { id: newId(), owner: jobOwner, target, hostKey: { algorithm: '', fingerprint: '' }, busy: true };
    this.sessions.set(session.id, session);
    try {
      const source = await (this.deps.latestInstallerSource ?? this.deps.installerSource)().catch(() => undefined);
      if (source === undefined) return failure('remote-failed', { message: installerCopy.noLatest });
      if (source === null) return failure('remote-failed', { message: WORKSTATION_COPY.image.noInstaller });
      const version = source.version.replace(/^v/, '');
      sink.version(version);
      const login = await this.keyLogin(session);
      if (!login.ok) return login;
      const { connection } = login;
      let ended!: Promise<SshResult<{ version: string }>>;
      let handed = false;
      try {
        const found = await this.found(session, connection);
        if ('ok' in found) return found;
        const container = found.found.hosts.find(item => item.origin === host.origin);
        if (!container) return failure('remote-failed', { message: WORKSTATION_COPY.fail.notFound });
        // Forward only: a channel switched to one whose newest is not newer waits for it to catch up, never downgrades.
        if (container.version && compareHostVersions(container.version, source.version) !== 'older') {
          return failure('remote-failed', { message: WORKSTATION_COPY.image.notNewer(source.version, container.version) });
        }
        const script = sshImageUpgradeScript({ installer: { url: source.url, sha256: source.sha256 }, dataDir: container.dataDir });
        if (!script.ok) return failure('remote-failed');
        const secret = await this.readKey(connection, container.container);
        if (typeof secret !== 'string') return secret;
        if (!this.live(session)) return failure('cancelled');
        ended = new Promise(resolve => {
          const forward = (event: RunEvent) => {
            if (event.type === 'phase') sink.phase(event.phase as ImageUpgradePhase);
            else if (event.type === 'log') { if (event.stream === 'out') sink.lines(event.lines); }
            else resolve(event.result as SshResult<{ version: string }>);
          };
          void this.startRun(session, 'image', script.script, connection, undefined, { secret, url: source.url, version }, forward)
            .then(started => {
              handed = started.ok;
              if (!started.ok) { connection.end(); resolve(started); }
            });
        });
        const result = await ended;
        // An HTTP host may have moved to HTTPS, whatever the exit (going back to the previous image stays on HTTPS);
        // a cancelled run (the app quits) is not followed.
        if (host.origin.startsWith('http://') && (result.ok || result.code !== 'cancelled')) {
          const moved = await this.followMove(session, host, container.dataDir).catch(() => undefined);
          if (moved) sink.moved(moved);
        }
        return result;
      } finally { if (!handed) connection.end(); }
    } finally { this.sessions.delete(session.id); }
  }

  /**
   * After the image upgrade of the saved HTTP host `host`: its station, found again by data directory over a new login,
   * says where it is now. Moved by the installer to HTTPS on the same host and port (httpsMove), the front's CA is read
   * and the saved host follows (updateHost: the new address and CA, checked by a sign-in, its shown page opened there);
   * `error` says why it could not. Undefined when it did not move, or the server cannot be read to tell.
   */
  private async followMove(session: Session, host: SavedHost, dataDir: string): Promise<{ origin: string; error?: string } | undefined> {
    const login = await this.keyLogin(session);
    if (!login.ok) return undefined;
    const { connection } = login;
    try {
      const found = await this.found(session, connection);
      if ('ok' in found) return undefined;
      const station = found.found.hosts.find(item => item.dataDir === dataDir);
      if (!station || !httpsMove(host.origin, station.origin)) return undefined;
      const compose = found.found.projects.get(station.container);
      const ca = compose ? await this.readCa(connection, { project: compose }, 3) : failure('remote-failed', { message: installerCopy.noCa });
      if ('ok' in ca) return { origin: station.origin, error: ca.message };
      const updated = await this.deps.updateHost(host.id, { origin: station.origin, ca: ca.pem }, { open: false });
      return updated.ok ? { origin: station.origin } : { origin: station.origin, error: updated.message };
    } finally { connection.end(); }
  }

  async installDocker(owner: number, id: unknown, options: unknown): Promise<SshResult<{ run: string }>> {
    const value = record(options);
    const wanted = { dataRoot: value.dataRoot, logMaxSize: value.logMaxSize, logMaxFile: value.logMaxFile } as DockerInstallOptions;
    const script = dockerInstallScript(wanted);
    if (!script.ok) return remoteIssueFailure(script);
    return this.request(owner, id, async session => {
      if (session.docker === 'present') return failure('docker-present');
      if (!session.docker?.auto) return failure('docker-unsupported');
      return this.startRun(session, 'docker', script.script);
    });
  }

  async install(owner: number, id: unknown, input: unknown): Promise<SshResult<{ run: string }>> {
    const value = record(input);
    const plan = planOf(value.plan);
    const planIssue = installPlanIssue(plan);
    if (planIssue) return remoteIssueFailure(planIssue);
    const origin = planOrigin(plan);
    const saved = this.deps.saved();
    const name = typeof value.name === 'string' ? value.name.trim() : '';
    if (!saved.some(row => row.origin === origin)) {
      const issue = nameIssue(name, saved.map(row => row.name));
      if (issue) return remoteIssueFailure(issue);
    }
    const key = record(value.key);
    if (key.kind === 'new') {
      const issue = keyIssue(key.key);
      if (issue) return remoteIssueFailure(issue);
    } else if (key.kind !== 'keep' || typeof key.container !== 'string') return failure('invalid', { field: 'key' });
    const source = await this.deps.installerSource();
    if (!source) return failure('remote-failed', { message: installerCopy.noSource });
    const aihubOwner = await (this.deps.aihubOwner ?? macOwnerName)().catch(() => undefined);
    const script = sshInstallScript({
      ...plan, installer: { url: source.url, sha256: source.sha256, ...(source.dev && { dev: true as const }) },
      ...(validAihubOwner(aihubOwner) && { aihubOwner }),
    });
    if (!script.ok) return remoteIssueFailure(script);
    return this.request(owner, id, async session => {
      const login = await this.keyLogin(session);
      if (!login.ok) return login;
      const { connection } = login;
      let handed = false;
      try {
        if (!this.live(session)) return failure('cancelled');
        const found = await this.found(session, connection);
        if ('ok' in found) return found;
        const limits = resourceIssue(plan, { cpus: found.facts.cpus, memoryMiB: found.facts.memoryMiB });
        if (limits) return remoteIssueFailure(limits);
        let secret = key.key as string;
        if (key.kind === 'keep') {
          const host = this.existing(session, key.container);
          if (!host) return failure('remote-failed');
          const kept = await this.readKey(connection, host.container);
          if (typeof kept !== 'string') return kept;
          secret = kept;
        }
        if (!this.live(session)) return failure('cancelled');
        // The page offers connecting to the host already in this data directory; installing over it (a new key) takes
        // the reinstall the user confirmed, or keeps its key (an upgrade). An older page has no confirmation to send.
        const planned = await this.plannedProject(connection, plan);
        if (!planned) return failure('remote-failed');
        const target = found.found.hosts.find(host => found.found.projects.get(host.container) === planned.project);
        if (target && !(key.kind === 'keep' && key.container === target.container) && value.replace !== target.container) {
          return failure('invalid', { message: existingCopy.target.unconfirmed });
        }
        const created = planned.absent ? planned.project : undefined;
        const started = await this.startRun(session, 'host', script.script, connection,
          { secret, name, origin, plan, url: source.url, ...(created && { created }) });
        handed = started.ok;
        return started;
      } finally { if (!handed) connection.end(); }
    });
  }

  /**
   * Starts a run on its own connection; its progress and outcome go to the session's page. A page gone before the run
   * is registered (closeOwner stops only registered runs) gets none: the connection ends, the request is cancelled.
   */
  private async startRun(session: Session, kind: RunKind, script: string, given?: SshConnection,
    host?: HostRun, image?: ImageRun, sink?: (event: RunEvent) => void): Promise<SshResult<{ run: string }>> {
    let connection = given;
    if (!connection) {
      const login = await this.keyLogin(session);
      if (!login.ok) return login;
      connection = login.connection;
    }
    if (!this.live(session)) {
      connection.end();
      return failure('cancelled');
    }
    let finish!: () => void;
    const run: Run = {
      id: newId(), owner: session.owner, kind, ...(sink && { sink }), session, connection, secret: host?.secret ?? image?.secret, cancelled: false, tail: [],
      pending: { out: [], err: [] }, ended: new Promise(resolve => { finish = resolve; }),
    };
    let execution: Execution | undefined;
    let keyDue = false;
    let error: 'not-root' | 'docker-present' | undefined;
    const sendKey = () => {
      execution!.write(`${run.secret}\n`);
      execution!.end();
    };
    const line = (stream: 'out' | 'err') => (text: string) => {
      if (stream === 'out' && text.startsWith(REMOTE_MARKER)) {
        const marker = parseRemoteMarker(text);
        if (marker?.type === 'pgid') run.pgid = marker.pgid;
        else if (marker?.type === 'error') error = marker.code;
        else if (marker?.type === 'phase') {
          run.phase = marker.phase;
          this.flush(run);
          this.send(run, { run: run.id, kind, type: 'phase', phase: marker.phase } as RunEvent);
          // The key goes in once the installer is about to read it: never while the bundle downloads.
          if ((kind === 'host' || kind === 'image') && marker.phase === 'install') {
            if (execution) sendKey();
            else keyDue = true;
          }
        }
        return;
      }
      this.log(run, stream, text);
    };
    try {
      execution = await connection.exec(script, { stdout: line('out'), stderr: line('err') });
    } catch {
      connection.end();
      return failure('disconnected');
    }
    // As stop() does for a run without its process group yet.
    if (!this.live(session)) {
      connection.end();
      return failure('cancelled');
    }
    if (kind === 'docker') execution.end();
    else if (keyDue) sendKey();
    session.run = run;
    this.runs.set(run.id, run);
    void execution.done.then(async end => {
      let result: WorkstationResult<{ id: WorkstationId }> | SshFailure | SshResult;
      try {
        result = kind === 'docker' ? this.dockerResult(run, end, error)
          : kind === 'image' ? this.imageResult(run, end, error, image!) : await this.hostResult(run, end, error, host!);
      } catch (thrown) {
        console.error('SSH run failed:', (thrown as Error).message);
        result = failure('remote-failed');
      }
      this.flush(run);
      run.connection.end();
      this.runs.delete(run.id);
      session.run = undefined;
      session.busy = false;
      // An added host's page opened in place of this one: the session ends with the run.
      if (kind === 'host' && result.ok) this.sessions.delete(session.id);
      this.send(run, { run: run.id, kind, type: 'done', result } as RunEvent);
      finish();
    });
    return { ok: true, run: run.id };
  }

  private log(run: Run, stream: 'out' | 'err', text: string) {
    const shown = logLine(text, run.secret);
    run.tail.push(shown);
    if (run.tail.length > logLines) run.tail.shift();
    run.pending[stream].push(shown);
    run.timer ??= setTimeout(() => this.flush(run), 100);
  }

  private flush(run: Run) {
    clearTimeout(run.timer);
    run.timer = undefined;
    for (const stream of ['out', 'err'] as const) {
      const lines = run.pending[stream];
      if (!lines.length) continue;
      run.pending[stream] = [];
      this.send(run, { run: run.id, kind: run.kind, type: 'log', stream, lines } as RunEvent);
    }
  }

  private ended(run: Run, end: ExecEnd, error?: 'not-root' | 'docker-present'): SshFailure | undefined {
    if (error) return failure(error);
    if (end.code === 0) return undefined;
    if (run.cancelled) return failure('cancelled');
    if (end.lost) return failure('disconnected');
    return failure('remote-failed');
  }

  private dockerResult(run: Run, end: ExecEnd, error?: 'not-root' | 'docker-present'): SshResult {
    const failed = this.ended(run, end, error);
    if (failed) {
      if (failed.code !== 'remote-failed') return failed;
      const last = run.tail.findLast(line => line.trim());
      return last ? { ...failed, message: `${failed.message}${last}` } : failed;
    }
    run.session.docker = 'present';
    return { ok: true };
  }

  /**
   * An image upgrade's outcome: done, or why not with the installer's last lines as `detail` — exit 10 is 'rolled-back'
   * (the host runs its previous image again, still usable), a failed download names the channel host, any other
   * failure the installer's sentence.
   */
  private imageResult(run: Run, end: ExecEnd, error: 'not-root' | 'docker-present' | undefined, image: ImageRun):
    SshResult<{ version: string }> {
    const failed = this.ended(run, end, error);
    if (!failed) return { ok: true, version: image.version };
    const lines = run.tail.filter(line => line.trim()).slice(-maxDetailLines);
    const detail = lines.length ? { detail: lines.join('\n') } : {};
    if (failed.code !== 'remote-failed') return { ...failed, ...detail };
    if (run.phase === 'download') {
      // sha256sum -c prints FAILED for a package that is not the one the signed envelope names.
      const mismatch = run.tail.some(line => /: FAILED$/.test(line.trim()));
      return failure('install-failed', { message: mismatch ? WORKSTATION_COPY.image.shaMismatch : checkCopy.download.fail(new URL(image.url).host), ...detail });
    }
    if (end.code === 10) return failure('rolled-back', detail);
    const known = installerError(run.tail);
    return failure('install-failed', { ...(known ?? { message: WORKSTATION_COPY.image.failed }), ...detail });
  }

  private async hostResult(run: Run, end: ExecEnd, error: 'not-root' | 'docker-present' | undefined,
    host: HostRun): Promise<WorkstationResult<{ id: WorkstationId }> | SshFailure> {
    const failed = this.ended(run, end, error);
    if (failed) {
      // Cancelled, Compose may have created or started the new host already: the dialog would list it as one found.
      if (failed.code === 'cancelled' && host.created) await this.removeCreated(run, host.created);
      if (failed.code !== 'remote-failed') return failed;
      if (run.phase === 'download') return failure('install-failed', { message: checkCopy.download.fail(new URL(host.url).host) });
      // Exit 10 (--upgrade): the new image did not become healthy; the host runs its previous image again.
      if (end.code === 10) return failure('install-failed', { message: installerCopy.rolledBack });
      const known = installerError(run.tail);
      const last = run.tail.findLast(line => line.trim());
      return failure('install-failed', known ?? (last ? { message: `${sshCopy.fail['install-failed']}${last}` } : {}));
    }
    const printed = run.tail.map(line => /^Workstation available at (\S+)\/app\/(?:\s|$)/.exec(line)?.[1]).findLast(Boolean);
    if (printed !== host.origin) {
      return failure('install-failed', { message: installerCopy.originMismatch(printed ?? '?', host.origin) });
    }
    this.deps.emit(run.owner, { run: run.id, kind: 'host', type: 'phase', phase: 'verify' });
    // HTTPS: the front's internal CA, over the run's connection, which the new host's partition alone trusts.
    let ca: string | undefined;
    if (host.plan.scheme === 'https') {
      const read = await this.readCa(run.connection, host.plan, 3);
      if ('ok' in read) return read;
      ca = read.pem;
    }
    const draft = { name: host.name, origin: host.origin, key: host.secret, install: savedInstall(host.plan), ...(ca && { ca }) };
    // The built-in AIHub failed to start (`AIHub: failed CODE`): add the host but stay on the dialog, which says why
    // and opens it on request; otherwise the new host opens at once.
    const aihub = installerOutcome(run.tail).aihub;
    const open = !aihub || aihub.running;
    let opened!: WorkstationResult<{ id: WorkstationId }>;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await delay(this.deps.retryDelay ?? 5000);
      if (attempt === 0) this.deps.emit(run.owner, { run: run.id, kind: 'host', type: 'phase', phase: 'open' });
      opened = await this.open(run.session, draft, open);
      if (opened.ok || (opened.code !== 'unreachable' && opened.code !== 'timeout')) return opened;
    }
    return this.unreachable(run.session, run.connection, host.origin, false);
  }

  /**
   * The Mac cannot reach the host at `origin`: asks the server whether the host answers there. It does: a closed port
   * (with 对外访问 as the way around it when `remote`). It does not: the host's container logs to read.
   */
  private async unreachable(session: Session, connection: SshConnection, origin: string, remote: boolean): Promise<SshFailure> {
    const address = parseOrigin(origin);
    const probe = address.ok && connection.alive
      ? await connection.run(probeScript({ scheme: address.scheme, host: address.host, port: address.port })).catch(() => undefined) : undefined;
    const status = probe?.stdout.at(-1)?.trim() ?? '';
    if (address.ok && /^[1-4]\d\d$/.test(status)) {
      const message = installerCopy.macUnreachable(origin, address.port);
      return failure('unreachable', { message: remote ? `${message}${installerCopy.remoteAccess}` : message, fix: installerCopy.macUnreachableFix(address.port) });
    }
    const found = connection.alive ? await this.found(session, connection).catch(() => undefined) : undefined;
    const station = found && !('ok' in found) ? found.found.hosts.find(item => item.origin === origin)?.container : undefined;
    return failure('unreachable', { message: installerCopy.noResponse, ...(station && { fix: installerCopy.noResponseFix(station) }) });
  }

  /**
   * The Compose project a host install of `plan` uses, and whether Docker has nothing of it yet (`absent`: the install
   * creates it, and a cancel removes it; otherwise a reinstall, an upgrade, a host there before, which a cancel leaves
   * as it is). Undefined when that cannot be told.
   */
  private async plannedProject(connection: SshConnection, plan: InstallPlan): Promise<{ project: string; absent: boolean } | undefined> {
    const result = await this.query(connection, projectScript(plan)).catch(() => undefined);
    if (!result || result.code !== 0) return undefined;
    const report = parseReport(result.stdout);
    const name = report.values.get('project') ?? '';
    return project.test(name) ? { project: name, absent: report.values.get('absent') === '1' } : undefined;
  }

  /** After a cancel: removes the Compose project the run created (cleanupScript) over the run's connection. */
  private async removeCreated(run: Run, compose: string) {
    const result = run.connection.alive ? await run.connection.run(cleanupScript(compose)).catch(() => undefined) : undefined;
    for (const line of result?.stdout ?? []) this.log(run, 'out', line);
    if (result?.code === 0) return;
    this.log(run, 'err', `Could not remove what the cancelled install created in Docker. On the server: ` +
      `docker rm --force $(docker ps -aq --filter ${projectFilter(compose)})`);
  }

  /**
   * Ctrl-C to the run's process group over its own connection, once; this caller waits at most `wait` from now (the
   * Ctrl-C itself included: it may hang on a dead link), then the connection is dropped. Each caller waits its own
   * time: the quit's 5 s does not inherit an earlier cancel's cancelWait.
   */
  private async stop(run: Run, wait: number): Promise<void> {
    run.cancelled = true;
    if (!run.interrupted) {
      run.interrupted = true;
      if (run.pgid && run.connection.alive) void run.connection.run(cancelScript(run.pgid)).catch(() => undefined);
      else run.connection.end();
    }
    let late = true;
    await Promise.race([run.ended.then(() => { late = false; }), delay(wait)]);
    if (late) run.connection.destroy();
    await run.ended;
  }

  async cancel(owner: number, id: unknown): Promise<void> {
    const run = typeof id === 'string' ? this.runs.get(id) : undefined;
    if (run && run.owner === owner) await this.stop(run, cancelWait);
  }

  /**
   * Ends the session `id`: its run gets Ctrl-C, or the request in flight is aborted. An `id` that is a login attempt
   * still running abandons that login.
   */
  async close(owner: number, id: unknown): Promise<void> {
    const attempt = typeof id === 'string' ? this.attempts.get(id) : undefined;
    if (attempt && attempt.owner === owner) {
      this.attempts.delete(id as string);
      attempt.abort.abort();
      return;
    }
    const session = typeof id === 'string' ? this.sessions.get(id) : undefined;
    if (!session || session.owner !== owner) return;
    this.sessions.delete(session.id);
    if (session.run) await this.stop(session.run, cancelWait);
    else session.abort?.abort();
  }

  /** The page went away: its logins are abandoned, its runs get Ctrl-C and its sessions end. */
  closeOwner(owner: number): void {
    for (const [id, attempt] of [...this.attempts]) if (attempt.owner === owner) void this.close(owner, id);
    for (const session of [...this.sessions.values()]) if (session.owner === owner) void this.close(owner, session.id);
    for (const run of [...this.runs.values()]) if (run.owner === owner) void this.stop(run, cancelWait);
  }

  /** The app quits: Ctrl-C to every run, at most `wait` ms, then every connection is dropped. */
  async cancelAll(wait: number): Promise<void> {
    await Promise.all([...this.runs.values()].map(run => this.stop(run, wait)));
  }
}

// ---- IPC ----

type RemoteInstallHost = Omit<RemoteInstallDeps, 'emit'> & {
  ipc: Pick<IpcMain, 'handle'>;
  app: Pick<App, 'on' | 'quit'>;
  /** Resolves once the saved hosts are read. */
  ready: Promise<unknown>;
  quitting(): boolean;
  /** Quitting while an image upgrade runs: true to quit anyway (index.ts shows the question). */
  confirmQuit(): Promise<boolean>;
  /** The host page whose main frame sent `event`, and whether it is the one shown; undefined for any other sender. */
  sender(event: IpcMainInvokeEvent): { shown: boolean } | undefined;
  /** The app's own launcher main frame, independently of any host page. */
  launcherSender(event: IpcMainInvokeEvent): { shown: boolean } | undefined;
  ordinaryUninstallScope?(event: IpcMainInvokeEvent): Omit<PromptScope, 'signal'> | undefined;
  ordinarySetup?: { origin(event: IpcMainInvokeEvent): LauncherSetupOrigin | undefined } &
    Pick<Extract<LauncherSetupPolicy, { retry: boolean }>, 'prompt' | 'pickBuild'>;
};

/** The refusal of a host request from any other page (index.ts uses it too). */
export const REFUSED = '此页面无权管理主机。';

/**
 * The SSH install bridge's handlers: identity and targets answer any host page, the rest only the shown one, and a
 * session or run only the page that started it. A closed page's runs get Ctrl-C; quitting waits up to 5 s for that (an
 * image upgrade job's run too: its outcome lives in memory only, so it is lost with the app anyway; that quit is asked
 * about first, imageUpgradeQuitGate).
 */
export function registerRemoteInstall(host: RemoteInstallHost): {
  targets(): Promise<Record<WorkstationId, SshTarget>>; forget(id: WorkstationId): Promise<void>; quitHeld(): boolean;
} {
  const pages = new Map<number, WebContents>();
  const owners = new Set<number>();
  const core = new RemoteInstaller({
    ...host,
    emit(owner, event) {
      const contents = pages.get(owner);
      if (contents && !contents.isDestroyed()) contents.send(CLIENT_REMOTE_INSTALL.event, event);
    },
    // Every host page that used the bridge (a reloaded one asks imageUpgradeJob again on its first call).
    notifyImageUpgrade(id, job) {
      for (const contents of pages.values()) if (!contents.isDestroyed()) contents.send(CLIENT_REMOTE_INSTALL.imageUpgradeEvent, id, job);
    },
    notifyAihubUpgrade(aihub, job) {
      for (const contents of pages.values()) if (!contents.isDestroyed()) contents.send(CLIENT_REMOTE_INSTALL.aihubUpgradeEvent, aihub, job);
    },
  });
  const channel = CLIENT_REMOTE_INSTALL;
  const bind = (sender: RemoteInstallHost['sender'], hostPages: boolean) =>
    (name: string, shownOnly: boolean, task: (this: IpcMainInvokeEvent, owner: number, ...args: unknown[]) => unknown) => {
      host.ipc.handle(name, async (event, ...args: unknown[]) => {
        const allowed = () => {
          const from = host.quitting() ? undefined : sender(event);
          return from && (!shownOnly || from.shown);
        };
        if (!allowed()) throw new Error(REFUSED);
        await host.ready;
        if (!allowed()) throw new Error(REFUSED);
        const contents = event.sender;
        const id = contents.id;
        if (!owners.has(id)) {
          owners.add(id);
          if (hostPages) pages.set(id, contents);
          // A closed or reloaded page loses its dialog: its runs get Ctrl-C and its sessions end.
          const gone = () => core.closeOwner(id);
          contents.on('did-navigate', gone);
          contents.once('destroyed', () => {
            pages.delete(id);
            owners.delete(id);
            gone();
          });
        }
        return task.call(event, id, ...args);
      });
    };
  const handle = bind(host.sender, true);
  // A separate IPC surface for first install; neither host pages nor step agents can invoke it.
  const setup = bind(host.launcherSender, false);
  setup(NATIVE_SETUP.identity, true, () => core.identity());
  setup(NATIVE_SETUP.connect, true, (owner, input) => {
    const { host, port, attempt, trust, user } = record(input);
    if (typeof attempt !== 'string' || !attemptId.test(attempt)) return failure('remote-failed');
    return core.connect(owner, { host, port, attempt, trust, user: user ?? 'root', auth: { method: 'key' } });
  });
  setup(NATIVE_SETUP.action, true, function (owner, id, input) {
    const { action, start } = record(input);
    if (action !== 'check' && action !== 'poll' && action !== 'open' && action !== 'retry' &&
        !(action === 'start' && record(start).kind === 'install')) return failure('not-found');
    const scope = action === 'retry' ? host.ordinaryUninstallScope?.(this) : undefined;
    const prompt = host.ordinarySetup?.prompt;
    return core.nativeAction(owner, id, input, true, scope && prompt ? { scope, prompt } : undefined);
  });
  setup(NATIVE_SETUP.close, false, (owner, id) => core.close(owner, id));
  host.ipc.handle(NATIVE_SETUP.installOrdinary, async (event, id: unknown, retry: unknown) => {
    if (typeof id !== 'string' || typeof retry !== 'boolean' || host.quitting() || !host.launcherSender(event)?.shown) return failure('not-found');
    await host.ready;
    const configured = host.ordinarySetup;
    if (!configured || host.quitting() || !host.launcherSender(event)?.shown) return failure('not-found');
    const source = configured.origin(event);
    if (!source) return failure('not-found');
    return core.ordinaryFirstInstall(event.sender.id, id, source, { pickBuild: configured.pickBuild, prompt: configured.prompt, retry });
  });
  handle(channel.identity, false, () => core.identity());
  handle(channel.targets, false, () => core.targets());
  handle(channel.connect, true, (owner, input) => core.connect(owner, input));
  handle(NATIVE_REMOTE_IPC.available, false, () => core.nativeAvailable());
  handle(NATIVE_REMOTE_IPC.action, true, function (owner, id, action) {
    const scope = host.ordinaryUninstallScope?.(this);
    const prompt = host.ordinarySetup?.prompt;
    return core.nativeAction(owner, id, action, false, scope && prompt ? { scope, prompt } : undefined);
  });
  handle(channel.precheck, true, (owner, id, plan) => core.precheck(owner, id, plan));
  handle(channel.hosts, true, (owner, id) => core.hosts(owner, id));
  handle(channel.installDocker, true, (owner, id, options) => core.installDocker(owner, id, options));
  handle(channel.connectExisting, true, (owner, id, input) => core.connectExisting(owner, id, input));
  handle(channel.startExisting, true, (owner, id, input) => core.startExisting(owner, id, input));
  handle(channel.install, true, (owner, id, input) => core.install(owner, id, input));
  handle(channel.updateResources, true, (owner, id, input) => core.updateResources(owner, id, input));
  // The image upgrade jobs are the app's, not a page's: any host page may read and dismiss them, the shown one start one.
  handle(channel.startImageUpgrade, true, (_owner, id) => core.startImageUpgrade(id));
  handle(channel.imageUpgradeJob, false, (_owner, id) => core.imageUpgradeJob(id));
  handle(channel.dismissImageUpgrade, false, (_owner, id) => { core.dismissImageUpgrade(id); });
  handle(channel.fetchHostCa, true, (owner, id) => core.fetchHostCa(owner, id));
  // A shared AIHub's SSH target and upgrade (polyforge#302): the jobs are the app's, like the image upgrade's; their run
  // is detached on the server, so neither a closed page nor quitting stops it (no quit question). Only the Mac app's
  // pages reach these; a step agent has no way to this process.
  handle(channel.aihubTargets, false, () => core.aihubTargets());
  handle(channel.saveAihubTarget, true, (owner, id, aihub) => core.saveAihubTarget(owner, id, aihub));
  handle(channel.forgetAihubTarget, true, (_owner, aihub) => core.forgetAihubTarget(aihub));
  handle(channel.checkAihubUpgrade, true, (_owner, aihub) => core.checkAihubUpgrade(aihub));
  handle(channel.startAihubUpgrade, true, (_owner, aihub, input) => core.startAihubUpgrade(aihub, input));
  handle(channel.aihubUpgradeJob, false, (_owner, aihub) => core.aihubUpgradeJob(aihub));
  handle(channel.dismissAihubUpgrade, false, (_owner, aihub) => { core.dismissAihubUpgrade(aihub); });
  // The page that started a run may be detached by then (the new host opened): it may still cancel and close.
  handle(channel.cancel, false, (owner, id) => core.cancel(owner, id));
  handle(channel.close, false, (owner, id) => core.close(owner, id));
  // Registered before index.ts's own before-quit (module order), so a quit during an image upgrade is asked about
  // before anything stops; index.ts skips its quit work while quitHeld().
  const quitGate = imageUpgradeQuitGate({
    running: () => core.imageUpgradeRunning,
    confirm: () => host.confirmQuit(),
    quit: () => host.app.quit(),
  });
  host.app.on('before-quit', event => {
    if (quitGate.beforeQuit(event)) return;
    if (!core.running) return;
    event.preventDefault();
    void core.cancelAll(5000).finally(() => host.app.quit());
  });
  return {
    targets: () => core.targets(),
    forget: id => core.forget(id).catch(error => console.error('Cannot drop the SSH target:', (error as Error).message)),
    quitHeld: () => quitGate.holding(),
  };
}
