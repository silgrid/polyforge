package aihub

// Between restore's two renames (D → Q, D.restore → D) the data dir D does not exist: no
// opener may land there and create a store.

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
		// The opener starts once the restore holds D's service.lock, which it takes
		// before it builds D.restore.partial: an opener holding that lock first is a
		// live server, which restore refuses by design.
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
