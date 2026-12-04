// golden.test.ts — G1 for the CLI kernel: the cli-unit goldens of Go's
// errors_test, exitcodes_test, stepctx_test, daemon_test and the version
// tests (conformance/golden/cli-unit/*.jsonl, record_test.go's format)
// replayed in process against a fake station on the recorded socket path,
// which answers the recorded requests (matched by method, path and body,
// each once) and checks the recorded request headers.
//
// Every run is one of: pass (exit, stdout, stderr byte-identical after the
// allowed differences below), pending (its verb's lane has not landed:
// "pf: <verb>: not in this build of the TS pf yet"), or a failure. Two
// tables: the production one, and the same with test-only probes for
// cancel/pause/watch --once (probes.ts) so the goldens that reach the
// kernel through those verbs replay now. PF_C0_GOLDEN_REPORT=<file>
// writes the per-file counts and every pending run.
//
// Allowed differences (interface.md §2, cut-list):
//   A1 DAEMON-410's remedy: the station instead of the deleted
//      `pf daemon ensure`, and no deleted `pf profile` in the local list;
//   A2 `pf` usage: no rows for the deleted verbs (profile, migrate,
//      daemon, supervise, components);
//   A3 a deleted verb (daemon, components) is an unknown command;
//   A4 `pf aihub` in process: unchanged (bin/pf forwards before dispatch).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server, type Socket } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Command } from '../../src/kernel/index.ts';
import { probeTable } from './probes.ts';
import { repoRoot, runPf } from './helpers.ts';

/** The target goldens (TS-SPLIT §4 C0: errors 6, exitcodes 5, stepctx 7, daemon 9, version). */
const FILES: Record<string, string[]> = {
  errors: ['TestErrorCodeExitMatrix', 'TestErrorJSONModeReemitsEnvelope', 'TestErrorNoEnvelopeDegradesToHTTPCode', 'TestAihubNoEnvelopeDegradesToHTTPCode', 'TestUsageErrors', 'TestDaemonUnreachableExits1'],
  exitcodes: ['TestAihubUnreachableExits1', 'TestAihubFaceVerbExitCodeGoldens', 'TestDaemonFaceVerbExitCodeGoldens', 'TestAihubServerVerbHelpOnlyExitGoldens', 'TestDaemonVerbHelpOnlyExitGoldens'],
  stepctx: ['TestStepRecallAndShowGoThroughTheDaemon', 'TestStepRecallCannotBrowse', 'TestStepRememberGoesToTheDaemon', 'TestStepRefusesOtherAihubVerbs', 'TestStepModeNeedsBothMarkersAndRefusesDoctor', 'TestRemovedStepVerbsAreUnknownCommands', 'TestStepTaskRecallNoWriterFilter'],
  daemon: ['TestDaemonClientSubmitFamilyRoundtrip', 'TestDaemonClientAnswerRoundtrip', 'TestDaemonClientPauseWrapResumeEndToEnd', 'TestDaemonClientTypedErrorDecoding', 'TestDaemonClientStatusRoundtrip', 'TestStatusSessionColumnsRawDecodeRender', 'TestAnswerRelaysTheWords', 'TestOpsAutoAndMaxVerbs', 'TestDaemonRequestsCarryTheResolvedProfile'],
  version: ['TestComponentsVerbRejectsSeedVersionMismatch'],
};

interface Req {
  kind: 'daemon' | 'hub';
  run: number;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  status: number;
  response_headers: Record<string, string>;
  response: string;
}
interface Run {
  kind: 'run';
  test: string;
  run: number;
  argv: string[];
  stdin: string;
  env: Record<string, string>;
  files: Record<string, string>;
  exit: number;
  stdout: string;
  stderr: string;
}

const GO_INDEX_REMEDY = 'start or repair the daemon with `pf daemon ensure` and retry, or name the Cell with --profile; local commands (pf config, pf doctor, pf init, pf profile) work without it';
const TS_INDEX_REMEDY = 'start or repair the station (the workstation launcher runs it) and retry, or name the Cell with --profile; local commands (pf config, pf doctor, pf init) work without it';
const GO_PROXY_REMEDY = 'start it with `pf daemon ensure`; local commands (pf config, pf doctor, pf init, pf profile) work without it';
const TS_PROXY_REMEDY = 'start the station (the workstation launcher runs it); local commands (pf config, pf doctor, pf init) work without it';
const DELETED = ['profile', 'migrate', 'daemon', 'supervise', 'components'];

