import { compareReleaseVersions, parseReleasePayloadVersion } from '@polyforge/shared';
import { openEnvelope, type Channel } from './channel.ts';

const bootstrap = String.raw`
import hashlib, json, os, pwd, re, shutil, signal, stat, subprocess, sys, tarfile, tempfile

class Refused(Exception):
    pass

limit = 512 * 1024 * 1024
block = 1024 * 1024

def require_parent(path):
    if path != "/":
        require_parent(os.path.dirname(path))
    st = os.lstat(path)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022:
        raise Refused("invalid staging ancestry")

def require_file(path, mode):
    require_parent(os.path.dirname(path))
    st = os.lstat(path)
    if not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_nlink != 1 or stat.S_IMODE(st.st_mode) != mode or not st.st_size:
        raise Refused("invalid staged file")

def unpack(path, stage):
    expected = {".release.json": (0o644, 8192), "runtime/bin/node": (0o755, limit), "hostop/hostop.mjs": (0o644, limit)}
    # Never give an archive member name to a filesystem extraction API.
    with tarfile.open(path, "r:") as archive:
        found = {}
        for i, member in enumerate(archive):
            if i >= 20000 or member.type != tarfile.REGTYPE:
                raise Refused("invalid native archive layout")
            if member.name not in expected:
                continue
            mode, maximum = expected[member.name]
            if member.name in found or not 0 < member.size <= maximum or member.mode != mode:
                raise Refused("invalid native archive layout")
            found[member.name] = member
        if found.keys() != expected.keys():
            raise Refused("missing native archive entry")
        for name in expected:
            dest = os.path.join(stage, name)
            os.makedirs(os.path.dirname(dest), mode=0o700, exist_ok=True)
            with archive.extractfile(found[name]) as source, open(dest, "xb") as out:
                shutil.copyfileobj(source, out, block)

def interrupted(*_):
    raise Refused("interrupted")

def main():
    version, platform, min_client, digest, account, remote = sys.argv[1:]
    info = os.uname()
    if info.sysname != "Linux" or platform != {"x86_64": "linux/amd64", "aarch64": "linux/arm64"}.get(info.machine):
        raise Refused("host platform mismatch")
    if os.getuid() != 0 or os.geteuid() != 0:
        raise Refused("administrator approval required")
    if not re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", account) or remote not in ("0", "1") or not re.fullmatch(r"[a-f0-9]{64}", digest):
        raise Refused("invalid setup arguments")
    user = pwd.getpwnam(account)
    uid = str(user.pw_uid)
    if user.pw_name != account or user.pw_uid <= 0 or os.environ.get("SUDO_UID") != uid:
        raise Refused("approval must be for the install account")

    os.chdir("/")
    os.umask(0o077)
    signal.signal(signal.SIGHUP, interrupted)
    signal.signal(signal.SIGTERM, interrupted)
    parent = "/var/lib"
    require_parent(parent)
    with tempfile.TemporaryDirectory(prefix="polyforge-root-setup-", dir=parent) as stage:
        require_parent(stage)
        if stat.S_IMODE(os.lstat(stage).st_mode) != 0o700:
            raise Refused("staging directory is not private")
        path = os.path.join(stage, "archive.tar")
        size = 0
        with open(path, "xb") as out:
            for chunk in iter(lambda: sys.stdin.buffer.read(block), b""):
                size += len(chunk)
                if size > limit:
                    raise Refused("native archive too large")
                out.write(chunk)
        require_file(path, 0o600)
        sha = hashlib.sha256()
        with open(path, "rb") as copied:
            for chunk in iter(lambda: copied.read(block), b""):
                sha.update(chunk)
        if sha.hexdigest() != digest:
            raise Refused("archive digest mismatch")
        unpack(path, stage)

        metadata = os.path.join(stage, ".release.json")
        node = os.path.join(stage, "runtime/bin/node")
        script = os.path.join(stage, "hostop/hostop.mjs")
        require_file(metadata, 0o600)
        with open(metadata, encoding="utf-8") as src:
            meta = json.load(src)
        if not isinstance(meta, dict) or (meta.get("version"), meta.get("platform"), meta.get("minClient")) != (version, platform, min_client):
            raise Refused("native release metadata mismatch")
        require_file(node, 0o600)
        require_file(script, 0o600)
        os.chmod(node, 0o700)
        argv = [node, script, "root-setup", "--account", account] + (["--remote"] if remote == "1" else [])
        if subprocess.run(argv, cwd="/", env=dict(PATH="/usr/sbin:/usr/bin:/sbin:/bin", HOME="/", LANG="C.UTF-8", SUDO_UID=uid),
                          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode != 0:
            raise Refused("bundled root-setup failed")

try:
    main()
except Refused as error:
    sys.exit("root-setup: " + str(error))
except (Exception, KeyboardInterrupt):
    sys.exit("root-setup: staging failed")
`;

export type RootSetupSelection = Readonly<{ version: string; platform: 'linux/amd64' | 'linux/arm64'; minClient: string }>;
type RootSetupInput = Readonly<{
  selection: RootSetupSelection;
  clientVersion: string;
  account: string;
  remote: boolean;
  envelope: Uint8Array;
}>;

/** Main-only: approval must bind the exact argv; stdin is raw archive bytes only. */
export function verifiedRootSetup(channel: Channel): (input: RootSetupInput) => { argv: readonly string[]; sha256: string } {
  const trusted = Object.freeze({ ...channel });
  if (trusted.name !== 'rc' && trusted.name !== 'release') throw new Error('invalid root-setup channel');
  return ({ selection: { version, platform, minClient }, clientVersion, account, remote, envelope }) => {
    const selected = parseReleasePayloadVersion(version);
    if ((selected?.kind !== 'stable' && selected?.kind !== 'rc') || (platform !== 'linux/amd64' && platform !== 'linux/arm64') ||
        !parseReleasePayloadVersion(minClient)) throw new Error('invalid root-setup selection');
    if (typeof account !== 'string' || account === 'root' || !/^[a-z_][a-z0-9_-]{0,31}(?![\s\S])/.test(account) || typeof remote !== 'boolean') {
      throw new Error('invalid root-setup account or scope');
    }
    const payload = openEnvelope(envelope, { kind: 'native-host', version }, trusted);
    const { sha256 } = payload;
    if (payload.schema !== 1 || Object.keys(payload).sort().join() !== 'channel,kind,minClient,platform,published,schema,sha256,version' ||
        payload.platform !== platform || payload.minClient !== minClient ||
        typeof sha256 !== 'string' || sha256.length !== 64 || !/^[a-f0-9]+$/.test(sha256)) {
      throw new Error('invalid signed native host selection');
    }
    if (!parseReleasePayloadVersion(clientVersion) || compareReleaseVersions(clientVersion, minClient) < 0) {
      throw new Error('client version is below or cannot be compared to the signed minimum');
    }
    const argv = Object.freeze(['/usr/bin/sudo', '-k', '--', '/usr/bin/python3', '-I', '-S', '-c', bootstrap,
      version, platform, minClient, sha256, account, remote ? '1' : '0']);
    return { argv, sha256 };
  };
}

export function rootSetupAdapter(channel: Channel): (input: RootSetupInput) => readonly string[] {
  const verify = verifiedRootSetup(channel);
  return input => verify(input).argv;
}
