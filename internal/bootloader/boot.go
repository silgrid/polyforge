package bootloader

import (
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"syscall"
)

// tryLock takes an exclusive flock on path without waiting: the open file while
// held, nil when another process holds it. create makes the file (0600).
func tryLock(path string, create bool) (*os.File, bool) {
	flags := os.O_RDONLY
	if create {
		flags = os.O_RDWR | os.O_CREATE | os.O_APPEND
	}
	f, err := os.OpenFile(path, flags, 0o600)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, false
		}
		raise("stage0-internal", 70)
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		if err == syscall.EWOULDBLOCK {
			return nil, true
		}
		raise("stage0-internal", 70)
	}
	return f, false
}

// probeLive: someone holds supervisor.lock (a running boot, an offline revert).
func probeLive() bool {
	f, held := tryLock(at("supervisor.lock"), false)
	if f != nil {
		f.Close()
	}
	return held
}

func uuidDirs() []string {
	entries, _ := os.ReadDir(releases)
	var out []string
	for _, e := range entries {
		if uuidPattern.MatchString(e.Name()) {
			if info, err := os.Lstat(filepath.Join(releases, e.Name())); err == nil && info.IsDir() {
				out = append(out, e.Name())
			}
		}
	}
	return out
}

var tempName = regexp.MustCompile(`^\.(stage|selection|transition|boot-state|release)-`)

// stagedRef is the release stage 1 installed ahead of a switch, <c>/staged.json
// {version, id} (appendix H). Absent or unreadable names none.
func stagedRef() *Ref {
	b, err := readState("staged", 4096)
	if err != nil || b == nil {
		return nil
	}
	r, _ := refOf(b)
	return r
}

// prune is B9: release directories nothing references and leftover temporary
// files go, only while no stage 1 runs. The staged release stays: the owner has
// not switched to it yet, and a restart must not cost its download again.
func prune(p *plan) {
	t := readTransition(sel, false)
	keep := map[string]bool{}
	for _, r := range []*Ref{sel.Current, sel.Previous, sel.Pending, refOrNil(t, true), refOrNil(t, false), stagedRef()} {
		if r != nil {
			keep[r.ID] = true
		}
	}
	if p != nil {
		keep[p.r.ID] = true
	}
	for _, name := range uuidDirs() {
		if !keep[name] {
			os.RemoveAll(filepath.Join(releases, name))
			logEvent("prune", "id", name)
		}
	}
	entries, _ := os.ReadDir(C)
	for _, e := range entries {
		if tempName.MatchString(e.Name()) {
			os.RemoveAll(at(e.Name()))
		}
	}
}

func finish(code int) int {
	saveState(func(s *bootState) { s.State, s.Running = "stopped", nil })
	return code
}

// boot is the resident main loop (§I1.12). It holds supervisor.lock for its
// lifetime; HOME and <c> are made private first.
func boot() int {
	if err := os.MkdirAll(C, 0o700); err != nil {
		raise("stage0-internal", 70)
	}
	if home := os.Getenv("HOME"); filepath.IsAbs(home) {
		if os.MkdirAll(home, 0o700) == nil {
			os.Chmod(home, 0o700)
		}
	}
	lock, held := tryLock(at("supervisor.lock"), true)
	if lock == nil {
		if held {
			logEvent("lock-held")
			raise("lock-held", 3)
		}
		raise("stage0-internal", 70)
	}
	defer lock.Close()
	logToFile = true
	watchWarp()
	if err := os.MkdirAll(releases, 0o700); err != nil {
		raise("stage0-internal", 70)
	}
	logEvent("boot-start", "abi", 1, "image", img.version, "level", img.level)
	signals := make(chan os.Signal, 4)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP)
	go func() {
		for sig := range signals {
			if sig == syscall.SIGHUP || stopping.Load() {
				continue
			}
			stopping.Store(true)
			abortDownloads()
			logEvent("shutdown", "signal", map[os.Signal]string{syscall.SIGTERM: "SIGTERM", syscall.SIGINT: "SIGINT"}[sig])
			nudge()
		}
	}()
	var err error
	if bs, err = readBootState(); err != nil {
		logEvent("boot-state-invalid")
	}
	if bs == nil {
		bs = freshState()
	}
	bs.Pid, bs.StartedAt = os.Getpid(), iso()
	// A container killed without its stop leaves its running release, ready, on disk; with this boot holding the lock,
	// status would report that release live and ready before this boot has started anything.
	saveState(func(s *bootState) { s.State, s.Running = "starting", nil })
	var empty bool
	for {
		s, ok := readSelection()
		if ok {
			sel, empty = s, s == nil
			break
		}
		end := mono() + T.hold
		logEvent("selection-invalid")
		holding = "selection-invalid"
		logEvent("hold", "reason", holding)
		saveState(func(s *bootState) { s.State, s.Running = "hold", nil })
		sleepUntil(end)
		if stopping.Load() {
			return finish(0)
		}
	}
	holding = ""
	var p *plan
	if empty {
		r := firstInstall()
		if r == nil {
			return finish(0)
		}
		saveSelection(&Selection{Current: r})
		saveState(func(s *bootState) { s.Install = nil })
	} else {
		p = decide()
		if readTransition(sel, false) == nil && sel.Pending != nil {
			logEvent("pending-cleared", "id", sel.Pending.ID)
			saveSelection(&Selection{Current: sel.Current, Previous: sel.Previous})
		}
	}
	prune(p)
	supervise(p)
	return finish(0)
}
