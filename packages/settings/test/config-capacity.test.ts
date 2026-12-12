// The capacity defaults an unset [daemon] key takes: computed from the host's CPUs and memory.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { availableParallelism } from 'node:os';
import {
  defaultBarLoadThreshold, defaultMaxConcurrentBars, defaultMaxConcurrentJobs, hostResources,
} from '../src/config/index.ts';

const T = { timeout: 10_000 };
const GiB = 1024;

test('the job cap follows CPUs and memory, at least 1', T, () => {
  assert.equal(defaultMaxConcurrentJobs({ cpus: 22, memoryMiB: 60_256 }), 20); // CPU-bound: 22 − 2
  assert.equal(defaultMaxConcurrentJobs({ cpus: 7, memoryMiB: 11 * GiB }), 4); // memory-bound: ⌊11 / 2.5⌋
  assert.equal(defaultMaxConcurrentJobs({ cpus: 64, memoryMiB: 16 * GiB }), 6);
  assert.equal(defaultMaxConcurrentJobs({ cpus: 2, memoryMiB: 1 * GiB }), 1);
  assert.equal(defaultMaxConcurrentJobs({ cpus: 1, memoryMiB: 64 * GiB }), 1);
});

test('the heavy-run slots are one per 16 CPUs, at least 1', T, () => {
  assert.equal(defaultMaxConcurrentBars({ cpus: 22, memoryMiB: 60_256 }), 1);
  assert.equal(defaultMaxConcurrentBars({ cpus: 7, memoryMiB: 11 * GiB }), 1);
  assert.equal(defaultMaxConcurrentBars({ cpus: 32, memoryMiB: 58 * GiB }), 2);
  assert.equal(defaultMaxConcurrentBars({ cpus: 64, memoryMiB: 128 * GiB }), 4);
});

test('the load gate stays CPUs − 4, at least 1', T, () => {
  assert.equal(defaultBarLoadThreshold({ cpus: 22, memoryMiB: 60_256 }), 18);
  assert.equal(defaultBarLoadThreshold({ cpus: 3, memoryMiB: 4 * GiB }), 1);
});

test('hostResources reads the CPUs this process may use and a positive memory size', T, () => {
  const r = hostResources();
  assert.equal(r.cpus, availableParallelism());
  assert.ok(Number.isSafeInteger(r.memoryMiB) && r.memoryMiB > 0);
  // the no-argument forms read the same host
  assert.equal(defaultMaxConcurrentJobs(), defaultMaxConcurrentJobs(r));
  assert.equal(defaultMaxConcurrentBars(), defaultMaxConcurrentBars(r));
  assert.equal(defaultBarLoadThreshold(), defaultBarLoadThreshold(r));
});
