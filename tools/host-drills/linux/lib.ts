// What the drill is made of: source copies, throwaway containers, a stand-in channel, and the desktop app's own host management
// over real SSH. Prints no key.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, cpSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { request } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import { join } from 'node:path';
import { networkInterfaces } from 'node:os';

export const here = import.meta.dirname;
export const REPO = join(here, '../../..'); // read only: its commits and node_modules
/** Set by run.sh: this run's scratch directory, its name for containers, and the image and network of the container it runs in. */
export const { DRILL_TMP: TMP, DRILL_ID: ID, DRILL_IMAGE: IMAGE, DRILL_NET: NET } = process.env as Record<string, string>;
export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
export const pkgVersion = (tar: string) => JSON.parse(execFileSync('tar', ['-xOf', tar, '.release.json'], { encoding: 'utf8' })) as { version: string; commit: string; minClient: string };

/** A copy of the source at `commit`, with links to this checkout's dependencies but its own workspace packages. */
export function sourceOf(commit: string): string {
  const dir = join(TMP, 'src-' + commit.slice(0, 9)), mods = join(dir, 'node_modules');
  if (existsSync(join(dir, '.ready'))) return dir;
  rmSync(dir, { recursive: true, force: true }); mkdirSync(mods, { recursive: true });
  execFileSync('sh', ['-c', 'git -C "$1" archive "$2" | tar -x -C "$3"', 'x', REPO, commit, dir]);
  for (const name of readdirSync(join(REPO, 'node_modules'))) {
    if (name === '@polyforge' || name === '.bin' || name === 'polyforge-client') continue;
    symlinkSync(join(REPO, 'node_modules', name), join(mods, name));
  }
  cpSync(join(REPO, 'node_modules/@polyforge'), join(mods, '@polyforge'), { recursive: true, verbatimSymlinks: true });
  writeFileSync(join(dir, '.ready'), '');
  return dir;
}

export function logger(raw: string, tag: string) {
  mkdirSync(raw, { recursive: true });
  const t0 = Date.now(), file = join(raw, 'run.log'), checks: { name: string; ok: boolean; detail: string }[] = [];
  const line = (s: string) => { console.log(s); appendFileSync(file, s + '\n'); };
  return {
    checks,
    say(k: string, v: unknown = '') { line(`${new Date().toISOString().slice(11, 19)} +${((Date.now() - t0) / 1000).toFixed(0)}s [${tag}] ${k} ${typeof v === 'string' ? v : JSON.stringify(v)}`); },
    check(name: string, ok: unknown, detail: unknown = '') {
      const d = typeof detail === 'string' ? detail : JSON.stringify(detail);
      checks.push({ name, ok: !!ok, detail: d }); line(`${new Date().toISOString().slice(11, 19)} [${tag}] ${ok ? '通过' : '不通过'} ${name} ${d}`);
    },
  };
}
export type Log = ReturnType<typeof logger>;

export function box(name: string, user: string) {
  const dx = (argv: string[], as = user) => { const r = spawnSync('docker', ['exec', '-u', as, name, ...argv], { encoding: 'utf8', maxBuffer: 1e8 }); return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr }; };
  const sh = (script: string, as = user) => { const r = dx(['sh', '-c', script], as); if (r.code) throw new Error(`${script.slice(0, 160)} -> ${r.code} ${r.stderr}${r.stdout}`.slice(0, 1500)); return r.stdout.trim(); };
  return { name, user, dx, sh };
}
export type Box = ReturnType<typeof box>;

export function runBox(name: string, user: string) {
  // The channel's real name leads back to the container: should the stand-in not be in place, the host reaches nothing, never the public one.
  execFileSync('docker', ['run', '-d', '--rm', '--init', '--name', name, '--label', `polyforge-drill=${ID}`, '--network', NET, '--add-host', 'dl.polyforge.silgrid.ai:127.0.0.1',
    '--entrypoint', 'sleep', IMAGE, '14400']);
  const b = box(name, user);
  b.sh('rm -rf /opt/polyforge /var/lib/polyforge; mkdir -p /run/sshd; ssh-keygen -A >/dev/null; printf "Port 22\\nPermitRootLogin prohibit-password\\nPasswordAuthentication no\\nUsePAM no\\n" > /etc/ssh/drill.conf; /usr/sbin/sshd -f /etc/ssh/drill.conf', 'root');
  if (user !== 'root') b.sh(`useradd -m -d /home/${user} -s /bin/bash ${user} && passwd -d ${user} >/dev/null`, 'root');
  const ip = execFileSync('docker', ['inspect', name, '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}'], { encoding: 'utf8' }).trim();
  return { ...b, ip };
}

