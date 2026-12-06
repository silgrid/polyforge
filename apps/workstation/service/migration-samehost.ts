import { randomBytes } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { samehostScript as script } from './migration-scripts.ts';
import { lastLine, q, runKey, sshFailure } from './migration-ssh.ts';
import type { Outcome, SshFailure, SshTools, Target } from './migration-ssh.ts';

// The same-machine direct write (lanes/D29/MIGX-DESIGN/design.md §4, owner 12-04): when the source and this host run on
// one machine and this host's workspace is a plain bind mount there, the package is `docker cp`-ed straight into the
// workspace's v02-import/.part-<id> on the machine, moved into place, checked against its .sha256 and handed to the
// host's uid. Seven conditions decide it (`judge`); any one missing falls back to the stream transfer, with the reason
// shown. The machine-side script keeps a pidfile: a run whose ssh dropped keeps copying, so every redo or cancel first
// kills its process group and removes what it left (`stop`).

/** How this job writes on the machine: the machine's path of <ws>/v02-import, the owner to hand the copy to, sudo or root. */
export type SamehostPlan = { hostDir: string; owner: string; sudo: boolean };
export type Judgement = { plan: SamehostPlan } | { reason: string } | { failure: SshFailure; message: string };

/** The per-container files an engine bind-mounts into every container it runs. */
const engineFiles = new Set(['/etc/hostname', '/etc/hosts', '/etc/resolv.conf']);
/**
 * Where those files come from: Docker's `<data-root>/containers/<id>/`, Kiri's `<run dir>/kiri/<id>/` (e.g.
 * /run/kiri/<id>/hostname). Read from a mount's root field only: a machine that is itself a container, or runs
 * containers of its own, shows other ids elsewhere in the table (an overlay's upperdir, a child's rootfs mount point).
 */
const engineFile = /\/(?:containers|kiri)\/([0-9a-f]{64})\/(?:hostname|hosts|resolv\.conf)$/;

/**
 * This process's container id, read from /proc/self/mountinfo: the root (field 4) of the mount on /etc/hostname,
 * /etc/hosts or /etc/resolv.conf (field 5) when an engine's per-container directory provides it; undefined outside
 * a container. A host run by Docker or by Kiri is in a container alike (owner 12-06, polyforge#299).
 */
export function selfContainerId(mountinfo: string): string | undefined {
  for (const line of mountinfo.split('\n')) {
    const fields = line.split(' ');
    if (fields.length < 5 || !engineFiles.has(fields[4])) continue;
    const id = engineFile.exec(fields[3])?.[1];
    if (id) return id;
  }
  return undefined;
}

const inside = (root: string, path: string) => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

export type JudgeInput = {
  tools: SshTools; dir: string; target: Target; id: string;
  /** This host's <ws>/v02-import (made by the caller) and its workspace. */
  importDir: string; workspace: string;
  docker: string; uid: number; root: boolean;
  /** This host's container id (mountinfo); undefined outside a container. */
  self: string | undefined;
  /** `uid:gid` of this process. */
  owner: string;
  /** The package's .sha256 as read on the source, if any. */
  sidecar: string | undefined;
};

/**
 * Conditions 2–7 of design §4.1 (condition 1, the boot_id, is the job's `sameMachine`): this host's container on the
 * machine's docker, the workspace a bind mount, the nonce written here read back there, one uid three ways and no
 * userns, root or `sudo -n` for chown, a .sha256 beside the package.
 */
