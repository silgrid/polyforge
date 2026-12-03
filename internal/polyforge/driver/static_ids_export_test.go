package driver

// static_ids_export_test.go (polyforge#286 dev.28, PFTS plan-test R11):
// static_ids_test.go's in-code table — the literals that only coincide
// with a shipped lane name or step id (invariant ⑥), each with what it
// names — written out as JSON
// (testdata/static_ids_coincidences.json) for the dev.29 rewrite's own
// scan of its sources. The keys are "<package dir>/<file>:<literal>" of
// the Go tree; a reimplementation maps them onto its own files.
// PF_WRITE_STATIC_IDS=1 rewrites the file; otherwise it is pinned.

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestR11StaticIDTablesAreExported(t *testing.T) {
	doc := struct {
		Invariant    string            `json:"invariant"`
		IDs          string            `json:"ids"`
		Coincidences map[string]string `json:"coincidences"`
	}{
		Invariant:    "workflow contract §13.1 ⑥: no execution-plane or CLI code branches on a shipped lane name or step id; a string literal equal to one is a defect unless listed here with what it names",
		IDs:          "every shipped lane's name and step ids: the lane directories under workflows/ (their workflow.yaml name and steps[].id)",
		Coincidences: coincidences,
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(doc); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("testdata", "static_ids_coincidences.json")
	if os.Getenv("PF_WRITE_STATIC_IDS") == "1" {
		if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%s: %v (PF_WRITE_STATIC_IDS=1 writes it)", path, err)
	}
	if !bytes.Equal(buf.Bytes(), want) {
		t.Fatalf("the static-id tables differ from %s (PF_WRITE_STATIC_IDS=1 rewrites it):\n%s", path, buf.String())
	}
}
