package memory

import (
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
)

type env struct {
	db    *core.DB
	store *Store
	admin *core.AdminManager
	user  string
}

func newEnv(t *testing.T) *env {
	t.Helper()
	db, err := core.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	admin := core.NewAdminManager(db)
	u, err := admin.CreateUser("root", "root@example.com", "admin", "human")
	if err != nil {
		t.Fatalf("user: %v", err)
	}
	if _, err := admin.CreateProject(core.CreateProjectRequest{Name: "alpha"}, u.ID); err != nil {
		t.Fatalf("project: %v", err)
	}
	return &env{db: db, store: NewStore(db), admin: admin, user: u.ID}
}

func (e *env) create(t *testing.T, content string) *Entry {
	t.Helper()
	entry, err := e.store.Create(CreateRequest{
		Project: "alpha", Type: "experience.debug",
		Visibility: "project", Content: content,
	}, e.user)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	return entry
}

func TestFtsRoundTrip(t *testing.T) {
	e := newEnv(t)
	entry := e.create(t, "The trigram index finds arbitrary substrings like xyzzyplugh.")

	hits, err := e.store.SearchMode(MatchAll, nil, "xyzzyplugh", "", "", nil, 10, nil)
	if err != nil {
		t.Fatalf("search: %v", err)
	}
	if len(hits) != 1 || hits[0].ID != entry.ID {
		t.Fatalf("round trip miss: %+v", hits)
	}
	hits, err = e.store.SearchMode(MatchAll, nil, "zzyplu", "", "", nil, 10, nil)
	if err != nil || len(hits) != 1 {
		t.Fatalf("substring miss: %v %+v", err, hits)
	}
	hits, err = e.store.SearchMode(MatchAll, nil, "中", "", "", nil, 10, nil)
	if err != nil || len(hits) != 0 {
		// no CJK content yet
		t.Fatalf("short token on empty: %v %+v", err, hits)
	}
	e.create(t, "中文检索必须覆盖两字词。")
	hits, err = e.store.SearchMode(MatchAll, nil, "中文", "", "", nil, 10, nil)
	if err != nil || len(hits) != 1 {
		t.Fatalf("CJK 2-rune widening miss: %v %+v", err, hits)
	}
	hits, err = e.store.SearchMode(MatchAll, nil, "trigram", "experience.debug", "", nil, 10, nil)
	if err != nil || len(hits) != 1 {
		t.Fatalf("type filter: %v %+v", err, hits)
	}
	hits, err = e.store.SearchMode(MatchAll, nil, "trigram", "fact.other", "", nil, 10, nil)
	if err != nil || len(hits) != 0 {
		t.Fatalf("type filter should exclude: %v", hits)
	}

	content, err := e.store.Content(entry.ID)
	if err != nil {
		t.Fatalf("content: %v", err)
	}
	if !strings.Contains(string(content), "xyzzyplugh") {
		t.Fatalf("stored document stale: %s", content)
	}
	if !strings.HasPrefix(string(content), "---\n") {
		t.Fatalf("stored document missing frontmatter: %q", string(content)[:40])
	}

	if err := e.store.Redact(entry.ID); err != nil {
		t.Fatalf("redact: %v", err)
	}
	if _, err := e.store.Get(entry.ID); err == nil || err.(*APIError).Code != "MEM-404" {
		t.Fatalf("redacted entry still served: %v", err)
	}
	if hits, _ = e.store.SearchMode(MatchAll, nil, "xyzzyplugh", "", "", nil, 10, nil); len(hits) != 0 {
		t.Fatalf("redacted entry still searchable")
	}
}

