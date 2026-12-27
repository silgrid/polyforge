package memory

// carries: internal/aihub/memory/store.go, internal/aihub/memory/browse.go, internal/aihub/memory/w107_filter_test.go, docs/design/polyforge-vnext/06-memory-search.md

// w107_filter_test.go: the writer_kind filter also narrows the any-term
// mode, and no filter keeps every entry, the writerless one included. The
// keyword and browse filters and the refused value are
// server/w107_writer_test.go's.

import (
	"testing"
)

// w107SeedWriters seeds one memory per writer class plus one without a
// writer, all sharing one findable token, and answers their ids.
func w107SeedWriters(t *testing.T, e *env) (step, session, none string) {
	t.Helper()
	mk := func(kind, details string) string {
		t.Helper()
		body := `{"project":"alpha","type":"fact.note","visibility":"project",
			"content":"w107filter quokka body ` + kind + `"`
		if kind != "" {
			body += `,"writer_kind":"` + kind + `"`
			if details != "" {
				body += `,"writer_details":` + details
			}
		}
		body += `}`
		served, err := w107Create(t, e, body)
		if err != nil {
			t.Fatalf("seed %s: %v", kind, err)
		}
		return served["id"].(string)
	}
	return mk("step", `{"work_item":"wi_107","step":"build","attempt":1}`),
		mk("session", ""), mk("", "")
}

func TestMemorySearchFiltersWriterKind(t *testing.T) {
	e := newEnv(t)
	step, _, none := w107SeedWriters(t, e)

	hits, err := e.store.SearchMode(MatchAny, nil, "quokka w107filter", "", "step", nil, 50, nil)
	if err != nil {
		t.Fatalf("any-mode filter: %v", err)
	}
	if len(hits) != 1 || hits[0].ID != step {
		t.Fatalf("any-mode writer_kind=step = %d hits, want exactly the step row", len(hits))
	}
	hits, err = e.store.SearchMode(MatchAll, nil, "quokka", "", "", nil, 50, nil)
	if err != nil {
		t.Fatalf("keyword unfiltered: %v", err)
	}
	if len(hits) != 3 || !containsIDs(hits, none) {
		t.Fatalf("keyword without a writer filter = %d hits, want all three, the writerless row among them", len(hits))
	}
	if items, _, _ := e.store.Browse(nil, "", "", "", "", nil, 20, nil); len(items) != 3 {
		t.Fatalf("browse without a writer filter = %d items, want all three", len(items))
	}
}
