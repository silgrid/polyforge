import { op, type Operation } from '../op.ts';

const run = ['user', 'butler'] as const;
const step = ['step'] as const;

export const toolOps: readonly Operation[] = [
  op('socket', 'POST /run/start', run),
  op('socket', 'POST /agent/start', run),
  op('socket', 'POST /run/show', run),
  op('socket', 'POST /run/evidence', run),
  op('socket', 'POST /run/check', run),
  op('socket', 'POST /run/decide', run),
  op('socket', 'POST /run/sync', run),
  op('socket', 'POST /run/publish', run),
  op('socket', 'POST /run/merge', run),
  op('socket', 'POST /run/stop', run),
  op('socket', 'POST /run/wrap', run),
  op('socket', 'POST /run/landings', run),
  op('socket', 'POST /run/known-red', run),
  op('socket', 'POST /run/release-object', run),
  op('socket', 'POST /step/plan', step),
  op('socket', 'POST /step/run', step),
  op('socket', 'POST /step/handoff', step),
];
