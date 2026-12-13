import { test } from 'node:test';
import assert from 'node:assert/strict';
import { durationNanos } from '@polyforge/kernel';

const DURATION: [string, string][] = [
  ["0", "0"],
  ["-0", "0"],
  ["", "ERR"],
  ["1h", "3600000000000"],
  ["1.5h", "5400000000000"],
  ["-1.5h", "-5400000000000"],
  ["+2m3s", "123000000000"],
  ["300ms", "300000000"],
  ["1µs", "1000"],
  ["1μs", "1000"],
  ["1us", "1000"],
  ["1ns", "1"],
  ["9223372036854775807ns", "9223372036854775807"],
  ["9223372036854775808ns", "ERR"],
  ["-9223372036854775808ns", "-9223372036854775808"],
  ["2562047h47m16.854775807s", "9223372036854775807"],
  ["2562047h47m16.854775808s", "ERR"],
  [".5s", "500000000"],
  ["5.s", "5000000000"],
  [".s", "ERR"],
  ["1", "ERR"],
  ["1d", "ERR"],
  ["1h1", "ERR"],
  ["3.000000000000000000001s", "3000000000"],
];

test('durations preserve signed nanoseconds and reject overflow or missing units', () => {
  for (const [s, want] of DURATION) {
    const d = durationNanos(s);
    assert.equal(d === null ? 'ERR' : d.toString(), want, JSON.stringify(s));
  }
});
