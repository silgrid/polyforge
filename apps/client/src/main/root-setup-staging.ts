import { compareReleaseVersions, parseReleasePayloadVersion } from '@polyforge/shared';
import { channelUrl, openEnvelope, type Channel } from './channel.ts';
import type { NativeHostCandidate } from './native-host-catalogue.ts';

const staging = String.raw`
import hashlib, json, os, pwd, re, shutil, signal, stat, subprocess, sys, tarfile, tempfile
from contextlib import contextmanager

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

def verify_archive(path, digest):
    require_file(path, 0o600)
    if os.stat(path).st_size > limit:
        raise Refused("native archive too large")
    sha = hashlib.sha256()
    with open(path, "rb") as copied:
        for chunk in iter(lambda: copied.read(block), b""):
            sha.update(chunk)
    if sha.hexdigest() != digest:
        raise Refused("archive digest mismatch")

def expected_members(archive, path, release):
    expected = {".release.json": (0o644, 8192), "runtime/bin/node": (0o755, limit), "hostop/hostop.mjs": (0o644, limit)}
    found, seen = {}, set()
    size = os.stat(path).st_size
    end = 0
    for member in archive:
        if (len(seen) >= 20000 or member.type != tarfile.REGTYPE or member.name in seen or member.pax_headers or
            member.offset != end or member.offset_data != member.offset + 512 or not 0 <= member.size <= size - member.offset_data):
            raise Refused("invalid native archive layout")
        end = member.offset_data + (member.size + 511) // 512 * 512
        seen.add(member.name)
        if member.name in expected:
            mode, maximum = expected[member.name]
            if not 0 < member.size <= maximum or member.mode != mode:
                raise Refused("invalid native archive layout")
            found[member.name] = member
    if found.keys() != expected.keys():
        raise Refused("missing native archive entry")
    # tarfile can stop at a bad header as well as at the end marker.
    if size % 512 or size - end < 1024:
        raise Refused("invalid native archive terminator")
    with open(path, "rb") as copied:
        copied.seek(end)
        for chunk in iter(lambda: copied.read(block), b""):
            if chunk.strip(b"\0"):
                raise Refused("invalid native archive terminator")
    with archive.extractfile(found[".release.json"]) as source:
        meta = json.load(source)
    if not isinstance(meta, dict) or (meta.get("version"), meta.get("platform"), meta.get("minClient")) != release:
        raise Refused("native release metadata mismatch")
    return found

def interrupted(*_):
    raise Refused("interrupted")

def require_platform(platform):
    info = os.uname()
    if info.sysname != "Linux" or platform != {"x86_64": "linux/amd64", "aarch64": "linux/arm64"}.get(info.machine):
        raise Refused("host platform mismatch")

@contextmanager
def private_stage():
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
        yield stage, os.path.join(stage, "archive.tar")

def run_main(main):
    try:
        main()
    except Refused as error:
        sys.exit("root-setup: " + str(error))
    except (Exception, KeyboardInterrupt):
        sys.exit("root-setup: staging failed")
`;

const bootstrap = staging + String.raw`
def main():
    version, platform, min_client, digest, account, remote = sys.argv[1:]
    require_platform(platform)
    if os.getuid() != 0 or os.geteuid() != 0:
        raise Refused("administrator approval required")
    if not re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", account) or remote not in ("0", "1") or not re.fullmatch(r"[a-f0-9]{64}", digest):
        raise Refused("invalid setup arguments")
    user = pwd.getpwnam(account)
    uid = str(user.pw_uid)
    if user.pw_name != account or user.pw_uid <= 0 or os.environ.get("SUDO_UID") != uid:
        raise Refused("approval must be for the install account")

    with private_stage() as (stage, path):
        size = 0
        with open(path, "xb") as out:
            for chunk in iter(lambda: sys.stdin.buffer.read(block), b""):
                size += len(chunk)
                if size > limit:
                    raise Refused("native archive too large")
                out.write(chunk)
        verify_archive(path, digest)
        with tarfile.open(path, "r:") as archive:
            members = expected_members(archive, path, (version, platform, min_client))
            # Never give an archive member name to a filesystem extraction API.
            for name in ("runtime/bin/node", "hostop/hostop.mjs"):
                dest = os.path.join(stage, name)
                os.makedirs(os.path.dirname(dest), mode=0o700, exist_ok=True)
                with archive.extractfile(members[name]) as source, open(dest, "xb") as out:
                    shutil.copyfileobj(source, out, block)

        node = os.path.join(stage, "runtime/bin/node")
        script = os.path.join(stage, "hostop/hostop.mjs")
        require_file(node, 0o600)
        require_file(script, 0o600)
        os.chmod(node, 0o700)
        argv = [node, script, "root-setup", "--account", account] + (["--remote"] if remote == "1" else [])
        if subprocess.run(argv, cwd="/", env=dict(PATH="/usr/sbin:/usr/bin:/sbin:/bin", HOME="/", LANG="C.UTF-8", SUDO_UID=uid),
                          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode != 0:
            raise Refused("bundled root-setup failed")

run_main(main)
`;

