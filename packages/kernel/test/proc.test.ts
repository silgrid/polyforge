// parseProcStat against stat lines whose comm field holds the characters that break a naive split, and the
// malformed lines every caller must read as "no such process".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProcStat, type StatFields } from '../src/proc/index.ts';

/** A stat line with comm, state, ppid, pgrp and starttime filled in, the other fields a kernel's usual values. */
function line(comm: string, state: string, ppid: string, pgrp: string, start: string): string {
  const mid = ['0', '-1', '4194560', '101', '0', '0', '0', '3', '1', '0', '0', '20', '0', '1', '0'];
  const tail = ['8192', '512', '18446744073709551615', '1', '1', '0', '0', '0', '0', '0', '0', '0', '17', '3', '0', '0'];
  return `4242 (${comm}) ${state} ${ppid} ${pgrp} ${pgrp} ${mid.join(' ')} ${start} ${tail.join(' ')}\n`;
}

export const vectors: Array<[string, string, StatFields | null]> = [
  ['a plain comm', line('bash', 'S', '1', '4242', '98765'), { state: 'S', ppid: '1', pgrp: '4242', start: '98765' }],
  ['a comm with spaces', line('my tool', 'R', '17', '17', '5'), { state: 'R', ppid: '17', pgrp: '17', start: '5' }],
  ['a comm with ") " inside', line('a) b (c)', 'Z', '2', '3', '40'), { state: 'Z', ppid: '2', pgrp: '3', start: '40' }],
  ['a comm with a newline', line('x\ny', 'D', '9', '9', '123'), { state: 'D', ppid: '9', pgrp: '9', start: '123' }],
  ['a comm that is only ")"', line(')', 'S', '1', '1', '7'), { state: 'S', ppid: '1', pgrp: '1', start: '7' }],
  ['no trailing newline', line('n', 'S', '1', '1', '8').trimEnd(), { state: 'S', ppid: '1', pgrp: '1', start: '8' }],
  ['a non-numeric starttime is left to the caller', line('n', 'S', '1', '1', 'x9'), { state: 'S', ppid: '1', pgrp: '1', start: 'x9' }],
  ['19 fields after the comm', '1 (c) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0\n', null],
  ['the comm closes the line', '1 (c)', null],
  ['an empty read', '', null],
  ['no comm field', '1 c S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 77 1\n', null],
];

for (const [name, text, want] of vectors) {
  test(`parseProcStat: ${name}`, () => {
    assert.deepEqual(parseProcStat(text), want);
  });
}

test('parseProcStat: this process\'s own stat line', { skip: process.platform !== 'linux' }, async () => {
  const { readFileSync } = await import('node:fs');
  const got = parseProcStat(readFileSync('/proc/self/stat', 'latin1'));
  assert.ok(got !== null);
  assert.equal(got.ppid, String(process.ppid));
  assert.match(got.start, /^\d+$/);
});
