import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { macPs } from '../../src/pi-extensions/common.ts';
import { darwinPs } from '../../src/runtime/proc/procinfo_darwin.ts';
import { procStat } from '../../src/runtime/proc/procinfo_linux.ts';
import { scanEnvMarker } from '../../src/runtime/proc/cleanup.ts';

export function runMarker(base: string): string {
  return `${base}-${process.pid}-${randomBytes(4).toString('hex')}`;
}

export class Owned {
  #children: ChildProcess[] = [];
  #markers: [string, string][] = [];
  #dirs: string[] = [];

  start(cmd: string, args: string[], opts: SpawnOptions = {}): ChildProcess {
    const c = spawn(cmd, args, { stdio: 'ignore', detached: true, ...opts });
    c.on('error', () => {});
    this.#children.push(c);
    if (!c.pid) throw new Error(`spawn ${cmd} failed`);
    return c;
  }

  marker(wi: string, daemonID = ''): void {
    this.#markers.push([wi, daemonID]);
  }

  async tempDir(prefix: string): Promise<string> {
    const d = await mkdtemp(join(tmpdir(), `d1b-${prefix}-`));
    this.#dirs.push(d);
    return d;
  }

  async teardown(): Promise<void> {
    for (const c of this.#children) {
      if (c.exitCode !== null || c.signalCode !== null) continue;
      for (const target of [-c.pid!, c.pid!]) {
        try {
          process.kill(target, 'SIGKILL');
        } catch {}
      }
    }
    for (const [wi, d] of this.#markers) {
      for (const pid of await scanEnvMarker(wi, d)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
    }
    for (const d of this.#dirs) await rm(d, { recursive: true, force: true });
  }
}

export async function owning(body: (o: Owned) => Promise<void>): Promise<void> {
  const o = new Owned();
  try {
    await body(o);
  } finally {
    await o.teardown();
  }
}

export function marked(wi: string, daemonID = '', extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, PF_WI_ID: wi, PF_DAEMON_ID: daemonID, ...extra };
}

export async function groupMembers(pgid: number): Promise<number[]> {
  const out: number[] = [];
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const st = await procStat(Number(name));
    if (st && st.state !== 'Z' && st.pgrp === pgid) out.push(Number(name));
  }
  return out;
}

export async function alive(pid: number): Promise<boolean> {
  const st = await procStat(pid);
  return st !== null && st.state !== 'Z';
}

export async function until(cond: () => Promise<boolean>, boundMs = 5_000): Promise<boolean> {
  const end = Date.now() + boundMs;
  for (;;) {
    if (await cond()) return true;
    if (Date.now() > end) return false;
    await sleep(20);
  }
}

export async function startTree(o: Owned, wi: string, daemonID = ''): Promise<{ pid: number }> {
  const c = o.start('sh', ['-c', 'sleep 300 & exec sleep 300'], wi === '' ? {} : { env: marked(wi, daemonID) });
  const pid = c.pid!;
  if (!await until(async () => (await groupMembers(pid)).length >= 2)) {
    throw new Error(`tree never grew a grandchild (members=${(await groupMembers(pid)).length})`);
  }
  return { pid };
}

export async function readPid(file: string, boundMs = 10_000): Promise<number> {
  let pid = 0;
  const ok = await until(async () => {
    pid = Number((await readFile(file, 'utf8').catch(() => '')).trim());
    return pid > 1;
  }, boundMs);
  if (!ok) throw new Error(`no pid in ${file}`);
  return pid;
}

export function onMac(t: TestContext): void {
  const ps = (args: readonly string[]) => {
    const environment = args.includes('-E');
    const rows: string[] = [];
    for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'latin1');
        const [state, ppid, pgrp] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        const node = environment && readlinkSync(`/proc/${pid}/exe`) === process.execPath;
        rows.push(environment
          ? `${pid.padStart(5)} command ${node ? readFileSync(`/proc/${pid}/environ`, 'utf8').replaceAll('\0', ' ').replaceAll('\n', '\\012') : ''}`
          : `${pid.padStart(5)} ${ppid.padStart(5)} ${pgrp.padStart(5)} ${state === 'S' ? 'Ss' : state}  `);
      } catch {}
    }
    return `${rows.join('\n')}\n`;
  };
  t.mock.property(process, 'platform', 'darwin');
  t.mock.method(macPs, 'read', ps);
  t.mock.method(darwinPs, 'read', async (args: string[]) => ps(args));
}
