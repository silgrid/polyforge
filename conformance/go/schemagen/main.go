// Command schemagen writes the language-neutral contract exports of the Go
// tree (polyforge#286 dev.28, PFTS plan-test R7) under conformance/schema/:
//
//   - protocol/*.schema.json — every exported struct type of
//     internal/common/protocol (the CLI ↔ engine wire, deleted with the
//     Go engine at dev.29: this is its only surviving description);
//   - api/*.schema.json — every exported struct type of internal/common/api
//     (the AIHub wire; the Go AIHub keeps the source of truth);
//   - cli/*.schema.json — the documents the pf CLI's --json faces print
//     that are neither of the above (the engine status and its siblings);
//   - error-codes.json — the typed error code registry
//     (internal/common/api/errors.go);
//   - crashpoints.json — every PF_CRASH_AT point the Go tree arms.
//
// Run from the repository root (`go run ./conformance/go/schemagen`);
// `-registry` first rewrites registry_gen.go from the packages' sources.
// schemagen_test.go fails while a committed export is stale. The command
// links the Go engine's packages, so it is deleted with them at dev.29;
// its outputs stay (the last run is on the dev.28 release tag).
package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sort"
)

// groups maps each schema group to its Go package.
var groups = map[string]string{
	"protocol": "github.com/silgrid/polyforge/internal/common/protocol",
	"api":      "github.com/silgrid/polyforge/internal/common/api",
	"cli":      "github.com/silgrid/polyforge/internal/polyforge/cli",
}

// cliSecondary are the packages whose types the cli group's documents
// carry (files named <package>.<Type>).
var cliSecondary = []string{
	"github.com/silgrid/polyforge/internal/polyforge/modelhealth",
	"github.com/silgrid/polyforge/internal/polyforge/task",
}

func main() {
	out := flag.String("out", "conformance/schema", "output directory")
	registry := flag.Bool("registry", false, "rewrite conformance/go/schemagen/registry_gen.go from the package sources, then exit")
	flag.Parse()
	if *registry {
		if err := writeRegistry("."); err != nil {
			fmt.Fprintln(os.Stderr, "schemagen:", err)
			os.Exit(1)
		}
		return
	}
	files, err := generate(".")
	if err != nil {
		fmt.Fprintln(os.Stderr, "schemagen:", err)
		os.Exit(1)
	}
	if err := os.RemoveAll(*out); err != nil {
		fmt.Fprintln(os.Stderr, "schemagen:", err)
		os.Exit(1)
	}
	for rel, body := range files {
		p := filepath.Join(*out, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			fmt.Fprintln(os.Stderr, "schemagen:", err)
			os.Exit(1)
		}
		if err := os.WriteFile(p, body, 0o644); err != nil {
			fmt.Fprintln(os.Stderr, "schemagen:", err)
			os.Exit(1)
		}
	}
	fmt.Printf("schemagen: %d files under %s\n", len(files), *out)
}

// generate answers every export file (path relative to the schema root →
// bytes) of the tree rooted at root.
func generate(root string) (map[string][]byte, error) {
	groupOf := map[string]string{}
	for g, pkg := range groups {
		groupOf[pkg] = g
	}
	for _, pkg := range cliSecondary {
		groupOf[pkg] = "cli"
	}
	set := newSchemaSet(groupOf, groups)
	for _, g := range sortedKeys(registry) {
		for _, t := range registry[g] {
			set.add(t)
		}
	}
	out := map[string][]byte{}
	for rel, body := range set.files {
		b, err := encode(body)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", rel, err)
		}
		out[rel] = b
	}
	codes, err := errorCodes(filepath.Join(root, "internal", "common", "api", "errors.go"))
	if err != nil {
		return nil, err
	}
	if out["error-codes.json"], err = encode(codes); err != nil {
		return nil, err
	}
	points, err := crashPoints(filepath.Join(root, "internal"))
	if err != nil {
		return nil, err
	}
	if out["crashpoints.json"], err = encode(points); err != nil {
		return nil, err
	}
	return out, nil
}

// encode is the exports' one JSON spelling: indented, HTML left alone,
// keys sorted (encoding/json sorts map keys), trailing newline.
func encode(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func sortedKeys(m map[string][]reflect.Type) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
