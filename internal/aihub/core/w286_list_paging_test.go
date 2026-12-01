package core

// w286_list_paging_test.go (polyforge#286): the work-item list pages
// behind an opaque cursor — a keyset walk on (created_at, id), both fixed
// at create. The edges (an empty list, a page exactly full, the last page),
// a walk while rows are created, cancelled and edited (every row that
// existed at the start listed exactly once, none twice), the filters on
// every page, a created_at tie split across pages, and the cursors List
// did not issue (refused CORE-400).

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

// w286Walk pages through f with the given page size and answers every
// row's id in walk order and the page sizes.
func w286Walk(t *testing.T, env *testEnv, f ListFilters, size int, between func(page int)) ([]string, []int) {
	t.Helper()
	var ids []string
	var sizes []int
	f.Limit = size
	for page := 0; ; page++ {
		items, next, err := env.WIs.List(f)
		if err != nil {
			t.Fatalf("page %d: %v", page, err)
		}
		sizes = append(sizes, len(items))
		for _, it := range items {
			ids = append(ids, it.ID)
		}
		if next == "" {
			return ids, sizes
		}
		if page > 100 {
			t.Fatal("the walk does not end")
		}
		if between != nil {
			between(page)
		}
		f.After = next
	}
}

func w286IDs(t *testing.T, env *testEnv, f ListFilters) []string {
	t.Helper()
	items, next, err := env.WIs.List(f)
	if err != nil || next != "" {
		t.Fatalf("full list: %v next=%q", err, next)
	}
	var ids []string
	for _, it := range items {
		ids = append(ids, it.ID)
	}
	return ids
}

func TestW286ListPagingEdges(t *testing.T) {
	env := newEnv(t)
	items, next, err := env.WIs.List(ListFilters{Project: "alpha", Limit: 3})
	if err != nil || len(items) != 0 || next != "" {
		t.Fatalf("empty list: %d rows, next %q, %v", len(items), next, err)
	}
	for i := 0; i < 3; i++ {
		mustCreateWI(t, env, "row", nil, "")
	}
	// A page exactly full is the last one: no probe row, no cursor.
	if items, next, err = env.WIs.List(ListFilters{Project: "alpha", Limit: 3}); err != nil || len(items) != 3 || next != "" {
		t.Fatalf("exactly full: %d rows, next %q, %v", len(items), next, err)
	}
	mustCreateWI(t, env, "row", nil, "")
	if items, next, err = env.WIs.List(ListFilters{Project: "alpha", Limit: 3}); err != nil || len(items) != 3 || next == "" {
		t.Fatalf("one past full: %d rows, next %q, %v", len(items), next, err)
	}
	last, lastNext, err := env.WIs.List(ListFilters{Project: "alpha", Limit: 3, After: next})
	if err != nil || len(last) != 1 || lastNext != "" {
		t.Fatalf("the last page: %d rows, next %q, %v", len(last), lastNext, err)
	}
	full := w286IDs(t, env, ListFilters{Project: "alpha"})
	if last[0].ID != full[3] || items[0].ID != full[0] {
		t.Fatalf("the pages are not the list's order: %v / %s,%s", full, items[0].ID, last[0].ID)
	}
	// A cursor past the last row answers the empty last page.
	tail := encodeListCursor(last[0].CreatedAt, last[0].ID)
	if rows, n, err := env.WIs.List(ListFilters{Project: "alpha", After: tail}); err != nil || len(rows) != 0 || n != "" {
		t.Fatalf("after the last row: %d rows, next %q, %v", len(rows), n, err)
	}
	// Without a cursor and a limit the list is the one it always was.
	if ids := w286IDs(t, env, ListFilters{Project: "alpha"}); strings.Join(ids, ",") != strings.Join(full, ",") || len(ids) != 4 {
		t.Fatalf("the plain list changed: %v", ids)
	}
}

