import { posix } from 'node:path';
import { hostOpPath, isHostVersion } from './hostop-paths.ts';
import { isHostOpSource } from '@polyforge/host';
import type { HostOpTransport } from './hostop-transport.ts';
import { NativeClientError, type NativeHostErrorCode } from '../shared/native-remote.ts';

// A digest from a channel envelope the main process verified.
export type HostOpArtifact = {
  version: string; sha256: string;
  source: { type: 'channel'; url: string };
};

export type PrepareStage = 'download' | 'verify' | 'unpack';
export type PrepareOptions = {
  /** Poll spacing while the detached preparation runs; 660 s matches the former single-exec wait. */
  pollMs?: number; timeoutMs?: number;
  onStage?: (step: PrepareStage, state: 'running' | 'done' | 'fail', code?: NativeHostErrorCode) => void;
};

// Each line first checks whether its result is already there, so a rerun after any interruption is safe. The archive
// stays in .dl/: an ordinary account's root setup copies it from there. The status file is small and its writes are
// atomic so a poll never sees half a line.
const prepare = `set -eu
umask 077
root=$1 version=$2 digest=$3 location=$4 lock=$5
status="$root/.dl/$version.status"
printf '%s\\n' "$$" > "$lock"
write_status() { printf 'state=%s\\nstage=%s\\n' "$1" "$2" > "$status.tmp"; [ -z "\${3:-}" ] || printf 'code=%s\\n' "$3" >> "$status.tmp"; mv -f -- "$status.tmp" "$status"; }
cd -- "$root"
archive=.dl/$version.tar
if [ ! -f "$archive" ]; then
  write_status running download
  curl -fsSL --retry 3 --max-time 600 -o "$archive.partial" -- "$location" || { rm -f -- "$archive.partial"; write_status fail download 46; exit 46; }
  write_status running verify
  printf '%s  %s\\n' "$digest" "$archive.partial" | sha256sum -c --status - || { rm -f -- "$archive.partial"; write_status fail verify 47; exit 47; }
  mv -f -- "$archive.partial" "$archive"
fi
[ -f "$version/.release.json" ] || {
  write_status running unpack
  rm -rf -- "$version.partial" && mkdir -- "$version.partial"
  tar -xf "$archive" --no-same-owner -C "$version.partial" || { rm -rf -- "$version.partial"; write_status fail unpack 48; exit 48; }
  "$version.partial/runtime/bin/node" -e 'const fs = require("fs"), [file, version, sha256] = process.argv.slice(1);
const meta = JSON.parse(fs.readFileSync(file, "utf8"));
if (meta.version !== version) process.exit(1);
meta.source = { type: "channel", sha256 };
fs.writeFileSync(file, JSON.stringify(meta) + "\\n");' "$version.partial/.release.json" "$version" "$digest" || { rm -rf -- "$version.partial"; write_status fail unpack 48; exit 48; }
  # A visible release must not outlive its contents after power loss.
  sync -f -- "$version.partial"
  mv -T -- "$version.partial" "$version"
  sync -f -- .
}
write_status ok done 0`;

// Starts the preparation detached and exits once its pid is recorded: an SSH drop during the download cannot end it.
// A live preparation holds a file lock and a finished status is kept, so a reconnected client joins or reads it.
const launch = `set -eu
umask 077
root=$1 version=$2 digest=$3 location=$4 script=$5
mkdir -p -- "$root/.dl"
lock="$root/.dl/$version.lock" status="$root/.dl/$version.status"
exec 9>>"$lock"
flock -n 9 || exit 0
if [ -f "$status" ]; then [ "$(sed -n 's/^state=//p' "$status")" = ok ] && exit 0; rm -f -- "$status"; fi
: > "$lock"
/usr/bin/setsid -f /usr/bin/nohup /bin/sh -c "$script" hostop-prepare "$root" "$version" "$digest" "$location" "$lock" </dev/null >/dev/null 2>&1 9>&9
i=0
while [ ! -s "$lock" ] && [ "$i" -lt 50 ]; do sleep 0.05 2>/dev/null || sleep 1; i=$((i+1)); done
[ -s "$lock" ]`;

const readStatus = `set -eu
status=$1 lock=$2
if [ -f "$status" ]; then cat -- "$status"; else printf 'state=missing\\n'; fi
alive=0
if [ -f "$lock" ]; then
  p=$(cat -- "$lock" 2>/dev/null || true)
  if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then alive=1; fi
fi
printf 'alive=%s\\n' "$alive"`;

type PrepareStatus = { state: 'running' | 'ok' | 'fail' | 'missing'; stage: string; code: string; alive: boolean };

function parseStatus(text: string): PrepareStatus {
  const fields = new Map<string, string>();
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) fields.set(line.slice(0, at), line.slice(at + 1));
  }
  const state = fields.get('state');
  if (state !== 'running' && state !== 'ok' && state !== 'fail' && state !== 'missing') {
    throw new NativeClientError('invalid native host preparation status', undefined, 'prepare-exit');
  }
  return { state, stage: fields.get('stage') ?? '', code: fields.get('code') ?? '0', alive: fields.get('alive') === '1' };
}

