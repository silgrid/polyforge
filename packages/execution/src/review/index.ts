import { socket } from '@polyforge/contract';
import { bindSocket, type Hub, type Route, type SocketRegistrar } from '@polyforge/contract/host';
import type { CellTaskFace } from '../analysis/index.ts';
import { ticketReviewRoute, type ReviewPorts } from './ticket-review.ts';

export interface ReviewDeps {
  face(c: Hub): CellTaskFace;
  ports(c: Hub): ReviewPorts;
}

export type { ReviewPorts } from './ticket-review.ts';

export const REVIEW_ROUTES: readonly Route<ReviewDeps>[] = Object.freeze([
  bindSocket<ReviewDeps>(socket.postTicketReview, 'cell', deps => req =>
    deps.face(req.hub!).serve(() => ticketReviewRoute(deps.ports(req.hub!), req))),
]);

export function registerReview(router: SocketRegistrar, deps: ReviewDeps): void {
  for (const r of REVIEW_ROUTES) router.registerRoute(r.method, r.path, r.scope, r.handler(deps));
}
