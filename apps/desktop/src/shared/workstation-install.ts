// The add-host dialog's rules and the SSH login's, as pure functions. The main process checks every request again with
// them, since the page may be a different version. The authorized_keys line is built here too, so what the page shows to
// copy and what the main process runs are one text.
import type { RemoteInstallField, SshFailure, SshTarget, WorkstationDraft, WorkstationFailure } from './client-app-bridge.ts';
import { LOCAL_ORIGIN } from './local-workstation-bridge.ts';
import { TERM } from '@polyforge/ui/kit/state';
import { WORKSTATION_COPY } from './workstation-copy.ts';

const { err } = WORKSTATION_COPY;

export type WorkstationScheme = 'https' | 'http';

/** UTF-8 bytes; the host accepts at most 4096 characters. */
export const MAX_KEY_BYTES = 4096;
export const MAX_NAME_LENGTH = 60;
const maxOriginLength = 2048;

/** The sentence to show under `field`; 'duplicate' is a name or address in use. */
export type FieldIssue<F extends string> = { ok: false; code: 'invalid' | 'duplicate'; field: F; message: string };
export type WorkstationField = 'name' | 'address' | 'port' | 'key';
export type WorkstationIssue = FieldIssue<WorkstationField>;
/** `port` is explicit or the scheme's default. */
export type WorkstationAddress = { origin: string; scheme: WorkstationScheme; host: string; port: number };

function issue<F extends string>(field: F, message: string, code: FieldIssue<F>['code'] = 'invalid'): FieldIssue<F> {
  return { ok: false, code, field, message };
}

const failureFields = {
  name: 'name', address: 'origin', port: 'install', key: 'key',
} as const satisfies Record<WorkstationField, WorkstationFailure['field']>;

export function issueFailure({ code, field, message }: WorkstationIssue): WorkstationFailure {
  return { ok: false, code, message, field: failureFields[field] };
}

export function splitPastedAddress(value: string): { scheme: WorkstationScheme; address: string } | undefined {
  const match = /^\s*(https?):\/\//i.exec(value);
  return match ? { scheme: match[1].toLowerCase() as WorkstationScheme, address: value.slice(match[0].length) } : undefined;
}

/** Any host name, but no path, query, fragment or credentials. The host is lowercase without a trailing dot. */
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

export function parseAddress(scheme: WorkstationScheme, address: string): ({ ok: true } & WorkstationAddress) | WorkstationIssue {
  return address.includes('://') ? issue('address', err.address) : parseOrigin(`${scheme}://${address.trim()}`);
}

function defaultPort(scheme: WorkstationScheme) {
  return scheme === 'https' ? 443 : 80;
}

/** NaN unless it is 1–5 digits. */
export function parsePort(text: string): number {
  return /^\s*\d{1,5}\s*$/.test(text) ? Number(text) : Number.NaN;
}

/** `taken`: the other hosts' names. */
export function nameIssue(name: unknown, taken: readonly string[]): WorkstationIssue | undefined {
  const text = typeof name === 'string' ? name.trim() : '';
  if (!text || [...text].length > MAX_NAME_LENGTH || /\p{Cc}/u.test(text)) return issue('name', err.name);
  if (text === TERM.local || taken.includes(text)) return issue('name', err.nameTaken, 'duplicate');
}

/** What the key file and the host accept; never trimmed. */
export function keyIssue(key: unknown): WorkstationIssue | undefined {
  // [[:space:]] under LC_ALL=C.
  if (typeof key !== 'string' || !/[^ \t\n\v\f\r]/.test(key)) return issue('key', err.key);
  if (/\p{Cc}/u.test(key) || new TextEncoder().encode(key).length > MAX_KEY_BYTES) return issue('key', err.keyChars);
}

const hostName = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const ipv4 = /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/** A lowercase DNS name, an IPv4 literal, or an IPv6 literal as a URL writes its host (parseOrigin): in brackets, compressed,
 * hex groups only. */
function installHost(host: string) {
  if (host.startsWith('[')) return /^\[[0-9a-f:]+\]$/.test(host) && URL.parse(`http://${host}/`)?.hostname === host && host !== '[::]';
  return host.length <= 253 && hostName.test(host) && (!/^[0-9.]+$/.test(host) || ipv4.test(host));
}

