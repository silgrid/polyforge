// The add-host dialog's rules and its install command, as pure functions. The page checks the form with them as the
// user types; the main process checks every request again with the same functions, since the page may be a
// different version. The install rules mirror install-workstation.sh, which checks them again on the host.
import type { WorkstationDraft, WorkstationFailure, WorkstationInstall } from './client-app-bridge.ts';
import { LOCAL_ORIGIN } from './local-workstation-bridge.ts';
import { TERM, WORKSTATION_COPY } from './workstation-copy.ts';

const { err } = WORKSTATION_COPY;

export type WorkstationScheme = WorkstationInstall['scheme'];

/** The directory the installer bundle unpacks to; the bundle script (install packaging) uses the same name. */
export const INSTALLER_DIR = 'polyforge-host-installer';
export const DEFAULT_DATA_DIR = '~/polyforge/data';
export const DEFAULT_WORKSPACE_DIR = '~/polyforge/workspace';
/** Host directories neither install directory may overlap. */
export const PROTECTED_DIRS = ['/run', '/proc', '/sys', '/dev'] as const;
/** The key file holds at most this many UTF-8 bytes; the host accepts at most 4096 characters. */
export const MAX_KEY_BYTES = 4096;
export const MAX_NAME_LENGTH = 60;
const maxOriginLength = 2048;

/** The form field an issue belongs to. */
export type WorkstationField = 'name' | 'address' | 'port' | 'dataDir' | 'workspaceDir' | 'key';
/** One rule the input breaks, with the sentence to show under `field`; 'duplicate' is a name or address in use. */
export type WorkstationIssue = { ok: false; code: 'invalid' | 'duplicate'; field: WorkstationField; message: string };
/** A root origin and the parts install-workstation.sh takes. `port` is explicit or the scheme's default. */
export type WorkstationAddress = { origin: string; scheme: WorkstationScheme; host: string; port: number };
export type InstallCommandInput = WorkstationInstall & {
  key: string;
  /** The installer's --version, e.g. the current host's v0.3.0-dev.19. */
  version: string;
  /** Where the installer bundle (a .tar.gz with INSTALLER_DIR at its top) downloads from. */
  installerUrl: string;
};

function issue(field: WorkstationField, message: string, code: WorkstationIssue['code'] = 'invalid'): WorkstationIssue {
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

/** install-workstation.sh's --host: a lowercase DNS name or an IPv4 literal. */
function installHost(host: string) {
  return host.length <= 253 && hostName.test(host) && (!/^[0-9.]+$/.test(host) || ipv4.test(host));
}

function validPort(port: unknown): port is number {
  return Number.isInteger(port) && (port as number) >= 1 && (port as number) <= 65535;
}

/**
 * A new Docker host's address against its published port: the host must be one the installer takes, and the address
 * port must equal the published one (HTTPS 443 and HTTP 80 may be left out). Connecting to an existing host skips this.
 */
export function installAddressIssue(address: WorkstationAddress, port: unknown): WorkstationIssue | undefined {
  if (!validPort(port)) return issue('port', err.port);
  if (!installHost(address.host)) return issue('address', err.installHost);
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
 * The workspace directory that follows `dataDir` until the user edits it: a sibling named 'workspace'
 * ('~/polyforge/data' → '~/polyforge/workspace'). Undefined while `dataDir` is not a valid directory.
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

function installIssue(input: WorkstationInstall): WorkstationIssue | undefined {
  if (input.scheme !== 'https' && input.scheme !== 'http') return issue('address', err.address);
  if (typeof input.host !== 'string' || !installHost(input.host)) return issue('address', err.installHost);
  if (!validPort(input.port)) return issue('port', err.port);
  return installPathIssue(input.dataDir, input.workspaceDir);
}

function installArguments(input: Omit<InstallCommandInput, 'key'>) {
  for (const [name, value] of [['version', input.version], ['installerUrl', input.installerUrl]] as const) {
    if (typeof value !== 'string' || !value) throw new TypeError(`installCommand: ${name} must be a nonempty string`);
  }
  return [
    `--scheme ${input.scheme}`, `--host ${shellQuote(input.host)}`, `--port ${input.port}`,
    `--data-dir ${shellPath(normalizeInstallPath(input.dataDir))}`,
    `--workspace-dir ${shellPath(normalizeInstallPath(input.workspaceDir))}`,
    `--version ${shellQuote(input.version)}`, '--key-stdin',
  ].join(' ');
}

function download(installerUrl: string) {
  return `curl -fsSL ${shellQuote(installerUrl)} | tar -xz && cd ${INSTALLER_DIR}`;
}

/**
 * The command a new Docker host runs: download and unpack the installer bundle, then install with the key on stdin
 * (printf is a shell builtin, so the key stays out of ps; it does land in the shell history). Throws a TypeError for
 * an empty `version` or `installerUrl`, which come from the app, not the user.
 */
export function installCommand(input: InstallCommandInput): { ok: true; command: string } | WorkstationIssue {
  const found = installIssue(input) ?? keyIssue(input.key);
  if (found) return found;
  const args = installArguments(input);
  return { ok: true, command: `${download(input.installerUrl)} && printf '%s\\n' ${shellQuote(input.key)} | ./install-workstation.sh ${args}` };
}

/** The same install without the key: the command asks for it, so a saved host's key is never shown again. */
export function reinstallCommand(input: Omit<InstallCommandInput, 'key'>): { ok: true; command: string } | WorkstationIssue {
  const found = installIssue(input);
  if (found) return found;
  const args = installArguments(input);
  return {
    ok: true,
    command: `${download(input.installerUrl)} && IFS= read -rsp 'Polyforge key: ' pf_key && printf '\\n' >&2 && ` +
      `printf '%s\\n' "$pf_key" | ./install-workstation.sh ${args}; unset pf_key`,
  };
}
