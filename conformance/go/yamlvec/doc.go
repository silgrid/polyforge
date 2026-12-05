// Package yamlvec pins gopkg.in/yaml.v3 v3.0.1's parsing half for the
// byte-faithful TS port in packages/pf-core/src/yaml (polyforge#286 dev.29
// B1): node trees with their line/column numbers, styles, resolved tags and
// comments; the Decoder's document sequence; Node.Decode into int, bool,
// string and float64; Unmarshal into a struct, map[string]interface{} and
// interface{}; and every error string yaml.v3 returns (or the panic it
// raises) for hand-written edge cases, the repository's own workflow YAML
// and deterministic mutations of both. The file's "typed" section pins
// Unmarshal (and a Decoder with KnownFields) into richer Go types
// (typed_test.go: every scalar kind and width, pointers, slices, typed and
// interface maps, yaml.Node fields, nested and inline structs, inline maps,
// time.Duration), which the TS test declares as type descriptors.
//
// conformance/tables/yaml-vectors.json is written by
// `PF_WRITE_YAML_VECTORS=1 GOWORK=off go test ./conformance/go/yamlvec` and
// pinned by the same test without the switch; packages/pf-core's
// test/yaml-vectors.test.ts replays every record through the TS port. The
// test pins time.Local to a UTC zone so the file does not depend on the
// machine's time zone.
//
// The same test is the Go side of the differential fuzz: with
// PF_YAML_FUZZ_IN and PF_YAML_FUZZ_OUT set it reads one base64 input per
// line of PF_YAML_FUZZ_IN and writes their records to PF_YAML_FUZZ_OUT;
// with PF_YAML_FUZZ_GEN=<n> (seed PF_YAML_FUZZ_SEED, default 1) it first
// generates n inputs into PF_YAML_FUZZ_IN; with PF_YAML_FUZZ_TYPED=1 the
// output also carries each input's Unmarshal into typed_test.go's tAll
// under "typed". The package imports only the
// standard library and yaml.v3, so it survives the dev.29 deletion of the
// Go engine.
package yamlvec