func TestSearchTypePrefixFilter(t *testing.T) {
	e := newEnv(t)
	mk := func(memType string) {
		t.Helper()
		if _, err := e.store.Create(CreateRequest{
			Project: "alpha", Type: memType,
			Visibility: "project", Content: "the shared xylophone token",
		}, e.user); err != nil {
			t.Fatalf("create %s: %v", memType, err)
		}
	}
	mk("experience.debug")
	mk("experience.approach")
	mk("fact.note")
	mk("experience")

	types := func(hits []Entry) []string {
		out := make([]string, 0, len(hits))
		for _, h := range hits {
			out = append(out, h.Type)
		}
		return out
	}

	hits, err := e.store.SearchMode(MatchAll, nil, "xylophone", "experience.*", "", nil, 10, nil)
	if err != nil {
		t.Fatalf("search experience.*: %v", err)
	}
	got := types(hits)
	if len(got) != 2 {
		t.Fatalf("experience.* hits = %v, want the two experience.* types", got)
	}
	for _, ty := range got {
		if !strings.HasPrefix(ty, "experience.") {
			t.Fatalf("experience.* matched non-experience type %q", ty)
		}
	}

	hits, err = e.store.SearchMode(MatchAll, nil, "xylophone", "fact.*", "", nil, 10, nil)
	if err != nil {
		t.Fatalf("search fact.*: %v", err)
	}
	if got = types(hits); len(got) != 1 || got[0] != "fact.note" {
		t.Fatalf("fact.* hits = %v, want only fact.note", got)
	}

	hits, err = e.store.SearchMode(MatchAll, nil, "xylophone", "experience.debug", "", nil, 10, nil)
	if err != nil || len(hits) != 1 || hits[0].Type != "experience.debug" {
		t.Fatalf("exact hits = %+v err=%v, want only experience.debug", hits, err)
	}
	hits, err = e.store.SearchMode(MatchAll, nil, "xylophone", "experience", "", nil, 10, nil)
	if err != nil || len(hits) != 1 || hits[0].Type != "experience" {
		t.Fatalf("bare-type hits = %+v err=%v, want only the bare experience row", hits, err)
	}
}

