// carries: internal/aihub/memory/browse.go, internal/aihub/memory/browse_test.go, docs/design/polyforge-vnext/06-memory-search.md

package memory

// browse_test.go: the store's browse mode — the past-end cursor, the
// type/tag/visibility/project filters, the empty-readable-set
// short-circuit, the total and the order of tied timestamps. Sort orders,
// page walks and refused cursors are server/memory_browse_test.go's.

import (
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
)

// browseAll is the permissive visibility predicate (an unscoped admin).
func browseAll(*Entry) bool { return true }

func (e *env) browseEntry(t *testing.T, typ, title, content string, tags []string, visibility string) *Entry {
	t.Helper()
	entry, err := e.store.Create(CreateRequest{
		Project: "alpha", Type: typ, Title: &title, Visibility: visibility,
		Content: content, Tags: tags,
	}, e.user)
	if err != nil {
		t.Fatalf("create %s: %v", title, err)
	}
	return entry
}

// A cursor pointing past the last entry (everything after it was redacted)
// answers an empty page with no cursor. Malformed and wrong-sort cursors are
// server/memory_browse_test.go's.
func TestBrowseCursorEdgeCases(t *testing.T) {
	e := newEnv(t)
	ids := make([]string, 5)
	for i := range ids {
		ids[i] = e.browseEntry(t, "fact.note", "cursor", "cursor body", nil, "project").ID
	}
	_, pastEnd, err := e.store.Browse(nil, "", "", "", "", nil, 1, browseAll)
	if err != nil || pastEnd == "" {
		t.Fatalf("setup page: cursor %q, err %v", pastEnd, err)
	}
	for _, id := range ids {
		if err := e.store.Redact(id); err != nil {
			t.Fatalf("redact %s: %v", id, err)
		}
	}
	items, next, err := e.store.Browse(nil, "", pastEnd, "", "", nil, 2, browseAll)
	if err != nil {
		t.Fatalf("past-end browse: %v", err)
	}
	if len(items) != 0 || next != "" {
		t.Fatalf("past-end page = %d items cursor %q, want an empty page with no cursor", len(items), next)
	}
}

func TestBrowseFiltersTypeTagsVisibilityAndProjects(t *testing.T) {
	e := newEnv(t)
	beta := seedBeta(t, e)
	kept := e.browseEntry(t, "experience.wrap", "kept", "gate body", []string{"a", "b"}, "project")
	e.browseEntry(t, "experience.debug", "wrong-tag", "gate body", []string{"a"}, "project")
	e.browseEntry(t, "fact.decision", "wrong-type", "gate body", []string{"a", "b"}, "project")
	private := e.browseEntry(t, "experience.wrap", "private", "gate body", []string{"a", "b"}, "private")
	otherOwner := e.browseEntry(t, "experience.wrap", "foreign", "gate body", []string{"a", "b"}, "project")
	if _, err := e.db.Exec(`UPDATE memories SET project_id=?1 WHERE id=?2`,
		beta, otherOwner.ID); err != nil {
		t.Fatalf("foreign project: %v", err)
	}

	// type prefix + every-tag AND + the readable-set narrowing.
	items, _, err := e.store.Browse([]string{alphaID(t, e)}, "", "", "experience.*", "", []string{"a", "b"}, 20, browseAll)
	if err != nil {
		t.Fatalf("browse: %v", err)
	}
	if len(items) != 2 || !containsIDs(items, kept.ID, private.ID) {
		t.Fatalf("type+tags browse = %v, want %s and %s (the private one keeps its visibility tier for the predicate)",
			entryIDs(items), kept.ID, private.ID)
	}
	// The visibility predicate (the server layer's memVisible) drops the
	// private entry for a non-owner non-admin caller.
	visible := func(en *Entry) bool { return en.Visibility != "private" }
	items, _, err = e.store.Browse([]string{alphaID(t, e)}, "", "", "experience.*", "", []string{"a", "b"}, 20, visible)
	if err != nil {
		t.Fatalf("browse: %v", err)
	}
	if len(items) != 1 || items[0].ID != kept.ID {
		t.Fatalf("visibility browse = %v, want %s only", entryIDs(items), kept.ID)
	}
	// An exact type match and the * wildcard.
	if items, _, _ = e.store.Browse(nil, "", "", "*", "", nil, 20, browseAll); len(items) != 5 {
		t.Fatalf("type=* browse = %d items, want every type (the foreign entry included: nil projects = all)", len(items))
	}
	// An unreadable project narrows to nothing: the empty readable set
	// answers an empty page without a candidate query.
	items, next, err := e.store.Browse([]string{}, "", "", "", "", nil, 20, browseAll)
	if err != nil || len(items) != 0 || next != "" {
		t.Fatalf("empty readable set = %d items cursor %q err %v, want an empty page", len(items), next, err)
	}
}

func containsIDs(items []Entry, want ...string) bool {
	set := map[string]bool{}
	for _, it := range items {
		set[it.ID] = true
	}
	for _, w := range want {
		if !set[w] {
			return false
		}
	}
	return true
}

