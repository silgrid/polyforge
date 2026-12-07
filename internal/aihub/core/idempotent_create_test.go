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

func idemCount(t *testing.T, env *testEnv) int {
	t.Helper()
	var n int
	if err := env.DB.QueryRow(`SELECT COUNT(*) FROM work_items`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestIdempotentCreateFilesOnce(t *testing.T) {
	env := newEnv(t)
	if _, err := env.Admin.CreateProject(CreateProjectRequest{Name: "beta"}, env.UserID); err != nil {
		t.Fatal(err)
	}
	req := func(project, key string) CreateRequest {
		return CreateRequest{Project: project, Goal: "sweep", Reporter: env.UserID, IdempotencyKey: key}
	}
	before := idemCount(t, env)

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
			wi, c, err := env.WIs.CreateIdempotent(req("alpha", "schedule:sweep:b1"))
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
	if filed != 1 || idemCount(t, env) != before+1 {
		t.Fatalf("%d creates said filed, %d rows added; want exactly one", filed, idemCount(t, env)-before)
	}

	// the key is the project's; no key is no idempotency
	other, c, err := env.WIs.CreateIdempotent(req("beta", "schedule:sweep:b1"))
	if err != nil || !c || other.ID == ids[0] {
		t.Fatalf("the same key in another project files its own: %v %v", c, err)
	}
	a, _ := env.WIs.Create(req("alpha", ""))
	b, _ := env.WIs.Create(req("alpha", ""))
	if a.ID == b.ID {
		t.Fatal("creates without a key must file one work item each")
	}

	// a malformed key writes nothing
	n0 := idemCount(t, env)
	for _, bad := range []string{strings.Repeat("k", MaxIdempotencyKeyBytes+1), "two\nlines"} {
		if _, _, err := env.WIs.CreateIdempotent(req("alpha", bad)); !IsCode(err, api.ErrCoreBadInput) {
			t.Fatalf("key %q: %v, want CORE-400", bad[:4], err)
		}
	}
	if idemCount(t, env) != n0 {
		t.Fatal("a refused create wrote a row")
	}
}

// TestOpenMaxCountsAfterTheReplay: a schedule's create with open_max replays
// its key whatever the count (a rerun on another host or after a crash
// finds its work item); a new key is refused OPEN_LIMIT at the bound and
// writes nothing; a finished work item no longer counts; only a
// schedule's create takes the bound.
func TestOpenMaxCountsAfterTheReplay(t *testing.T) {
	env := newEnv(t)
	req := func(key string) CreateRequest {
		return CreateRequest{Project: "alpha", Goal: "sweep " + key, Reporter: env.UserID, IdempotencyKey: key,
			Source: "schedule:sweep", OpenMax: 1}
	}
	first, created, err := env.WIs.CreateIdempotent(req("b1"))
	if err != nil || !created {
		t.Fatalf("the first create: %v %v", created, err)
	}
	again, created, err := env.WIs.CreateIdempotent(req("b1"))
	if err != nil || created || again.ID != first.ID {
		t.Fatalf("the rerun with the same key must replay %s past the bound: %v %v", first.ID, created, err)
	}
	n := idemCount(t, env)
	_, _, err = env.WIs.CreateIdempotent(req("b2"))
	if !IsCode(err, api.ErrCoreConflict) || ErrorReason(err) != "OPEN_LIMIT" {
		t.Fatalf("a new key at the bound: %v, want CORE-409 OPEN_LIMIT", err)
	}
	if idemCount(t, env) != n {
		t.Fatal("a create refused at the bound wrote a row")
	}
	other := req("o1")
	other.Source = "schedule:other"
	if _, created, err := env.WIs.CreateIdempotent(other); err != nil || !created {
		t.Fatalf("another schedule's bound is its own: %v %v", created, err)
	}
	if _, err := env.DB.Exec(`UPDATE work_items SET status=?1 WHERE id=?2`, api.StatusCanceled, first.ID); err != nil {
		t.Fatal(err)
	}
	if _, created, err := env.WIs.CreateIdempotent(req("b2")); err != nil || !created {
		t.Fatalf("a finished work item no longer counts: %v %v", created, err)
	}
	human := req("h1")
	human.Source = api.SourceHuman
	if _, _, err := env.WIs.CreateIdempotent(human); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("open_max on a human's create: %v, want CORE-400", err)
	}
}
