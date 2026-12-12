// The add-host dialog's rules and the SSH login's, as pure functions. The page checks the form with them as the user
// types; the main process checks every request again with the same functions, since the page may be a different
// version. The authorized_keys line the SSH login adds is built here too, so the page's copy and what the main process
// runs are one text.
import type { RemoteInstallField, SshFailure, SshTarget, WorkstationDraft, WorkstationFailure, WorkstationInstall } from './client-app-bridge.ts';
import { LOCAL_ORIGIN } from './local-workstation-bridge.ts';
import { TERM, WORKSTATION_COPY } from './workstation-copy.ts';

const { err } = WORKSTATION_COPY;

export type WorkstationScheme = WorkstationInstall['scheme'];

/** Host directories neither install directory of a saved record may overlap. */
export const PROTECTED_DIRS = ['/run', '/proc', '/sys', '/dev'] as const;
/** The key file holds at most this many UTF-8 bytes; the host accepts at most 4096 characters. */
export const MAX_KEY_BYTES = 4096;
export const MAX_NAME_LENGTH = 60;
const maxOriginLength = 2048;

/** One rule the input breaks, with the sentence to show under `field`; 'duplicate' is a name or address in use. */
export type FieldIssue<F extends string> = { ok: false; code: 'invalid' | 'duplicate'; field: F; message: string };
/** The add dialog's host fields, and a saved record's install directories (remote-workstations.ts). */
export type WorkstationField = 'name' | 'address' | 'port' | 'dataDir' | 'workspaceDir' | 'key';
export type WorkstationIssue = FieldIssue<WorkstationField>;
/** A root origin and its parts. `port` is explicit or the scheme's default. */
export type WorkstationAddress = { origin: string; scheme: WorkstationScheme; host: string; port: number };

function issue<F extends string>(field: F, message: string, code: FieldIssue<F>['code'] = 'invalid'): FieldIssue<F> {
  return { ok: false, code, field, message };
}

const failureFields = {
  name: 'name', address: 'origin', port: 'install', dataDir: 'install', workspaceDir: 'install', key: 'key',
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
 * Everything the add dialog sends, in form order: the name, the address (not this Mac's, not one in use), then the key.
 * `taken` lists the other hosts' names and origins.
 */
export function draftIssue(draft: WorkstationDraft, taken: { names: readonly string[]; origins: readonly string[] }): WorkstationIssue | undefined {
  const named = nameIssue(draft.name, taken.names);
  if (named) return named;
  const address = parseOrigin(draft.origin);
  if (!address.ok) return address;
  if (address.origin === LOCAL_ORIGIN) return issue('address', err.isLocal, 'duplicate');
  if (taken.origins.includes(address.origin)) return issue('address', err.duplicate, 'duplicate');
  return keyIssue(draft.key);
}

/** One shell word: single quotes, each ' written as '\''. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** An issue for the SSH install bridge: 'invalid', pointing at the same form field. */
export function remoteIssueFailure({ field, message }: FieldIssue<RemoteInstallField>): SshFailure {
  return { ok: false, code: 'invalid', message, field };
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

// ---- Remote scripts: markers the main process reads from stdout ----

/** A stdout line that starts with this is for the main process, never shown: '@pf<TAB>kind<TAB>value'. */
export const REMOTE_MARKER = '@pf\t';
export type RemoteMarker = { type: 'error'; code: 'not-root' };

/** A marker line a remote script printed; undefined for any other line. */
export function parseRemoteMarker(line: string): RemoteMarker | undefined {
  if (!line.startsWith(REMOTE_MARKER)) return undefined;
  const [kind, value, ...rest] = line.slice(REMOTE_MARKER.length).replace(/\r$/, '').split('\t');
  if (rest.length > 0 || value === undefined) return undefined;
  return kind === 'error' && value === 'not-root' ? { type: 'error', code: value } : undefined;
}