const fetchOnly = String.raw`
import resource

def restrict_download_file():
    soft, hard = resource.getrlimit(resource.RLIMIT_FSIZE)
    resource.setrlimit(resource.RLIMIT_FSIZE, (limit if soft == resource.RLIM_INFINITY else min(limit, soft), hard))

def fetch(url, path):
    curl = "/usr/bin/curl"
    require_parent(os.path.dirname(curl))
    binary = os.lstat(curl)
    if not stat.S_ISREG(binary.st_mode) or binary.st_uid != 0 or binary.st_mode & 0o022:
        raise Refused("invalid system downloader")
    with open(path, "xb") as out:
        try:
            # The child file limit also covers bodies with no trustworthy Content-Length and older curl versions.
            result = subprocess.run([curl, "-q", "--silent", "--fail", "--proto", "=https", "--max-redirs", "0",
                "--proxy", "", "--noproxy", "*", "--globoff", "--connect-timeout", "15", "--max-time", "300",
                "--max-filesize", str(limit), "--write-out", "%{stderr}%{http_code}", "--", url],
                stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.PIPE, timeout=305, env={},
                preexec_fn=restrict_download_file)
        except subprocess.TimeoutExpired:
            raise Refused("native archive download timed out")
    if result.returncode != 0 or result.stderr != b"200":
        raise Refused("native archive download failed")

def main():
    channel, version, platform, min_client, digest, url, account, uid, home = sys.argv[1:]
    require_platform(platform)
    if os.getuid() != 0 or os.geteuid() != 0:
        raise Refused("root-private staging required")
    if (channel != pinned_channel or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:-rc\.[0-9]+)?", version) or
        not re.fullmatch(r"[a-f0-9]{64}", digest) or account == "root" or not re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", account) or
        not re.fullmatch(r"[1-9][0-9]{0,9}", uid) or int(uid) >= 4294967295 or
        not re.fullmatch(r"/(?:[A-Za-z0-9_][A-Za-z0-9_.-]*/)*[A-Za-z0-9_][A-Za-z0-9_.-]*", home)):
        raise Refused("invalid staging selection")
    slug = platform.replace("/", "-")
    if url != f"{pinned_origin}/channels/{channel}/bundle/{slug}/{version}/polyforge-host-{version}-{slug}.tar":
        raise Refused("invalid staged archive URI")
    user = pwd.getpwnam(account)
    if (user.pw_name, str(user.pw_uid), user.pw_dir) != (account, uid, home):
        raise Refused("staging account changed")
    with private_stage() as (_, path):
        fetch(url, path)
        verify_archive(path, digest)
        with tarfile.open(path, "r:") as archive:
            expected_members(archive, path, (version, platform, min_client))

run_main(main)
`;

export type RootSetupSelection = Readonly<{ version: string; platform: 'linux/amd64' | 'linux/arm64'; minClient: string }>;
type RootSetupInput = Readonly<{
  selection: RootSetupSelection;
  clientVersion: string;
  account: string;
  remote: boolean;
  envelope: Uint8Array;
}>;

