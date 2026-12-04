// @polyforge/pf-core/contract — the Go pf's outside contract for the TS
// rewrite (polyforge#286 dev.29 A0): the wire types and their Go type
// descriptors (api, cli, protocol: generated from conformance/schema), the
// error codes, crash points, UDS routes and PF_* variables (generated), and
// the Go-style JSON encoder. Regenerate gen/ with
// `node packages/pf-core/scripts/gen-contract.ts`.

export * as api from './gen/api.ts';
export * as cli from './gen/cli.ts';
export * as protocol from './gen/protocol.ts';
export * from './gen/errors.ts';
export * from './gen/crashpoints.ts';
export * from './gen/routes.ts';
export * from './gen/env.ts';
export * from './gotype.ts';
export * from './gojson.ts';
export * from './envelope.ts';
