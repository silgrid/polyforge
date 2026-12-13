// pull.ts — POST /ops/pull: one pull of the ready queue now on the routed Cell, within the free slots, the
// claimant's head start and the capabilities honoured. Nothing else pulls: the Cell keeps no timer, the butler's
// script asks every few seconds (`pf ops pull`). The answer names what was enqueued and what was left to another
// host; the queue and `pf watch` show how each enqueued one goes.
//
// Reach: the user face only — the guard refuses a step or task token DAEMON-403 before the handler: pulling work onto
// this host is an operator's act (or the butler's, which runs as the user face).

import { socket } from '@polyforge/contract';
import { bindSocket } from '@polyforge/contract/host';
import { go, marshal, type GoType } from '../../../contract/index.ts';
import { decodeBody } from '../jobs/body.ts';
import { answerErrorOf, answerJSON, type Route, type RouteHandler } from '@polyforge/contract/host';

/** One work item a pull left to another host, and why. */
export interface PullHeld {
  work_item: string;
  reason: string;
}

/** What one pull did: the work items it enqueued, and those it left to another host. */
export interface PullResult {
  enqueued: string[];
  held: PullHeld[];
}

/** What the route reaches of the routed Cell. */
export interface PullRoutesDeps {
  /** one pull; project '' = every project the Cell maps */
  pull(cell: unknown, project: string): Promise<PullResult>;
}

const PullHeldT: GoType<PullHeld> = go.struct('daemon.pullHeld', () => [go.field('work_item', go.string), go.field('reason', go.string)]);
export const PullAnswerT: GoType<PullResult> = go.struct('daemon.pullAnswer', () => [
  go.field('enqueued', go.slice(go.string)),
  go.field('held', go.slice(PullHeldT)),
]);
const PullRequestT: GoType<{ project?: string }> = go.struct('daemon.pullRequest', () => [go.field('project', go.string)]);

function pullRoute(deps: PullRoutesDeps): RouteHandler {
  return async (req) => {
    try {
      const body = decodeBody(PullRequestT, req.body);
      return answerJSON(200, marshal(PullAnswerT, await deps.pull(req.hub, body.project ?? '')));
    } catch (err) {
      return answerErrorOf(err);
    }
  };
}

export const PULL_ROUTES: readonly Route<PullRoutesDeps>[] = Object.freeze([bindSocket<PullRoutesDeps>(socket.postOpsPull, 'cell', pullRoute)]);
