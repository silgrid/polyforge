package aihubclient

// oracle.go: this package is the conformance oracle's frozen copy of
// internal/polyforge/aihubclient at the dev.28 base (0707d2c8), import paths
// rewritten to the oracle and nothing else changed. The black-box suite
// (test/) judges an engine under test with it, so it must not follow the
// production package: a change here is a deliberate change of the
// contract the dev.29 implementation is held to, never a sync.
