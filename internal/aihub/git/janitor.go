package git

// `git gc --auto` never packs a bare repo here: its loose-object threshold (6700) is far above what one work item's repo
// holds.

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
	FullGCEvery      = 7 * 24 * time.Hour
	DefaultGCTimeout = 10 * time.Minute
	gcMarkerFile     = "pf-last-full-gc"
	gcWaitDelay      = 10 * time.Second
)

type Janitor struct {
	Manager *Manager
	Period  time.Duration
	Timeout time.Duration

	ctx    context.Context
	cancel context.CancelFunc
	done   chan struct{}

	mu     sync.Mutex
	failed map[string]time.Time

	removeClosed func()
}

func NewJanitor(m *Manager, period time.Duration, removeClosed func()) *Janitor {
	ctx, cancel := context.WithCancel(context.Background())
	return &Janitor{
		Manager: m, Period: period, Timeout: DefaultGCTimeout,
		ctx: ctx, cancel: cancel, failed: map[string]time.Time{}, removeClosed: removeClosed,
	}
}

type repoTurn struct {
	name string
	last time.Time
	key  time.Time
}

func (j *Janitor) GCOnce() error {
	if j.removeClosed != nil {
		j.removeClosed()
	}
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

func passShare(repos int, period time.Duration) int {
	n := int(math.Ceil(float64(repos) * float64(period) / float64(FullGCEvery)))
	if n < 1 {
		n = 1
	}
	return n
}

// A marker in the future reads as missing: a clock set back must not hold a repo's gc off.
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

func (j *Janitor) fullGC(name string) {
	dir := filepath.Join(j.Manager.Root, name)
	start := time.Now()
	before := diskUsage(dir)
	ctx, cancel := context.WithTimeout(j.ctx, j.Timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", "gc", "--quiet")
	cmd.Dir = dir
	// git gc runs repack, prune and pack-refs as children: a timeout kills the whole group.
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
		j.failed[name] = time.Now()
		log.Printf("git janitor: full gc %s: record the gc time: %v", name, err)
	} else {
		delete(j.failed, name)
	}
	log.Printf("git janitor: full gc %s: %d -> %d bytes in %s", name, before, diskUsage(dir), time.Since(start).Round(time.Millisecond))
}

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

func (j *Janitor) Stop() {
	j.cancel()
	if j.done != nil {
		<-j.done
	}
}
