// The bounded stdout line reader (polyforge#286 dev.29 HX2): Go readBoundedLine's bound and carriage-return rule,
// and the same lines as V's LineSplitter for every chunking of input within the bound.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LineReader, MaxLineBytes } from '@polyforge/harness/frame';
import { LineSplitter } from '../../../../apps/workstation/service/pi-extensions/common.ts';

const T = { timeout: 30_000 };

function read(input: string | Buffer, max: number, cuts: readonly number[] = []): { lines: string[]; rest: string | null; overlong: number } {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  const r = new LineReader(max);
  const lines: string[] = [];
  let at = 0;
  for (const cut of [...cuts, bytes.length]) {
    lines.push(...r.push(bytes.subarray(at, cut)));
    at = cut;
  }
  return { lines, rest: r.end(), overlong: r.overlong };
}

test('lines end at LF; trailing CRs go; the unfinished last line comes at the end', T, () => {
  assert.equal(MaxLineBytes, 4 << 20);
  assert.deepEqual(read('a\nb\r\nc\r\r\n\nlast', 100), { lines: ['a', 'b', 'c', ''], rest: 'last', overlong: 0 });
  assert.deepEqual(read('a\n', 100), { lines: ['a'], rest: null, overlong: 0 });
  assert.deepEqual(read('tail\r', 100), { lines: [], rest: 'tail', overlong: 0 });
  assert.deepEqual(read('', 100), { lines: [], rest: null, overlong: 0 });
});

test('a line over the bound is counted and skipped through its newline; the reading goes on (Go)', T, () => {
  // content of exactly max bytes fits, one CR before the LF does not count, max + 1 is overlong
  assert.deepEqual(read('12345\n12345\r\n123456\nok\n', 5), { lines: ['12345', '12345', 'ok'], rest: null, overlong: 1 });
  // a huge line across many chunks keeps no bytes and does not swallow the next line
  const huge = 'x'.repeat(10_000) + '\nnext\n';
  const cuts = Array.from({ length: 50 }, (_, i) => (i + 1) * 199);
  assert.deepEqual(read(huge, 64, cuts), { lines: ['next'], rest: null, overlong: 1 });
  // at EOF every byte counts (Go: len(buf)+len(chunk) > max)
  assert.deepEqual(read('ab\n12345\r', 5), { lines: ['ab'], rest: null, overlong: 1 });
  assert.deepEqual(read('ab\n1234\r', 5), { lines: ['ab'], rest: '1234', overlong: 0 });
});

test('bytes are counted, and a character split across chunks decodes whole', T, () => {
  const text = '你好\n' + 'é'.repeat(3) + '\n';
  const bytes = Buffer.from(text, 'utf8');
  for (let cut = 1; cut < bytes.length; cut++) {
    assert.deepEqual(read(bytes, 6, [cut]).lines, ['你好', 'ééé'], `cut at ${cut}`);
  }
  // '你好' is 6 bytes: a bound of 5 drops it although it is 2 UTF-16 units
  assert.deepEqual(read('你好\nok\n', 5), { lines: ['ok'], rest: null, overlong: 1 });
});

test('parity with V LineSplitter: the same lines for any chunking within the bound', T, () => {
  let seed = 7;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % n;
  };
  const alphabet = ['a', 'b', '{', '"', ' ', 'é', '中', '\n', '\n'];
  for (let round = 0; round < 300; round++) {
    let text = '';
    for (let i = rand(200); i > 0; i--) text += alphabet[rand(alphabet.length)];
    const bytes = Buffer.from(text, 'utf8');
    const cuts = [...new Set(Array.from({ length: rand(6) }, () => rand(bytes.length + 1)))].sort((a, b) => a - b);
    const ours = read(bytes, 1 << 20, cuts);
    // V reads the stream as UTF-8 text (setEncoding('utf8')): its decoder keeps a split character for the next chunk
    const v = new LineSplitter(1 << 20);
    const decoder = new TextDecoder();
    const vLines: string[] = [];
    let at = 0;
    for (const cut of [...cuts, bytes.length]) {
      vLines.push(...v.next(decoder.decode(bytes.subarray(at, cut), { stream: true })));
      at = cut;
    }
    const vRest = v.rest();
    assert.deepEqual(ours.lines, vLines, JSON.stringify(text));
    assert.equal(ours.rest, vRest === '' ? null : vRest, JSON.stringify(text));
  }
});