func TestStoredDocumentReplayAndRedact(t *testing.T) {
	e := newEnv(t)
	key := "step-summary-1"
	body := "## Lesson\n\nthe step summary body\n---\nnot frontmatter\n"
	first, err := e.store.Create(CreateRequest{Project: "alpha", Type: "experience.wrap",
		Visibility: "project", Content: body, IdempotencyKey: &key}, e.user)
	if err != nil {
		t.Fatal(err)
	}
	doc, err := e.store.Content(first.ID)
	if err != nil {
		t.Fatal(err)
	}
	if Body(doc) != body || first.ContentSHA != shaHex(doc) || first.ContentLen != int64(len(doc)) {
		t.Fatalf("stored document %q does not match the row (%+v)", doc, first)
	}
	again, err := e.store.Create(CreateRequest{Project: "alpha", Type: "experience.wrap",
		Visibility: "project", Content: "a different replayed body", IdempotencyKey: &key}, e.user)
	if err != nil || again.ID != first.ID || again.ContentSHA != first.ContentSHA {
		t.Fatalf("replay = %+v (%v), want the original", again, err)
	}
	if replayed, err := e.store.Content(again.ID); err != nil || Body(replayed) != body {
		t.Fatalf("replayed body = %q (%v), want the original", Body(replayed), err)
	}
	if err := e.store.Redact(first.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := e.store.Content(first.ID); err == nil {
		t.Fatal("redacted entry served")
	}
	if err := e.store.Redact(first.ID); err == nil || err.(*APIError).Code != "MEM-409" {
		t.Fatalf("second redact = %v, want MEM-409", err)
	}
}

func TestIdempotentCreate(t *testing.T) {
	e := newEnv(t)
	key := "wrap-summary-1"
	e1, err := e.store.Create(CreateRequest{
		Project: "alpha", Type: "experience.debug", Visibility: "project",
		Content: "first write", IdempotencyKey: &key,
	}, e.user)
	if err != nil {
		t.Fatalf("first create: %v", err)
	}
	again, err := e.store.Create(CreateRequest{
		Project: "alpha", Type: "experience.debug", Visibility: "project",
		Content: "different content entirely", IdempotencyKey: &key,
	}, e.user)
	if err != nil {
		t.Fatalf("idempotent replay: %v", err)
	}
	if again.ID != e1.ID {
		t.Fatalf("idempotent replay created a new entry: %s vs %s", again.ID, e1.ID)
	}
	other := "other-owner"
	if _, err := e.store.Create(CreateRequest{
		Project: "alpha", Type: "experience.debug", Visibility: "project",
		Content: "x", IdempotencyKey: &key,
	}, other); err == nil || err.(*APIError).Reason != "IDEMPOTENCY_KEY_REUSED" {
		t.Fatalf("cross-owner key reuse not rejected: %v", err)
	}
}

func TestSearchOperatorTokensQuoted(t *testing.T) {
	e := newEnv(t)
	e.create(t, "Run the pre-commit hook before pushing.")
	e.create(t, "Unrelated note about trigram indexes.")
	e.create(t, `He said "quoted (paren) text" and a:b key.`)

	cases := []struct {
		q    string
		want int
	}{
		{"pre-commit", 1},
		{"a:b", 1},
		{"(paren)", 1},
		{`"quoted`, 1},
		{"unknown-token", 0},
		{`"(*)"`, 0},
		{"***", 0},
	}
	for _, c := range cases {
		hits, err := e.store.SearchMode(MatchAll, nil, c.q, "", "", nil, 10, nil)
		if err != nil {
			t.Fatalf("Search(%q): %v", c.q, err)
		}
		if len(hits) != c.want {
			t.Fatalf("Search(%q) = %d hits, want %d", c.q, len(hits), c.want)
		}
	}
}

func TestSearchFillsLimitPastFilteredCandidates(t *testing.T) {
	e := newEnv(t)
	for i := 0; i < 12; i++ {
		e.create(t, "needle filler")
	}
	keep := e.create(t, "needle keep, a longer body so it ranks below every filler entry in the trigram index")
	allowed := func(en *Entry) bool { return en.ID == keep.ID }
	hits, err := e.store.SearchMode(MatchAll, nil, "needle", "", "", nil, 1, allowed)
	if err != nil {
		t.Fatalf("search: %v", err)
	}
	if len(hits) != 1 || hits[0].ID != keep.ID {
		t.Fatalf("hits = %d, want the one allowed entry past the first candidate window", len(hits))
	}
}

// The second writer is the host that claimed the work item again after its first
// host was lost.
func TestIdempotentStepMemoryAcrossHosts(t *testing.T) {
	e := newEnv(t)
	wi, _, err := core.NewWIManager(e.db).CreateIdempotent(core.CreateRequest{Project: "alpha", Goal: "wrap me", Reporter: e.user})
	if err != nil {
		t.Fatal(err)
	}
	other, _, err := core.NewWIManager(e.db).CreateIdempotent(core.CreateRequest{Project: "alpha", Goal: "another", Reporter: e.user})
	if err != nil {
		t.Fatal(err)
	}
	writer, err := e.admin.CreateUser("writer", "writer@example.com", "writer", "human")
	if err != nil {
		t.Fatal(err)
	}
	key := "step:" + wi.ID + ":wrap:0"
	step, session := "step", "session"
	req := func(kind, work string) CreateRequest {
		return CreateRequest{Project: "alpha", Type: "experience.wrap", Visibility: "project", Content: "做了什么：收尾\n",
			IdempotencyKey: &key, WriterKind: &kind, WorkItemID: &work}
	}
	first, err := e.store.Create(req(step, wi.ID), e.user)
	if err != nil {
		t.Fatalf("first: %v", err)
	}
	again, err := e.store.Create(req(step, wi.ID), writer.ID)
	if err != nil || again.ID != first.ID {
		t.Fatalf("the other host's replay = %+v, %v; want %s", again, err, first.ID)
	}
	for _, r := range []CreateRequest{req(session, wi.ID), req(step, other.ID)} {
		if _, err := e.store.Create(r, writer.ID); err == nil || err.(*APIError).Reason != "IDEMPOTENCY_KEY_REUSED" {
			t.Fatalf("%s memory of %s under the key: %v, want IDEMPOTENCY_KEY_REUSED", *r.WriterKind, *r.WorkItemID, err)
		}
	}
}
