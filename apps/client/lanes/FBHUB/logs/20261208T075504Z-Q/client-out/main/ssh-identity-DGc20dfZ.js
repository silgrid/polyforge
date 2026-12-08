"use strict";
Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
const node_crypto = require("node:crypto");
const fsPromises = require("node:fs/promises");
const node_path = require("node:path");
const index = require("./index.js");
const sshSession = require("./ssh-session-ClSsDWSf.js");
function _interopNamespaceDefault(e) {
  const n = Object.create(null, { [Symbol.toStringTag]: { value: "Module" } });
  if (e) {
    for (const k in e) {
      if (k !== "default") {
        const d = Object.getOwnPropertyDescriptor(e, k);
        Object.defineProperty(n, k, d.get ? d : {
          enumerable: true,
          get: () => e[k]
        });
      }
    }
  }
  n.default = e;
  return Object.freeze(n);
}
const fsPromises__namespace = /* @__PURE__ */ _interopNamespaceDefault(fsPromises);
const SSH_DIR = "ssh";
const KEY_FILE = "id_ed25519";
const KNOWN_HOSTS_FILE = "known_hosts";
const TARGETS_FILE = "targets.json";
const AIHUB_TARGETS_FILE = "aihub-targets.json";
const maxKeyBytes = 4096;
const maxListBytes = 1024 * 1024;
function knownHostName(target) {
  return target.port === 22 ? target.host : `[${target.host}]:${target.port}`;
}
function knownHostLine(target, blob) {
  return `${knownHostName(target)} ${sshSession.keyType(blob)} ${blob.toString("base64")}`;
}
const stamp = (date) => date.toISOString().replace(/[:.]/g, "-");
const comment = (date) => `polyforge-mac-${date.toISOString().slice(0, 10).replaceAll("-", "")}`;
const sshString = (data) => {
  const bytes = Buffer.from(data);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
};
function newEd25519Key(comment2) {
  const { publicKey, privateKey } = node_crypto.generateKeyPairSync("ed25519");
  const pub = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  const seed = Buffer.from(privateKey.export({ format: "jwk" }).d, "base64url");
  if (pub.length !== 32 || seed.length !== 32) throw new Error("Unexpected Ed25519 key size.");
  const blob = Buffer.concat([sshString("ssh-ed25519"), sshString(pub)]);
  const check = node_crypto.randomBytes(4);
  let secret = Buffer.concat([check, check, blob, sshString(Buffer.concat([seed, pub])), sshString(comment2)]);
  const padding = Buffer.from(Array.from({ length: (8 - secret.length % 8) % 8 }, (_, index2) => index2 + 1));
  secret = Buffer.concat([secret, padding]);
  const count = Buffer.alloc(4);
  count.writeUInt32BE(1);
  const body = Buffer.concat([
    Buffer.from("openssh-key-v1\0", "latin1"),
    sshString("none"),
    sshString("none"),
    sshString(""),
    count,
    sshString(blob),
    sshString(secret)
  ]).toString("base64");
  return `-----BEGIN OPENSSH PRIVATE KEY-----
${body.match(/.{1,70}/g).join("\n")}
-----END OPENSSH PRIVATE KEY-----
`;
}
function parsedPrivate(text) {
  const key = sshSession.ssh2.utils.parseKey(text);
  if (key instanceof Error || Array.isArray(key) || key.type !== "ssh-ed25519" || !key.isPrivateKey()) return void 0;
  return key;
}
class SshStore {
  dir;
  key;
  serial = index.serialQueue();
  fs;
  now;
  constructor(userData, fs = fsPromises__namespace, now = () => /* @__PURE__ */ new Date()) {
    this.fs = fs;
    this.now = now;
    this.dir = node_path.join(userData, SSH_DIR);
  }
  directory() {
    return index.privateDirectory(this.fs, this.dir, true, "Invalid SSH directory.");
  }
  /**
   * The app key, made on first use. A key file that is not a private regular file holding one ed25519 OpenSSH key is
   * set aside as id_ed25519.invalid-<time> (with its .pub) and a new key is made; `regenerated` says so.
   */
  appKey() {
    const pending = this.key ??= this.serial(() => this.loadKey());
    pending.catch(() => {
      if (this.key === pending) this.key = void 0;
    });
    return pending;
  }
  async loadKey() {
    await this.directory();
    const path = node_path.join(this.dir, KEY_FILE);
    let regenerated = false;
    const bytes = await index.readPrivateFile(this.fs, path, maxKeyBytes, "Invalid SSH key file.").catch((error) => {
      if (error.code === "ENOENT") return void 0;
      if (error instanceof index.PrivateFileError) return null;
      throw error;
    });
    let text = bytes ? new TextDecoder("utf-8", { fatal: false }).decode(bytes) : void 0;
    let key = text === void 0 ? void 0 : parsedPrivate(text);
    if (bytes !== void 0 && !key) {
      const aside = `${path}.invalid-${stamp(this.now())}`;
      await this.fs.rename(path, aside);
      await this.fs.rename(`${path}.pub`, `${aside}.pub`).catch(() => {
      });
      regenerated = true;
    }
    if (!key) {
      text = newEd25519Key(comment(this.now()));
      key = parsedPrivate(text);
      if (!key) throw new Error("Cannot make the SSH key.");
      await index.writePrivateAtomic(this.fs, path, Buffer.from(text, "utf8"));
    }
    const blob = key.getPublicSSH();
    const name = /^[A-Za-z0-9._@-]{1,64}$/.test(key.comment) ? key.comment : comment(this.now());
    const publicKey = `ssh-ed25519 ${blob.toString("base64")} ${name}`;
    const pub = node_path.join(this.dir, `${KEY_FILE}.pub`);
    const shown = await index.readPrivateFile(this.fs, pub, maxKeyBytes).catch(() => void 0);
    if (shown?.toString("utf8") !== `${publicKey}
`) await index.writePrivateAtomic(this.fs, pub, Buffer.from(`${publicKey}
`, "utf8"));
    return { publicKey, fingerprint: sshSession.fingerprint(blob), privateKey: text, ...regenerated && { regenerated } };
  }
  /** known_hosts as lines; a file that is not private is set aside (known_hosts.invalid-<time>) and read as empty. */
  async knownLines() {
    await this.directory();
    const path = node_path.join(this.dir, KNOWN_HOSTS_FILE);
    const bytes = await index.readPrivateFile(this.fs, path, maxListBytes, "Invalid known_hosts file.").catch(async (error) => {
      if (error.code === "ENOENT") return void 0;
      if (!(error instanceof index.PrivateFileError)) throw error;
      await this.fs.rename(path, `${path}.invalid-${stamp(this.now())}`);
      return void 0;
    });
    return bytes ? bytes.toString("utf8").split("\n").filter((line) => line.trim()) : [];
  }
  /** The key remembered for `target`, if any. */
  knownHost(target) {
    return this.serial(async () => {
      const name = knownHostName(target);
      for (const line of await this.knownLines()) {
        const [names, type, data] = line.trim().split(/\s+/);
        if (!names || names.startsWith("#") || !names.split(",").includes(name) || !data) continue;
        const blob = Buffer.from(data, "base64");
        if (sshSession.keyType(blob) === type) return blob;
      }
      return void 0;
    });
  }
  /** Remembers `blob` for `target`, replacing what was remembered for that name; other lines stay as they are. */
  rememberHost(target, blob) {
    return this.serial(async () => {
      const name = knownHostName(target);
      const kept = (await this.knownLines()).filter((line) => !line.trim().split(/\s+/)[0].split(",").includes(name));
      const text = [...kept, knownHostLine(target, blob)].join("\n");
      await index.writePrivateAtomic(this.fs, node_path.join(this.dir, KNOWN_HOSTS_FILE), Buffer.from(`${text}
`, "utf8"));
    });
  }
  readTargets() {
    return this.readTargetFile(TARGETS_FILE, index.isRemoteId);
  }
  writeTargets(targets) {
    const text = `${JSON.stringify({ schema: 1, targets }, null, 2)}
`;
    return index.writePrivateAtomic(this.fs, node_path.join(this.dir, TARGETS_FILE), Buffer.from(text, "utf8"));
  }
  /** The SSH targets of hosts added over SSH, by host id; a damaged file reads as none (and is replaced at the next save). */
  targets() {
    return this.serial(() => this.readTargets());
  }
  saveTarget(id, target) {
    return this.serial(async () => {
      const targets = await this.readTargets();
      await this.writeTargets({ ...targets, [id]: { host: target.host, port: target.port, user: target.user } });
    });
  }
  /** A target file's `{schema: 1, targets}` entries whose key passes `key` and whose value is a valid target. */
  async readTargetFile(file, key) {
    await this.directory();
    const bytes = await index.readPrivateFile(this.fs, node_path.join(this.dir, file), maxListBytes).catch(() => void 0);
    const targets = {};
    if (!bytes) return targets;
    let doc;
    try {
      doc = JSON.parse(bytes.toString("utf8"));
    } catch {
      return targets;
    }
    if (doc?.schema !== 1 || !doc.targets || typeof doc.targets !== "object") return targets;
    for (const [id, value] of Object.entries(doc.targets)) {
      const target = value && typeof value === "object" ? index.parseSshTarget({ host: value.host, port: value.port, user: value.user }) : void 0;
      if (key(id) && target?.ok) targets[id] = { host: target.host, port: target.port, user: target.user };
    }
    return targets;
  }
  /** The shared AIHubs' SSH targets, by AIHub address (aihubAddress); a damaged file reads as none. */
  aihubTargets() {
    return this.serial(() => this.readTargetFile(AIHUB_TARGETS_FILE, (id) => index.aihubAddress(id) === id));
  }
  /** Saves `target` for the AIHub at `address` (any spelling of one origin is one entry); throws for a bad address. */
  saveAihubTarget(address, target) {
    const key = index.aihubAddress(address);
    if (!key) return Promise.reject(new Error("Invalid AIHub address."));
    return this.serial(async () => {
      const targets = await this.readTargetFile(AIHUB_TARGETS_FILE, (id) => index.aihubAddress(id) === id);
      targets[key] = { host: target.host, port: target.port, user: target.user };
      await index.writePrivateAtomic(this.fs, node_path.join(this.dir, AIHUB_TARGETS_FILE), Buffer.from(`${JSON.stringify({ schema: 1, targets }, null, 2)}
`, "utf8"));
    });
  }
  /** Drops the AIHub's target; nothing happens when it has none. */
  forgetAihubTarget(address) {
    const key = index.aihubAddress(address);
    return this.serial(async () => {
      const targets = await this.readTargetFile(AIHUB_TARGETS_FILE, (id) => index.aihubAddress(id) === id);
      if (!key || !Object.hasOwn(targets, key)) return;
      delete targets[key];
      await index.writePrivateAtomic(this.fs, node_path.join(this.dir, AIHUB_TARGETS_FILE), Buffer.from(`${JSON.stringify({ schema: 1, targets }, null, 2)}
`, "utf8"));
    });
  }
  /** Drops a removed host's target; nothing happens when it has none. */
  forgetTarget(id) {
    return this.serial(async () => {
      const targets = await this.readTargets();
      if (!Object.hasOwn(targets, id)) return;
      delete targets[id];
      await this.writeTargets(targets);
    });
  }
}
exports.AIHUB_TARGETS_FILE = AIHUB_TARGETS_FILE;
exports.KEY_FILE = KEY_FILE;
exports.KNOWN_HOSTS_FILE = KNOWN_HOSTS_FILE;
exports.SSH_DIR = SSH_DIR;
exports.SshStore = SshStore;
exports.TARGETS_FILE = TARGETS_FILE;
exports.knownHostLine = knownHostLine;
exports.knownHostName = knownHostName;
exports.newEd25519Key = newEd25519Key;
