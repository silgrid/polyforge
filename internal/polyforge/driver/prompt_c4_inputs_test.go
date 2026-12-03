package driver

// prompt_c4_inputs_test.go (polyforge#286 dev.28, PFTS plan-test R11): the
// prompt snapshots' inputs, written out as language-neutral JSON beside
// each snapshot (testdata/<name>.input.json), so an implementation in
// another language assembles the same prompt from the same facts and
// compares it with the same snapshot. The input is everything the
// dispatch's prompt is built from: the capsule tree before the dispatch
// (every file, capsule root normalized to <capsule>), the work item, the
// live agent language, the dispatch request (StepSpawn, field names as in
// Go) and the harness capability the runtime handed the prompt callback.
// PF_WRITE_PROMPT_GOLDEN=1 rewrites the input files with the snapshots;
// otherwise each test also pins its input file, so a fixture change that
// leaves the file stale is red here.

import (
	"bytes"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/spawn"
	"github.com/silgrid/polyforge/internal/polyforge/runtime"
)

// promptInputs is one snapshot's input document.
type promptInputs struct {
	Golden     string            `json:"golden"`
	Normalize  map[string]string `json:"normalize"`
	WorkItem   map[string]string `json:"work_item"`
	Language   string            `json:"language"`
	Spawn      StepSpawn         `json:"spawn"`
	Capability map[string]bool   `json:"capability"`
	Capsule    map[string]string `json:"capsule"`
}

// capsuleFiles reads every regular file under capDir (relative slash
// paths), the capsule root in a content normalized to <capsule>.
func capsuleFiles(t *testing.T, capDir string) map[string]string {
	t.Helper()
	out := map[string]string{}
	err := filepath.WalkDir(capDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.Type().IsRegular() {
			return nil
		}
		rel, err := filepath.Rel(capDir, p)
		if err != nil {
			return err
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		out[filepath.ToSlash(rel)] = strings.ReplaceAll(string(raw), capDir, "<capsule>")
		return nil
	})
	if err != nil {
		t.Fatalf("read the capsule inputs: %v", err)
	}
	return out
}

// assertPromptInputs writes (PF_WRITE_PROMPT_GOLDEN=1) or pins the input
// document of snapshot name: files is the capsule read before the
// dispatch, p the params the dispatch reached the runtime with.
func assertPromptInputs(t *testing.T, name string, ad *StepSpawnAdapter, files map[string]string, step StepSpawn, p runtime.SpawnParams) {
	t.Helper()
	lang := ""
	if ad.Language != nil {
		lang = ad.Language()
	}
	sub, _ := spawn.PiSubagents(p.Params)
	doc := promptInputs{
		Golden:    name,
		Normalize: map[string]string{"<capsule>": "the capsule root (the work item's capsule directory)"},
		WorkItem: map[string]string{"id": ad.WI.ID, "bundle_name": ad.WI.BundleName,
			"session_handle": ad.WI.SessionHandle},
		Language:   lang,
		Spawn:      step,
		Capability: map[string]bool{"pi_subagents": sub},
		Capsule:    files,
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(doc); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("testdata", strings.TrimSuffix(name, ".golden")+".input.json")
	if os.Getenv("PF_WRITE_PROMPT_GOLDEN") == "1" {
		if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("the prompt snapshot's input %s: %v (PF_WRITE_PROMPT_GOLDEN=1 writes it)", path, err)
	}
	if !bytes.Equal(buf.Bytes(), want) {
		t.Fatalf("the prompt snapshot's input differs from %s (PF_WRITE_PROMPT_GOLDEN=1 rewrites it):\n%s", path, buf.String())
	}
}
