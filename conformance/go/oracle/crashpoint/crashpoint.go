// Package crashpoint is the conformance oracle's copy of the crash-point
// switch name (internal/polyforge/crashpoint at dev.28): an engine under
// test reads PF_CRASH_AT=<point>[:<arg>] and SIGKILLs itself at the named
// point; the point names are listed in packages/contract/src/contract/crashpoints.ts.
package crashpoint

// EnvVar is the environment variable that arms one crash point.
const EnvVar = "PF_CRASH_AT"
