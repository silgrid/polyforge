// Package oraclesync guards the conformance oracle's verbatim copies while
// the Go engine still exists (polyforge#286 dev.28): until the dev.28
// release the oracle must be the release's own readers, so a change to a
// copied production package without the same change in its copy is red
// here. PF_SYNC_ORACLE=1 rewrites the copies from the production sources.
// Deleted with the Go engine at dev.29, when the oracle stays frozen.
package oraclesync

import (
	"bytes"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// root is the repository root (the test runs in conformance/go/oraclesync).
var root = filepath.Join("..", "..", "..")

// copies are the oracle packages copied verbatim (import paths rewritten)
// from their production sources; the hand-extracted ones (pfstatus, task,
// harness, naming, spawn, crashpoint, observe) are not listed.
var copies = []struct{ oracle, source string }{
	{"aihubclient", "internal/polyforge/aihubclient"},
	{"stepcall", "internal/polyforge/stepcall"},
	{"capsule", "internal/common/capsule"},
	{"protocol", "internal/common/protocol"},
}

// rewrite is the one change a copy carries.
func rewrite(b []byte) []byte {
	return bytes.ReplaceAll(b, []byte(`"github.com/silgrid/polyforge/internal/common/capsule"`),
		[]byte(`"github.com/silgrid/polyforge/conformance/go/oracle/capsule"`))
}

func sources(t *testing.T, dir string) []string {
	t.Helper()
	ents, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range ents {
		n := e.Name()
		if strings.HasSuffix(n, ".go") && !strings.HasSuffix(n, "_test.go") {
			out = append(out, n)
		}
	}
	sort.Strings(out)
	return out
}

func TestOracleCopiesMatchTheirSources(t *testing.T) {
	write := os.Getenv("PF_SYNC_ORACLE") == "1"
	for _, c := range copies {
		src := filepath.Join(root, filepath.FromSlash(c.source))
		dst := filepath.Join(root, "conformance", "go", "oracle", c.oracle)
		want := map[string][]byte{}
		for _, n := range sources(t, src) {
			raw, err := os.ReadFile(filepath.Join(src, n))
			if err != nil {
				t.Fatal(err)
			}
			want[n] = rewrite(raw)
		}
		for _, n := range sources(t, dst) {
			if n == "oracle.go" {
				continue
			}
			if _, ok := want[n]; !ok {
				if write {
					if err := os.Remove(filepath.Join(dst, n)); err != nil {
						t.Fatal(err)
					}
					continue
				}
				t.Errorf("oracle/%s/%s has no source in %s any more (PF_SYNC_ORACLE=1 re-copies)", c.oracle, n, c.source)
			}
		}
		for n, body := range want {
			p := filepath.Join(dst, n)
			got, _ := os.ReadFile(p)
			if bytes.Equal(got, body) {
				continue
			}
			if write {
				if err := os.WriteFile(p, body, 0o644); err != nil {
					t.Fatal(err)
				}
				continue
			}
			t.Errorf("oracle/%s/%s differs from %s/%s: the oracle must be the release's own reader until the Go engine goes (PF_SYNC_ORACLE=1 re-copies)", c.oracle, n, c.source, n)
		}
	}
}
