// The add-host dialog's rules and its install command, as pure functions. The page checks the form with them as the
// user types; the main process checks every request again with the same functions, since the page may be a
// different version. The install rules mirror install-workstation.sh, which checks them again on the host. The SSH
// install's remote scripts (host install, Docker install, the authorized_keys line) are built here too, so the page's
// preview and what the main process runs are one text.
import type {
  DockerInstallOffer, DockerInstallOptions, DockerInstallPhase, HostInstallPhase, HostVersionComparison, InstallPlan,
  RemoteInstallField, SshFailure, SshTarget, WorkstationDraft, WorkstationFailure, WorkstationInstall,
} from './client-app-bridge.ts';
import { LOCAL_ORIGIN } from './local-workstation-bridge.ts';
import { memoryText, TERM, WORKSTATION_COPY } from './workstation-copy.ts';

const { err } = WORKSTATION_COPY;

export type WorkstationScheme = WorkstationInstall['scheme'];

/** The directory the installer bundle unpacks to; the bundle script (install packaging) uses the same name. */
export const INSTALLER_DIR = 'polyforge-host-installer';
/** Host directories neither install directory may overlap. */
export const PROTECTED_DIRS = ['/run', '/proc', '/sys', '/dev'] as const;
/** The key file holds at most this many UTF-8 bytes; the host accepts at most 4096 characters. */
export const MAX_KEY_BYTES = 4096;
export const MAX_NAME_LENGTH = 60;
const maxOriginLength = 2048;

/** One rule the input breaks, with the sentence to show under `field`; 'duplicate' is a name or address in use. */
export type FieldIssue<F extends RemoteInstallField> = { ok: false; code: 'invalid' | 'duplicate'; field: F; message: string };
/** The add dialog's host fields; 'cpus' and 'memoryMiB' are a new Docker host's optional resource limits. */
export type WorkstationField = 'name' | 'address' | 'port' | 'dataDir' | 'workspaceDir' | 'key' | 'cpus' | 'memoryMiB';
export type WorkstationIssue = FieldIssue<WorkstationField>;
/** A root origin and the parts install-workstation.sh takes. `port` is explicit or the scheme's default. */
export type WorkstationAddress = { origin: string; scheme: WorkstationScheme; host: string; port: number };
/** InstallPlan (WorkstationInstall, optional --cpus / --memory and --aihub) and what the command needs besides. */
export type InstallCommandInput = InstallPlan & {
  key: string;
  /**
   * The installer bundle (a .tar.gz with INSTALLER_DIR at its top): where it downloads from (https) and its sha256,
   * which the command checks before unpacking it (installerSource(), the channel's signed installer manifest). The
   * bundle pins the host image itself (image.json): the installer has no --version.
   */
  installer: { url: string; sha256: string };
  /**
   * The installer's --aihub-owner: the built-in AIHub administrator's name, this Mac's account for the SSH install
   * (main/remote-install.ts). Absent (the copied command) = the host user's login name.
   */
  aihubOwner?: string;
};

function issue<F extends RemoteInstallField>(field: F, message: string, code: FieldIssue<F>['code'] = 'invalid'): FieldIssue<F> {
  return { ok: false, code, field, message };
}

const failureFields = {
  name: 'name', address: 'origin', port: 'install', dataDir: 'install', workspaceDir: 'install', key: 'key',
  cpus: 'install', memoryMiB: 'install',
} as const satisfies Record<WorkstationField, WorkstationFailure['field']>;

/** The bridge failure the main process returns for an issue it finds in a request. */
export function issueFailure({ code, field, message }: WorkstationIssue): WorkstationFailure {
  return { ok: false, code, message, field: failureFields[field] };
}

/** A pasted 'https://…' or 'http://…' in the address field: the scheme for the protocol select and the rest. */
export function splitPastedAddress(value: string): { scheme: WorkstationScheme; address: string } | undefined {
  const match = /^\s*(https?):\/\//i.exec(value);
  return match ? { scheme: match[1].toLowerCase() as WorkstationScheme, address: value.slice(match[0].length) } : undefined;
}

/**
 * A root HTTP or HTTPS origin, any host name: no path, query, fragment or credentials. The host is lowercase without
 * a trailing dot, as install-workstation.sh writes it.
 */