/** The expected run after the allowed differences A1–A3. */
function allowed(r: Run): { exit: number; stdout: string; stderr: string; diffs: string[] } {
  const diffs: string[] = [];
  let { exit, stdout, stderr } = r;
  const sub = (s: string) => s.replaceAll(GO_INDEX_REMEDY, TS_INDEX_REMEDY).replaceAll(GO_PROXY_REMEDY, TS_PROXY_REMEDY);
  if (sub(stderr) !== stderr || sub(stdout) !== stdout) diffs.push('A1');
  stderr = sub(stderr);
  stdout = sub(stdout);
  const usageRow = new RegExp(`^  (${DELETED.join('|')}) {2,}.*\\n`, 'gm');
  if (stderr.startsWith('pf — polyforge client CLI\n') || stdout.startsWith('pf — polyforge client CLI\n')) {
    const s2 = stderr.replace(usageRow, '');
    const o2 = stdout.replace(usageRow, '');
    if (s2 !== stderr || o2 !== stdout) diffs.push('A2');
    stderr = s2;
    stdout = o2;
  }
  const verb = r.argv.find((a) => !a.startsWith('-'));
  if (verb && DELETED.includes(verb) && r.argv[0] === verb) {
    diffs.push('A3');
    return { exit: 2, stdout: '', stderr: `pf: unknown command "${verb}" (see \`pf help\`)\n`, diffs };
  }
  return { exit, stdout, stderr, diffs };
}

/** The fake station on one socket: answers the recorded requests, records what it saw. */
class FakeStation {
  readonly server: Server;
  readonly socks = new Set<Socket>();
  readonly unmatched: string[] = [];
  readonly headerMiss: string[] = [];
  readonly pending: Req[];
  constructor(pending: Req[]) {
    this.pending = pending;
    this.server = createServer((s) => {
      this.socks.add(s);
      s.on('error', () => {});
      let buf = Buffer.alloc(0);
      s.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const lines = buf.subarray(0, end).toString('latin1').split('\r\n');
        const headers: Record<string, string> = {};
        for (const l of lines.slice(1)) headers[l.slice(0, l.indexOf(':')).toLowerCase()] = Buffer.from(l.slice(l.indexOf(':') + 1).trim(), 'latin1').toString('utf8');
        const len = Number(headers['content-length'] ?? '0');
        if (buf.length < end + 4 + len) return;
        const body = buf.subarray(end + 4, end + 4 + len).toString('utf8');
        const [method, target] = lines[0]!.split(' ');
        const path = Buffer.from(target!, 'latin1').toString('utf8');
        const i = this.pending.findIndex((q) => q.method === method && q.path === path && q.body === body);
        if (i < 0) {
          this.unmatched.push(`${method} ${path} ${body}`);
          s.end('HTTP/1.1 599 Unrecorded\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        const q = this.pending.splice(i, 1)[0]!;
        for (const [k, v] of Object.entries(q.headers)) {
          if (headers[k.toLowerCase()] !== v) this.headerMiss.push(`${method} ${path}: ${k}=${JSON.stringify(headers[k.toLowerCase()])}, recorded ${JSON.stringify(v)}`);
        }
        let out = `HTTP/1.1 ${q.status} X\r\n`;
        for (const [k, v] of Object.entries(q.response_headers)) out += `${k}: ${v}\r\n`;
        const rb = Buffer.from(q.response);
        out += `Content-Length: ${rb.length}\r\n\r\n`;
        s.end(Buffer.concat([Buffer.from(out, 'latin1'), rb]));
      });
    });
  }
  async listen(path: string): Promise<void> {
    mkdirSync(dirname(path), { recursive: true });
    await new Promise<void>((res, rej) => {
      this.server.once('error', rej);
      this.server.listen(path, res);
    });
  }
  async close(): Promise<void> {
    for (const s of this.socks) s.destroy();
    await new Promise((res) => this.server.close(res));
  }
}

type Outcome = { test: string; run: number; argv: string[]; status: 'pass' | 'pending' | 'fail'; diffs: string[]; why?: string };

