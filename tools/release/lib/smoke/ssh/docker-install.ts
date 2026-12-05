// SSH e2e of 「自动安装 Docker」 of the release kit (lib/smoke/ssh/docker-install.ts; from dev.22's ssh-e2e/docker-install.ts)
// on a server without Docker: Ubuntu 24.04 with OpenSSH (SSHD_IMAGE, ss-lane-sshd:286), privileged. A container has no
// systemd, so /run/systemd/system is made and `systemctl` is a stand-in that starts dockerd for `enable --now docker`
// (the only systemctl call the script makes); everything else is the real thing: the preview the dialog shows, the
// script it runs (daemon.json, get.docker.com, the packages), the phases, the log and the precheck after it.
// Env (all required): SRC (client source root), PREFIX (the run's pf286-devN-sshd), SSHD_IMAGE. The container is removed at the end.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

for (const key of ['SRC', 'PREFIX', 'SSHD_IMAGE']) assert.ok(process.env[key], `${key} is required`);
const src = process.env.SRC!;
const prefix = process.env.PREFIX!;
const { RemoteInstaller } = await import(`${src}/src/main/remote-install.ts`);
const { dockerInstallPreview, dockerInstallScript, DOCKER_DAEMON_JSON } = await import(`${src}/src/shared/workstation-install.ts`);

const name = `${prefix}-docker`;
const sh = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const inside = (script: string) => sh('exec', name, 'bash', '-c', script);
const step = (text: string) => console.log(`--- ${new Date().toISOString().slice(11, 19)} ${text}`);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
try { sh('rm', '-f', name); } catch { /* none */ }
sh('run', '-d', '--privileged', '--name', name, '-p', '127.0.0.1::22', process.env.SSHD_IMAGE!);
try {
  inside('echo root:e2e-pass | chpasswd');
  // The systemd stand-in: the directory the precheck looks for, and a systemctl that starts dockerd.
  inside(`mkdir -p /run/systemd/system && cat > /usr/local/bin/systemctl <<'EOF'
#!/bin/sh
echo "systemctl $*" >> /var/log/systemctl.log
case "$*" in
  *docker*) [ -S /var/run/docker.sock ] || { dockerd > /var/log/dockerd.log 2>&1 & for i in $(seq 60); do [ -S /var/run/docker.sock ] && break; sleep 0.5; done; } ;;
esac
exit 0
EOF
chmod 755 /usr/local/bin/systemctl`);
  const port = Number(sh('port', name, '22').split('\n')[0].split(':').at(-1));
  await sleep(800);
  const events: { run: string; type: string; phase?: string; lines?: string[]; result?: unknown }[] = [];
  const core = new RemoteInstaller({
    userData: mkdtempSync(join(tmpdir(), `${prefix}-`)), installerSource: async () => ({ url: 'http://127.0.0.1:9/none', version: 'v0.3.0-dev.21' }),
    saved: () => [], addHost: async () => ({ ok: true, id: 'r-00000000000000e2' }), updateHost: async () => ({ ok: true }),
    emit: (_owner: number, event: typeof events[number]) => events.push(event), retryDelay: 10,
  });
  const target = { host: '127.0.0.1', port, user: 'root' };
  const unknown = await core.connect(1, { ...target, auth: { method: 'password', password: 'e2e-pass' } });
  const trust = !unknown.ok && unknown.hostKey?.fingerprint;
  const login = await core.connect(1, { ...target, auth: { method: 'password', password: 'e2e-pass' }, trust });
  assert.equal(login.ok, true, JSON.stringify(login));
  const session = (login as { session: string }).session;
  // HTTPS (dev.31, HTTPS-HOST): a host on a non-loopback address is HTTPS only; this run installs none, the plan only feeds the precheck.
  const plan = { scheme: 'https', host: '10.0.0.9', port: 18443, dataDir: '/srv/pf/data', workspaceDir: '/srv/pf/workspace' } as const;

  step('precheck without Docker: Ubuntu with systemd → 「自动安装 Docker」 offered; the Docker-dependent checks wait');
  const before = await core.precheck(1, session, plan);
  assert.equal(before.ok, true, JSON.stringify(before));
  console.log(JSON.stringify(before.checks), JSON.stringify(before.dockerInstall));
  assert.deepEqual(before.dockerInstall, { auto: true });
  const docker = before.checks.find((check: { id: string }) => check.id === 'docker');
  assert.deepEqual([docker.status, docker.action], ['fail', 'install-docker']);
  assert.equal(before.checks.some((check: { id: string }) => check.id === 'compose'), false);

  step('the preview the dialog shows is the script that runs: its commands, in order, and the daemon.json text');
  const options = { dataRoot: '/srv/docker-data', logMaxSize: '10m', logMaxFile: 3 };
  const preview = dockerInstallPreview(options);
  console.log(preview.commands.join('\n'));
  console.log(`${preview.config.path}:\n${preview.config.content}`);
  const built = dockerInstallScript(options);
  assert.equal(built.ok, true);
  const script = (built as { script: string }).script;
  for (const command of preview.commands) assert.ok(script.includes(command), command);
  assert.equal(preview.config.path, DOCKER_DAEMON_JSON);
  assert.deepEqual(JSON.parse(preview.config.content), { 'data-root': '/srv/docker-data', 'log-driver': 'json-file', 'log-opts': { 'max-size': '10m', 'max-file': '3' } });

  step('installDocker: the real get.docker.com run over SSH, its phases and log');
  const began = Date.now();
  const run = await core.installDocker(1, session, options);
  assert.equal(run.ok, true, JSON.stringify(run));
  const id = (run as { run: string }).run;
  let result: unknown;
  for (const end = Date.now() + 900_000; Date.now() < end && !result; await sleep(200)) {
    result = events.find(event => event.run === id && event.type === 'done')?.result;
  }
  const log = events.filter(event => event.run === id && event.type === 'log').flatMap(event => event.lines ?? []);
  console.log(log.slice(-8).join('\n'));
  console.log(`installDocker took ${Math.round((Date.now() - began) / 1000)} s: ${JSON.stringify(result)}`);
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(events.filter(event => event.run === id && event.type === 'phase').map(event => event.phase),
    ['config', 'download', 'install', 'start', 'verify']);
  assert.deepEqual(JSON.parse(inside(`cat ${DOCKER_DAEMON_JSON}`)), JSON.parse(preview.config.content));
  assert.equal(inside("docker info -f '{{.DockerRootDir}} {{.LoggingDriver}}'"), '/srv/docker-data json-file');
  assert.match(inside('cat /var/log/systemctl.log'), /enable --now docker/);

  step('precheck after it: Docker and Compose pass, nothing fails; a second install is refused as Docker is there');
  const after = await core.precheck(1, session, plan);
  assert.equal(after.ok, true);
  console.log(JSON.stringify(after.checks));
  // The installer address here is a dead stand-in (this run installs no host): only that check may fail.
  assert.deepEqual(after.checks.filter((check: { status: string }) => check.status === 'fail').map((check: { id: string }) => check.id), ['download']);
  assert.equal(after.dockerInstall, undefined);
  for (const check of ['docker', 'compose']) assert.equal(after.checks.find((row: { id: string }) => row.id === check)?.status, 'pass', check);
  assert.equal(((await core.installDocker(1, session, options)) as { code?: string }).code, 'docker-present');
  console.log(`PASS: automatic Docker install over SSH, Docker ${inside("docker version -f '{{.Server.Version}}'")}, ` +
    `Compose ${inside('docker compose version --short')}`);
} finally {
  try { sh('rm', '-f', name); } catch { /* gone */ }
}