function validPort(port: unknown): port is number {
  return Number.isInteger(port) && (port as number) >= 1 && (port as number) <= 65535;
}

/** In form order. `taken`: the other hosts' names and origins. */
export function draftIssue(draft: WorkstationDraft, taken: { names: readonly string[]; origins: readonly string[] }): WorkstationIssue | undefined {
  const named = nameIssue(draft.name, taken.names);
  if (named) return named;
  const address = parseOrigin(draft.origin);
  if (!address.ok) return address;
  if (address.origin === LOCAL_ORIGIN) return issue('address', err.isLocal, 'duplicate');
  if (taken.origins.includes(address.origin)) return issue('address', err.duplicate, 'duplicate');
  return keyIssue(draft.key);
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function remoteIssueFailure({ field, message }: FieldIssue<RemoteInstallField>): SshFailure {
  return { ok: false, code: 'invalid', message, field };
}

export const ROOT_AUTHORIZED_KEYS = '/root/.ssh/authorized_keys';
export type SshField = 'sshHost' | 'sshPort' | 'sshUser' | 'password';
export type SshIssue = FieldIssue<SshField>;

const sshUser = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}$/;

/** An IPv6 literal's brackets are optional; the answer has none, compressed and without a zone. */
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

/** Normalized as the main process uses and saves it. */
export function parseSshTarget(input: { host: unknown; port: unknown; user: unknown }): ({ ok: true } & SshTarget) | SshIssue {
  const host = sshHost(input.host);
  if (!host) return issue('sshHost', WORKSTATION_COPY.ssh.err.host);
  if (!validPort(input.port)) return issue('sshPort', err.port);
  const user = typeof input.user === 'string' ? input.user.trim() : '';
  if (!sshUser.test(user)) return issue('sshUser', WORKSTATION_COPY.ssh.err.user);
  return { ok: true, host, port: input.port, user };
}

/** The password is never trimmed. */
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

/** Undefined for an algorithm ssh-keyscan does not know. */
export function hostKeyCheckCommand(algorithm: string, port: number): string | undefined {
  const type = Object.hasOwn(hostKeyTypes, algorithm) ? hostKeyTypes[algorithm] : undefined;
  return type && `ssh-keyscan -p ${port} -t ${type} localhost 2>/dev/null | ssh-keygen -lf -`;
}

const publicKeyLine = /^(?:ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) ([A-Za-z0-9+/]+={0,2})(?: [A-Za-z0-9._@-]{1,64})?$/;

/**
 * One line, run as root, that adds `publicKey` once: chmod, not umask, so the pasting shell keeps its umask; a key whose
 * blob is already there is skipped; a leading newline keeps a last line without one intact. Only '&&' and '||', so sh, bash,
 * zsh and fish 3 all take it. The main process runs the same line after a password login.
 */
export function authorizedKeyCommand(publicKey: string): string {
  const match = publicKeyLine.exec(publicKey);
  if (!match) throw new TypeError('authorizedKeyCommand: not an OpenSSH public key line');
  const dir = ROOT_AUTHORIZED_KEYS.slice(0, ROOT_AUTHORIZED_KEYS.lastIndexOf('/'));
  const file = ROOT_AUTHORIZED_KEYS;
  return `mkdir -p ${dir} && chmod 700 ${dir} && touch ${file} && chmod 600 ${file} && ` +
    `grep -qF '${match[1]}' ${file} || printf '\\n%s\\n' '${publicKey}' >> ${file}`;
}

/** For the main process, never shown: '@pf<TAB>kind<TAB>value'. */
export const REMOTE_MARKER = '@pf\t';
export type RemoteMarker = { type: 'error'; code: 'not-root' };

/** Undefined for any other line. */
export function parseRemoteMarker(line: string): RemoteMarker | undefined {
  if (!line.startsWith(REMOTE_MARKER)) return undefined;
  const [kind, value, ...rest] = line.slice(REMOTE_MARKER.length).replace(/\r$/, '').split('\t');
  if (rest.length > 0 || value === undefined) return undefined;
  return kind === 'error' && value === 'not-root' ? { type: 'error', code: value } : undefined;
}