type Behaviour = { mode: 'ok' | 'cut' | 'stall'; bytesPerSec?: number; at?: number };
/** The stand-in channel, on this container's network address. `behaviour` says how a package is sent: whole, cut off or stalled half way. */
export async function fakeChannel(newSrc: string) {
  const { updateChannel } = await import(join(newSrc, 'test/fixtures/update-channel.ts'));
  const keys = updateChannel(), files = new Map<string, string | Buffer>(), hits: { path: string; at: number }[] = [];
  const state: { behaviour: Behaviour } = { behaviour: { mode: 'ok' } };
  const open = new Set<Socket>();
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url!, 'http://x').pathname, file = files.get(path);
    hits.push({ path, at: Date.now() });
    if (!file) return void res.writeHead(404).end();
    if (typeof file !== 'string') return void res.writeHead(200, { 'content-length': file.length }).end(file);
    const { mode, bytesPerSec, at = 0.5 } = state.behaviour, size = statSync(file).size;
    res.writeHead(200, { 'content-length': size });
    const stream = createReadStream(file, { highWaterMark: 1 << 20 }), t0 = Date.now(); let sent = 0;
    stream.on('data', chunk => {
      sent += chunk.length;
      if (mode !== 'ok' && sent >= size * at) { stream.destroy(); if (mode === 'cut') res.destroy(); return; }
      const fine = res.write(chunk), wait = bytesPerSec ? sent / bytesPerSec * 1000 - (Date.now() - t0) : 0;
      if (wait > 0) { stream.pause(); setTimeout(() => stream.resume(), wait); }
      else if (!fine) { stream.pause(); res.once('drain', () => stream.resume()); }
    });
    stream.on('end', () => res.end()); res.on('close', () => stream.destroy());
  });
  server.on('connection', s => { open.add(s); s.on('close', () => open.delete(s)); });
  const ip = Object.values(networkInterfaces()).flat().find(a => a && a.family === 'IPv4' && !a.internal)!.address;
  await new Promise<void>(ok => server.listen(0, ip, ok));
  const url = `http://${ip}:${(server.address() as AddressInfo).port}`;
  return {
    url, state, hits,
    redirect: (dir: string) => keys.redirect(dir, url) as void,
    /** The package as it is, for the desktop app's list of versions. */
    plain(version: string, tar: string) { const p = `/plain/polyforge-host-${version}.tar`; files.set(p, tar); return url + p; },
    publish(version: string, tar: string) {
      const base = '/channels/dev/bundle/linux-amd64';
      files.set(`${base}/${version}/polyforge-host-${version}-linux-amd64.tar`, tar);
      files.set(`${base}/manifest.json`, Buffer.from(keys.manifest('dev', version, readFileSync(tar))));
    },
    close() { server.close(); for (const s of open) s.destroy(); },
  };
}
export type Channel = Awaited<ReturnType<typeof fakeChannel>>;

/** The new package as `version`, trusting the stand-in channel's key; `change` then breaks it. */
export function stamp(tree: string, from: string, version: string, out: string, channel: Channel, change: (dir: string) => void = () => {}) {
  const dir = join(out, version), tar = dir + '.tar';
  execFileSync('cp', ['-al', tree, dir]);
  const edit = (f: string, fn: (s: string) => string) => { const p = join(dir, f), mode = statSync(p).mode & 0o777, s = readFileSync(p, 'utf8'), next = fn(s); if (next === s) throw new Error('没有改到 ' + f); rmSync(p); writeFileSync(p, next, { mode }); };
  for (const f of ['station/station.mjs', 'bin/pf.mjs', '.release.json']) edit(f, s => s.replaceAll(from, version));
  { const p = join(dir, 'station/station.mjs'), s = readFileSync(p); rmSync(p); writeFileSync(p, s); }
  channel.redirect(join(dir, 'station'));
  change(dir);
  execFileSync('tar', ['--owner=0', '--group=0', '-cf', tar, '-C', dir, ...readdirSync(dir)]);
  rmSync(dir, { recursive: true });
  return tar;
}
export const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

export function https(origin: string, method: string, path: string, { cookie, body, timeout = 4000 }: { cookie?: string; body?: unknown; timeout?: number } = {}) {
  return new Promise<{ status: number; body: any; cookie: string }>((ok, no) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const r = request(origin + path, { method, rejectUnauthorized: false, timeout, headers: { origin, 'sec-fetch-site': 'same-origin',
      ...(data && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }), ...(cookie && { cookie }) } }, res => {
      let t = ''; res.on('data', c => t += c); res.on('end', () => { let b: any = t; try { b = JSON.parse(t); } catch {} ok({ status: res.statusCode!, body: b, cookie: String(res.headers['set-cookie'] ?? '').split(';')[0] }); });
    });
    r.on('error', no); r.on('timeout', () => r.destroy(new Error('timeout'))); r.end(data);
  });
}

