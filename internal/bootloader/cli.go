package bootloader

import (
	"os"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/unix"
)

type target struct {
	r          *Ref
	dir        string
	transition string
}

// forwardTarget is §I1.18.4's T: the running release while live, else the
// selection's current; it must pass light verification.
func forwardTarget() target {
	live := probeLive()
	state, _ := readBootState()
	selection, _ := readSelection()
	var r *Ref
	if live && state != nil && state.Running != nil {
		if candidate := (&Ref{state.Running.Version, state.Running.ID}); versionParts(candidate.Version) != nil &&
			uuidPattern.MatchString(candidate.ID) {
			r = candidate
		}
	}
	if r == nil && selection != nil {
		r = selection.Current
	}
	if r == nil {
		raise("no-release", 4)
	}
	t := readTransition(selection, false)
	transition := ""
	if t != nil && (same(t.From, r) || same(t.To, r)) {
		transition = t.ID
	}
	if _, _, err := verifyRelease(dirOf(r), r.Version, false); err != nil {
		raise(err.(*Failure).Code, 4)
	}
	return target{r, dirOf(r), transition}
}

// forward execs the target's cli.mjs with argv untouched (§I1.18.4).
func forward(argv []string) {
	t := forwardTarget()
	if err := os.Chdir(t.dir); err != nil {
		raise("stage0-internal", 70)
	}
	node := nodeOf(t.dir)
	args := append([]string{node, nodeArg, filepath.Join(launcherOf(t.dir), "cli.mjs")}, argv...)
	err := syscall.Exec(node, args, childEnv(t.r, t.dir, "cli", t.transition, false))
	logEvent("exec-failed", "code", errnoName(err))
	raise("stage0-internal", 70)
}

// runPf execs the target's bin/pf as pf, without PF_STATION_PASSWORD.
func runPf(args []string) {
	t := forwardTarget()
	env := scrubbedEnv()
	delete(env, "PF_STATION_PASSWORD")
	err := syscall.Exec(filepath.Join(t.dir, "bin", "pf"), append([]string{"pf"}, args...), envList(env))
	logEvent("exec-failed", "code", errnoName(err))
	raise("stage0-internal", 70)
}

func errnoName(err error) string {
	if errno, ok := err.(syscall.Errno); ok {
		return unix.ErrnoName(errno)
	}
	return "-"
}

type transitionSummary struct {
	ID             string `json:"id"`
	Kind           string `json:"kind"`
	Phase          string `json:"phase"`
	From           *Ref   `json:"from"`
	To             *Ref   `json:"to"`
	Reason         any    `json:"reason"`
	TrialStartedAt any    `json:"trialStartedAt"`
}

type statusOutput struct {
	Abi         int                `json:"abi"`
	Stage0      int                `json:"stage0"`
	Image       imageRecord        `json:"image"`
	Live        bool               `json:"live"`
	State       string             `json:"state"`
	Running     *running           `json:"running"`
	Selection   *Selection         `json:"selection"`
	Transition  *transitionSummary `json:"transition"`
	LastOutcome *lastOutcome       `json:"lastOutcome"`
	Crash       *crashRecord       `json:"crash"`
	Install     *installRecord     `json:"install"`
	Error       any                `json:"error"`
}

// status prints one JSON line, read only (§I1.18.1).
func status() {
	live := probeLive()
	var errCode any
	selection, ok := readSelection()
	if !ok {
		errCode = "selection-invalid"
	}
	state, err := readBootState()
	if err != nil && errCode == nil {
		errCode = "boot-state-invalid"
	}
	var summary *transitionSummary
	if b, err := readState("transition", 64<<10); err != nil || b != nil {
		var t *transition
		if err == nil {
			t = parseTransition(b)
		}
		if t == nil {
			if errCode == nil {
				errCode = "transition-invalid"
			}
		} else {
			summary = &transitionSummary{ID: t.ID, Kind: t.Kind, Phase: t.Phase, From: t.From, To: t.To}
			if !isNull(t.field("reason")) {
				summary.Reason, _ = asString(t.field("reason"))
			}
			if s, ok := asString(t.field("trialStartedAt")); ok {
				summary.TrialStartedAt = s
			}
		}
	}
	out := statusOutput{Abi: 1, Stage0: Stage0, Image: imageRecord{img.version, img.level}, Live: live, State: "stopped",
		Selection: selection, Transition: summary, Error: errCode}
	if state != nil {
		out.LastOutcome, out.Crash, out.Install = state.LastOutcome, state.Crash, state.Install
	}
	if live {
		out.State = "starting"
		if state != nil {
			out.State, out.Running = state.State, state.Running
		}
	}
	os.Stdout.Write(append(marshal(out), '\n'))
}