export function parseOrigin(value: unknown): ({ ok: true } & WorkstationAddress) | WorkstationIssue {
  if (typeof value !== 'string' || value.length > maxOriginLength) return issue('address', err.address);
  const match = /^(https?):\/\/(.*)$/is.exec(value.trim());
  if (!match || !match[2] || /[\s\p{Cc}]/u.test(match[2])) return issue('address', err.address);
  const scheme = match[1].toLowerCase() as WorkstationScheme;
  // Check the text first: URL parsing drops an empty credential, a dot segment or a bare '?'.
  if (!/^[^/?#@\\]+\/?$/.test(match[2])) return issue('address', err.root);
  const url = URL.parse(`${scheme}://${match[2]}`);
  if (!url || url.href !== `${url.origin}/`) return issue('address', err.address);
  const host = url.hostname.replace(/\.$/, '');
  if (!host) return issue('address', err.address);
  const port = url.port ? Number(url.port) : defaultPort(scheme);
  return { ok: true, origin: `${scheme}://${host}${url.port ? `:${url.port}` : ''}`, scheme, host, port };
}

/** The form's address (without a scheme) under the protocol select's `scheme`. */
export function parseAddress(scheme: WorkstationScheme, address: string): ({ ok: true } & WorkstationAddress) | WorkstationIssue {
  return address.includes('://') ? issue('address', err.address) : parseOrigin(`${scheme}://${address.trim()}`);
}

function defaultPort(scheme: WorkstationScheme) {
  return scheme === 'https' ? 443 : 80;
}

/**
 * A new Docker host's address field holds the host only; the protocol and the published port have their own fields.
 * What is typed or pasted there anyway ('https://h.example:9443/') splits into those parts, `scheme` and `port` only
 * when the text has them; anything else stays the host, for installAddress to judge.
 */
export function splitHostAddress(value: string): { scheme?: WorkstationScheme; host: string; port?: string } {
  const pasted = splitPastedAddress(value);
  const text = (pasted ? pasted.address : value).trim().replace(/\/$/, '');
  const match = /^(\[[^\]]*\]|[^:[\]]*):(\d{1,5})$/.exec(text);
  return { ...(pasted && { scheme: pasted.scheme }), host: match ? match[1] : text, ...(match && { port: match[2] }) };
}

/**
 * A new Docker host's address from its fields: the host (a DNS name or IP, an IPv6 literal with or without its
 * brackets), the protocol and the published port, which the address so always carries (parseOrigin leaves out HTTPS
 * 443 and HTTP 80). The installer's rules still apply to it (installAddressIssue).
 */
export function installAddress(scheme: WorkstationScheme, host: string, port: unknown): ({ ok: true } & WorkstationAddress) | WorkstationIssue {
  const text = host.trim();
  if (!text) return issue('address', err.installHostMissing);
  if (/[/?#@\\]/.test(text)) return issue('address', err.root);
  if (!validPort(port)) return issue('port', err.port);
  const address = parseOrigin(`${scheme}://${text.includes(':') && !text.startsWith('[') ? `[${text}]` : text}:${port}`);
  return address.ok ? address : issue('address', err.installHost);
}

/** A form's port text as a number; NaN unless it is 1–5 digits. */
export function parsePort(text: string): number {
  return /^\s*\d{1,5}\s*$/.test(text) ? Number(text) : Number.NaN;
}

/** `taken`: the other hosts' names. */
export function nameIssue(name: unknown, taken: readonly string[]): WorkstationIssue | undefined {
  const text = typeof name === 'string' ? name.trim() : '';
  if (!text || [...text].length > MAX_NAME_LENGTH || /\p{Cc}/u.test(text)) return issue('name', err.name);
  if (text === TERM.local || taken.includes(text)) return issue('name', err.nameTaken, 'duplicate');
}

/** What the installer and the key file accept: not blank, no control character, at most MAX_KEY_BYTES; never trimmed. */
export function keyIssue(key: unknown): WorkstationIssue | undefined {
  // install-workstation.sh's [[:space:]] under LC_ALL=C.
  if (typeof key !== 'string' || !/[^ \t\n\v\f\r]/.test(key)) return issue('key', err.key);
  if (/\p{Cc}/u.test(key) || new TextEncoder().encode(key).length > MAX_KEY_BYTES) return issue('key', err.keyChars);
}

const hostName = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const ipv4 = /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/**
 * install-workstation.sh's --host: a lowercase DNS name, an IPv4 literal, or an IPv6 literal as a URL writes its host
 * (parseOrigin): in brackets, compressed, hex groups only (the installer takes no zone and no embedded IPv4).
 */
function installHost(host: string) {
  if (host.startsWith('[')) return /^\[[0-9a-f:]+\]$/.test(host) && URL.parse(`http://${host}/`)?.hostname === host && host !== '[::]';
  return host.length <= 253 && hostName.test(host) && (!/^[0-9.]+$/.test(host) || ipv4.test(host));
}

/**
 * A host only its own server reaches, where install-workstation.sh still takes HTTP (its loopback bind): localhost,
 * *.localhost, 127.0.0.0/8 and [::1]. A host the Mac installs on is published on another address: HTTPS only.
 */
export function loopbackHost(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || (ipv4.test(host) && host.startsWith('127.'));
}

/**
 * Whether `to` is where install-workstation.sh moved the HTTP host at `from`: the same host and port over HTTPS (an
 * HTTP install published on a non-loopback address, upgraded since dev.31). Both are origins as parseOrigin writes them.
 */
export function httpsMove(from: string, to: string): boolean {
  const before = parseOrigin(from);
  const after = parseOrigin(to);
  return before.ok && after.ok && before.scheme === 'http' && after.scheme === 'https' && before.host === after.host &&
    before.port === after.port;
}

function validPort(port: unknown): port is number {
  return Number.isInteger(port) && (port as number) >= 1 && (port as number) <= 65535;
}

/**
 * A new Docker host's address against its published port: the host must be one the installer takes, HTTP only on a
 * loopback host, and the address port must equal the published one (HTTPS 443 and HTTP 80 may be left out).
 * Connecting to an existing host skips this.
 */
export function installAddressIssue(address: WorkstationAddress, port: unknown): WorkstationIssue | undefined {
  if (!validPort(port)) return issue('port', err.port);
  if (!installHost(address.host)) return issue('address', err.installHost);
  if (address.scheme === 'http' && !loopbackHost(address.host)) return issue('address', err.httpRemote);
  if (address.port !== port) return issue('address', err.portMismatch(port, address.scheme));
}

/** Surrounding blanks and trailing slashes dropped; the form stores and the command carries this form. */
export function normalizeInstallPath(path: string): string {
  return path.trim().replace(/\/+$/, '');
}

/** An install directory: `home` for a '~/' path, whose `path` is then the part after '~'. */
function installPath(value: unknown): { home: boolean; path: string } | undefined {
  if (typeof value !== 'string') return undefined;
  const text = normalizeInstallPath(value);
  const home = text.startsWith('~/');
  const path = home ? text.slice(1) : text;
  // install-workstation.sh's valid_path: absolute, not '/', no control character or ':', no '//', no '.' or '..' segment.
  const valid = path.startsWith('/') && !/[\p{Cc}:]/u.test(path) && !path.includes('//') &&
    !`${path}/`.includes('/./') && !`${path}/`.includes('/../');
  return valid ? { home, path } : undefined;
}

function overlaps(a: string, b: string) {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * The data and workspace directories, as install-workstation.sh checks them before resolving symlinks. A '~/' path
 * is checked as written: the home directory is only known on the host, which checks both again once resolved.
 */
export function installPathIssue(dataDir: unknown, workspaceDir: unknown): WorkstationIssue | undefined {
  const data = installPath(dataDir);
  if (!data) return issue('dataDir', err.dataDir);
  if (!data.home && PROTECTED_DIRS.some(dir => overlaps(data.path, dir))) return issue('dataDir', err.protected);
  const workspace = installPath(workspaceDir);
  if (!workspace) return issue('workspaceDir', err.workspaceDir);
  if (!workspace.home && PROTECTED_DIRS.some(dir => overlaps(workspace.path, dir))) return issue('workspaceDir', err.protected);
  if (data.home === workspace.home && overlaps(data.path, workspace.path)) return issue('workspaceDir', err.workspaceOverlap);
}

/**
 * The data directory a new Docker host's name gives until the user edits it (owner 12-05: one server holds several
 * hosts, told apart by the name they are added under): `~/polyforge/<name>/data`, so another name is another host
 * (another Compose project, install-workstation.sh) and the same name the same one. The name is the directory as it is,
 * '/' and ':' (which the installer refuses in a path) made '-', and a name of '.' or '..' all dashes. Undefined for a
 * blank name or one nameIssue refuses for its characters.
 */
export function defaultDataDir(name: string): string | undefined {
  const text = name.trim();
  if (!text || /\p{Cc}/u.test(text)) return undefined;
  const segment = text.replace(/[/:]/g, '-');
  return `~/polyforge/${segment === '.' || segment === '..' ? segment.replaceAll('.', '-') : segment}/data`;
}

/**
 * The workspace directory that follows `dataDir` until the user edits it: a sibling named 'workspace'
 * ('~/polyforge/office/data' → '~/polyforge/office/workspace'). Undefined while `dataDir` is not a valid directory.
 */
export function linkedWorkspaceDir(dataDir: string): string | undefined {
  if (!installPath(dataDir)) return undefined;
  const path = normalizeInstallPath(dataDir);
  return `${path.slice(0, path.lastIndexOf('/'))}/workspace`;
}

/**
 * Everything the add dialog sends, in form order: the name, the address (not this Mac's, not one in use) and, for a
 * new Docker host, the install parameters matching that address, then the key. `taken` lists the other hosts' names
 * and origins.
 */
export function draftIssue(draft: WorkstationDraft, taken: { names: readonly string[]; origins: readonly string[] }): WorkstationIssue | undefined {
  const named = nameIssue(draft.name, taken.names);
  if (named) return named;
  const address = parseOrigin(draft.origin);
  if (!address.ok) return address;
  if (address.origin === LOCAL_ORIGIN) return issue('address', err.isLocal, 'duplicate');
  if (taken.origins.includes(address.origin)) return issue('address', err.duplicate, 'duplicate');
  if (draft.install) {
    const { scheme, host, port, dataDir, workspaceDir } = draft.install;
    if (scheme !== address.scheme || host !== address.host) return issue('address', err.address);
    const install = installAddressIssue(address, port) ?? installPathIssue(dataDir, workspaceDir);
    if (install) return install;
  }
  return keyIssue(draft.key);
}

/** One shell word: single quotes, each ' written as '\''. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** A '~/' path as "$HOME" and the quoted rest, so the quotes do not stop the shell expanding the home directory. */
export function shellPath(path: string): string {
  return path.startsWith('~/') ? `"$HOME"${shellQuote(path.slice(1))}` : shellQuote(path);
}

/** An InstallPlan the installer takes: the WorkstationInstall rules, then the limits' form (not the server's totals). */
export function installPlanIssue(input: InstallPlan): WorkstationIssue | undefined {
  if (input.scheme !== 'https' && input.scheme !== 'http') return issue('address', err.address);
  if (typeof input.host !== 'string' || !installHost(input.host)) return issue('address', err.installHost);
  if (input.scheme === 'http' && !loopbackHost(input.host)) return issue('address', err.httpRemote);
  if (!validPort(input.port)) return issue('port', err.port);
  return installPathIssue(input.dataDir, input.workspaceDir) ?? resourceIssue(input);
}

/**
 * What install-workstation.sh takes as --aihub-owner: not blank, no control character, at most 256 UTF-8 bytes, and not
 * starting with '--' (the installer would read a missing value). The main process falls back to the login name, then
 * to none (the installer's default), rather than send a name this refuses.
 */
export function validAihubOwner(name: unknown): name is string {
  return typeof name === 'string' && /\S/.test(name) && !/\p{Cc}/u.test(name) && !name.startsWith('--') &&
    new TextEncoder().encode(name).length <= 256;
}

function installArguments(input: Omit<InstallCommandInput, 'key'>) {
  const { url, sha256 } = input.installer ?? {};
  if (typeof url !== 'string' || !url) throw new TypeError('installCommand: installer.url must be a nonempty string');
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) throw new TypeError('installCommand: installer.sha256 must be 64 hex');
  if (input.aihubOwner !== undefined && !validAihubOwner(input.aihubOwner)) throw new TypeError('installCommand: invalid aihubOwner');
  return [
    `--scheme ${input.scheme}`, `--host ${shellQuote(input.host)}`, `--port ${input.port}`,
    `--data-dir ${shellPath(normalizeInstallPath(input.dataDir))}`,
    `--workspace-dir ${shellPath(normalizeInstallPath(input.workspaceDir))}`,
    // Absent: the installer keeps the station container's current limits, else takes 70 % of the server.
    ...input.cpus === undefined ? [] : [`--cpus ${input.cpus}`],
    ...input.memoryMiB === undefined ? [] : [`--memory ${input.memoryMiB}`],
    // Absent: the built-in AIHub stays started or stopped as it is.
    ...input.aihub === true ? ['--aihub'] : [],
    ...input.aihubOwner === undefined ? [] : [`--aihub-owner ${shellQuote(input.aihubOwner)}`],
    '--key-stdin',
  ].join(' ');
}

const bundleFile = `${INSTALLER_DIR}.tar.gz`;

/** sha256sum's check of `file` (a shell word) against `sha256`: only a mismatch prints, as 'FAILED'. */
const checkSum = (sha256: string, file: string) => `printf '%s  %s\\n' ${sha256} ${file} | sha256sum -c --quiet`;

/** Downloads the bundle into the current directory, checks its sha256, unpacks it and enters it. */
export function installerDownload({ url, sha256 }: InstallCommandInput['installer']) {
  return `curl -fsSL --proto '=https' -o ${bundleFile} ${shellQuote(url)} && ${checkSum(sha256, bundleFile)} && ` +
    `tar -xzf ${bundleFile} && cd ${INSTALLER_DIR}`;
}

/**
 * The command a new Docker host runs: download and unpack the installer bundle, then install with the key on stdin
 * (printf is a shell builtin, so the key stays out of ps; it does land in the shell history). Throws a TypeError for
 * an empty `version` or `installerUrl`, which come from the app, not the user.
 */
export function installCommand(input: InstallCommandInput): { ok: true; command: string } | WorkstationIssue {
  const found = installPlanIssue(input) ?? keyIssue(input.key);
  if (found) return found;
  const args = installArguments(input);
  return { ok: true, command: `${installerDownload(input.installer)} && printf '%s\\n' ${shellQuote(input.key)} | ./install-workstation.sh ${args}` };
}

/** The same install without the key: the command asks for it, so a saved host's key is never shown again. */
export function reinstallCommand(input: Omit<InstallCommandInput, 'key'>): { ok: true; command: string } | WorkstationIssue {
  const found = installPlanIssue(input);
  if (found) return found;
  const args = installArguments(input);
  return {
    ok: true,
    command: `${installerDownload(input.installer)} && IFS= read -rsp 'Polyforge key: ' pf_key && printf '\\n' >&2 && ` +
      `printf '%s\\n' "$pf_key" | ./install-workstation.sh ${args}; unset pf_key`,
  };
}

/** A data directory install-workstation.sh --upgrade takes: an absolute path, no control character (the server's own path). */
export function upgradeDataDirIssue(dataDir: unknown): boolean {
  return typeof dataDir !== 'string' || !/^\/[^\0-\x1f\x7f]{0,4095}$/.test(dataDir) || dataDir === '/';
}

/**
 * The image upgrade of an installed Linux host (owner 2026-12-03, Settings → 主机 →「镜像版本」) to run on the server by
 * hand when the app has no SSH target for it: download the newest installer, check its sha256, unpack it and run
 * `install-workstation.sh --upgrade` on the host's data directory, the key asked for at the prompt (as reinstallCommand).
 * `dataDir` null (the host did not say): a placeholder the owner replaces.
 */
export function imageUpgradeCommand({ installer, dataDir }: { installer: InstallCommandInput['installer']; dataDir: string | null }): string {
  const dir = dataDir === null || upgradeDataDirIssue(dataDir) ? "'<安装时的数据目录>'" : shellQuote(dataDir);
  return `${installerDownload(installer)} && IFS= read -rsp 'Polyforge key: ' pf_key && printf '\\n' >&2 && ` +
    `printf '%s\\n' "$pf_key" | ./install-workstation.sh --upgrade --data-dir ${dir} --key-stdin; unset pf_key`;
}

/** An issue for the SSH install bridge: 'invalid', pointing at the same form field. */
export function remoteIssueFailure({ field, message }: FieldIssue<RemoteInstallField>): SshFailure {
  return { ok: false, code: 'invalid', message, field };
}

// ---- Resource limits (the installer's --cpus / --memory, docker update, this Mac's Kiri engine) ----

/** The installer refuses a smaller --memory; this Mac's limit has the same floor. */
export const MIN_MEMORY_MIB = 2048;
export type ResourceLimits = { cpus: number; memoryMiB: number };
export type ResourceField = 'cpus' | 'memoryMiB';

/**
 * The default limits for a machine with `total`: 70 % of each, rounded down, at least one CPU and MIN_MEMORY_MIB of
 * memory. The installer computes the same from nproc and MemTotal (in whole MiB first), so the page can show its default.
 */
export function defaultResources(total: ResourceLimits): ResourceLimits {
  return { cpus: Math.max(1, Math.floor((total.cpus * 7) / 10)), memoryMiB: Math.max(MIN_MEMORY_MIB, Math.floor((total.memoryMiB * 7) / 10)) };
}

/** A limit field's text: undefined when blank (the default), the number for 1–9 digits, else NaN. */
export function parseLimit(text: string): number | undefined {
  if (!text.trim()) return undefined;
  return /^\s*\d{1,9}\s*$/.test(text) ? Number(text) : Number.NaN;
}

/**
 * Limits as the installer and docker update take them: an absent value is the default; CPUs a whole number from 1,
 * memory whole MiB from MIN_MEMORY_MIB. With `max` (the server's totals; on this Mac its cores and 90 % of its memory)
 * neither may exceed it.
 */
export function resourceIssue(value: { cpus?: unknown; memoryMiB?: unknown }, max?: ResourceLimits): FieldIssue<ResourceField> | undefined {
  const copy = WORKSTATION_COPY.resources.err;
  const { cpus, memoryMiB } = value;
  if (cpus !== undefined && !(Number.isSafeInteger(cpus) && (cpus as number) >= 1 && (!max || (cpus as number) <= max.cpus))) {
    return issue('cpus', copy.cpus(max?.cpus));
  }
  if (memoryMiB === undefined) return undefined;
  if (max && max.memoryMiB < MIN_MEMORY_MIB) return issue('memoryMiB', copy.memoryTooSmall(MIN_MEMORY_MIB, memoryText(max.memoryMiB)));
  if (!(Number.isSafeInteger(memoryMiB) && (memoryMiB as number) >= MIN_MEMORY_MIB && (!max || (memoryMiB as number) <= max.memoryMiB))) {
    return issue('memoryMiB', copy.memory(MIN_MEMORY_MIB, max?.memoryMiB));
  }
}

// ---- SSH login (phase one: root only) ----

export const DEFAULT_SSH_PORT = 22;
/** Phase one installs as root; the dialog fills this in and precheck blocks any other uid. */
export const DEFAULT_SSH_USER = 'root';
export const ROOT_AUTHORIZED_KEYS = '/root/.ssh/authorized_keys';
export type SshField = 'sshHost' | 'sshPort' | 'sshUser' | 'password';
export type SshIssue = FieldIssue<SshField>;

const sshUser = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}$/;

/** A DNS name or IPv4 as installHost takes it, or an IPv6 literal (brackets optional, no zone), compressed. */
function sshHost(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let text = value.trim().toLowerCase();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  if (text.includes(':')) {
    const url = /^[0-9a-f:.]+$/.test(text) ? URL.parse(`http://[${text}]/`) : null;
    return url ? url.hostname.slice(1, -1) : undefined;
  }
  text = text.replace(/\.$/, '');
  return installHost(text) ? text : undefined;
}

/** The SSH target as the main process uses and saves it: host normalized (lowercase, no trailing dot or brackets), user trimmed. */
export function parseSshTarget(input: { host: unknown; port: unknown; user: unknown }): ({ ok: true } & SshTarget) | SshIssue {
  const host = sshHost(input.host);
  if (!host) return issue('sshHost', WORKSTATION_COPY.ssh.err.host);
  if (!validPort(input.port)) return issue('sshPort', err.port);
  const user = typeof input.user === 'string' ? input.user.trim() : '';
  if (!sshUser.test(user)) return issue('sshUser', WORKSTATION_COPY.ssh.err.user);
  return { ok: true, host, port: input.port, user };
}

export function sshTargetIssue(input: { host: unknown; port: unknown; user: unknown }): SshIssue | undefined {
  const parsed = parseSshTarget(input);
  return parsed.ok ? undefined : parsed;
}

/** An SshAuth from the page: the app key, or a nonblank password of at most 4096 characters (never trimmed). */
export function sshAuthIssue(auth: unknown): SshIssue | undefined {
  const value = auth as { method?: unknown; password?: unknown } | null;
  if (value?.method === 'key') return undefined;
  if (value?.method === 'password' && typeof value.password === 'string' && value.password.length <= 4096 &&
    /\S/.test(value.password)) return undefined;
  return issue('password', WORKSTATION_COPY.ssh.err.password);
}

const hostKeyTypes: Record<string, string> = {
  'ssh-ed25519': 'ed25519', 'ecdsa-sha2-nistp256': 'ecdsa', 'ecdsa-sha2-nistp384': 'ecdsa', 'ecdsa-sha2-nistp521': 'ecdsa',
  'rsa-sha2-512': 'rsa', 'rsa-sha2-256': 'rsa', 'ssh-rsa': 'rsa',
};

/** What the user runs on the server to compare a host key's fingerprint; undefined for an algorithm OpenSSH has no file for. */
export function hostKeyCheckCommand(algorithm: string): string | undefined {
  const type = Object.hasOwn(hostKeyTypes, algorithm) ? hostKeyTypes[algorithm] : undefined;
  return type && `ssh-keygen -lf /etc/ssh/ssh_host_${type}_key.pub`;
}

const publicKeyLine = /^(?:ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) ([A-Za-z0-9+/]+={0,2})(?: [A-Za-z0-9._@-]{1,64})?$/;

/**
 * One line, run as root, that adds `publicKey` to /root/.ssh/authorized_keys once: the directory 0700, the file
 * 0600 (chmod, not umask, so the pasting shell keeps its umask), a key whose blob is already there is skipped, and a
 * leading newline keeps a last line without one intact. Only '&&' and '||', so sh, bash, zsh and fish 3 all take
 * it; the main process runs the same line after a password login. Throws a TypeError for anything but an OpenSSH
 * public key line (the app makes it, not the user).
 */
export function authorizedKeyCommand(publicKey: string): string {
  const match = publicKeyLine.exec(publicKey);
  if (!match) throw new TypeError('authorizedKeyCommand: not an OpenSSH public key line');
  const dir = ROOT_AUTHORIZED_KEYS.slice(0, ROOT_AUTHORIZED_KEYS.lastIndexOf('/'));
  const file = ROOT_AUTHORIZED_KEYS;
  return `mkdir -p ${dir} && chmod 700 ${dir} && touch ${file} && chmod 600 ${file} && ` +
    `grep -qF '${match[1]}' ${file} || printf '\\n%s\\n' '${publicKey}' >> ${file}`;
}

// ---- Versions ----

/** install-workstation.sh's --version: vX.Y.Z, optionally -dev.N, -rc.N (the beta: 0.3.0-rc.1) or -gmi.N. */
export const HOST_VERSION = /^v(\d+)\.(\d+)\.(\d+)(?:-(dev|rc|gmi)\.(\d+))?$/;

/** The pre-release words of one line, in SemVer order: dev.N < rc.N (< the release). gmi is a line of its own. */
const LINE_WORDS: readonly string[] = ['dev', 'rc'];

/**
 * `host` against `app` (installerSource().version): numbers compare as numbers; for the same X.Y.Z a release is
 * newer than its -dev.N, -rc.N or -gmi.N, an -rc.N newer than every -dev.N, and two of one word compare by N. gmi
 * builds never compare with dev or rc ones, and a missing or other version is 'unknown'.
 */
export function compareHostVersions(host: string | undefined, app: string): HostVersionComparison {
  const a = host === undefined ? null : HOST_VERSION.exec(host);
  const b = HOST_VERSION.exec(app);
  if (!a || !b || (a[4] && b[4] && a[4] !== b[4] && (a[4] === 'gmi' || b[4] === 'gmi'))) return 'unknown';
  const order = (x: bigint, y: bigint) => x < y ? 'older' : x > y ? 'newer' : undefined;
  for (const index of [1, 2, 3]) {
    const found = order(BigInt(a[index]), BigInt(b[index]));
    if (found) return found;
  }
  if (!a[4] || !b[4]) return !a[4] && !b[4] ? 'same' : a[4] ? 'older' : 'newer';
  return order(BigInt(LINE_WORDS.indexOf(a[4])), BigInt(LINE_WORDS.indexOf(b[4]))) ?? order(BigInt(a[5]), BigInt(b[5])) ?? 'same';
}

// ---- Remote scripts: markers the main process reads from stdout ----

/** A stdout line that starts with this is for the main process, never shown: '@pf<TAB>kind<TAB>value'. */
export const REMOTE_MARKER = '@pf\t';
export type RemoteMarker =
  | { type: 'pgid'; pgid: number }
  | { type: 'phase'; phase: HostInstallPhase | DockerInstallPhase }
  | { type: 'error'; code: 'not-root' | 'docker-present' };

const markerPhases: readonly string[] = ['download', 'install', 'verify', 'open', 'config', 'start'] satisfies
  readonly (HostInstallPhase | DockerInstallPhase)[];

/** A marker line from sshInstallScript or dockerInstallScript; undefined for any other line. */
export function parseRemoteMarker(line: string): RemoteMarker | undefined {
  if (!line.startsWith(REMOTE_MARKER)) return undefined;
  const [kind, value, ...rest] = line.slice(REMOTE_MARKER.length).replace(/\r$/, '').split('\t');
  if (rest.length > 0 || value === undefined) return undefined;
  if (kind === 'pgid' && /^[1-9]\d{0,9}$/.test(value)) return { type: 'pgid', pgid: Number(value) };
  if (kind === 'phase' && markerPhases.includes(value)) return { type: 'phase', phase: value as HostInstallPhase | DockerInstallPhase };
  if (kind === 'error' && (value === 'not-root' || value === 'docker-present')) return { type: 'error', code: value };
  return undefined;
}

/** A marker line's printf; `word` is one shell word. */
const marker = (kind: RemoteMarker['type'], word: string) => `printf '@pf\\t${kind}\\t%s\\n' ${word}`;
const rootGuard = `[ "$(id -u)" = 0 ] || { ${marker('error', 'not-root')}; exit 3; }`;
// sshd starts each command in its own session, so the shell's process group holds the whole run: the main process
// cancels with kill -INT -- -<pgid>, which is Ctrl-C in a terminal.
const pgidLine = marker('pgid', `"$(cut -d' ' -f5 /proc/$$/stat)"`);
const scriptHead = ['set -eu', 'export LC_ALL=C', rootGuard];

/**
 * The POSIX sh script that installs a new Docker host over SSH, run as root: download and unpack the installer
 * bundle into a private directory under ~/.cache/polyforge (not /tmp, which may be noexec), then run the installer
 * with the same arguments as installCommand. The key goes on stdin once the 'install' phase marker is out, so it is
 * never in argv or the download's pipes. 'verify' and 'open' are the main process's phases.
 */
export function sshInstallScript(input: Omit<InstallCommandInput, 'key'>): { ok: true; script: string } | WorkstationIssue {
  const found = installPlanIssue(input);
  if (found) return found;
  const args = installArguments(input);
  return {
    ok: true,
    script: [
      ...scriptHead, pgidLine,
      'base="${XDG_CACHE_HOME:-$HOME/.cache}/polyforge"', 'mkdir -p "$base"', 'dir=$(mktemp -d "$base/installer.XXXXXXXX")',
      `trap 'rm -rf "$dir"' EXIT`, `trap 'exit 130' INT TERM HUP`,
      marker('phase', 'download'),
      `curl -fsSL --proto '=https' --max-time 300 ${shellQuote(input.installer.url)} -o "$dir/installer.tar.gz" </dev/null`,
      // sha256sum reads the pipe, never the key.
      checkSum(input.installer.sha256, '"$dir/installer.tar.gz"'),
      'tar -xzf "$dir/installer.tar.gz" -C "$dir" </dev/null',
      marker('phase', 'install'),
      `bash "$dir/${INSTALLER_DIR}/install-workstation.sh" ${args}`,
      '',
    ].join('\n'),
  };
}

/**
 * The POSIX sh script that upgrades an installed host's image over SSH, run as root: the newest installer from the
 * signed installer envelope downloaded and checked as sshInstallScript does, then `install-workstation.sh --upgrade` on
 * the host's data directory (the installer takes the address, port, bind address and workspace from the earlier install
 * there). The key goes on stdin after the 'install' marker, as for an install. Exit 10: the new image did not become
 * healthy and the host runs its previous image again.
 */
export function sshImageUpgradeScript({ installer, dataDir }: { installer: InstallCommandInput['installer']; dataDir: string }):
  { ok: true; script: string } | { ok: false } {
  if (upgradeDataDirIssue(dataDir) || typeof installer?.url !== 'string' || !/^https:\/\//.test(installer.url) ||
      typeof installer.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(installer.sha256)) return { ok: false };
  return {
    ok: true,
    script: [
      ...scriptHead, pgidLine,
      'base="${XDG_CACHE_HOME:-$HOME/.cache}/polyforge"', 'mkdir -p "$base"', 'dir=$(mktemp -d "$base/installer.XXXXXXXX")',
      `trap 'rm -rf "$dir"' EXIT`, `trap 'exit 130' INT TERM HUP`,
      marker('phase', 'download'),
      `curl -fsSL --proto '=https' --max-time 300 ${shellQuote(installer.url)} -o "$dir/installer.tar.gz" </dev/null`,
      checkSum(installer.sha256, '"$dir/installer.tar.gz"'),
      'tar -xzf "$dir/installer.tar.gz" -C "$dir" </dev/null',
      marker('phase', 'install'),
      `bash "$dir/${INSTALLER_DIR}/install-workstation.sh" --upgrade --data-dir ${shellQuote(dataDir)} --key-stdin`,
      '',
    ].join('\n'),
  };
}

// ---- Installing Docker (only on a server without it) ----

export const DOCKER_INSTALL_URL = 'https://get.docker.com';
export const DOCKER_DAEMON_JSON = '/etc/docker/daemon.json';
export const DEFAULT_DOCKER_OPTIONS: DockerInstallOptions = { dataRoot: '/var/lib/docker', logMaxSize: '10m', logMaxFile: 3 };
/** os-release IDs get.docker.com installs on x86_64 (checked against its commit 8ad27bd, 2026-12-01). */
export const DOCKER_AUTO_SYSTEMS: readonly string[] = ['ubuntu', 'debian', 'centos', 'rhel', 'rocky', 'almalinux', 'ol', 'fedora'];
export type DockerField = 'dataRoot' | 'logMaxSize' | 'logMaxFile';
export type DockerIssue = FieldIssue<DockerField>;

/** The parts of /etc/os-release the checks use: ID, ID_LIKE (split) and PRETTY_NAME (or NAME VERSION_ID, or ID). */
export type OsRelease = { id: string; idLike: string[]; name: string };

/** /etc/os-release's text, its values unquoted the way sh reads them. */
export function parseOsRelease(text: string): OsRelease {
  const values = new Map<string, string>();
  for (const line of text.split('\n')) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (!match) continue;
    const raw = match[2];
    const value = /^"(.*)"$/.exec(raw)?.[1].replace(/\\([\\"$`])/g, '$1') ?? /^'(.*)'$/.exec(raw)?.[1] ?? raw;
    values.set(match[1], value);
  }
  const id = (values.get('ID') ?? '').toLowerCase();
  const fallback = [values.get('NAME'), values.get('VERSION_ID')].filter(Boolean).join(' ');
  return {
    id,
    idLike: (values.get('ID_LIKE') ?? '').toLowerCase().split(/\s+/).filter(Boolean),
    name: values.get('PRETTY_NAME') || fallback || id || 'Linux',
  };
}

/** Which package family the fix commands use: deb (apt-get) or rpm (dnf); 'other' gets no command. */
export function osFamily(os: OsRelease): 'deb' | 'rpm' | 'other' {
  const ids = [os.id, ...os.idLike];
  if (ids.some(id => id === 'debian' || id === 'ubuntu')) return 'deb';
  if (ids.some(id => ['rhel', 'centos', 'rocky', 'almalinux', 'ol', 'fedora', 'amzn'].includes(id))) return 'rpm';
  return 'other';
}

/**
 * Whether the app may install Docker on a server without it: get.docker.com supports the system by its ID (a
 * derivative known only through ID_LIKE is left to the user), and systemd is there to run the service.
 */
export function dockerInstallOffer(os: OsRelease, systemd: boolean): DockerInstallOffer {
  if (!DOCKER_AUTO_SYSTEMS.includes(os.id)) return { auto: false, reason: 'system' };
  return systemd ? { auto: true } : { auto: false, reason: 'systemd' };
}

/** Options as daemon.json takes them: data-root absolute (no '~'), outside /run, /proc, /sys, /dev. */
export function dockerOptionsIssue(options: DockerInstallOptions): DockerIssue | undefined {
  const copy = WORKSTATION_COPY.docker.err;
  const root = installPath(options.dataRoot);
  if (!root || root.home) return issue('dataRoot', copy.dataRoot);
  if (PROTECTED_DIRS.some(dir => overlaps(root.path, dir))) return issue('dataRoot', err.protected);
  if (typeof options.logMaxSize !== 'string' || !/^[1-9]\d{0,4}[kmg]$/.test(options.logMaxSize)) return issue('logMaxSize', copy.logMaxSize);
  const files = options.logMaxFile;
  if (!Number.isSafeInteger(files) || files < 1 || files > 100) return issue('logMaxFile', copy.logMaxFile);
}

/** daemon.json's exact bytes: data-root, and json-file logs rotated at log-opts max-size × max-file (strings, as Docker wants). */
export function dockerDaemonConfig(options: DockerInstallOptions): string {
  return `${JSON.stringify({
    'data-root': normalizeInstallPath(options.dataRoot),
    'log-driver': 'json-file',
    'log-opts': { 'max-size': options.logMaxSize, 'max-file': String(options.logMaxFile) },
  }, null, 2)}\n`;
}

function dockerSteps(options: DockerInstallOptions): { phase: DockerInstallPhase; commands: string[] }[] {
  const file = DOCKER_DAEMON_JSON;
  const backup = `"${file}.bak-$(date -u +%Y%m%dT%H%M%SZ)"`;
  return [
    {
      phase: 'config', commands: [
        `mkdir -p ${file.slice(0, file.lastIndexOf('/'))}`,
        // Docker is not there, so a daemon.json is a leftover: keep it aside rather than lose it.
        `[ ! -e ${file} ] || mv ${file} ${backup}`,
        `printf '%s' ${shellQuote(dockerDaemonConfig(options))} > ${file}`,
      ],
    },
    { phase: 'download', commands: ['dir=$(mktemp -d)', `curl -fsSL --proto '=https' --max-time 300 ${DOCKER_INSTALL_URL} -o "$dir/get-docker.sh" </dev/null`] },
    { phase: 'install', commands: ['sh "$dir/get-docker.sh" </dev/null'] },
    { phase: 'start', commands: ['systemctl enable --now docker'] },
    { phase: 'verify', commands: ['docker version', 'docker compose version'] },
  ];
}

/**
 * What installing Docker runs and writes, for the page to show before the user confirms: the commands in order (as
 * root; the script around them only adds the guards and markers) and daemon.json. Written before the packages, so
 * the daemon starts with data-root and the log limits on its first start.
 */
export function dockerInstallPreview(options: DockerInstallOptions):
  { ok: true; commands: string[]; config: { path: string; content: string } } | DockerIssue {
  const found = dockerOptionsIssue(options);
  if (found) return found;
  return {
    ok: true,
    commands: dockerSteps(options).flatMap(step => step.commands),
    config: { path: DOCKER_DAEMON_JSON, content: dockerDaemonConfig(options) },
  };
}

/**
 * The POSIX sh script installDocker runs: root only, refused ('docker-present' marker, exit 3) when a docker command
 * is there, then dockerInstallPreview's commands with a phase marker before each step.
 */
export function dockerInstallScript(options: DockerInstallOptions): { ok: true; script: string } | DockerIssue {
  const found = dockerOptionsIssue(options);
  if (found) return found;
  return {
    ok: true,
    script: [
      ...scriptHead,
      `if command -v docker >/dev/null 2>&1; then ${marker('error', 'docker-present')}; exit 3; fi`,
      pgidLine,
      `trap '[ -z "\${dir:-}" ] || rm -rf "$dir"' EXIT`, `trap 'exit 130' INT TERM HUP`,
      ...dockerSteps(options).flatMap(step => [marker('phase', step.phase), ...step.commands]),
      '',
    ].join('\n'),
  };
}

// ---- Installer failures ----

const installerPrefix = 'install-workstation: ';

/**
 * The page's sentence for a failed install from its last output lines: the last 'install-workstation: …' line,
 * through WORKSTATION_COPY.installer.errors, else as the installer wrote it. Undefined when no line is the installer's.
 */
export function installerError(lines: readonly string[]): { message: string; fix?: string } | undefined {
  const line = lines.findLast(text => text.startsWith(installerPrefix));
  if (line === undefined) return undefined;
  const text = line.slice(installerPrefix.length).trim();
  const known = WORKSTATION_COPY.installer.errors.find(entry => text.includes(entry.match));
  if (!known) return { message: text };
  const fix = 'fix' in known ? (typeof known.fix === 'function' ? known.fix(text) : known.fix) : undefined;
  return fix ? { message: known.message, fix } : { message: known.message };
}

export type InstallerProgress = { step: 'check' | 'download' | 'load' | 'migrate' | 'start' | 'rollback' | 'aihub'; text: string };

/**
 * The step the installer's log is at, from its progress lines (install-workstation.sh from dev.26, workstation/README.md
 * SSH 输出约定): the last one that names a step; undefined before any.
 */
export function installerProgress(lines: readonly string[]): InstallerProgress | undefined {
  const { progress, imageLabel } = WORKSTATION_COPY.installer;
  const label = (name: string) => imageLabel[name] ?? name;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trimEnd();
    let match;
    if ((match = /^Checking the (.+?) \S+ next to the installer\.\.\.$/.exec(line))) return { step: 'check', text: progress.check(label(match[1])) };
    if ((match = /^Downloading the (.+?) \S+ \((\d+) MB, \d+ connections\)\.\.\.$/.exec(line))) {
      return { step: 'download', text: progress.download(label(match[1]), match[2]) };
    }
    if ((match = /^Loading the (.+?) into Docker\.\.\.$/.exec(line))) return { step: 'load', text: progress.load(label(match[1])) };
    if (line.startsWith('Copying the old volumes ')) return { step: 'migrate', text: progress.migrate };
    if (line.startsWith('Starting the host (')) return { step: 'start', text: progress.start };
    if (line.startsWith('The host did not become healthy on the new image ')) return { step: 'rollback', text: progress.rollback };
    if (line === 'Starting the built-in AIHub...') return { step: 'aihub', text: progress.aihub };
  }
  return undefined;
}

/** The installer's last lines once it has finished: `AIHub: …` (with --aihub only), then `Resources: …`. */
export type InstallerOutcome = { finished: boolean; aihub?: { running: true } | { running: false; code: string } };

/**
 * What a host install's log says about the built-in AIHub: whether the installer finished (its `Resources:` line) and
 * its `AIHub: running` or `AIHub: failed CODE` line. A failure there is a warning: the host is installed all the same.
 */
export function installerOutcome(lines: readonly string[]): InstallerOutcome {
  const finished = lines.some(line => /^Resources: /.test(line));
  const match = lines.map(line => /^AIHub: (?:(running)|failed ([a-z0-9-]{1,64}))$/.exec(line.trimEnd())).findLast(Boolean);
  if (!match) return { finished };
  return { finished, aihub: match[1] ? { running: true } : { running: false, code: match[2] } };
}
