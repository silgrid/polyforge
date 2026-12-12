// The app's SSH files in userData/ssh/ (0700): one ed25519 key for every server (id_ed25519, OpenSSH format without a
// passphrase, and id_ed25519.pub; both 0600), the servers' keys the user confirmed (known_hosts, OpenSSH's own format,
// never ~/.ssh/known_hosts), the SSH targets of the hosts installed or connected over SSH (targets.json) and those of the
// shared AIHubs this Mac upgrades (aihub-targets.json, by AIHub address; polyforge#302). The same trust boundary as the
// remote host keys: no keychain, no safeStorage. Writes go through one promise queue.
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import * as fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import { aihubAddress } from '../shared/aihub-upgrade.ts';
import type { SshTarget, WorkstationId } from '../shared/client-app-bridge.ts';
import { parseSshTarget } from '../shared/workstation-install.ts';
import { PrivateFileError, privateDirectory, readPrivateFile, serialQueue, writePrivateAtomic } from './private-file.ts';
import type { PrivateFs } from './private-file.ts';
import { isRemoteId } from './remote-workstations.ts';
import { fingerprint, keyType, ssh2 } from './ssh-session.ts';

export const SSH_DIR = 'ssh';
export const KEY_FILE = 'id_ed25519';
export const KNOWN_HOSTS_FILE = 'known_hosts';
export const TARGETS_FILE = 'targets.json';
export const AIHUB_TARGETS_FILE = 'aihub-targets.json';
const maxKeyBytes = 4096;
const maxListBytes = 1024 * 1024;

export type AppKey = {
  /** 'ssh-ed25519 AAAA… polyforge-mac-YYYYMMDD' */
  publicKey: string;
  fingerprint: string;
  /** OpenSSH private key text, for ssh2. */
  privateKey: string;
  /** The key file was unreadable and has been made again (once per app run). */
  regenerated?: boolean;
};

/** known_hosts' name for a target: the host on port 22, else '[host]:port' (OpenSSH, not hashed). */
export function knownHostName(target: Pick<SshTarget, 'host' | 'port'>): string {
  return target.port === 22 ? target.host : `[${target.host}]:${target.port}`;
}

/** One known_hosts line as OpenSSH writes it. */
export function knownHostLine(target: Pick<SshTarget, 'host' | 'port'>, blob: Buffer): string {
  return `${knownHostName(target)} ${keyType(blob)} ${blob.toString('base64')}`;
}

const stamp = (date: Date) => date.toISOString().replace(/[:.]/g, '-');
const comment = (date: Date) => `polyforge-mac-${date.toISOString().slice(0, 10).replaceAll('-', '')}`;

const sshString = (data: Buffer | string) => {
  const bytes = Buffer.from(data);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
};

/**
 * A new ed25519 key as OpenSSH writes it (openssh-key-v1, no passphrase). Made with Node's crypto rather than ssh2's
 * keygen, which drops a leading zero byte of the key (about one key in 128 comes out malformed).
 */