// TestW286ListPagingConcurrentChanges: rows created, cancelled and edited
// between pages neither repeat nor drop any row of the walk's start; the
// created ones sort before the cursor and lead the next walk.
func TestW286ListPagingConcurrentChanges(t *testing.T) {
	env := newEnv(t)
	for i := 0; i < 7; i++ {
		mustCreateWI(t, env, "start row", nil, "")
	}
	start := w286IDs(t, env, ListFilters{Project: "alpha"})
	var created []string
	got, sizes := w286Walk(t, env, ListFilters{Project: "alpha"}, 2, func(page int) {
		created = append(created, mustCreateWI(t, env, "created mid-walk", nil, ""))
		// one row not yet listed and one already listed change status
		// and content (updated_at moves; created_at does not).
		if _, err := env.WIs.Cancel(start[len(start)-1-page], env.UserID, api.CancelRequest{}); err != nil {
			t.Fatalf("cancel: %v", err)
		}
		if _, err := env.WIs.Patch(start[page], map[string]json.RawMessage{"goal": json.RawMessage(`"edited mid-walk"`)}, env.UserID); err != nil {
			t.Fatalf("patch: %v", err)
		}
	})
	if strings.Join(got, ",") != strings.Join(start, ",") {
		t.Fatalf("the walk = %v (pages %v), want every starting row once in order %v", got, sizes, start)
	}
	next := w286IDs(t, env, ListFilters{Project: "alpha"})
	for i := range created {
		if next[i] != created[len(created)-1-i] {
			t.Fatalf("the rows created mid-walk lead the next walk: %v (created %v)", next, created)
		}
	}
}

// TestW286ListPagingFilters: the status, bundle and attr filters hold on
// every page; a walk equals the filtered list; a created_at tie splits
// across pages by id.
func TestW286ListPagingFilters(t *testing.T) {
	env := newEnv(t)
	develop := "develop"
	for i := 0; i < 9; i++ {
		req := CreateRequest{Project: "alpha", Goal: "f", Reporter: env.UserID, Priority: api.PriorityNormal}
		if i%2 == 0 {
			req.BundleName = &develop
			req.Attrs = map[string]any{"split": map[string]any{"unit": "u"}}
		}
		wi, err := env.WIs.Create(req)
		if err != nil {
			t.Fatal(err)
		}
		if i%3 == 0 {
			if _, err := env.WIs.Cancel(wi.ID, env.UserID, api.CancelRequest{}); err != nil {
				t.Fatal(err)
			}
		}
	}
	attrs, err := ParseAttrFilters([]string{"split.unit:u"})
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range []ListFilters{
		{Project: "alpha", Status: api.StatusQueued},
		{Project: "alpha", Bundle: develop},
		{Project: "alpha", Bundle: develop, Attrs: attrs, Status: api.StatusQueued},
	} {
		want := w286IDs(t, env, f)
		got, _ := w286Walk(t, env, f, 2, nil)
		if len(want) == 0 || strings.Join(got, ",") != strings.Join(want, ",") {
			t.Fatalf("filters %+v: walk %v, list %v", f, got, want)
		}
	}

	// A tie: three rows sharing one created_at list by id, and a page
	// boundary inside the tie loses and repeats nothing.
	all := w286IDs(t, env, ListFilters{Project: "alpha"})
	if _, err := env.DB.Exec(`UPDATE work_items SET created_at='2030-01-01T00:00:00Z' WHERE id IN (?,?,?)`, all[2], all[3], all[4]); err != nil {
		t.Fatal(err)
	}
	tied := w286IDs(t, env, ListFilters{Project: "alpha"})
	got, _ := w286Walk(t, env, ListFilters{Project: "alpha"}, 2, nil)
	if strings.Join(got, ",") != strings.Join(tied, ",") || len(got) != len(all) {
		t.Fatalf("a tie across pages: walk %v, list %v", got, tied)
	}
	if !(tied[0] > tied[1] && tied[1] > tied[2]) {
		t.Fatalf("tied rows list by id descending: %v", tied[:3])
	}
}

func TestW286ListPagingRefusesForeignCursors(t *testing.T) {
	env := newEnv(t)
	mustCreateWI(t, env, "row", nil, "")
	enc := func(s string) string { return base64.RawURLEncoding.EncodeToString([]byte(s)) }
	for _, c := range []string{
		"not-base64!",
		enc("2|2026-01-01T00:00:00Z|3"),         // the console's work-item cursor
		enc("2|updated|2026-01-01T00:00:00Z|7"), // the memory browse cursor
		enc("wil1|yesterday|wi_x"),              // not a timestamp
		enc("wil1|2026-01-01T00:00:00Z|mem_x"),  // not a work-item id
		enc("wil0|2026-01-01T00:00:00Z|wi_x"),   // another version
	} {
		_, _, err := env.WIs.List(ListFilters{Project: "alpha", After: c})
		var ae *api.Error
		if !errors.As(err, &ae) || ae.Code != api.ErrCoreBadInput {
			t.Fatalf("cursor %q: %v, want CORE-400", c, err)
		}
	}
}
