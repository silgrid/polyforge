// carries: workflows/integrate/**, internal/contracttest/pf356_integrate_asks_no_one_contract_test.go

package test

// pf356_integrate_asks_no_one_contract_test.go: the integration lane asks
// no one. No step definition, skill or narrative of workflows/integrate/
// tells an agent to `pf step ask`, no step declares `protected_stop` (the
// key is a human stop's), and the lane declares no `exclusive` (batches of
// different branches run side by side; one per branch is collect's rule).
// A red the batch does not repair in place is handed over as fix tickets.
//
// Run (targeted): GOWORK=off go test ./internal/contracttest/ -run '^TestPF356' -count=1

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

func TestPF356IntegrateLaneAsksNoOne(t *testing.T) {
	root := filepath.Join(v1Root(t), "workflows", "integrate")
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(v1Root(t), p)
		if strings.Contains(string(raw), "pf step ask") {
			t.Errorf("%s names `pf step ask`: the integration lane asks no one", rel)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(root, "workflow.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Exclusive *bool `yaml:"exclusive"`
		Steps     []struct {
			ID            string `yaml:"id"`
			ProtectedStop *bool  `yaml:"protected_stop"`
		} `yaml:"steps"`
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("workflows/integrate/workflow.yaml: %v", err)
	}
	if doc.Exclusive != nil {
		t.Errorf("workflows/integrate/workflow.yaml declares exclusive: one batch per branch is collect's rule, branches run side by side")
	}
	for _, s := range doc.Steps {
		if s.ProtectedStop != nil {
			t.Errorf("workflows/integrate/workflow.yaml: step %s declares protected_stop, a human stop's key", s.ID)
		}
	}
}
