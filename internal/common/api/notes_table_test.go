package api

// notes_table_test.go: the AIHub's run-note words agree with
// conformance/tables/run-notes.json (the host side reads the same table).

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestNoteWordsMatchTheTable(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "conformance", "tables", "run-notes.json"))
	if err != nil {
		t.Fatal(err)
	}
	var table struct {
		Kinds  []string `json:"kinds"`
		States []string `json:"states"`
		Marks  []string `json:"marks"`
		Bases  []string `json:"resolved_bases"`
	}
	if err := json.Unmarshal(raw, &table); err != nil {
		t.Fatal(err)
	}
	for name, c := range map[string][2][]string{
		"kinds":  {NoteKinds, table.Kinds},
		"states": {NoteStates, table.States},
		"marks":  {NoteMarks, table.Marks},
		"bases":  {{NoteBasisReporter, NoteBasisMaintainer, NoteBasisAdmin}, table.Bases},
	} {
		if !slices.Equal(c[0], c[1]) {
			t.Errorf("%s: Go %v, table %v", name, c[0], c[1])
		}
	}
}