const failureCode = (code: string): NativeHostErrorCode => code === '46' ? 'fetch'
  : code === '47' ? 'digest' : code === '48' ? 'layout' : 'prepare-exit';

function failureForCode(code: string): NativeClientError {
  if (code === '46') return new NativeClientError('could not fetch native host archive', undefined, 'fetch');
  if (code === '47') return new NativeClientError('native host archive digest mismatch', undefined, 'digest');
  if (code === '48') return new NativeClientError('invalid native host archive layout or metadata', undefined, 'layout');
  return new NativeClientError(`native host release preparation exited with ${code}`, undefined, 'prepare-exit');
}

const stages: readonly PrepareStage[] = ['download', 'verify', 'unpack'];

/** Downloads the channel archive to the host and unpacks it into <releases>/<version>; returns that path. The work
 * runs detached on the server and is polled over short execs, so a dropped SSH connection does not cancel it. */
export async function prepareHostOpRelease(transport: HostOpTransport, releasesDir: string, artifact: HostOpArtifact,
  options: PrepareOptions = {}): Promise<string> {
  const root = hostOpPath(releasesDir, 'releases directory');
  if (posix.basename(root) !== 'releases') throw new Error('invalid releases directory');
  if (!isHostVersion(artifact.version)) throw new Error('invalid artifact version');
  const { source } = artifact;
  if (source.type !== 'channel' || !isHostOpSource({ type: source.type, sha256: artifact.sha256 })) {
    throw new Error('invalid artifact digest or source');
  }
  const dl = posix.join(root, '.dl');
  const statusPath = posix.join(dl, `${artifact.version}.status`);
  const lockPath = posix.join(dl, `${artifact.version}.lock`);
  const done = new Set<PrepareStage>();
  let running: PrepareStage | undefined;
  const emit = (step: PrepareStage, state: 'running' | 'done' | 'fail', code?: NativeHostErrorCode) => {
    if (state === 'done') { if (done.has(step)) return; done.add(step); }
    options.onStage?.(step, state, code);
  };
  const emitStatus = (status: PrepareStatus) => {
    if (status.state === 'ok') { for (const step of stages) emit(step, 'done'); return; }
    if (status.state === 'fail') {
      const at = stages.indexOf(status.stage as PrepareStage);
      const failed = at >= 0 ? stages[at]! : 'unpack';
      for (const step of stages) { if (step === failed) break; emit(step, 'done'); }
      emit(failed, 'fail', failureCode(status.code));
      return;
    }
    if (status.state !== 'running') return;
    const at = stages.indexOf(status.stage as PrepareStage);
    if (at < 0) return;
    for (let i = 0; i < at; i++) emit(stages[i]!, 'done');
    if (running !== stages[at]) { running = stages[at]; emit(running, 'running'); }
  };
  const started = await transport.exec(['/bin/sh', '-c', launch, 'hostop-prepare-launch', root, artifact.version,
    artifact.sha256, source.url, prepare], null);
  if (started.code !== 0) throw new NativeClientError(`native host release preparation launcher exited with ${started.code}`, undefined, 'prepare-exit');
  const deadline = Date.now() + (options.timeoutMs ?? 660_000);
  for (;;) {
    const reply = await transport.exec(['/bin/sh', '-c', readStatus, 'hostop-prepare-status', statusPath, lockPath], null);
    if (reply.code !== 0) throw new NativeClientError(`could not read native host preparation status (exit ${reply.code})`, undefined, 'prepare-exit');
    const status = parseStatus(reply.stdout);
    if (status.state === 'ok') { emitStatus(status); break; }
    if (status.state === 'fail') { emitStatus(status); throw failureForCode(status.code); }
    if (status.state === 'running' && !status.alive) {
      const failed = running ?? 'download';
      emit(failed, 'fail', 'prepare-exit');
      throw new NativeClientError('native host release preparation stopped before finishing', undefined, 'prepare-exit');
    }
    if (status.state === 'missing' && !status.alive) {
      throw new NativeClientError('native host release preparation stopped before starting', undefined, 'prepare-exit');
    }
    emitStatus(status);
    if (Date.now() >= deadline) throw new NativeClientError('native host release preparation timed out', undefined, 'prepare-exit');
    await new Promise(resolve => setTimeout(resolve, options.pollMs ?? 500));
  }
  const metadata = await transport.exec(['cat', '--', posix.join(root, artifact.version, '.release.json')], null);
  if (metadata.code !== 0) throw new NativeClientError('could not read native host release metadata', undefined, 'layout');
  let meta;
  try { meta = JSON.parse(metadata.stdout); } catch { /* rejected below */ }
  if (meta?.version !== artifact.version || !isHostOpSource(meta.source) || meta.source.type !== source.type || meta.source.sha256 !== artifact.sha256) {
    throw new NativeClientError('native release already exists with a different source', undefined, 'layout');
  }
  return posix.join(root, artifact.version);
}
