// Go ↔ TS cross-checks of the frame layer (polyforge#286 dev.29 HX2): conformance/go/hx2xval links the Go
// runtime's own unexported readBoundedLine and claudeUserMessage, so these compare against the code the Go pf runs,
// not a copy. Built once per run with GOWORK=off.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { constants } from 'node:os';
import { test } from 'node:test';
import { attachPi, claudeUserMessage, goSignalName, LineReader } from '@polyforge/harness/frame';
import { node, repoRoot, until } from './helpers.ts';

const T = { timeout: 120_000 };

let tool: string | undefined;
function xval(args: string[], input: string | Buffer = ''): string {
  if (!tool) {
    const dir = spawnSync('mktemp', ['-d', '/tmp/hx2xval-XXXXXX'], { encoding: 'utf8' }).stdout.trim();
    tool = `${dir}/hx2xval`;
    const built = spawnSync('go', ['build', '-o', tool, './conformance/go/hx2xval'], { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, GOWORK: 'off' } });
    assert.equal(built.status, 0, `go build hx2xval: ${built.stderr}`);
    process.once('exit', () => spawnSync('rm', ['-rf', dir]));
  }
  const r = spawnSync(tool, args, { input, encoding: 'utf8', maxBuffer: 64 << 20 });
  assert.equal(r.status, 0, `hx2xval ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

test('the line reader equals Go readBoundedLine on random streams (bound, CRs, overlong, the unfinished last line)', T, () => {
  let seed = 11;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % n;
  };
  const pieces = ['a', 'bc', '\r', '\n', '\r\n', 'é', '中文', '{"type":"x"}', ' ', 'x'.repeat(40)];
  for (let round = 0; round < 200; round++) {
    const max = 1 + rand(60);
    let text = '';
    for (let i = rand(60); i > 0; i--) text += pieces[rand(pieces.length)];
    const go = xval(['lines', String(max)], text).split('\n').filter(Boolean).map(line => JSON.parse(line) as { line?: string; tooLong?: boolean });
    const reader = new LineReader(max);
    const bytes = Buffer.from(text, 'utf8');
    const ours: { line?: string; tooLong?: boolean }[] = [];
    // chunk boundaries anywhere (the Go side reads through a 64 KiB bufio)
    let at = 0;
    const counted = () => {
      while (ours.filter(x => x.tooLong).length < reader.overlong) ours.push({ tooLong: true });
    };
    while (at < bytes.length) {
      const next = Math.min(bytes.length, at + 1 + rand(9));
      for (const line of reader.push(bytes.subarray(at, next))) {
        counted();
        ours.push({ line });
      }
      counted();
      at = next;
    }
    const rest = reader.end();
    counted();
    if (rest !== null) ours.push({ line: rest });
    // the order of drops among lines is the stream's: compare the kept lines and the drop count
    assert.deepEqual(ours.filter(x => !x.tooLong), go.filter(x => !x.tooLong), `max ${max}: ${JSON.stringify(text)}`);
    assert.equal(ours.filter(x => x.tooLong).length, go.filter(x => x.tooLong).length, `max ${max}: ${JSON.stringify(text)}`);
  }
});

test('signal names equal Go syscall.Signal.String on Linux', T, () => {
  const go = JSON.parse(xval(['signals'])) as string[];
  const byNumber = new Map(Object.entries(constants.signals).map(([name, n]) => [n, name]));
  for (let n = 1; n <= 64; n++) assert.equal(goSignalName(byNumber.get(n) ?? String(n)), go[n - 1], `signal ${n}`);
});

test('the stdin lines decode to what Go writes: claude user message, pi prompt and its steer form', T, async t => {
  const echo = node(t, `
    let buffer = '';
    process.stdin.on('data', chunk => {
      buffer += chunk;
      for (let end; (end = buffer.indexOf('\\n')) !== -1; buffer = buffer.slice(end + 1)) {
        process.stdout.write(JSON.stringify({ type: 'echo', line: buffer.slice(0, end) }) + '\\n');
      }
    });`);
  const echoed: string[] = [];
  const pi = attachPi(echo, r => echoed.push(String(r.raw.line)));
  const texts = ['begin', 'a <b> & "c" ', 'line one\nline two\n\n[pf-msg:2026-11-10T12:00:00.000Z]', '中文 ✓ \u0000 \t'];
  for (const [i, text] of texts.entries()) {
    const id = `pf-msg-1-${i + 1}`;
    const go = JSON.parse(xval(['wire'], JSON.stringify({ id, text }))) as { user: string; prompt: string; steer: string };
    const user = claudeUserMessage(id, text);
    assert.deepEqual(JSON.parse(user), JSON.parse(go.user), text);
    assert.deepEqual(Object.keys(JSON.parse(user)), Object.keys(JSON.parse(go.user)));
    await pi.send({ id, type: 'prompt', message: text });
    void pi.steer(AbortSignal.timeout(100), id, text).catch(() => {});
    await until('the echo', () => echoed.length === 2 * (i + 1));
    for (const [ours, theirs] of [[echoed[2 * i]!, go.prompt], [echoed[2 * i + 1]!, go.steer]] as const) {
      assert.deepEqual(JSON.parse(ours), JSON.parse(theirs), text);
      assert.deepEqual(Object.keys(JSON.parse(ours)), Object.keys(JSON.parse(theirs)), text);
    }
  }
});
