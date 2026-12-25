// The wire types and their Go type descriptors mirror the Go AIHub. The API is generated from its schema
// export (gen/, `node packages/contract/scripts/gen-contract.ts`), as are the error codes; cli and protocol, the crash
// points are hand-maintained — and the Go-style JSON encoder.

export * as api from './api.ts';
export * as cli from './cli.ts';
export * as protocol from './protocol.ts';
export * as wistatus from './wistatus.ts';
export * as runnotes from './runnotes.ts';
export * from './gen/errors.ts';
export * from './crashpoints.ts';
export * from './gotype.ts';
export * from './gojson.ts';
export * from './envelope.ts';
export * from './analysis-section.ts';
export * from './prep-report.ts';
export * from './ticket-brief.ts';
export * from './ticket-review.ts';
export * from './version-ticket.ts';
export * from './acceptance.ts';
export * from './change-scope.ts';
export * from './releasegate.ts';
export { CapsuleJSON, DirArtifacts, DirRepos, Identity as CapsuleIdentity, projectOfRef } from './capsule.ts';
export * from './envdecl.ts';
export * from './schedule-order.ts';
export * from './queue-order.ts';
export type * from './agent-directory.ts';
export type * from './message-draft.ts';
