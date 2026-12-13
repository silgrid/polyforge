import { next, ordered, session } from '../../lib/inspect.mjs';

export default function check(ctx) {
  const steps = ['a', 'b', 'c'];
  ordered(ctx, steps).forEach((start, i) => {
    const { decision } = session(ctx, start);
    next(decision, steps[i + 1], i === 2 ? 'done' : 'next');
  });
}