// selfCheck checks the image alone: base.json and channel.json (Main did).
func selfCheck() {
	out := struct {
		Status string      `json:"status"`
		Abi    int         `json:"abi"`
		Stage0 int         `json:"stage0"`
		Image  imageRecord `json:"image"`
	}{"ok", 1, Stage0, imageRecord{img.version, img.level}}
	os.Stdout.Write(append(marshal(out), '\n'))
}

// runSettle runs r's settle.mjs (§I1.8), at most T.settle; true when it exited 0.
func runSettle(r *Ref, t *transition) bool {
	dir := dirOf(r)
	c := spawnGroup(dir, []string{filepath.Join(launcherOf(dir), "settle.mjs")}, childEnv(r, dir, "settle", t.ID, false), false)
	for {
		if c.reaped() || mono()-c.start >= T.settle {
			break
		}
		waitAny(T.settle - (mono() - c.start))
	}
	stopGroup(c.pid, r.ID)
	<-c.exitCh
	code := -1
	if c.code != nil {
		code = *c.code
	}
	var shown any = code
	if c.code == nil {
		shown = nil
	}
	logEvent("settle-exit", "code", shown, "ms", int64(mono()-c.start))
	return code == 0 && !c.spawnErr
}

// revert is §I1.18.3: offline when nobody holds the lock, else forwarded.
func revert(args []string) int {
	opts := map[string]string{}
	for i := 0; i < len(args); i += 2 {
		name := map[string]string{"--expect-current": "expect", "--to": "to"}[args[i]]
		_, dup := opts[name]
		if name == "" || dup || i+1 >= len(args) || !uuidPattern.MatchString(args[i+1]) {
			raise("usage", 2)
		}
		opts[name] = args[i+1]
	}
	if opts["expect"] == "" || opts["to"] == "" {
		raise("usage", 2)
	}
	answer := func(status string, reason string, current *Ref, code int) int {
		var r any
		if reason != "" {
			r = reason
		}
		out := struct {
			Status  string `json:"status"`
			Mode    string `json:"mode"`
			Reason  any    `json:"reason"`
			Current *Ref   `json:"current"`
		}{status, "offline", r, copyRef(current)}
		os.Stdout.Write(append(marshal(out), '\n'))
		if reason != "" {
			os.Stderr.WriteString(reason + "\n")
		}
		return code
	}
	if _, err := os.Lstat(C); err != nil {
		return answer("refused", "revert-expect-mismatch", nil, 3)
	}
	lock, held := tryLock(at("supervisor.lock"), true)
	if lock == nil {
		if held {
			forward(append([]string{"revert"}, args...))
		}
		raise("stage0-internal", 70)
	}
	defer lock.Close()
	logToFile = true
	var err error
	if bs, err = readBootState(); err != nil || bs == nil {
		bs = freshState()
	}
	s, ok := readSelection()
	if !ok || s == nil {
		return answer("refused", "revert-expect-mismatch", nil, 3)
	}
	sel = s
	saveState(func(s *bootState) { s.State, s.Running, s.Pid = "reverting", nil, os.Getpid() })
	defer saveState(func(s *bootState) { s.State, s.Running = "stopped", nil })
	prev := sel.Previous
	refuse := func(reason string) int { return answer("refused", reason, sel.Current, 3) }
	switch {
	case readTransition(sel, true) != nil:
		return refuse("revert-busy")
	case sel.Current.ID != opts["expect"]:
		return refuse("revert-expect-mismatch")
	case prev == nil:
		return refuse("revert-no-previous")
	case prev.ID != opts["to"]:
		return refuse("revert-target-invalid")
	}
	if _, _, err := verifyRelease(dirOf(prev), prev.Version, true); err != nil {
		return refuse("revert-target-invalid")
	}
	from := copyRef(sel.Current)
	saveSelection(&Selection{Current: sel.Current, Previous: sel.Previous, Pending: copyRef(prev)})
	t := newTransition("revert", from, copyRef(prev), nil)
	logEvent("revert-offline", "from", from.ID, "to", prev.ID)
	if runSettle(prev, t) {
		saveSelection(&Selection{Current: copyRef(prev)})
		D("transition")
		saveState(func(s *bootState) { s.LastOutcome = outcomeOf(t, "reverted", nil) })
		return answer("reverted", "", prev, 0)
	}
	saveSelection(&Selection{Current: sel.Current, Previous: sel.Previous})
	writeTransition(t, map[string]any{"phase": "rolled-back", "reason": "settle-failed"})
	saveState(func(s *bootState) { s.LastOutcome = outcomeOf(t, "rolled-back", strPtr("settle-failed")) })
	return answer("failed", "revert-settle-failed", from, 5)
}
