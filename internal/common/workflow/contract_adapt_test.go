package workflow_test

// contract_adapt_test.go: the contract adapters against
// conformance/tables/contract-adapt-vectors.json, the table the TS loader
// reads too: a lane of an earlier contract loads as its current-contract
// twin does and records how it was adapted; a contract outside the window
// is refused. TestRegistryGoldenPinsTheVersion holds the window to its
// adapters and vectors (adapterWindowGaps).

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
)

const adaptVectors = "../../../conformance/tables/contract-adapt-vectors.json"

type adaptTable struct {
	Shared map[string]string `json:"shared"`
	Adapt  []struct {
		Name  string   `json:"name"`
		From  int      `json:"from"`
		Lane  string   `json:"lane"`
		Want  string   `json:"want"`
		Notes []string `json:"notes"`
	} `json:"adapt"`
	Refuse []struct {
		Name string `json:"name"`
		Lane string `json:"lane"`
		Code string `json:"code"`
	} `json:"refuse"`
}

func readAdaptTable(t *testing.T) adaptTable {
	t.Helper()
	raw, err := os.ReadFile(adaptVectors)
	if err != nil {
		t.Fatal(err)
	}
	var tab adaptTable
	if err := json.Unmarshal(raw, &tab); err != nil {
		t.Fatal(err)
	}
	return tab
}

func loadAdaptYAML(t *testing.T, tab adaptTable, yaml string) (*workflow.Lane, []workflow.ContractError) {
	t.Helper()
	root := t.TempDir()
	for rel, text := range tab.Shared {
		p := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	dir := filepath.Join(root, "lane")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, workflow.WorkflowFile), []byte(yaml), 0o644); err != nil {
		t.Fatal(err)
	}
	return workflow.Load(dir)
}

// laneShape is the lane as encoding/json writes it, its directories,
// declared contract and adapted record left out.
func laneShape(t *testing.T, l *workflow.Lane) string {
	t.Helper()
	c := *l
	c.Dir, c.Shared, c.Contract, c.Adapted = "", "", 0, nil
	b, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func defectTexts(errs []workflow.ContractError) []string {
	var out []string
	for _, e := range errs {
		out = append(out, fmt.Sprintf("%s %s: %s", e.Code, e.Path, e.Msg))
	}
	return out
}

func TestContractAdaptVectors(t *testing.T) {
	tab := readAdaptTable(t)
	for _, v := range tab.Adapt {
		got, gotErrs := loadAdaptYAML(t, tab, v.Lane)
		want, wantErrs := loadAdaptYAML(t, tab, v.Want)
		if got == nil || want == nil {
			t.Fatalf("%s: a lane does not read", v.Name)
		}
		if g, w := laneShape(t, got), laneShape(t, want); g != w {
			t.Errorf("%s: the adapted lane\n%s\nwant its twin\n%s", v.Name, g, w)
		}
		if g, w := defectTexts(gotErrs), defectTexts(wantErrs); !reflect.DeepEqual(g, w) {
			t.Errorf("%s: defects %v, want %v", v.Name, g, w)
		}
		if a := got.Adapted; a == nil || a.From != v.From || !reflect.DeepEqual(a.Notes, v.Notes) || got.Contract != v.From {
			t.Errorf("%s: contract %d adapted %+v, want from %d with the table's notes", v.Name, got.Contract, a, v.From)
		}
		if want.Adapted != nil {
			t.Errorf("%s: the current twin records an adaptation", v.Name)
		}
	}
	for _, v := range tab.Refuse {
		_, errs := loadAdaptYAML(t, tab, v.Lane)
		if len(errs) != 1 || errs[0].Code != v.Code {
			t.Errorf("%s: defects %v, want one %s", v.Name, errs, v.Code)
		}
	}
}

// adapterWindowGaps answers every version of [MinContractVersion,
// ContractVersion) without its adapter or an adapt vector, and every
// adapter outside the window.
func adapterWindowGaps(t *testing.T) []string {
	tab := readAdaptTable(t)
	var gaps []string
	if workflow.MinContractVersion != workflow.ContractVersion-1 {
		gaps = append(gaps, fmt.Sprintf("MinContractVersion %d: the window keeps the current version and the one before it", workflow.MinContractVersion))
	}
	for v := workflow.MinContractVersion; v < workflow.ContractVersion; v++ {
		found := false
		for _, a := range workflow.ContractAdapters {
			found = found || (a.From == v && a.To == v+1)
		}
		if !found {
			gaps = append(gaps, fmt.Sprintf("no adapter from contract %d (contract_adapt.go, contract-adapt.ts)", v))
		}
		found = false
		for _, x := range tab.Adapt {
			found = found || x.From == v
		}
		if !found {
			gaps = append(gaps, fmt.Sprintf("no adapt vector from contract %d (%s)", v, adaptVectors))
		}
	}
	for _, a := range workflow.ContractAdapters {
		if a.From < workflow.MinContractVersion {
			gaps = append(gaps, fmt.Sprintf("the adapter from contract %d is outside the window: delete it", a.From))
		}
	}
	return gaps
}
