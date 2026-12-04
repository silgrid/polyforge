// The frame seams at compile time (polyforge#286 dev.29 HX2, F12b): a node ChildProcess is a HarnessProcess, and
// the frames are the spawn faces the engine's handle reports through (ExitReporter, Messenger's Delivery,
// TurnReporter).
import assert from 'node:assert/strict';
import type { ChildProcess, ChildProcessWithoutNullStreams } from 'node:child_process';
import { test } from 'node:test';
import type { ExitReporter, TurnReporter } from '@polyforge/pf-engine/spawn';
import type { ClaudeFrames, HarnessProcess, PiFrames, Stdio } from '@polyforge/harness/frame';

type Assignable<T, U extends T> = U;

test('a ChildProcess is a HarnessProcess and the frames are the spawn faces', { timeout: 5_000 }, () => {
  const shapes: [
    Assignable<HarnessProcess, ChildProcess>,
    Assignable<HarnessProcess, ChildProcessWithoutNullStreams>,
    Assignable<ExitReporter, Stdio>,
    Assignable<TurnReporter, PiFrames>,
    Assignable<TurnReporter, ClaudeFrames>,
  ] | null = null;
  assert.equal(shapes, null);
});
