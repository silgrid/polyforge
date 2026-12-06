// The SSH install's remote scripts (main/remote-install.ts) run in real dash and bash with stand-ins on PATH: docker,
// ss, df, curl, getenforce, id, uname, nproc and bash; the paths the scripts read on a server (/etc/os-release,
// /proc/meminfo, the Docker sockets, /root/.ssh) are pointed at a temporary directory. Nothing touches this machine.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { HostCheck, InstallPlan } from '../src/shared/client-app-bridge.ts';
import {
  authorizeScript, cancelScript, cleanupScript, hostsScript, parseReport, precheckResult, precheckScript, probeScript, projectScript,
  readKeyScript, reportFacts, reportHosts, startScript, updateScript,
} from '../src/main/remote-install.ts';
import type { PrecheckInput } from '../src/main/remote-install.ts';
import { WORKSTATION_COPY } from '../src/shared/workstation-copy.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'pf-remote-scripts-')));
const bin = join(root, 'bin');
mkdirSync(bin);
const real = ['base64', 'cat', 'chmod', 'cmp', 'cut', 'dirname', 'find', 'flock', 'grep', 'gzip', 'head', 'mkdir', 'mktemp', 'realpath',
  'sed', 'sha256sum', 'sleep', 'sort', 'stat', 'tail', 'tar', 'touch', 'tr', 'wc'];
for (const tool of real) symlinkSync(execFileSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim(), join(bin, tool));
const stub = (name: string, body: string) => {
  writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
};
stub('id', '[ "$1" = -u ] && { echo "${FAKE_UID:-0}"; exit 0; }; exec /usr/bin/id "$@"');
stub('uname', 'case $1 in -s) echo "${FAKE_OS:-Linux}" ;; -m) echo "${FAKE_ARCH:-x86_64}" ;; esac');
stub('nproc', 'echo 8');
stub('bash', 'if [ -n "$FAKE_BASH" ]; then echo "$FAKE_BASH"; else exec /bin/bash "$@"; fi');
stub('ss', '[ -n "$FAKE_NO_SS" ] && exit 127; echo "State Recv-Q Send-Q Local Address:Port Peer Address:Port Process"; [ -z "$FAKE_SS" ] || echo "$FAKE_SS"');
stub('df', 'echo "Filesystem 1024-blocks Used Available Capacity Mounted on"; ' +
  'if [ "$3" = "$FAKE_ROOT_DIR" ]; then a=${FAKE_DF_ROOT:-104857600}; else a=${FAKE_DF:-104857600}; fi; echo "/dev/sda1 209715200 1000 $a 1% /"');
stub('curl', 'printf "%s\\n" "$*" >> "$FAKE/curl.log"; case "$*" in *-w*) echo "${FAKE_PROBE:-200}"; exit 0 ;; esac; exit "${FAKE_DOWNLOAD:-0}"');
stub('getenforce', '[ -n "$FAKE_SELINUX" ] || exit 1; echo "$FAKE_SELINUX"');
stub('docker', String.raw`[ "$1" = --host ] && shift 2
log() { printf '%s\n' "$*" >> "$FAKE/docker.log"; }
# $FAKE_OBJECTS: one 'KIND PROJECT ID' line for each container, network and volume of a Compose project. $FAKE_LATE: lines
# that land there right after the first removal, as a create Compose had sent before it stopped.
objects() {
  [ -z "$FAKE_LIST_FAIL" ] || exit 1
  local p=${'$'}{2##*compose.project=}
  [ ! -f "$FAKE_OBJECTS" ] || grep "^$1 ${'$'}{p%% *} " "$FAKE_OBJECTS" | cut -d' ' -f3
}
remove() {
  local kind=$1 id
  shift
  for id in "$@"; do
    log "rm $kind $id"
    [ -z "$FAKE_RM_FAIL" ] || exit 1
    grep -v "^$kind [^ ]* $id$" "$FAKE_OBJECTS" > "$FAKE_OBJECTS.next"
    cat "$FAKE_OBJECTS.next" > "$FAKE_OBJECTS"
    if [ -n "$FAKE_LATE" ] && [ -s "$FAKE_LATE" ]; then cat "$FAKE_LATE" >> "$FAKE_OBJECTS"; : > "$FAKE_LATE"; fi
  done
}
[ -n "$FAKE_NO_DOCKER" ] && exit 127
case $1 in
  --version) echo "${'$'}{FAKE_DOCKER_VERSION:-Docker version 29.1.0, build 1234567}"; exit 0 ;;
  info)
    if [ -n "$FAKE_INFO_FAIL" ]; then echo "$FAKE_INFO_FAIL" >&2; exit 1; fi
    [ "$2" = --format ] && echo "${'$'}{FAKE_INFO:-linux|x86_64|29.1.0|/var/lib/docker|[\"name=seccomp,profile=builtin\",\"name=cgroupns\"]|2}"
    exit 0 ;;
  compose) [ -n "${'$'}{FAKE_COMPOSE-2.40.3}" ] && { echo "${'$'}{FAKE_COMPOSE-2.40.3}"; exit 0; }; exit 1 ;;
  ps)
    case "$*" in
      *publish=*) [ -z "$FAKE_PORTOWNER" ] || echo "$FAKE_PORTOWNER"; exit 0 ;;
      *service=station*) [ ! -f "$FAKE/ids" ] || cat "$FAKE/ids"; exit 0 ;;
      *service=caddy*) log "caddy-list $*"; echo cad1; exit 0 ;;
      *compose.project=*) objects container "$*"; exit 0 ;;
    esac ;;
  network|volume)
    case $2 in
      ls) objects "$1" "$*"; exit 0 ;;
      rm) kind=$1; shift 2; remove "$kind" "$@"; exit 0 ;;
    esac ;;
  rm) shift; [ "$1" = --force ] && shift; remove container "$@"; exit 0 ;;
  inspect)
    case $5 in
      *PF_STATION_PASSWORD*) log "readkey $6"; echo "PF_STATION_PASSWORD=$FAKE_KEY"; exit 0 ;;
      *PF_STATION_ORIGIN*) cat "$FAKE/hosts"; exit 0 ;;
      '{{.Image}}') cat "$FAKE/images"; exit 0 ;;
      *State.Status*) echo "${'$'}{FAKE_STATE:-running/healthy}"; exit 0 ;;
    esac ;;
  image)
    case $2 in
      inspect) if [ "$3" = --format ]; then cat "$FAKE/tags"; exit 0; fi; [ -n "$FAKE_IMAGE" ]; exit ;;
      ls) [ -z "$FAKE_CADDY" ] || echo "$FAKE_CADDY"; exit 0 ;;
    esac ;;
  start|update) log "$*"; exit "${'$'}{FAKE_EXIT:-0}" ;;
esac
echo "fake docker: unexpected $*" >&2
exit 2`);