async function replay(file: string, table: readonly Command[] | undefined): Promise<Outcome[]> {
  const rows = readFileSync(join(repoRoot, 'conformance', 'golden', 'cli-unit', file + '.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const runs = rows.filter((r) => r.kind === 'run') as Run[];
  const out: Outcome[] = [];
  for (const r of runs) {
    const root = mkdtempSync(join(tmpdir(), 'c0-g-'));
    const ph = (s: string) => s.replaceAll('<tmp>', root).replaceAll('<repo>', repoRoot).replaceAll('<PATH>', process.env.PATH ?? '');
    const back = (s: string) => s.replaceAll(root, '<tmp>').replaceAll(repoRoot, '<repo>');
    const reqs = (rows.filter((q) => q.kind !== 'run' && q.run === r.run && q.test === r.test) as Req[]).map((q) => ({ ...q, path: ph(q.path), body: ph(q.body), response: ph(q.response) }));
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.env)) env[k] = ph(v);
    for (const [p, content] of Object.entries(r.files)) {
      mkdirSync(dirname(ph(p)), { recursive: true });
      writeFileSync(ph(p), ph(content));
    }
    const sock = env.PF_DAEMON_SOCKET;
    let station: FakeStation | null = null;
    if (sock && sock.startsWith(root)) {
      station = new FakeStation(reqs);
      await station.listen(sock);
    }
    let res;
    try {
      res = await runPf(r.argv.map(ph), env, { table, stdin: ph(r.stdin), cwd: join(repoRoot, 'internal', 'polyforge', 'cli') });
    } finally {
      await station?.close();
      rmSync(root, { recursive: true, force: true });
    }
    const got = { exit: res.code, stdout: back(res.stdout), stderr: back(res.stderr) };
    const want = allowed(r);
    const o: Outcome = { test: r.test, run: r.run, argv: r.argv, status: 'pass', diffs: want.diffs };
    const missing = /^pf: ([a-z-]+): not in this build of the TS pf yet\n$/.exec(got.stderr);
    // the watch probe covers `watch <wi> --once`'s request only: its other runs (flags, usage) are C6's
    const probeScope = table !== undefined && r.argv[0] === 'watch' && !(r.argv.length === 3 && r.argv[2] === '--once');
    if (probeScope) {
      o.status = 'pending';
      o.why = 'watch (outside the probe)';
    } else if (missing && (got.exit === 2 || table !== undefined)) {
      o.status = 'pending';
      o.why = missing[1];
    } else if (got.exit !== want.exit || got.stdout !== want.stdout || got.stderr !== want.stderr) {
      o.status = 'fail';
      o.why = `want ${JSON.stringify({ exit: want.exit, stdout: want.stdout, stderr: want.stderr })}\n got ${JSON.stringify(got)}`;
    } else if (station && (station.unmatched.length || station.pending.length || station.headerMiss.length)) {
      o.status = 'fail';
      o.why = `requests: unrecorded ${JSON.stringify(station.unmatched)}, not sent ${JSON.stringify(station.pending.map((q) => `${q.method} ${q.path}`))}, headers ${JSON.stringify(station.headerMiss)}`;
    }
    out.push(o);
  }
  return out;
}

const report: Record<string, unknown> = {};
test.after(() => {
  if (process.env.PF_C0_GOLDEN_REPORT) writeFileSync(process.env.PF_C0_GOLDEN_REPORT, JSON.stringify(report, null, 2) + '\n');
});

for (const [table, cmds] of [['production', undefined], ['probes', probeTable]] as const) {
  test(`golden G1 (${table} table): every run passes or waits for its verb lane`, { timeout: 120_000 }, async () => {
    const byGroup: Record<string, { pass: number; pending: number; fail: number; runs: number; allowed: string[] }> = {};
    const fails: string[] = [];
    const pending: string[] = [];
    for (const [group, files] of Object.entries(FILES)) {
      const g = (byGroup[group] = { pass: 0, pending: 0, fail: 0, runs: 0, allowed: [] as string[] });
      for (const f of files) {
        for (const o of await replay(f, cmds)) {
          g.runs++;
          g[o.status]++;
          if (o.status === 'pass' && o.diffs.length) g.allowed.push(`${o.test}#${o.run}:${o.diffs.join('+')}`);
          if (o.status === 'fail') fails.push(`${o.test} run ${o.run} ${JSON.stringify(o.argv)}\n${o.why}`);
          if (o.status === 'pending') pending.push(`${o.test} run ${o.run}: ${o.why}`);
        }
      }
    }
    report[table] = { byGroup, pending };
    assert.equal(fails.length, 0, fails.slice(0, 8).join('\n\n'));
  });
}