const accountName = /^[a-z_][a-z0-9_-]{0,31}(?![\s\S])/;
const homeName = /^\/(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*(?![\s\S])/;

function signedDigest(trusted: Readonly<Channel>, { version, platform, minClient }: RootSetupSelection,
  clientVersion: string, envelope: Uint8Array): string {
  const selected = parseReleasePayloadVersion(version);
  if ((selected?.kind !== 'stable' && selected?.kind !== 'rc') || (platform !== 'linux/amd64' && platform !== 'linux/arm64') ||
      !parseReleasePayloadVersion(minClient)) throw new Error('invalid root-setup selection');
  const payload = openEnvelope(envelope, { kind: 'native-host', version }, trusted);
  const { sha256, published } = payload;
  const time = Date.parse(published);
  if (payload.schema !== 1 || Object.keys(payload).sort().join() !== 'channel,kind,minClient,platform,published,schema,sha256,version' ||
      payload.platform !== platform || payload.minClient !== minClient ||
      !Number.isFinite(time) || new Date(time).toISOString() !== published.replace(/Z$/, '.000Z') ||
      typeof sha256 !== 'string' || !/^[a-f0-9]{64}(?![\s\S])/.test(sha256)) {
    throw new Error('invalid signed native host selection');
  }
  if (!parseReleasePayloadVersion(clientVersion) || compareReleaseVersions(clientVersion, minClient) < 0) {
    throw new Error('client version is below or cannot be compared to the signed minimum');
  }
  return sha256;
}

/** Main-only: approval must bind the exact argv; stdin is raw archive bytes only. */
export function verifiedRootSetup(channel: Channel): (input: RootSetupInput) => { argv: readonly string[]; sha256: string } {
  const trusted = Object.freeze({ ...channel });
  if (trusted.name !== 'rc' && trusted.name !== 'release') throw new Error('invalid root-setup channel');
  return ({ selection, clientVersion, account, remote, envelope }) => {
    const { version, platform, minClient } = selection;
    if (typeof account !== 'string' || account === 'root' || !accountName.test(account) || typeof remote !== 'boolean') {
      throw new Error('invalid root-setup account or scope');
    }
    const sha256 = signedDigest(trusted, selection, clientVersion, envelope);
    const argv = Object.freeze(['/usr/bin/sudo', '-k', '--', '/usr/bin/python3', '-I', '-S', '-c', bootstrap,
      version, platform, minClient, sha256, account, remote ? '1' : '0']);
    return { argv, sha256 };
  };
}

export function rootSetupAdapter(channel: Channel): (input: RootSetupInput) => readonly string[] {
  const verify = verifiedRootSetup(channel);
  return input => verify(input).argv;
}

/** Unwired, main-only staging input; verifies and discards the private copy without authorizing or running setup. */
export function rootFetchStaging(channel: Readonly<Channel>) {
  const trusted = Object.freeze({ ...channel });
  const origin = new URL(trusted.origin);
  if ((trusted.name !== 'rc' && trusted.name !== 'release') || trusted.root !== `/channels/${trusted.name}` ||
      origin.protocol !== 'https:' || origin.origin !== trusted.origin) throw new Error('invalid root-fetch channel');
  const program = staging + `\npinned_channel = ${JSON.stringify(trusted.name)}\npinned_origin = ${JSON.stringify(origin.origin)}\n` + fetchOnly;
  return (candidate: NativeHostCandidate, account: Readonly<{ name: string; uid: string; home: string }>, clientVersion: string) => {
    const { selection, envelope, url } = candidate;
    const { version, platform, minClient } = selection;
    const { name, uid, home } = account;
    const sha256 = signedDigest(trusted, selection, clientVersion, envelope);
    const slug = platform.replace('/', '-');
    if (candidate.channel.name !== trusted.name || candidate.channel.origin !== trusted.origin || candidate.channel.root !== trusted.root ||
        candidate.channel.keyId !== trusted.keyId || candidate.channel.publicKeyPem !== trusted.publicKeyPem || candidate.sha256 !== sha256 ||
        url !== channelUrl(`bundle/${slug}/${version}/polyforge-host-${version}-${slug}.tar`, trusted)) {
      throw new Error('invalid pinned native host candidate');
    }
    if (typeof name !== 'string' || name === 'root' || !accountName.test(name) || typeof uid !== 'string' ||
        !/^[1-9][0-9]{0,9}(?![\s\S])/.test(uid) || Number(uid) >= 0xffffffff || typeof home !== 'string' || !homeName.test(home)) {
      throw new Error('invalid root-fetch account');
    }
    return Object.freeze({ program, args: Object.freeze([trusted.name, version, platform, minClient, sha256, url, name, uid, home]) });
  };
}
