package aihub

// snapshot_window_test.go — polyforge#286 review G-3: between restore's
// two renames (D → Q, D.restore → D) the data dir D does not exist.
//
//   - an opener of D (the server, `pf aihub init`) that comes while D is
//     gone — a restore killed between the renames, or one running beside
//     it (`pf supervise --with-aihub` relaunching a crash-looping hub, a
//     user's own `pf aihub`) — never creates a store at D: it is refused
//     aihub-restore-interrupted and the same restore command finishes;
//   - an opener racing a live restore (one that already holds D's
//     service.lock) never lands between the renames: the restore
//     completes and D is the snapshot's data;
//   - the swap lock on D's parent holds an opener back until the
//     restore's renames are done.

import (
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestAihubRestoreWindow(t *testing.T) {
	if os.Getenv("PF_AIHUB_CRASH_DIR") != "" {
		t.Skip("the child runs TestAihubCrashChild only")
	}

	t.Run("after a kill -9 between the renames no opener creates a store at D", func(t *testing.T) {
		w := newRestoreWorld(t)
		crashChild(t, crashRestoreAside, "restore", w.dir, w.snap, w.aside)
		if _, err := os.Lstat(w.dir); !os.IsNotExist(err) {
			t.Fatalf("the crash at %s must leave D gone: %v", crashRestoreAside, err)
		}
		// the server's open: the single-active lock is its first step
		if release, err := lockDataDir(w.dir); err == nil {
			release()
			t.Fatal("the server's lock must refuse a data dir an interrupted restore left gone")
		} else if !strings.Contains(err.Error(), "aihub-restore-interrupted") {
			t.Fatalf("the refusal must name aihub-restore-interrupted: %v", err)
		}
		if _, err := InitLocal(InitOptions{DataDir: w.dir, Email: "x@example.com", DisplayName: "X", Role: "admin", KeyName: "k"}); err == nil ||
			!strings.Contains(err.Error(), "aihub-restore-interrupted") {
			t.Fatalf("pf aihub init must refuse the interrupted restore's data dir: %v", err)
		}
		if _, err := os.Lstat(w.dir); !os.IsNotExist(err) {
			t.Fatalf("a refused opener must create nothing at D: %v", err)
		}
		if _, err := Restore(w.dir, w.snap, w.aside); err != nil {
			t.Fatalf("the same restore command must finish: %v", err)
		}
		w.converged(t)
	})

	t.Run("an opener racing a live restore never lands between the renames", func(t *testing.T) {
		// The opener starts once the restore is live — it holds D's
		// service.lock, which it takes before it builds D.restore.partial.
		// An opener that holds service.lock at the instant restore starts is
		// a live server, and restore refuses it CORE-508 by design ("refused
		// beside a live server's lock", snapshot_test.go); that is no window
		// case, so the opener does not race restore's first lock.
		live := func(w *restoreWorld) bool {
			for _, p := range []string{w.dir + restoreSuffix + ".partial", w.dir + restoreSuffix} {
				if ok, _ := exists(p); ok {
					return true
				}
			}
			return false
		}
		var raced atomic.Int64 // opener attempts made while a restore was live
		for i := 0; i < 15; i++ {
			w := newRestoreWorld(t)
			var stop atomic.Bool
			var wg sync.WaitGroup
			wg.Add(1)
			go func() {
				defer wg.Done()
				for !stop.Load() && !live(w) {
				}
				for !stop.Load() {
					raced.Add(1)
					if release, err := lockDataDir(w.dir); err == nil {
						release()
					}
				}
			}()
			_, err := Restore(w.dir, w.snap, w.aside)
			stop.Store(true)
			wg.Wait()
			if err != nil {
				t.Fatalf("round %d: a restore beside a relaunching opener must complete: %v", i, err)
			}
			w.converged(t)
		}
		if raced.Load() == 0 {
			t.Fatal("the opener never ran while a restore was live: the race was not exercised")
		}
	})

	t.Run("the swap lock holds an opener back", func(t *testing.T) {
		w := newRestoreWorld(t)
		releaseSwap, err := lockSwap(w.dir)
		if err != nil {
			t.Fatal(err)
		}
		got := make(chan error, 1)
		go func() {
			release, err := lockDataDir(w.dir)
			if err == nil {
				release()
			}
			got <- err
		}()
		select {
		case err := <-got:
			releaseSwap()
			t.Fatalf("an opener must wait for the swap lock, it returned %v", err)
		case <-time.After(200 * time.Millisecond):
		}
		releaseSwap()
		select {
		case err := <-got:
			if err != nil {
				t.Fatalf("the opener after the swap lock: %v", err)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("the opener must proceed once the swap lock is released")
		}
	})
}