const ubuntu = 'PRETTY_NAME="Ubuntu 24.04.1 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\nID_LIKE=debian\n';
const etc = join(root, 'etc');
mkdirSync(etc);
writeFileSync(join(root, 'meminfo'), 'MemTotal:       32768000 kB\nMemFree:         1000 kB\n');
mkdirSync(join(root, 'systemd'));

let caseNumber = 0;
type Case = { env?: Record<string, string>; os?: string; shell?: string; systemd?: boolean };

/** Runs `script` as the server would (sh -c), the server's paths swapped for this case's directory. */
function runScript(script: string, { env = {}, os = ubuntu, shell = '/bin/sh', systemd = true }: Case = {}) {
  const dir = join(root, `case-${++caseNumber}`);
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(dir, 'os-release'), os);
  const swapped = script
    .replaceAll('/etc/os-release', join(dir, 'os-release'))
    .replaceAll('/proc/meminfo', join(root, 'meminfo'))
    .replaceAll('/run/systemd/system', systemd ? join(root, 'systemd') : join(dir, 'no-systemd'))
    .replaceAll('/var/run/docker.sock', join(dir, 'docker.sock'))
    .replaceAll('/run/user/', join(dir, 'run-user/'))
    .replaceAll('/snap/bin/docker', join(dir, 'snap/bin/docker'))
    .replaceAll('/root/.ssh', join(dir, 'root-ssh'));
  const result = spawnSync(shell, ['-c', swapped], {
    encoding: 'utf8', env: { PATH: bin, HOME: home, FAKE: dir, LANG: 'C.UTF-8', ...env },
  });
  return { dir, home, code: result.status, stdout: result.stdout.split('\n').filter(Boolean), stderr: result.stderr };
}

/** A listening Unix socket at `path`, for the scripts' `[ -S … ]`. */
async function socket(path: string) {
  mkdirSync(join(path, '..'), { recursive: true });
  const server = createServer().listen(path);
  await new Promise(resolve => server.once('listening', resolve));
  return () => new Promise(resolve => server.close(resolve));
}

const plan: InstallPlan = { scheme: 'https', host: 'office.example.com', port: 8443, dataDir: '~/polyforge/data', workspaceDir: '~/polyforge/workspace' };
const source = { url: 'https://dl.example.com/channels/dev/installer/polyforge-host-installer-v0.3.0-dev.21.tar.gz', version: 'v0.3.0-dev.21', sha256: 'a'.repeat(64), size: 15000 };
const input: PrecheckInput = { plan, source };

function precheck(caseInput: Case = {}, given: PrecheckInput = input) {
  const run = runScript(precheckScript(given), caseInput);
  assert.equal(run.code, 0, run.stderr);
  return { ...run, result: precheckResult(parseReport(run.stdout), given, []) };
}
const brief = (checks: HostCheck[]) => checks.map(check => `${check.id}:${check.status}`);
const find = (checks: HostCheck[], id: HostCheck['id']) => checks.filter(check => check.id === id);

test('a root login on a ready server passes every check, in dash and in bash', async () => {
  for (const shell of ['/bin/sh', '/bin/bash']) {
    const { result } = precheck({ shell, env: {} });
    assert.deepEqual(brief(result.checks), ['root:pass', 'os:pass', 'docker:pass', 'compose:pass', 'port:pass', 'disk:pass', 'dirs:pass', 'user:pass'], shell);
    assert.deepEqual(result.facts, { system: 'Ubuntu 24.04.1 LTS', cpus: 8, memoryMiB: 32000, docker: '29.1.0', compose: '2.40.3' });
    assert.equal(result.checks[1].message, 'Linux amd64（Ubuntu 24.04.1 LTS，8 核，31.3 GiB）');
    assert.equal(result.dockerInstall, undefined);
    assert.deepEqual(result.hosts, []);
  }
});

