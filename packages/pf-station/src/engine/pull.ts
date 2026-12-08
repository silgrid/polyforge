// pull.ts — POST /ops/pull: one auto-pull wave now on the routed Cell (the same judgement the Cell's own timer
// makes: only with auto on, within the free slots, the claimant's head start and the capabilities honoured). The
// answer says whether auto was on; it is not a claim report — the queue and `pf watch` show what was taken.
//
// Reach: the user face only — the guard refuses a step or task token DAEMON-403 before the handler: pulling work onto
// this host is an operator's act (or the butler's, which runs as the user face).

import { go, marshal } from '@polyforge/pf-core/contract';
import { answerErrorOf, answerJSON, type Route, type RouteHandler } from '../routes/index.ts';

/** What the route reaches of the routed Cell. */
export interface PullRoutesDeps {
  /** one wave; resolves to whether auto was on (off: nothing was looked at) */
  pull(cell: unknown): Promise<boolean>;
}

export const PullAnswerT = go.struct<{ auto: boolean }>('daemon.pullAnswer', () => [go.field('auto', go.bool)]);

function pullRoute(deps: PullRoutesDeps): RouteHandler {
  return async (req) => {
    try {
      return answerJSON(200, marshal(PullAnswerT, { auto: await deps.pull(req.cell) }));
    } catch (err) {
      return answerErrorOf(err);
    }
  };
}

export const PULL_ROUTES: readonly Route<PullRoutesDeps>[] = Object.freeze([{ scope: 'cell', method: 'POST', path: '/ops/pull', handler: pullRoute }]);
