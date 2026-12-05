package git

// Janitor: the periodic maintenance pass over the bare-repo tree
// (reference.md §8 定期 gc/repack). Every repo gets one full `git gc` at
// least once per FullGCEvery. `git gc --auto` is not used: its
// loose-object threshold (gc.auto, 6700) is far above what one work
// item's repo holds, so it never packed one. Each pass takes the repos
// whose last full gc is about to be a week old (or never ran), oldest
// first, at most the share of the tree that brings every repo round once
// a week, and gc's them one at a time, each bounded by Timeout: past it
// the gc's whole process group is killed, the repo is logged and skipped,
// and a later pass retries it after the repos still waiting their turn.
// Each gc logs the repo's size before and after.
//
// A repo's last full gc time is its marker file (gcMarkerFile) — the
// janitor's only write of its own; gc itself changes no ref's value and
// drops no reachable object, and a push during a gc runs under git's own
// locks. Repositories disappear only with the data dir or with their
// project's hard delete (server.removeRepos / ReplayDeletedRepos) — no
// auto-deletion of WI chains.
//
// Reach: an in-process loop of the server, no network face; a step agent
// cannot reach it.

import (
	"context"
	"io/fs"
	"log"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	// FullGCEvery is how often every repo gets one full git gc.
	FullGCEvery = 7 * 24 * time.Hour
	// DefaultGCTimeout bounds one repo's full gc.
	DefaultGCTimeout = 10 * time.Minute
	// gcMarkerFile, inside a bare repo, holds the start time (RFC 3339,
	// UTC) of the repo's last successful full gc; git ignores the file. A
	// missing, unreadable or future time reads as never.
	gcMarkerFile = "pf-last-full-gc"
	// gcWaitDelay bounds the wait for a killed gc's output pipes.
	gcWaitDelay = 10 * time.Second
)

// Janitor runs the periodic maintenance pass.
type Janitor struct {
	Manager *Manager
	Period  time.Duration
	// Timeout bounds one repo's full gc (DefaultGCTimeout).
	Timeout time.Duration

	ctx    context.Context // cancelled by Stop: kills an in-flight gc
	cancel context.CancelFunc
	done   chan struct{} // closed when Start's loop has returned

	mu sync.Mutex // one pass at a time, so one gc at a time
	// failed holds each repo's last failed gc in this process: the queue
	// orders a failed repo after the repos still waiting their turn. In
	// memory only — a restart retries it first.
	failed map[string]time.Time
}

// NewJanitor builds a janitor with the given period.
func NewJanitor(m *Manager, period time.Duration) *Janitor {
	ctx, cancel := context.WithCancel(context.Background())
	return &Janitor{
		Manager: m, Period: period, Timeout: DefaultGCTimeout,
		ctx: ctx, cancel: cancel, failed: map[string]time.Time{},
	}
}

// repoTurn is one repo's place in a pass's queue.
type repoTurn struct {
	name string
	last time.Time // its last full gc (zero: never)
	key  time.Time // queue order: the later of last and a failed attempt
}

// GCOnce runs one maintenance pass: a full gc of each repo whose turn has
// come, up to the pass's share.
func (j *Janitor) GCOnce() error {
	j.mu.Lock()
	defer j.mu.Unlock()
	entries, err := os.ReadDir(j.Manager.Root)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	now := time.Now()
	present := map[string]bool{}
	var due []repoTurn
	for _, e := range entries {
		if !e.IsDir() || !strings.HasSuffix(e.Name(), ".git") {
			continue
		}
		present[e.Name()] = true
		last := lastFullGC(filepath.Join(j.Manager.Root, e.Name()), now)
		// due once the next pass would find it a week old
		if !last.IsZero() && now.Sub(last) < FullGCEvery-j.Period {
			continue
		}
		key := last
		if f, ok := j.failed[e.Name()]; ok && f.After(key) {
			key = f
		}
		due = append(due, repoTurn{name: e.Name(), last: last, key: key})
	}
	for name := range j.failed {
		if !present[name] {
			delete(j.failed, name)
		}
	}
	sort.Slice(due, func(a, b int) bool {
		if !due[a].key.Equal(due[b].key) {
			return due[a].key.Before(due[b].key)
		}
		return due[a].name < due[b].name
	})
	if n := passShare(len(present), j.Period); len(due) > n {
		due = due[:n]
	}
	for _, r := range due {
		if j.ctx.Err() != nil {
			return nil
		}
		j.fullGC(r.name)
	}
	return nil
}