test('a login that is not root gets the root line only, with the facts', () => {
  const { result } = precheck({ env: { FAKE_UID: '1000' } });
  assert.deepEqual(result.checks, [{ id: 'root', status: 'fail', message: '第一期需要用 root 登录部署。' }]);
  assert.equal(result.facts.cpus, 8);
});

test('without Docker: the install offer by system, and nothing that needs Docker', () => {
  const missing = { FAKE_NO_DOCKER: '1' };
  // command -v finds no docker: the stand-in is taken off PATH by name.
  const noDocker = (caseInput: Case) => {
    const script = precheckScript(input).replace('docker=$(command -v docker 2>/dev/null)', 'docker=');
    const run = runScript(script, caseInput);
    return precheckResult(parseReport(run.stdout), input, []);
  };
  const auto = noDocker({ env: missing });
  assert.deepEqual(brief(auto.checks), ['root:pass', 'os:pass', 'docker:fail', 'port:pass', 'disk:pass', 'dirs:pass', 'user:pass']);
  assert.deepEqual(find(auto.checks, 'docker')[0], { id: 'docker', status: 'fail', message: '没有安装 Docker，可以由应用自动安装。', action: 'install-docker' });
  assert.deepEqual(auto.dockerInstall, { auto: true });
  const mint = noDocker({ env: missing, os: 'NAME="Linux Mint"\nID=linuxmint\nID_LIKE="ubuntu debian"\n' });
  assert.deepEqual(mint.dockerInstall, { auto: false, reason: 'system' });
  assert.equal(find(mint.checks, 'docker')[0].action, undefined);
  assert.equal(noDocker({ env: missing, systemd: false }).dockerInstall?.auto, false);
  assert.deepEqual(noDocker({ env: missing, systemd: false }).dockerInstall, { auto: false, reason: 'systemd' });
});

test('Podman, snap and rootless Docker are refused with the way to standard Docker', async () => {
  const podman = precheck({ env: { FAKE_DOCKER_VERSION: 'podman version 4.9.3' } }).result;
  assert.match(find(podman.checks, 'docker')[0].message, /^这是 Podman 的 docker 兼容命令.*docs\.docker\.com/);
  assert.deepEqual(find(podman.checks, 'compose'), []);
  // snap: the only docker is /snap/bin/docker, off the non-interactive PATH.
  const snapScript = precheckScript(input).replace('docker=$(command -v docker 2>/dev/null)', 'docker=');
  const snapBin = join(root, `case-${caseNumber + 1}`, 'snap', 'bin');
  mkdirSync(snapBin, { recursive: true });
  writeFileSync(join(snapBin, 'docker'), '', { mode: 0o755 });
  const snapRun = runScript(snapScript);
  const snap = precheckResult(parseReport(snapRun.stdout), input, []);
  assert.match(find(snap.checks, 'docker')[0].message, /^检测到 snap 版 Docker/);
  assert.equal(snap.dockerInstall, undefined);
  // rootless: no system socket, a user one.
  const script = precheckScript(input);
  const dir = join(root, `case-${caseNumber + 1}`);
  const close = await socket(join(dir, 'run-user', '1000', 'docker.sock'));
  try {
    const rootless = precheckResult(parseReport(runScript(script, { env: { FAKE_INFO_FAIL: 'Cannot connect to the Docker daemon' } }).stdout), input, []);
    assert.match(find(rootless.checks, 'docker')[0].message, /^不支持 rootless Docker/);
    assert.deepEqual(find(rootless.checks, 'docker-service'), []);
  } finally { await close(); }
  const option = precheck({ env: { FAKE_INFO: 'linux|x86_64|29.1.0|/var/lib/docker|["name=seccomp,profile=builtin","name=rootless"]|2' } }).result;
  assert.match(find(option.checks, 'docker')[0].message, /rootless/);
});