// seedBeta creates project beta and answers its id (foreign-project
// candidates).
func seedBeta(t *testing.T, e *env) string {
	t.Helper()
	p, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "beta"}, e.user)
	if err != nil {
		t.Fatalf("create beta: %v", err)
	}
	return p.ID
}

func alphaID(t *testing.T, e *env) string {
	t.Helper()
	var id string
	if err := e.db.QueryRow(`SELECT id FROM projects WHERE name='alpha'`).Scan(&id); err != nil {
		t.Fatalf("alpha id: %v", err)
	}
	return id
}

// TestBrowseTotalCountsTheVisibleWalk: the total is the
// size of the whole walk under the same narrowing as the page — not the
// page length — and an entry the visibility predicate hides is never
// counted (no leak through a count).
func TestBrowseTotalCountsTheVisibleWalk(t *testing.T) {
	e := newEnv(t)
	beta := seedBeta(t, e)
	for i := 0; i < 3; i++ {
		e.browseEntry(t, "experience.wrap", "kept", "total body", []string{"a", "b"}, "project")
	}
	e.browseEntry(t, "experience.debug", "wrong-tag", "total body", []string{"a"}, "project")
	e.browseEntry(t, "fact.decision", "wrong-type", "total body", []string{"a", "b"}, "project")
	e.browseEntry(t, "experience.wrap", "private", "total body", []string{"a", "b"}, "private")
	foreign := e.browseEntry(t, "experience.wrap", "foreign", "total body", []string{"a", "b"}, "project")
	if _, err := e.db.Exec(`UPDATE memories SET project_id=?1 WHERE id=?2`, beta, foreign.ID); err != nil {
		t.Fatalf("foreign project: %v", err)
	}
	alpha := []string{alphaID(t, e)}

	page, _, err := e.store.Browse(alpha, "", "", "experience.*", "", []string{"a", "b"}, 2, browseAll)
	if err != nil || len(page) != 2 {
		t.Fatalf("page = %d items, err %v; want a 2-row page", len(page), err)
	}
	for _, tc := range []struct {
		name     string
		projects []string
		memType  string
		tags     []string
		allowed  func(*Entry) bool
		want     int
	}{
		{"narrowed walk, admin", alpha, "experience.*", []string{"a", "b"}, browseAll, 4},
		{"private hidden from the caller", alpha, "experience.*", []string{"a", "b"}, func(en *Entry) bool { return en.Visibility != "private" }, 3},
		{"every project, every type", nil, "*", nil, browseAll, 7},
		{"nothing readable", []string{}, "", nil, browseAll, 0},
	} {
		got, err := e.store.BrowseTotal(tc.projects, tc.memType, "", tc.tags, tc.allowed)
		if err != nil || got != tc.want {
			t.Fatalf("%s: total = %d (err %v), want %d", tc.name, got, err, tc.want)
		}
	}
}

// TestBrowseTiedTimestampsKeepCreationOrder: entries
// whose sort key is identical — the same instant, the shape a slow
// machine produces when several creates land in one millisecond — list
// in a deterministic order, the most recently created first, under both
// sorts and across a keyset walk whose page boundaries fall inside the
// tie. Ten tied entries make a pass by luck (ids are random) a
// one-in-10! event.
func TestBrowseTiedTimestampsKeepCreationOrder(t *testing.T) {
	e := newEnv(t)
	const tied = "2026-11-08T00:00:00.123456789Z"
	created := make([]string, 10)
	for i := range created {
		created[i] = e.browseEntry(t, "fact.note", "tied", "tied body", nil, "project").ID
	}
	if _, err := e.db.Exec(`UPDATE memories SET created_at=?1, updated_at=?1`, tied); err != nil {
		t.Fatalf("tie the timestamps: %v", err)
	}
	want := make([]string, len(created))
	for i, id := range created {
		want[len(created)-1-i] = id
	}
	for _, sort := range []string{"", "created"} {
		items, _, err := e.store.Browse(nil, sort, "", "", "", nil, 20, browseAll)
		if err != nil {
			t.Fatalf("browse sort=%q: %v", sort, err)
		}
		if got := strings.Join(entryIDs(items), ","); got != strings.Join(want, ",") {
			t.Fatalf("sort=%q tied order = %s, want newest-created first %s", sort, got, strings.Join(want, ","))
		}
		walked := []string{}
		after := ""
		for {
			page, next, err := e.store.Browse(nil, sort, after, "", "", nil, 3, browseAll)
			if err != nil {
				t.Fatalf("walk sort=%q after %q: %v", sort, after, err)
			}
			walked = append(walked, entryIDs(page)...)
			if next == "" {
				break
			}
			after = next
		}
		if got := strings.Join(walked, ","); got != strings.Join(want, ",") {
			t.Fatalf("sort=%q tied walk in pages of 3 = %s, want %s", sort, got, strings.Join(want, ","))
		}
	}
}
