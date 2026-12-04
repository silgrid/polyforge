// K0 cross-implementation test (polyforge#286 dev.29 K0): the frozen Go stepmem and spawn
// (conformance/go/k0xval, built here with GOWORK=off) and their TS ports answer the same calls the same way —
// the edge cases the Go tests do not reach: Go's TrimSpace (U+0085 is space, U+FEFF is not), %q quoting, rune
// and byte counts, RE2's ASCII \b, the entropy bound, EqualFold and TrimRight.
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stepmem } from '@polyforge/pf-core';
import { envParamName, messageText, piSubagents } from '../src/spawn/index.ts';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const goBin = spawnSync('go', ['version'], { encoding: 'utf8' }).status === 0;
let tool = '';
let dir = '';

before(() => {
  if (!goBin) return;
  dir = mkdtempSync(join(tmpdir(), 'k0xval-'));
  tool = join(dir, 'k0xval');
  const r = spawnSync('go', ['build', '-o', tool, './conformance/go/k0xval'], {
    cwd: repoRoot, env: { ...process.env, GOWORK: 'off' }, encoding: 'utf8', timeout: 280_000,
  });
  assert.equal(r.status, 0, `go build k0xval: ${r.stderr}`);
});

type Call = Record<string, unknown> & { op: string };
type Answer = { out: string; on: boolean; err: string };

function goAnswers(calls: Call[]): Answer[] {
  const r = spawnSync(tool, [], { input: JSON.stringify(calls), encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, `k0xval: ${r.stderr}`);
  return JSON.parse(r.stdout) as Answer[];
}

function tsAnswer(c: Call): Answer {
  const a: Answer = { out: '', on: false, err: '' };
  const s = (k: string) => (c[k] as string | undefined) ?? '';
  switch (c.op) {
    case 'check': a.out = stepmem.check(s('type'), s('title'), (c.tags as string[] | null | undefined) ?? null, s('body')); break;
    case 'secret': a.out = stepmem.secretValueDefect(s('text')); break;
    case 'key': a.out = stepmem.idempotencyKey(s('wi'), s('step'), (c.attempt as number | undefined) ?? 0); break;
    case 'pisub': {
      const p = c.params as Record<string, string> | null | undefined;
      try {
        a.on = piSubagents(p ? new Map(Object.entries(p)) : null);
      } catch (e) {
        a.err = (e as Error).message;
      }
      break;
    }
    case 'envparam': a.out = envParamName(s('name')); break;
    case 'msgtext': a.out = messageText({ key: s('key'), text: s('text') }); break;
    default: throw new Error(`unknown op ${c.op}`);
  }
  return a;
}

const W = stepmem.WrapType;
const check = (title: string, body = 'b', tags: string[] | null = null, type = W): Call => ({ op: 'check', type, title, tags, body });
const calls: Call[] = [
  check('proj#1: done', 'body', ['policy-proposal']),
  ...['x\ty', '', 'Experience.Wrap', 'é', 'experience.wrap '].map((t) => check('t', 'b', null, t)),
  ...[' ', '\u0085', '\ufeff', '\u00a0x\u00a0', '\u3000', 'a\rb', 'a\nb', 'a\u2028b', '界'.repeat(200), '界'.repeat(201),
    '😀'.repeat(200), '😀'.repeat(201), ' ' + 'x'.repeat(200) + ' '].map((t) => check(t)),
  ...[' ', '\u0085', '\ufeff', '\t\n', 'x'.repeat(2048), 'x'.repeat(2049), '界'.repeat(683), '界'.repeat(682) + 'xx',
    '😀'.repeat(512), '😀'.repeat(512) + 'x'].map((b) => check('t', b)),
  ...[[], Array(8).fill('a'), Array(9).fill('a'), ['a'.repeat(64)], ['a'.repeat(65)], ['bad tag'], [''], ['é'], ['a.b_c-D9'],
    ['ok', '"q"\n']].map((tags) => check('t', 'b', tags)),
  check('t', 'token ghp_abcdefghijklmnopqrstuvwxyz0123'),
  check('ghp_abcdefghijklmnopqrstuvwxyz0123'),
  ...['TestShutdownLateBoundRecoveryStaysRecovering failed under load', 'secret: os.Getenv("PF_API_KEY")',
    'key sk-ant-api03-Zx9Qw2Er5Ty8Ui1Op4As7Df0Gh3Jk6Lz', 'sk-short', 'xsk-abcdefghijklmnopqrstuvwxyz', '界sk-abcdefghijklmnopqrstuvwxyz',
    'pk_live_abcdefghijklmnop', 'rk_test_abcdefghijklmno', 'glpat-abcdefghijklmnopqrst', 'AKIAIOSFODNN7EXAMPLE',
    'AKIAIOSFODNN7EXAMPLEX', 'xoxb-1234567890', 'AIza' + 'a'.repeat(35), 'AIza' + 'a'.repeat(36),
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    '-----BEGIN RSA PRIVATE KEY-----', '-----BEGIN PRIVATE KEY-----', 'a'.repeat(40), '0123456789abcdef'.repeat(3),
    '0123456789abcdefg'.repeat(3), 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZX',
    'very_long_snake_case_identifier_that_is_still_not_a_secret_value', 'VeryLongCamelCaseIdentifierThatIsNotASecretValue',
    '界Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZX界'].map((text) => ({ op: 'secret', text })),
  { op: 'key', wi: 'wi_1', step: 'build', attempt: 3 },
  { op: 'key', wi: '', step: '', attempt: 0 },
  { op: 'key', wi: 'w', step: 's', attempt: -1 },
  { op: 'pisub', params: null },
  { op: 'pisub', params: {} },
  ...['', 'off', ' OFF ', 'on', 'ON', ' On ', 'oN', '\u0085on\u0085', '\ufeffon', '\u00a0off', 'yes', '1', 'on,off', 'ＯＮ',
    '"x"\t', 'é'].map((v) => ({ op: 'pisub', params: { pi_subagents: v } })),
  { op: 'pisub', params: { other: 'on' } },
  ...['target_branch', 'a1_b', 'x'].map((name) => ({ op: 'envparam', name })),
  ...[['k1', 'hello\n\n'], ['', 'x\n'], ['k', ''], ['k', '\n\n'], ['k', 'a\r\n'], ['k', 'a\n \n']]
    .map(([key, text]) => ({ op: 'msgtext', key, text })),
];

test('Go and TS answer every call the same', { timeout: 300_000, skip: !goBin && 'no go toolchain' }, () => {
  try {
    const want = goAnswers(calls);
    assert.equal(want.length, calls.length);
    const diffs = calls.flatMap((c, i) => {
      const got = tsAnswer(c);
      return JSON.stringify(got) === JSON.stringify(want[i]) ? [] : [{ call: c, go: want[i], ts: got }];
    });
    assert.deepEqual(diffs, []);
  } finally {
    if (dir !== '') rmSync(dir, { recursive: true, force: true });
  }
});