test('a stopped service, a foreign engine and Compose 1.x each fail with their fix', async () => {
  const stopped = precheck({ env: { FAKE_INFO_FAIL: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock.' } }).result;
  assert.deepEqual(find(stopped.checks, 'docker')[0].message, 'Docker 29.1.0');
  assert.deepEqual(find(stopped.checks, 'docker-service')[0], { id: 'docker-service', status: 'fail', message: 'Docker 服务没有运行。', fix: 'systemctl enable --now docker' });
  assert.deepEqual(find(stopped.checks, 'compose'), []);
  const arm = precheck({ env: { FAKE_INFO: 'linux|aarch64|29.1.0|/var/lib/docker|[]|2' } }).result;
  assert.equal(find(arm.checks, 'engine')[0].status, 'fail');
  for (const [version, status] of [['1.29.2', 'fail'], ['', 'fail'], ['v2.29.1', 'pass'], ['5.6.1', 'pass']] as const) {
    const { checks } = precheck({ env: { FAKE_COMPOSE: version } }).result;
    assert.equal(find(checks, 'compose')[0].status, status, version);
    if (status === 'fail') assert.equal(find(checks, 'compose')[0].fix, 'apt-get install -y docker-compose-plugin');
  }
  const rocky = precheck({ env: { FAKE_COMPOSE: '' }, os: 'PRETTY_NAME="Rocky Linux 9.4"\nID="rocky"\nID_LIKE="rhel centos fedora"\n' }).result;
  assert.equal(find(rocky.checks, 'compose')[0].fix, 'dnf install -y docker-compose-plugin');
});

test('the port: free, this data directory\'s host, another host, another program, no ss', () => {
  const home = (n: number) => join(root, `case-${n}`, 'home');
  const projectOf = (n: number) => `pf-station-${createHash('sha256').update(`${home(n)}/polyforge/data`).digest('hex').slice(0, 24)}`;
  const mine = precheck({ env: { FAKE_SS: 'LISTEN 0 4096 0.0.0.0:8443 0.0.0.0:* users:(("docker-proxy",pid=7,fd=4))', FAKE_PORTOWNER: `${projectOf(caseNumber + 1)}|x-caddy-1` } });
  assert.deepEqual(find(mine.result.checks, 'port')[0], { id: 'port', status: 'pass', message: '端口 8443 由这个数据目录的主机使用，将沿用' });
  const other = precheck({ env: { FAKE_SS: 'LISTEN …', FAKE_PORTOWNER: 'pf-station-0123456789abcdef01234567|y-caddy-1' } });
  assert.match(find(other.result.checks, 'port')[0].message, /已被另一台 Polyforge 主机使用（数据目录 pf-station-0123456789abcdef01234567）/);
  const nginx = precheck({ env: { FAKE_SS: 'LISTEN 0 511 0.0.0.0:8443 0.0.0.0:* users:(("nginx",pid=812,fd=6))' } });
  assert.deepEqual(find(nginx.result.checks, 'port')[0], {
    id: 'port', status: 'fail', message: '端口 8443 已被占用（nginx），请换一个对外端口。', fix: "ss -tlnp 'sport = :8443'",
    action: 'use-port', port: 8444,
  });
  // Take ss off by name.
  const script = precheckScript(input).replace('if command -v ss >/dev/null 2>&1; then', 'if false; then');
  const unchecked = precheckResult(parseReport(runScript(script).stdout), input, []);
  assert.deepEqual(find(unchecked.checks, 'port')[0], { id: 'port', status: 'warn', message: '服务器没有 ss 命令，未检查端口 8443。' });
});

test('disk thresholds: Docker root below 2 GiB fails, a directory below 5 GiB warns', () => {
  const low = precheck({ env: { FAKE_ROOT_DIR: '/var/lib/docker', FAKE_DF_ROOT: String(1024 * 1024) } }).result;
  assert.deepEqual(find(low.checks, 'disk')[0], {
    id: 'disk', status: 'fail', message: '/var/lib/docker 所在分区只剩 1 GiB，不够安装。可清理 Docker 镜像，或把目录放到更大的分区。',
    fix: 'docker system df\ndocker image prune',
  });
  const warn = precheck({ env: { FAKE_ROOT_DIR: '/var/lib/docker', FAKE_DF: String(3 * 1024 * 1024) } }).result;
  assert.equal(find(warn.checks, 'disk')[0].status, 'warn');
  assert.match(find(warn.checks, 'disk')[0].message, /polyforge\/data 所在分区只剩 3 GiB，建议至少 5 GiB。/);
});

test('directories follow the installer: data 0700 root, station any directory; the host user is the SSH login', () => {
  const prepare = (commands: string) => {
    const run = runScript(`${commands}\n${precheckScript(input)}`);
    const checks = precheckResult(parseReport(run.stdout), input, []).checks;
    return { dirs: find(checks, 'dirs')[0], user: find(checks, 'user')[0] };
  };
  const data = 'mkdir -p "$HOME/polyforge/data" && chmod 700 "$HOME/polyforge/data"';
  // The installer runs as this root login, so the host runs as root.
  const fresh = prepare(data);
  assert.equal(fresh.dirs.status, 'pass');
  assert.deepEqual(fresh.user, { id: 'user', status: 'pass', message: '容器用户：root（与 SSH 登录用户一致）' });
  const open = prepare('mkdir -p "$HOME/polyforge/data" && chmod 755 "$HOME/polyforge/data"');
  assert.equal(open.dirs.status, 'fail');
  assert.match(open.dirs.message, /^数据目录 .*\/polyforge\/data 须属 root 且权限为 0700。$/);
  assert.match(open.dirs.fix!, /^chmod 700 '.*\/polyforge\/data'$/);
  assert.equal(open.user, undefined);
  // station/ of any owner, empty or not, is handed to the host user; a file there is refused.
  assert.equal(prepare(`${data} && mkdir "$HOME/polyforge/data/station" && touch "$HOME/polyforge/data/station/x"`).dirs.status, 'pass');
  const station = prepare(`${data} && touch "$HOME/polyforge/data/station"`).dirs;
  assert.deepEqual([station.status, station.fix], ['fail', undefined]);
  assert.match(station.message, /\/polyforge\/data\/station 须是目录，不能是文件或符号链接。$/);
  // An existing workspace directory, empty or not, of any owner: the host user is still the login.
  const existing = prepare(`${data} && mkdir -p "$HOME/polyforge/workspace" && touch "$HOME/polyforge/workspace/a"`);
  assert.equal(existing.dirs.status, 'pass');
  assert.equal(existing.user.message, '容器用户：root（与 SSH 登录用户一致）');
  if (process.getuid!() === 0) {
    // A workspace of ubuntu (1000) leaves root the host user; data in station/ of another user (an earlier install
    // through sudo) goes to root, which the line says.
    const ubuntu = prepare(`${data} && mkdir -p "$HOME/polyforge/workspace" && /bin/chown 1000:1000 "$HOME/polyforge/workspace"`);
    assert.equal(ubuntu.user.message, '容器用户：root（与 SSH 登录用户一致）');
    const other = prepare(`${data} && mkdir -p "$HOME/polyforge/data/station" "$HOME/polyforge/workspace" && ` +
      'touch "$HOME/polyforge/data/station/x" && /bin/chown -R 1000:1000 "$HOME/polyforge/data/station"');
    assert.equal(other.user.message, '容器用户：root（与 SSH 登录用户一致）；现有主机数据将改属这个用户');
  }
  // Another login's uid names it (precheck blocks such a login before this; the line is the same rule).
  assert.equal(WORKSTATION_COPY.check.user.login('1001'), '容器用户：UID 1001（与 SSH 登录用户一致）');
  const file = prepare(`${data} && touch "$HOME/polyforge/workspace"`).dirs;
  assert.deepEqual([file.status, file.fix], ['fail', undefined]);
  assert.match(file.message, /^工作空间目录 .*\/polyforge\/workspace 已存在，但不是目录。$/);
  assert.equal(prepare('mkdir -p "$HOME/polyforge" && touch "$HOME/polyforge/data"').dirs.status, 'fail');
});

test('download from the channel host, SELinux and cgroup v1', () => {
  const offline = precheck({ env: { FAKE_DOWNLOAD: '22' } });
  assert.deepEqual(brief(offline.result.checks).filter(item => /download|registry/.test(item)), ['download:fail']);
  assert.equal(find(offline.result.checks, 'download')[0].message,
    '服务器连不上下载站 dl.example.com，请检查代理和防火墙后重新检查（代理设 https_proxy）。');
  // One https probe of the installer on the channel host: the images come from the same host, ghcr.io and Docker Hub are never asked.
  const curls = readFileSync(join(offline.dir, 'curl.log'), 'utf8').trim().split('\n');
  assert.deepEqual(curls, [`--proto =https -fsS -o /dev/null -r 0-0 --max-time 15 ${source.url}`]);
  const https = precheck({ env: {} });
  assert.ok(!readFileSync(join(https.dir, 'curl.log'), 'utf8').match(/ghcr|docker\.io/));
  assert.ok(!precheckScript(input).match(/ghcr|registry-1|docker\.io/));
  const selinux = precheck({ env: { FAKE_SELINUX: 'Enforcing', FAKE_INFO: 'linux|x86_64|29.1.0|/var/lib/docker|["name=seccomp,profile=builtin","name=selinux"]|1' } }).result;
  assert.equal(find(selinux.checks, 'selinux')[0].status, 'warn');
  assert.match(find(selinux.checks, 'selinux')[0].fix!, /^chcon -Rt container_file_t '.*\/polyforge\/data' '.*\/polyforge\/workspace'$/);
  assert.equal(find(selinux.checks, 'cgroup')[0].status, 'warn');
});

test('bash 3 and missing tools fail with the family\'s fix', () => {
  const old = precheck({ env: { FAKE_BASH: '3' } }).result;
  assert.deepEqual(find(old.checks, 'bash')[0], { id: 'bash', status: 'fail', message: '安装器需要 bash 4 以上。', fix: 'apt-get install -y bash' });
  const script = precheckScript(input).replace('for tool in base64 cmp curl', 'for tool in no-such-tool base64 cmp curl');
  const tools = precheckResult(parseReport(runScript(script).stdout), input, []);
  assert.equal(find(tools.checks, 'tools')[0].message, '服务器缺少这些命令：no-such-tool。');
});

test('paths with quotes, spaces and dollars reach realpath as typed', () => {
  const odd = { ...plan, dataDir: "~/pf data/it's $HOME `x`", workspaceDir: '/srv/ws "q"' };
  const run = runScript(precheckScript({ plan: odd, source }));
  const report = parseReport(run.stdout);
  assert.equal(report.values.get('data'), `${run.home}/pf data/it's $HOME \`x\``);
  assert.equal(report.values.get('workspace'), '/srv/ws "q"');
  assert.equal(report.values.get('project'), `pf-station-${createHash('sha256').update(`${run.home}/pf data/it's $HOME \`x\``).digest('hex').slice(0, 24)}`);
});

const ids = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64), 'e'.repeat(64)];
const images = ['sha256:' + '1'.repeat(64), 'sha256:' + '2'.repeat(64), 'sha256:' + '3'.repeat(64)];
function hostLine(fields: unknown[]) {
  return fields.map(field => field === '' ? '' : JSON.stringify(field)).join('\t');
}
function writeHosts(dir: string) {
  const bind = (source: string, target: string) => ({ Type: 'bind', Source: source, Destination: target });
  const lines = [
    // New layout, running and healthy, v0.3.0-dev.20, limits set.
    [ids[0], 'pf-station-0123456789abcdef01234567', '/root/polyforge/data/.pf-station', images[0], 'running', 'healthy',
      [bind('/root/polyforge/data/station', '/var/lib/polyforge/station'), bind('/root/polyforge/data/station/home', '/root'),
        bind('/root/polyforge/workspace', '/workspace')],
      2_000_000_000, 4096 * 1048576, 'PF_STATION_ORIGIN=https://office.example.com:8443'],
    // Old layout in volumes, stopped, an image without a version tag.
    [ids[1], 'pf-station-89abcdef0123456789abcdef', '/srv/old/.pf-station', images[1], 'exited', null,
      [{ Type: 'volume', Name: 'pf_state', Source: '/var/lib/docker/volumes/x', Destination: '/var/lib/polyforge/station' }],
      0, 0, 'PF_STATION_ORIGIN=http://10.0.0.5:30141'],
    // Not a Polyforge host: another project name.
    [ids[2], 'shop', '/srv/shop', images[1], 'running', null, [bind('/srv/shop/station', '/var/lib/polyforge/station')], 0, 0, 'PF_STATION_ORIGIN=http://shop.example.com'],
    // No origin.
    [ids[3], 'pf-station-fedcba9876543210fedcba98', '/x/.pf-station', images[1], 'running', null, [bind('/x/station', '/var/lib/polyforge/station')], 0, 0, ''],
    // Installed by the dev.26 installer: the host image loaded from the channel and tagged polyforge-base:<version>.
    [ids[4], 'pf-station-00112233445566778899aabb', '/srv/lab/.pf-station', images[2], 'running', 'healthy',
      [bind('/srv/lab/station', '/var/lib/polyforge/station'), bind('/srv/lab-ws', '/workspace')], 0, 0, 'PF_STATION_ORIGIN=https://lab.example.com:9443'],
  ];
  writeFileSync(join(dir, 'ids'), `${ids.join('\n')}\n`);
  writeFileSync(join(dir, 'hosts'), `${lines.map(hostLine).join('\n')}\n`);
  writeFileSync(join(dir, 'images'), `${images.join('\n')}\n`);
  // images[0]: dev.20 from ghcr.io (installed by an installer before dev.26); images[2]: dev.26's polyforge-base tag.
  writeFileSync(join(dir, 'tags'), `${JSON.stringify(images[0])}\t${JSON.stringify(['ghcr.io/silgrid/polyforge-workstation:v0.3.0-dev.20'])}\n` +
    `${JSON.stringify(images[1])}\t${JSON.stringify(['local/whatever:1'])}\n` +
    `${JSON.stringify(images[2])}\t${JSON.stringify(['polyforge-base:0.3.0-dev.26', 'polyforge-base:not-a-version'])}\n`);
}

/** Runs `script` with the four station containers on the stand-in Docker. */
function withHosts(script: string) {
  const dir = join(root, `case-${caseNumber + 1}`);
  mkdirSync(dir, { recursive: true });
  writeHosts(dir);
  return runScript(script, { env: { FAKE_KEY: 'the-secret-key' } });
}

test('several hosts on one server: a stopped host\'s port, 「改用 N」 above what is taken, the host in the plan\'s data directory, overlapping directories', () => {
  const on = (port: number, dataDir = '/srv/new/data', workspaceDir = '/srv/new/workspace'): PrecheckInput =>
    ({ plan: { ...plan, port, dataDir, workspaceDir }, source });
  // The stopped old host holds 30141 (its origin's port): neither ss nor docker ps sees it. 30142 has a listener.
  const stoppedPort = on(30141);
  const run = withHosts(precheckScript(stoppedPort));
  const listening = runScript(precheckScript(stoppedPort), { env: { FAKE_SS: 'LISTEN 0 4096 0.0.0.0:30142 0.0.0.0:*\nLISTEN 0 4096 [::]:22 [::]:*' } });
  assert.equal(parseReport(listening.stdout).values.get('listening'), '22 30142');
  const report = parseReport(run.stdout);
  report.values.set('listening', '22 30142');
  assert.deepEqual(find(precheckResult(report, stoppedPort, []).checks, 'port'), [{ id: 'port', status: 'fail',
    message: '端口 30141 已被另一台 Polyforge 主机使用（数据目录 /srv/old）。要连接它，用下面这台主机的「直接连接」；要另装一台，换一个对外端口。',
    fix: "ss -tlnp 'sport = :30141'", action: 'use-port', port: 30143 }]);
  // Without ss a host's port is still known; no free port is offered.
  report.values.delete('listening');
  report.values.set('noss', '1');
  assert.deepEqual(find(precheckResult(report, stoppedPort, []).checks, 'port').map(check => [check.status, check.action]), [['fail', undefined]]);
  // A plan on the office host's project (its data directory): that host is the target, its port its own.
  const office = on(8443, '~/polyforge/data', '~/polyforge/workspace');
  const mine = parseReport(withHosts(precheckScript(office)).stdout);
  mine.values.set('project', 'pf-station-0123456789abcdef01234567');
  const reinstall = precheckResult(mine, office, []);
  assert.equal(reinstall.target, ids[0]);
  assert.deepEqual(brief(reinstall.checks.filter(check => check.id === 'port' || check.id === 'dirs')), ['port:pass', 'dirs:pass']);
  // A new host's directories inside another host's (a name `workspace` would put its data in office's /workspace).
  const nested = on(8450, '/root/polyforge/workspace/data', '/root/polyforge/workspace/workspace');
  const inside = parseReport(withHosts(precheckScript(nested)).stdout);
  inside.values.set('data', '/root/polyforge/workspace/data');
  inside.values.set('workspace', '/root/polyforge/workspace/workspace');
  const clash = precheckResult(inside, nested, []);
  assert.equal(clash.target, undefined);
  assert.deepEqual(find(clash.checks, 'dirs'), [{ id: 'dirs', status: 'fail',
    message: '数据目录 /root/polyforge/workspace/data 和已有主机 https://office.example.com:8443 的目录重叠（一个在另一个里面）。每台主机要用自己的两个目录：换一个名称或目录。' }]);
  assert.equal(find(clash.checks, 'user').length, 0);
  inside.values.set('data', '/srv/elsewhere/data');
  inside.values.set('workspace', '/srv/lab');
  assert.match(find(precheckResult(inside, nested, []).checks, 'dirs')[0].message, /^工作空间目录 \/srv\/lab 和已有主机 https:\/\/lab\.example\.com:9443 的目录重叠/);
});

test('hosts: the Polyforge station containers, both layouts, versions, limits; the key is never printed', () => {
  const run = withHosts(hostsScript());
  assert.equal(run.code, 0, run.stderr);
  assert.ok(!run.stdout.join('\n').includes('the-secret-key'));
  assert.ok(!run.stdout.join('\n').includes('PF_STATION_PASSWORD'));
  assert.ok(!hostsScript().includes('PF_STATION_PASSWORD'));
  const report = parseReport(run.stdout);
  assert.deepEqual(reportFacts(report), { system: 'Ubuntu 24.04.1 LTS', cpus: 8, memoryMiB: 32000, docker: '29.1.0', compose: '2.40.3' });
  const { hosts, projects } = reportHosts(report, 'v0.3.0-dev.21', [{ id: 'r-0123456789abcdef', name: '办公室', origin: 'https://office.example.com:8443' }]);
  assert.deepEqual(hosts, [
    { container: ids[0], origin: 'https://office.example.com:8443', dataDir: '/root/polyforge/data', workspaceDir: '/root/polyforge/workspace',
      storage: 'directories', state: 'running', health: 'healthy', version: 'v0.3.0-dev.20', compare: 'older', cpus: 2, memoryMiB: 4096,
      savedId: 'r-0123456789abcdef' },
    { container: ids[1], origin: 'http://10.0.0.5:30141', dataDir: '/srv/old', storage: 'volumes', state: 'stopped', compare: 'unknown' },
    { container: ids[4], origin: 'https://lab.example.com:9443', dataDir: '/srv/lab', workspaceDir: '/srv/lab-ws', storage: 'directories',
      state: 'running', health: 'healthy', version: 'v0.3.0-dev.26', compare: 'newer' },
  ].sort((a, b) => a.origin < b.origin ? -1 : 1));
  assert.equal(projects.get(ids[0]), 'pf-station-0123456789abcdef01234567');
  // The precheck carries the same list; Compose's NanoCpus rounding (22 CPUs → 22000001024) reads as whole CPUs.
  const checked = withHosts(precheckScript(input));
  assert.ok(!checked.stdout.join('\n').includes('the-secret-key'));
  assert.equal(precheckResult(parseReport(checked.stdout), input, []).hosts.length, 3);
  const rounded = parseReport([`@pf\thost\t${hostLine([ids[0], 'pf-station-0123456789abcdef01234567', '/d/.pf-station', images[0], 'running', 'healthy',
    [{ Type: 'bind', Source: '/d/station', Destination: '/var/lib/polyforge/station' }], 22_000_001_024, 3 * 1024 ** 3, 'PF_STATION_ORIGIN=http://h.example.com'])}`]);
  assert.deepEqual(reportHosts(rounded, undefined, []).hosts.map(host => [host.cpus, host.memoryMiB, host.compare]), [[22, 3072, 'unknown']]);
});

test('reading the key prints only the PF_STATION_PASSWORD line; start, update and the probe', () => {
  const read = runScript(readKeyScript(ids[0]), { env: { FAKE_KEY: 'k3y with space' } });
  assert.deepEqual(read.stdout, ['PF_STATION_PASSWORD=k3y with space']);
  assert.equal(readFileSync(join(read.dir, 'docker.log'), 'utf8'), `readkey ${ids[0]}\n`);
  assert.throws(() => readKeyScript('abc; reboot'), TypeError);
  const started = runScript(startScript(ids[0], 'pf-station-0123456789abcdef01234567'));
  assert.equal(started.code, 0);
  assert.match(readFileSync(join(started.dir, 'docker.log'), 'utf8'), new RegExp(`^start ${ids[0]}\\ncaddy-list .*project=pf-station-0123456789abcdef01234567.*\\nstart cad1\\n$`));
  assert.equal(runScript(startScript(ids[0], 'pf-station-0123456789abcdef01234567'), { env: { FAKE_STATE: 'exited/' } }).code, 1);
  assert.throws(() => startScript(ids[0], 'shop'), TypeError);
  const updated = runScript(updateScript(ids[0], { cpus: 3, memoryMiB: 6144 }));
  assert.equal(readFileSync(join(updated.dir, 'docker.log'), 'utf8'), `update --cpus 3 --memory 6144m --memory-swap 6144m ${ids[0]}\n`);
  assert.throws(() => updateScript(ids[0], { cpus: 1.5, memoryMiB: 4096 }), TypeError);
  assert.deepEqual(runScript(probeScript({ scheme: 'https', host: 'office.example.com', port: 8443 }), { env: { FAKE_PROBE: '401' } }).stdout, ['401']);
  assert.match(probeScript({ scheme: 'http', host: 'office.example.com', port: 80 }),
    /curl -sS .*--resolve 'office\.example\.com:80:127\.0\.0\.1' 'http:\/\/office\.example\.com:80\/api\/web-auth'/);
  assert.equal(cancelScript(4242), 'kill -INT -4242\n');
  assert.throws(() => cancelScript(1), TypeError);
});

test('before a host install its project is named and looked up; after a cancel only that project goes, until none is left', () => {
  const dir = mkdtempSync(join(root, 'objects-'));
  const objects = join(dir, 'objects');
  const late = join(dir, 'late');
  const env = { FAKE_OBJECTS: objects };
  // The installer's name: the data directory resolved (realpath -m), hashed.
  const name = `pf-station-${createHash('sha256').update('/srv/pf/data').digest('hex').slice(0, 24)}`;
  const other = `pf-station-${'b'.repeat(24)}`;
  const lookUp = (extra: Record<string, string> = {}) => runScript(projectScript({ dataDir: '/srv/pf/data/' }), { env: { ...env, ...extra } });
  writeFileSync(objects, `container ${other} o1\nvolume ${other} o2\n`);
  for (const shell of ['/bin/sh', '/bin/bash']) {
    const looked = runScript(projectScript({ dataDir: '/srv/pf/data/' }), { env, shell });
    assert.deepEqual([looked.code, looked.stdout], [0, [`@pf\tproject\t${name}`, '@pf\tabsent\t1']], shell);
  }
  // Any container, network or volume of it means a project there before.
  for (const kind of ['container', 'network', 'volume']) {
    writeFileSync(objects, `container ${other} o1\n${kind} ${name} x\n`);
    const looked = lookUp();
    assert.deepEqual([looked.code, looked.stdout], [0, [`@pf\tproject\t${name}`]], kind);
  }
  // Docker cannot answer: no verdict.
  assert.equal(lookUp({ FAKE_LIST_FAIL: '1' }).code, 1);

  // Containers, then networks and volumes; one that lands after the first round goes in the next; the others stay.
  writeFileSync(objects, `container ${other} o1\ncontainer ${name} c1\nnetwork ${name} n1\nvolume ${name} v1\nnetwork ${other} o3\n`);
  writeFileSync(late, `container ${name} c2\n`);
  const cleaned = runScript(cleanupScript(name), { env: { ...env, FAKE_LATE: late } });
  assert.equal(cleaned.code, 0, cleaned.stderr);
  assert.deepEqual(cleaned.stdout, [`Removed what the cancelled install had created in Docker (Compose project ${name}); the directories were kept.`]);
  assert.equal(readFileSync(objects, 'utf8'), `container ${other} o1\nnetwork ${other} o3\n`);
  assert.deepEqual(readFileSync(join(cleaned.dir, 'docker.log'), 'utf8').trim().split('\n'),
    ['rm container c1', 'rm network n1', 'rm volume v1', 'rm container c2']);
  // Nothing of it: nothing to do or say.
  const none = runScript(cleanupScript(name), { env });
  assert.deepEqual([none.code, none.stdout], [0, []]);
  // Docker keeps refusing: five rounds (no real waiting here), then a failure for the log.
  const fast = join(dir, 'fast');
  mkdirSync(fast);
  writeFileSync(join(fast, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(objects, `container ${name} c1\n`);
  const stuck = runScript(cleanupScript(name), { env: { ...env, FAKE_RM_FAIL: '1', PATH: `${fast}:${bin}` } });
  assert.deepEqual([stuck.code, stuck.stdout], [1, []]);
  assert.equal(readFileSync(join(stuck.dir, 'docker.log'), 'utf8'), 'rm container c1\n'.repeat(5));
  assert.throws(() => cleanupScript('pf-station-0123; reboot'), TypeError);
  assert.throws(() => cleanupScript(other.slice(0, -1)), TypeError);
});

test('the authorize script adds the key once (0700 / 0600) and refuses a login that is not root', () => {
  const publicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGZha2VrZXlmYWtla2V5ZmFrZWtleWZha2VrZXlmYWtl polyforge-mac-20261201';
  const other = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIG90aGVyb3RoZXJvdGhlcm90aGVyb3RoZXJvdGhl other-mac';
  const first = runScript(authorizeScript(publicKey));
  assert.equal(first.code, 0, first.stderr);
  const sshDir = join(first.dir, 'root-ssh');
  const file = join(sshDir, 'authorized_keys');
  chmodSync(sshDir, 0o755);
  chmodSync(file, 0o644);
  // A last line without a newline (pasted by hand) stays intact.
  writeFileSync(file, `${readFileSync(file, 'utf8')}ssh-rsa AAAAB3hand typed`);
  const again = (key: string) => spawnSync('/bin/sh', ['-c', authorizeScript(key).replaceAll('/root/.ssh', sshDir)], { encoding: 'utf8', env: { PATH: bin } });
  for (const key of [publicKey, other, other]) assert.equal(again(key).status, 0);
  const text = readFileSync(file, 'utf8');
  assert.equal(text.split('\n').filter(line => line === publicKey).length, 1);
  assert.equal(text.split('\n').filter(line => line === other).length, 1);
  assert.ok(text.includes('ssh-rsa AAAAB3hand typed\n'));
  assert.equal(statSync(sshDir).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const user = runScript(authorizeScript(publicKey), { env: { FAKE_UID: '1000' } });
  assert.deepEqual([user.code, user.stdout], [3, ['@pf\terror\tnot-root']]);
});
