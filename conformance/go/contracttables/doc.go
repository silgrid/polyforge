// Package contracttables pins two tables of the Go pf's outside contract
// that the dev.29 TS rewrite must keep (polyforge#286 dev.29 A0, plan-arch
// §4): the daemon's UDS route table (every mux.HandleFunc of
// internal/polyforge/daemon, Host and Cell layer) and the PF_* environment
// variables the Go tree names (internal/ and cmd/: a Go string literal that
// is a variable name, or "NAME=" for a child's environment, plus the
// PF_* names of the embedded step-agent assets).
//
// conformance/tables/uds-routes.json and conformance/tables/pf-env.json are
// written by `PF_WRITE_CONTRACT_TABLES=1 go test ./conformance/go/contracttables`
// and pinned by the same test without the switch: a route or a PF_* name
// added, removed or moved on the Go side without regenerating is red.
// packages/pf-core/scripts/gen-contract.ts turns both into TS constants.
// The package reads source files only (go/parser), it imports no product
// package; it is deleted with the Go engine at the dev.29 cut, its tables
// stay.
package contracttables
