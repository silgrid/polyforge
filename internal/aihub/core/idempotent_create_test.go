package core

// carries: internal/aihub/core/workitem.go, internal/aihub/core/store.go

// idempotent_create_test.go: a create carrying an idempotency key files
// its work item once per project. Creates racing with one key file one
// work item and answer it to all of them; the same key in another project
// is another work item; a create without a key is unaffected; a malformed
// key is refused before anything is written.

import (
	"strings"
	"sync"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func TestIdempotentCreateFilesOnce(t *testing.T) {
	env := newEnv(t)
	if _, err := env.Admin.CreateProject(CreateProjectRequest{Name: "beta"}, env.UserID); err != nil {
		t.Fatal(err)
	}
	req := func(project, key string) CreateRequest {
		return CreateRequest{Project: project, Goal: "sweep", Reporter: env.UserID, IdempotencyKey: key}
	}
	before := countOf(t, env, `SELECT COUNT(*) FROM work_items`)

	// 16 racing creates with one key: one files, every one answers that work item
	const n = 16
	ids := make([]string, n)
	created := make([]bool, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			wi, c, err := env.WIs.CreateIdempotent(req("alpha", "butler:sweep:b1"))
			errs[i], created[i] = err, c
			if wi != nil {
				ids[i] = wi.ID
			}
		}(i)
	}
	close(start)
	wg.Wait()
	filed := 0
	for i := 0; i < n; i++ {
		if errs[i] != nil {
			t.Fatalf("create %d: %v", i, errs[i])
		}
		if ids[i] != ids[0] {
			t.Fatalf("create %d answered %s, create 0 %s: one key, one work item", i, ids[i], ids[0])
		}
		if created[i] {
			filed++
		}
	}
	if filed != 1 || countOf(t, env, `SELECT COUNT(*) FROM work_items`) != before+1 {
		t.Fatalf("%d creates said filed, %d rows added; want exactly one", filed, countOf(t, env, `SELECT COUNT(*) FROM work_items`)-before)
	}

	// the key is the project's; no key is no idempotency
	other, c, err := env.WIs.CreateIdempotent(req("beta", "butler:sweep:b1"))
	if err != nil || !c || other.ID == ids[0] {
		t.Fatalf("the same key in another project files its own: %v %v", c, err)
	}
	a, _ := env.WIs.Create(req("alpha", ""))
	b, _ := env.WIs.Create(req("alpha", ""))
	if a.ID == b.ID {
		t.Fatal("creates without a key must file one work item each")
	}

	// a malformed key writes nothing
	n0 := countOf(t, env, `SELECT COUNT(*) FROM work_items`)
	for _, bad := range []string{strings.Repeat("k", MaxIdempotencyKeyBytes+1), "two\nlines"} {
		if _, _, err := env.WIs.CreateIdempotent(req("alpha", bad)); !IsCode(err, api.ErrCoreBadInput) {
			t.Fatalf("key %q: %v, want CORE-400", bad[:4], err)
		}
	}
	if countOf(t, env, `SELECT COUNT(*) FROM work_items`) != n0 {
		t.Fatal("a refused create wrote a row")
	}
}

// TestOpenMaxCountsAfterTheReplay: the butler's create with open_max replays
// its key whatever the count (a rerun on another host or after a crash
// finds its work item); a new key is refused OPEN_LIMIT at the bound and
// writes nothing; a finished work item does not count; only the
// butler's create takes the bound.
func TestOpenMaxCountsAfterTheReplay(t *testing.T) {
	env := newEnv(t)
	req := func(key string) CreateRequest {
		return CreateRequest{Project: "alpha", Goal: "sweep " + key, Reporter: env.UserID, IdempotencyKey: key,
			Source: api.SourceButler, OpenMax: 1}
	}
	first, created, err := env.WIs.CreateIdempotent(req("b1"))
	if err != nil || !created {
		t.Fatalf("the first create: %v %v", created, err)
	}
	again, created, err := env.WIs.CreateIdempotent(req("b1"))
	if err != nil || created || again.ID != first.ID {
		t.Fatalf("the rerun with the same key must replay %s past the bound: %v %v", first.ID, created, err)
	}
	n := countOf(t, env, `SELECT COUNT(*) FROM work_items`)
	_, _, err = env.WIs.CreateIdempotent(req("b2"))
	if !IsCode(err, api.ErrCoreConflict) || ErrorReason(err) != "OPEN_LIMIT" {
		t.Fatalf("a new key at the bound: %v, want CORE-409 OPEN_LIMIT", err)
	}
	if countOf(t, env, `SELECT COUNT(*) FROM work_items`) != n {
		t.Fatal("a create refused at the bound wrote a row")
	}
	if _, err := env.DB.Exec(`UPDATE work_items SET status=?1 WHERE id=?2`, api.StatusCanceled, first.ID); err != nil {
		t.Fatal(err)
	}
	if _, created, err := env.WIs.CreateIdempotent(req("b2")); err != nil || !created {
		t.Fatalf("a finished work item no longer counts: %v %v", created, err)
	}
	for _, src := range []string{api.SourceHuman, api.SourceAI} {
		other := req("h1")
		other.Source = src
		if _, _, err := env.WIs.CreateIdempotent(other); !IsCode(err, api.ErrCoreBadInput) {
			t.Fatalf("open_max on a %s create: %v, want CORE-400", src, err)
		}
	}
}