/** Host management of the desktop app at one version: its own RemoteInstaller and SSH key, over real SSH. Every question is answered yes. */
export async function desktop(src: string, clientVersion: string, userData: string, b: Box & { ip: string }, offer: () => { version: string; sha256: string; url: string } | null) {
  const { RemoteInstaller } = await import(join(src, 'apps/desktop/src/main/remote-install.ts'));
  mkdirSync(userData, { recursive: true, mode: 0o700 });
  const rows: { id: string; name: string; origin: string; key: string; cert?: string }[] = [];
  const installer = new RemoteInstaller({
    userData, saved: () => rows,
    addHost: async (h: any) => { const id = 'r-' + createHash('md5').update(h.origin).digest('hex').slice(0, 16); rows.push({ id, ...h }); return { ok: true, id }; },
    replaceHost: async (h: any) => { Object.assign(rows.find(r => r.id === h.id)!, h); return { ok: true, id: h.id }; },
    native: { clientVersion, confirm: async () => true, confirmRequest: async () => true,
      version: async (origin: string) => { const r = await https(origin, 'GET', '/api/version'); return r.body; },
      catalogue: async () => { const o = offer(); return o && { selection: { version: o.version }, channel: { name: 'dev' }, sha256: o.sha256, url: o.url }; } },
  } as any);
  const { publicKey } = await installer.identity();
  const home = b.user === 'root' ? '/root' : `/home/${b.user}`;
  b.sh(`umask 077; mkdir -p ${home}/.ssh; cat >> ${home}/.ssh/authorized_keys <<'K'\n${publicKey}\nK`);
  const target = { host: b.ip, port: 22, user: b.user, auth: { method: 'key' } };
  const first = await installer.connect(1, target);
  const login = first.ok ? first : await installer.connect(1, { ...target, trust: first.hostKey?.fingerprint });
  if (!login.ok) throw new Error('SSH 登录失败 ' + JSON.stringify(login));
  const stages: string[] = [];
  const act = async (action: any) => { const r = await installer.nativeAction(1, login.session, action, (e: any) => { if (e.kind === 'prepare') stages.push(`${e.step}:${e.state}`); }); return r; };
  return { installer, rows, act, stages, client: clientVersion,
    async must(action: any) { const r = await act(action); if (!r.ok) throw new Error(`${action.action}: ${JSON.stringify(r)}`); return r; },
    async follow(limitMs = 300_000) { for (const end = Date.now() + limitMs; Date.now() < end; await sleep(700)) { const r = await act({ action: 'poll' }); const p = r.progress; if (p && ['committed', 'rolled-back', 'failed', 'expired'].includes(p.status)) return p; } throw new Error('电脑端等不到结束'); } };
}
export type Desktop = Awaited<ReturnType<typeof desktop>>;

export function hostOf(b: Box & { ip: string }) {
  const root = b.user === 'root', home = root ? '/root' : `/home/${b.user}`;
  const install = root ? '/opt/polyforge' : `${home}/.local/lib/polyforge`, state = root ? '/var/lib/polyforge/station' : `${home}/.local/state/polyforge/station`;
  const H = state + '/host', pf = root ? '/usr/local/bin/pf' : `${home}/.local/bin/pf`;
  const read = (p: string) => { try { return JSON.parse(b.sh('cat ' + p)); } catch { return null; } };
  const events = (id: string) => b.sh(`cat ${H}/ops/${id}.jsonl`).split('\n').filter(Boolean).map(l => JSON.parse(l) as { t: string; step: string; ev: string; code?: string; detail?: string; attempt: number });
  return { root, home, install, state, H, pf, read, events,
    ops: () => b.sh(`ls ${H}/ops | grep jsonl || true`).split('\n').filter(Boolean).map(f => f.replace('.jsonl', '')),
    current: () => b.sh(`readlink ${install}/current`).replace('releases/', ''),
    releases: () => b.sh(`cd ${install}/releases && du -sm --apparent-size * .dl 2>/dev/null || true`).split('\n').map(l => l.replace('\t', 'M ')),
    /** Milliseconds to stop the services, until they were up again, and in all. */
    times(id: string) { const e = events(id), at = (s: string, ev: string) => { const x = e.find(v => v.step === s && v.ev === ev); return x ? Date.parse(x.t) : NaN; };
      return { stopMs: at('stop', 'done') - at('stop', 'start'), downMs: at('start', 'done') - at('stop', 'start'), totalMs: Date.parse(e.at(-1)!.t) - Date.parse(e[0].t), end: e.at(-1)!.ev }; } };
}
export type Host = ReturnType<typeof hostOf>;

/** Asks /api/version every 100 ms; the spans without an answer, in seconds. */
export function watchOutage(origin: string) {
  let on = true, down = 0; const outages: number[] = [];
  const loop = (async () => { while (on) { const ok = await https(origin, 'GET', '/api/version', { timeout: 1500 }).then(r => r.status === 200, () => false), t = Date.now(); if (!ok && !down) down = t; if (ok && down) { outages.push((t - down) / 1000); down = 0; } await sleep(100); } if (down) outages.push(-1); })();
  return async () => { on = false; await loop; return outages; };
}