export async function judge(input: JudgeInput): Promise<Judgement> {
  if (!input.self) return { reason: '目标主机不在 Docker 容器里' };
  if (!input.root) return { reason: '登录账号不能修改文件属主，需要 root 或免密 sudo' };
  if (!input.sidecar) return { reason: '数据包旁边没有 .sha256 文件' };
  const D = input.docker;
  const B = q(input.self);
  const inspected = await runKey(input.tools, input.dir, input.target, `sh -c ${q([
    `${D} inspect -f '{{.Id}}' ${B} >/dev/null 2>&1 || { echo inspect=fail; exit 0; }`, 'echo inspect=ok',
    `${D} inspect -f '{{range .Mounts}}mount={{.Type}}{{"\\t"}}{{.Destination}}{{"\\t"}}{{.Source}}{{println}}{{end}}' ${B}`,
    `${D} inspect -f '{{range .Config.Env}}env={{.}}{{println}}{{end}}' ${B} | grep '^env=PF_STATION_USER=' || true`,
    `echo "secopt=$(${D} info -f '{{json .SecurityOptions}}' 2>/dev/null)"`,
  ].join('\n'))}`, { timeoutMs: 30_000 });
  const failure = sshFailure(inspected);
  if (failure) return { failure, message: lastLine(inspected.stderr) };
  const lines = inspected.stdout.toString('utf8').split('\n');
  if (!lines.includes('inspect=ok')) return { reason: '机器上的 Docker 里找不到目标主机的容器' };
  const mounts = lines.filter(line => line.startsWith('mount=')).map(line => {
    const [type, destination, source] = line.slice(6).split('\t');
    return { type, destination, source };
  }).filter(mount => mount.destination && inside(mount.destination, input.workspace))
    .sort((a, b) => b.destination.length - a.destination.length);
  const mount = mounts[0];
  if (!mount) return { reason: '工作空间不在目标主机容器的挂载里' };
  if (mount.type !== 'bind') return { reason: mount.type === 'volume' ? '目标工作空间是命名卷' : `目标工作空间是 ${mount.type} 挂载` };
  if (/name=(?:userns|rootless)/.test(lines.find(line => line.startsWith('secopt=')) ?? '')) return { reason: '机器上的 Docker 开了 userns 或 rootless' };
  const user = lines.find(line => line.startsWith('env=PF_STATION_USER='))?.slice('env=PF_STATION_USER='.length);
  if (!user || !/^\d+:\d+$/.test(user)) return { reason: '目标主机容器没有 PF_STATION_USER' };
  const hostDir = join(mount.source, relative(mount.destination, input.importDir));
  const nonceFile = join(input.importDir, `.nonce-${input.id}`);
  const nonce = randomBytes(16).toString('hex');
  await writeFile(nonceFile, nonce, { mode: 0o644 });
  try {
    const sudo = input.uid !== 0;
    const there = join(hostDir, `.nonce-${input.id}`);
    const read = await runKey(input.tools, input.dir, input.target,
      `${sudo ? 'sudo -n ' : ''}sh -c ${q(`cat -- ${q(there)} && echo && stat -c '%u:%g' -- ${q(there)}`)}`, { timeoutMs: 30_000 });
    const readFailure = sshFailure(read);
    if (readFailure) return { failure: readFailure, message: lastLine(read.stderr) };
    const [seen, owner] = read.stdout.toString('utf8').split('\n');
    if (read.code !== 0 || seen !== nonce) return { reason: '机器上的挂载目录与工作空间对不上' };
    if (owner !== user || owner !== input.owner) return { reason: '工作空间在机器上的属主与目标主机的用户不一致' };
    return { plan: { hostDir, owner: user, sudo } };
  } finally { await rm(nonceFile, { force: true }); }
}

export type SamehostRun = { id: string; plan: SamehostPlan; container?: string; path: string; pkg8: string; name: string };

/** The machine-side copy (samehost.sh run) through one ssh; its exit says how it ended (0 ok, 7 sha mismatch). */
export function runSamehost(tools: SshTools, dir: string, target: Target, run: SamehostRun, signal: AbortSignal): Promise<Outcome> {
  const { id, plan, container, path, pkg8, name } = run;
  const command = `${plan.sudo ? 'sudo -n ' : ''}setsid -w sh -c ${q(script)} pf-migx run ${[id, plan.hostDir, container ?? '', path, pkg8, name, plan.owner].map(q).join(' ')}`;
  return runKey(tools, dir, target, command, { timeoutMs: 24 * 3600_000, signal });
}

/** The command that stops an earlier run of the job and removes what it left (samehost.sh stop). */
export function stopCommand(run: Omit<SamehostRun, 'container' | 'path'>): string {
  const { id, plan, pkg8, name } = run;
  return `${plan.sudo ? 'sudo -n ' : ''}sh -c ${q(script)} pf-migx stop ${[id, plan.hostDir, pkg8, name, plan.owner].map(q).join(' ')}`;
}
