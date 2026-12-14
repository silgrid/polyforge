// The frame seam at compile time (polyforge#286 dev.29 HX2, F12b): a node ChildProcess is a HarnessProcess.
import assert from 'node:assert/strict';
import type { ChildProcess, ChildProcessWithoutNullStreams } from 'node:child_process';
import { test } from 'node:test';
import type { HarnessProcess } from '../../src/frame/index.ts';

type Assignable<T, U extends T> = U;

test('a ChildProcess is a HarnessProcess', { timeout: 5_000 }, () => {
  const shapes: [
    Assignable<HarnessProcess, ChildProcess>,
    Assignable<HarnessProcess, ChildProcessWithoutNullStreams>,
  ] | null = null;
  assert.equal(shapes, null);
});
