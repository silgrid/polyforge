package main

import (
	"bytes"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v5"
)

// root is the repository root (the test runs in conformance/go/schemagen).
var root = filepath.Join("..", "..", "..")

// TestExportsAreCurrent: the committed conformance/schema tree is exactly
// what schemagen writes from this tree — a wire type, error code or crash
// point changed without `go run ./conformance/go/schemagen` is red here.
func TestExportsAreCurrent(t *testing.T) {
	want, err := generate(root)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "conformance", "schema")
	got := map[string][]byte{}
	err = filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		rel, _ := filepath.Rel(dir, p)
		got[filepath.ToSlash(rel)], err = os.ReadFile(p)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	var stale []string
	for rel, body := range want {
		if !bytes.Equal(got[rel], body) {
			stale = append(stale, rel)
		}
	}
	for rel := range got {
		if _, ok := want[rel]; !ok {
			stale = append(stale, rel+" (no longer generated)")
		}
	}
	sort.Strings(stale)
	if len(stale) > 0 {
		t.Fatalf("conformance/schema is stale (run `go run ./conformance/go/schemagen` from the repository root): %s", strings.Join(stale, ", "))
	}
}

// TestRegistryIsComplete: registry_gen.go lists every exported struct type
// of the protocol and api packages (`go run ./conformance/go/schemagen
// -registry` regenerates it).
func TestRegistryIsComplete(t *testing.T) {
	for _, g := range []struct{ group, dir string }{
		{"api", filepath.Join(root, "internal", "common", "api")},
		{"protocol", filepath.Join(root, "internal", "common", "protocol")},
	} {
		names, err := exportedStructs(g.dir)
		if err != nil {
			t.Fatal(err)
		}
		var have []string
		for _, ty := range registry[g.group] {
			have = append(have, ty.Name())
		}
		sort.Strings(have)
		if strings.Join(have, ",") != strings.Join(names, ",") {
			t.Fatalf("registry_gen.go's %s types %v differ from the package's %v (run `go run ./conformance/go/schemagen -registry`)", g.group, have, names)
		}
	}
}

// TestSchemasAcceptTheirTypes: every root type's zero value, encoded by
// encoding/json, validates against its own schema (the generator's rules
// agree with the encoder: nil slices and maps are null, omitempty fields
// absent, every other field present).
func TestSchemasAcceptTheirTypes(t *testing.T) {
	files, err := generate(root)
	if err != nil {
		t.Fatal(err)
	}
	c := jsonschema.NewCompiler()
	for rel, body := range files {
		if strings.HasSuffix(rel, ".schema.json") {
			if err := c.AddResource(idBase+rel, bytes.NewReader(body)); err != nil {
				t.Fatalf("%s: %v", rel, err)
			}
		}
	}
	groupOf := map[string]string{}
	for g, pkg := range groups {
		groupOf[pkg] = g
	}
	for _, pkg := range cliSecondary {
		groupOf[pkg] = "cli"
	}
	set := newSchemaSet(groupOf, groups)
	n := 0
	for _, g := range sortedKeys(registry) {
		for _, ty := range registry[g] {
			rel := set.fileOf(ty)
			sch, err := c.Compile(idBase + rel)
			if err != nil {
				t.Fatalf("compile %s: %v", rel, err)
			}
			raw, err := json.Marshal(reflect.New(ty).Interface())
			if err != nil {
				t.Fatalf("encode %s: %v", ty, err)
			}
			var v any
			if err := json.Unmarshal(raw, &v); err != nil {
				t.Fatal(err)
			}
			if err := sch.Validate(v); err != nil {
				t.Errorf("%s: its zero value %s does not validate against %s: %v", ty, raw, rel, err)
			}
			n++
		}
	}
	if n < 100 {
		t.Fatalf("only %d root types validated", n)
	}
}