export function newEd25519Key(comment: string): string {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url');
  const seed = Buffer.from(privateKey.export({ format: 'jwk' }).d!, 'base64url');
  if (pub.length !== 32 || seed.length !== 32) throw new Error('Unexpected Ed25519 key size.');
  const blob = Buffer.concat([sshString('ssh-ed25519'), sshString(pub)]);
  const check = randomBytes(4);
  let secret = Buffer.concat([check, check, blob, sshString(Buffer.concat([seed, pub])), sshString(comment)]);
  // Pad to the cipher block size (8 for 'none') with 1, 2, 3, …
  const padding = Buffer.from(Array.from({ length: (8 - (secret.length % 8)) % 8 }, (_, index) => index + 1));
  secret = Buffer.concat([secret, padding]);
  const count = Buffer.alloc(4);
  count.writeUInt32BE(1);
  const body = Buffer.concat([
    Buffer.from('openssh-key-v1\0', 'latin1'), sshString('none'), sshString('none'), sshString(''), count, sshString(blob), sshString(secret),
  ]).toString('base64');
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${body.match(/.{1,70}/g)!.join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`;
}

function parsedPrivate(text: string) {
  const key = ssh2.utils.parseKey(text);
  if (key instanceof Error || Array.isArray(key) || key.type !== 'ssh-ed25519' || !key.isPrivateKey()) return undefined;
  return key;
}

export class SshStore {
  readonly dir: string;
  private key?: Promise<AppKey>;
  private readonly serial = serialQueue();

  private readonly fs: PrivateFs;
  private readonly now: () => Date;

  constructor(userData: string, fs: PrivateFs = fsPromises, now: () => Date = () => new Date()) {
    this.fs = fs;
    this.now = now;
    this.dir = join(userData, SSH_DIR);
  }

  private directory() {
    return privateDirectory(this.fs, this.dir, true, 'Invalid SSH directory.');
  }

  /**
   * The app key, made on first use. A key file that is not a private regular file holding one ed25519 OpenSSH key is
   * set aside as id_ed25519.invalid-<time> (with its .pub) and a new key is made; `regenerated` says so.
   */
  appKey(): Promise<AppKey> {
    const pending = this.key ??= this.serial(() => this.loadKey());
    pending.catch(() => { if (this.key === pending) this.key = undefined; });
    return pending;
  }

  private async loadKey(): Promise<AppKey> {
    await this.directory();
    const path = join(this.dir, KEY_FILE);
    let regenerated = false;
    const bytes = await readPrivateFile(this.fs, path, maxKeyBytes, 'Invalid SSH key file.').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      if (error instanceof PrivateFileError) return null;
      throw error;
    });
    let text = bytes ? new TextDecoder('utf-8', { fatal: false }).decode(bytes) : undefined;
    let key = text === undefined ? undefined : parsedPrivate(text);
    if (bytes !== undefined && !key) {
      const aside = `${path}.invalid-${stamp(this.now())}`;
      await this.fs.rename(path, aside);
      await this.fs.rename(`${path}.pub`, `${aside}.pub`).catch(() => {});
      regenerated = true;
    }
    if (!key) {
      text = newEd25519Key(comment(this.now()));
      key = parsedPrivate(text);
      if (!key) throw new Error('Cannot make the SSH key.');
      await writePrivateAtomic(this.fs, path, Buffer.from(text, 'utf8'));
    }
    const blob = key.getPublicSSH();
    const name = /^[A-Za-z0-9._@-]{1,64}$/.test(key.comment) ? key.comment : comment(this.now());
    const publicKey = `ssh-ed25519 ${blob.toString('base64')} ${name}`;
    const pub = join(this.dir, `${KEY_FILE}.pub`);
    const shown = await readPrivateFile(this.fs, pub, maxKeyBytes).catch(() => undefined);
    // A convenience copy for the user; the private key is the truth.
    if (shown?.toString('utf8') !== `${publicKey}\n`) await writePrivateAtomic(this.fs, pub, Buffer.from(`${publicKey}\n`, 'utf8'));
    return { publicKey, fingerprint: fingerprint(blob), privateKey: text!, ...(regenerated && { regenerated }) };
  }

  /** known_hosts as lines; a file that is not private is set aside (known_hosts.invalid-<time>) and read as empty. */
  private async knownLines(): Promise<string[]> {
    await this.directory();
    const path = join(this.dir, KNOWN_HOSTS_FILE);
    const bytes = await readPrivateFile(this.fs, path, maxListBytes, 'Invalid known_hosts file.').catch(async (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      if (!(error instanceof PrivateFileError)) throw error;
      await this.fs.rename(path, `${path}.invalid-${stamp(this.now())}`);
      return undefined;
    });
    return bytes ? bytes.toString('utf8').split('\n').filter(line => line.trim()) : [];
  }

  /** The key remembered for `target`, if any. */
  knownHost(target: SshTarget): Promise<Buffer | undefined> {
    return this.serial(async () => {
      const name = knownHostName(target);
      for (const line of await this.knownLines()) {
        const [names, type, data] = line.trim().split(/\s+/);
        if (!names || names.startsWith('#') || !names.split(',').includes(name) || !data) continue;
        const blob = Buffer.from(data, 'base64');
        if (keyType(blob) === type) return blob;
      }
      return undefined;
    });
  }

  /** Remembers `blob` for `target`, replacing what was remembered for that name; other lines stay as they are. */
  rememberHost(target: SshTarget, blob: Buffer): Promise<void> {
    return this.serial(async () => {
      const name = knownHostName(target);
      const kept = (await this.knownLines()).filter(line => !line.trim().split(/\s+/)[0].split(',').includes(name));
      const text = [...kept, knownHostLine(target, blob)].join('\n');
      await writePrivateAtomic(this.fs, join(this.dir, KNOWN_HOSTS_FILE), Buffer.from(`${text}\n`, 'utf8'));
    });
  }

  private readTargets(): Promise<Record<WorkstationId, SshTarget>> {
    return this.readTargetFile(TARGETS_FILE, isRemoteId);
  }

  private writeTargets(targets: Record<WorkstationId, SshTarget>) {
    const text = `${JSON.stringify({ schema: 1, targets }, null, 2)}\n`;
    return writePrivateAtomic(this.fs, join(this.dir, TARGETS_FILE), Buffer.from(text, 'utf8'));
  }

  /** The SSH targets of hosts added over SSH, by host id; a damaged file reads as none (and is replaced at the next save). */
  targets(): Promise<Record<WorkstationId, SshTarget>> {
    return this.serial(() => this.readTargets());
  }

  saveTarget(id: WorkstationId, target: SshTarget): Promise<void> {
    return this.serial(async () => {
      const targets = await this.readTargets();
      await this.writeTargets({ ...targets, [id]: { host: target.host, port: target.port, user: target.user } });
    });
  }

  /** A target file's `{schema: 1, targets}` entries whose key passes `key` and whose value is a valid target. */
  private async readTargetFile(file: string, key: (id: string) => boolean): Promise<Record<string, SshTarget>> {
    await this.directory();
    const bytes = await readPrivateFile(this.fs, join(this.dir, file), maxListBytes).catch(() => undefined);
    const targets: Record<string, SshTarget> = {};
    if (!bytes) return targets;
    let doc: { schema?: unknown; targets?: unknown };
    try { doc = JSON.parse(bytes.toString('utf8')); } catch { return targets; }
    if (doc?.schema !== 1 || !doc.targets || typeof doc.targets !== 'object') return targets;
    for (const [id, value] of Object.entries(doc.targets as Record<string, Record<string, unknown>>)) {
      const target = value && typeof value === 'object' ? parseSshTarget({ host: value.host, port: value.port, user: value.user }) : undefined;
      if (key(id) && target?.ok) targets[id] = { host: target.host, port: target.port, user: target.user };
    }
    return targets;
  }

  /** The shared AIHubs' SSH targets, by AIHub address (aihubAddress); a damaged file reads as none. */
  aihubTargets(): Promise<Record<string, SshTarget>> {
    return this.serial(() => this.readTargetFile(AIHUB_TARGETS_FILE, id => aihubAddress(id) === id));
  }

  /** Saves `target` for the AIHub at `address` (any spelling of one origin is one entry); throws for a bad address. */
  saveAihubTarget(address: string, target: SshTarget): Promise<void> {
    const key = aihubAddress(address);
    if (!key) return Promise.reject(new Error('Invalid AIHub address.'));
    return this.serial(async () => {
      const targets = await this.readTargetFile(AIHUB_TARGETS_FILE, id => aihubAddress(id) === id);
      targets[key] = { host: target.host, port: target.port, user: target.user };
      await writePrivateAtomic(this.fs, join(this.dir, AIHUB_TARGETS_FILE), Buffer.from(`${JSON.stringify({ schema: 1, targets }, null, 2)}\n`, 'utf8'));
    });
  }

  /** Drops the AIHub's target; nothing happens when it has none. */
  forgetAihubTarget(address: string): Promise<void> {
    const key = aihubAddress(address);
    return this.serial(async () => {
      const targets = await this.readTargetFile(AIHUB_TARGETS_FILE, id => aihubAddress(id) === id);
      if (!key || !Object.hasOwn(targets, key)) return;
      delete targets[key];
      await writePrivateAtomic(this.fs, join(this.dir, AIHUB_TARGETS_FILE), Buffer.from(`${JSON.stringify({ schema: 1, targets }, null, 2)}\n`, 'utf8'));
    });
  }

  /** Drops a removed host's target; nothing happens when it has none. */
  forgetTarget(id: WorkstationId): Promise<void> {
    return this.serial(async () => {
      const targets = await this.readTargets();
      if (!Object.hasOwn(targets, id)) return;
      delete targets[id];
      await this.writeTargets(targets);
    });
  }
}
