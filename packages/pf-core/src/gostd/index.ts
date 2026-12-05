// @polyforge/pf-core gostd — the Go standard-library behaviour the TS pf
// reproduces, one copy each (polyforge#286 dev.30 GOSTD): strconv, time's
// durations and RFC 3339 / layout parsing, strings and UTF-8 (a Go string is
// bytes), strconv.Quote, net/url, path/filepath, the os error wording and
// the os file operations with it. Pinned against Go by the conformance
// vectors (test/gostd-vectors.test.ts).

export * from './strconv.ts';
export * from './duration.ts';
export * from './time.ts';
export * from './text.ts';
export * from './url.ts';
export * from './filepath.ts';
export * from './oserr.ts';
export * from './fs.ts';