// passShare is how many repos one pass gc's: the tree's share of a week's
// passes, rounded up, so every repo comes round within FullGCEvery.
func passShare(repos int, period time.Duration) int {
	n := int(math.Ceil(float64(repos) * float64(period) / float64(FullGCEvery)))
	if n < 1 {
		n = 1
	}
	return n
}

// lastFullGC reads a repo's marker: the time of its last full gc, zero
// when there is none, it does not parse or it lies in the future (a clock
// set back must not hold a repo's gc off).
func lastFullGC(dir string, now time.Time) time.Time {
	raw, err := os.ReadFile(filepath.Join(dir, gcMarkerFile))
	if err != nil {
		return time.Time{}
	}
	at, err := time.Parse(time.RFC3339, strings.TrimSpace(string(raw)))
	if err != nil || at.After(now) {
		return time.Time{}
	}
	return at
}

// fullGC runs one repo's full gc in its own process group, bounded by
// Timeout, and logs the outcome with the repo's size.
func (j *Janitor) fullGC(name string) {
	dir := filepath.Join(j.Manager.Root, name)
	start := time.Now()
	before := diskUsage(dir)
	ctx, cancel := context.WithTimeout(j.ctx, j.Timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", "gc", "--quiet")
	cmd.Dir = dir
	// git gc runs repack, prune and pack-refs as children: a timeout
	// kills the whole group, never just the parent.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = gcWaitDelay
	out, err := cmd.CombinedOutput()
	switch {
	case j.ctx.Err() != nil:
		log.Printf("git janitor: full gc %s: stopped with the server (%d bytes before)", name, before)
		return
	case ctx.Err() == context.DeadlineExceeded:
		j.failed[name] = time.Now()
		log.Printf("git janitor: full gc %s: timed out after %s and killed; skipped, a later pass retries it (%d bytes before)", name, j.Timeout, before)
		return
	case err != nil:
		j.failed[name] = time.Now()
		log.Printf("git janitor: full gc %s: %v: %s; skipped, a later pass retries it", name, err, strings.TrimSpace(string(out)))
		return
	}
	if err := os.WriteFile(filepath.Join(dir, gcMarkerFile), []byte(start.UTC().Format(time.RFC3339)+"\n"), 0o640); err != nil {
		// gc'd but unrecorded: due again, queued after the others
		j.failed[name] = time.Now()
		log.Printf("git janitor: full gc %s: record the gc time: %v", name, err)
	} else {
		delete(j.failed, name)
	}
	log.Printf("git janitor: full gc %s: %d -> %d bytes in %s", name, before, diskUsage(dir), time.Since(start).Round(time.Millisecond))
}

// diskUsage is the space the tree under dir takes on disk, du's count:
// allocated blocks, or the apparent size where the file system reports
// none. Entries that vanish mid-walk are skipped.
func diskUsage(dir string) int64 {
	var n int64
	_ = filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		if st, ok := info.Sys().(*syscall.Stat_t); ok {
			n += st.Blocks * 512
		} else {
			n += info.Size()
		}
		return nil
	})
	return n
}

// Start launches the periodic loop; Stop terminates it.
func (j *Janitor) Start() {
	j.done = make(chan struct{})
	go func() {
		defer close(j.done)
		t := time.NewTicker(j.Period)
		defer t.Stop()
		for {
			select {
			case <-t.C:
				if err := j.GCOnce(); err != nil {
					log.Printf("git janitor: %v", err)
				}
			case <-j.ctx.Done():
				return
			}
		}
	}()
}

// Stop ends the loop: an in-flight gc is killed, and Stop returns once
// the loop has (at once when Start never ran).
func (j *Janitor) Stop() {
	j.cancel()
	if j.done != nil {
		<-j.done
	}
}
