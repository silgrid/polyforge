package bootloader

import (
	"math"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"time"
)

var stopping atomic.Bool

// plan is what runs next: r in mode, under transition t; trial makes it a candidate.
type plan struct {
	r     *Ref
	mode  string
	t     *transition
	trial *transition
}

// onLine handles one fd-3 line (§I1.9); nil is a discarded overlong line.
func onLine(c *child, line []byte) {
	text := string(line)
	if line == nil || len(line) > 256 || !linePattern.MatchString(text) {
		invalidLine(c)
		return
	}
	c.lastLine = mono()
	verb, arg, hasArg := strings.Cut(text, " ")
	switch {
	case verb == "READY" && !c.ready:
		c.ready, c.readyAt = true, mono()
		state := "running"
		if c.trial != nil && !c.committed {
			state = "trial"
		}
		saveState(func(s *bootState) {
			s.State = state
			if s.Running != nil {
				s.Running.Ready, s.Running.ReadyAt = true, strPtr(iso())
			}
		})
		logEvent("ready", "id", c.r.ID, "ms", int64(c.readyAt-c.start))
	case verb == "FAIL" && c.fail == "":
		c.fail = "stage1-protocol"
		if hasArg && codePattern.MatchString(arg) {
			c.fail = arg
		}
	case verb == "REASON" && hasArg && codePattern.MatchString(arg):
		if last := bs.LastOutcome; c.transition != "" && last != nil && last.Transition == c.transition {
			saveState(func(s *bootState) {
				notes := append(slices.Clone(last.Notes), arg)
				seen := map[string]bool{}
				out := []string{}
				for _, n := range notes {
					if !seen[n] && len(out) < 8 {
						seen[n] = true
						out = append(out, n)
					}
				}
				s.LastOutcome.Notes = out
			})
		} else {
			logEvent("reason", "id", c.r.ID, "code", arg)
		}
	}
}

func invalidLine(c *child) {
	if lineLogs < 10 {
		logEvent("line-invalid", "id", c.r.ID)
	}
	lineLogs++
}

// runStage1 starts stage 1 for r in mode and supervises it until the leader exits
// and P emptied its group. A trial (a transition) makes it a candidate: commit
// after READY + the stable time.
func runStage1(p plan) *child {
	dir := dirOf(p.r)
	transition := ""
	if p.t != nil && (same(p.t.From, p.r) || same(p.t.To, p.r)) {
		transition = p.t.ID
	}
	c := spawnGroup(dir, []string{filepath.Join(launcherOf(dir), "supervise.mjs")},
		childEnv(p.r, dir, p.mode, transition, true), true)
	c.r, c.trial, c.transition, c.lastLine, c.committed = p.r, p.trial, transition, c.start, p.trial == nil
	current = c
	lineLogs = 0
	if c.pid == 0 {
		current = nil
		return c
	}
	logEvent("start", "id", p.r.ID, "version", p.r.Version, "mode", p.mode, "foster", 0, "pid", c.pid)
	state := "starting"
	if p.trial != nil {
		state = "trial"
	}
	var tr *string
	if transition != "" {
		tr = strPtr(transition)
	}
	saveState(func(s *bootState) {
		s.State = state
		s.Running = &running{ID: p.r.ID, Version: p.r.Version, Mode: p.mode, Pid: c.pid, Since: iso(), Transition: tr}
	})
	steady := false
	for {
		for _, line := range c.take() {
			onLine(c, line)
		}
		if c.reaped() {
			for _, line := range c.take() {
				onLine(c, line)
			}
			c.exited = true
			break
		}
		if c.fail != "" {
			break
		}
		if stopping.Load() {
			c.stopped = true
			break
		}
		now := mono()
		if now-c.lastLine >= T.watchdog {
			c.reason = "watchdog"
			break
		}
		if !c.ready && now-c.start >= T.readyCap {
			c.reason = "ready-timeout"
			break
		}
		if !c.committed && c.ready && now-c.readyAt >= T.stable {
			commit(c)
			continue
		}
		if c.ready && !steady && now-c.readyAt >= T.steady {
			steady = true
			onSteady()
		}
		due := []float64{c.lastLine + T.watchdog, math.Inf(1), math.Inf(1), math.Inf(1)}
		if !c.ready {
			due[1] = c.start + T.readyCap
		}
		if !c.committed && c.ready {
			due[2] = c.readyAt + T.stable
		}
		if c.ready && !steady {
			due[3] = c.readyAt + T.steady
		}
		waitAny(math.Max(0, slices.Min(due)-now))
	}
	stopGroup(c.pid, p.r.ID)
	<-c.exitCh
	c.exited = true
	c.exitedAt = mono()
	if c.conn != nil {
		c.conn.Close()
	}
	var code, sig any
	if c.code != nil {
		code = *c.code
	}
	if c.signal != "" {
		sig = c.signal
	}
	logEvent("exit", "id", p.r.ID, "code", code, "signal", sig, "uptime", int64(mono()-c.start))
	current = nil
	return c
}

// ---- switch, commit, rollback (§I1.13, §I1.14) ----

var trialMode = map[string]string{"upgrade": "trial", "revert": "revert", "fallback": "fallback"}
var committedOutcome = map[string]string{"upgrade": "upgraded", "revert": "reverted", "fallback": "fallback"}

func commitWrites(t *transition, selectionDone bool) *transition {
	before := sel.Previous
	back := t.Kind == "revert" || t.Kind == "fallback"
	if !selectionDone {
		next := &Selection{Current: copyRef(t.To), Previous: copyRef(t.From)}
		if back {
			next.Previous = nil
		}
		saveSelection(next)
	}
	next := writeTransition(t, map[string]any{"phase": "committed"})
	saveState(func(s *bootState) {
		s.LastOutcome = outcomeOf(t, committedOutcome[t.Kind], nil)
		s.Crash = nil
	})
	logEvent("trial-commit", "transition", t.ID)
	if before != nil && !selectionDone {
		removeRelease(before.ID)
	}
	return next
}

func commit(c *child) {
	c.committed = true
	ok := func() (ok bool) {
		defer func() {
			if r := recover(); r != nil {
				if f, isFailure := r.(*Failure); isFailure && f.Code == "state-write-failed" {
					ok = false
					return
				}
				panic(r)
			}
		}()
		c.trial = commitWrites(c.trial, false)
		return true
	}()
	if !ok {
		// X7: the candidate keeps running uncommitted; the next boot completes or rolls back (B7).
		c.commitFail = true
		return
	}
	if c.conn != nil {
		c.conn.Write([]byte("COMMITTED " + c.trial.ID + "\n"))
	}
	saveState(func(s *bootState) { s.State = "running" })
}

// backOut is X8 or a rejection on disk: the pointer back to from, the phase with
// its reason, the outcome.
func backOut(t *transition, phase, reason string) {
	if same(sel.Current, t.To) {
		commitWrites(t, true)
		return
	}
	if sel.Pending != nil {
		saveSelection(&Selection{Current: sel.Current, Previous: sel.Previous})
	}
	writeTransition(t, map[string]any{"phase": phase, "reason": reason})
	saveState(func(s *bootState) { s.LastOutcome = outcomeOf(t, phase, strPtr(reason)) })
	event := "trial-rollback"
	if phase == "rejected" {
		event = "transition-rejected"
	}
	logEvent(event, "transition", t.ID, "reason", reason)
}

// prepareSwitch is X1–X4 for a requested transition: the trial plan, or nil
// after a rejection.
func prepareSwitch(t *transition) *plan {
	saveState(func(s *bootState) { s.State, s.Running = "trial", nil })
	logEvent("switch", "transition", t.ID, "kind", t.Kind, "to", t.To.ID)
	reason := ""
	switch {
	case t.Kind == "fallback":
		reason = "transition-invalid"
	case t.Kind != "revert" && !newer(t.To.Version, t.From.Version):
		reason = "version-not-newer"
	case t.Kind == "revert" && !same(t.To, sel.Previous):
		reason = "revert-target-invalid"
	}
	if reason == "" {
		if _, _, err := verifyRelease(dirOf(t.To), t.To.Version, true); err != nil {
			reason = err.(*Failure).Code
			logEvent("release-rejected", "id", t.To.ID, "code", reason)
		}
	}
	if reason != "" {
		backOut(t, "rejected", reason)
		return nil
	}
	var next *transition
	failed := func() (failed bool) {
		defer func() {
			if r := recover(); r != nil {
				if f, ok := r.(*Failure); ok && f.Code == "state-write-failed" {
					failed = true
					return
				}
				panic(r)
			}
		}()
		saveSelection(&Selection{Current: sel.Current, Previous: sel.Previous, Pending: copyRef(t.To)})
		next = writeTransition(t, map[string]any{"phase": "trial", "trialStartedAt": iso()})
		return false
	}()
	if failed {
		backOut(t, "rejected", "state-write-failed")
		return nil
	}
	return &plan{r: t.To, mode: trialMode[t.Kind], t: next, trial: next}
}

// decide is B7, and what runs after every exit, with the recovery writes on the way.
func decide() *plan {
	for {
		t := readTransition(sel, true)
		switch {
		case t == nil:
			return &plan{r: sel.Current, mode: "normal"}
		case t.Phase == "requested":
			if p := prepareSwitch(t); p != nil {
				return p
			}
		case t.Phase == "trial" && same(sel.Current, t.To):
			return &plan{r: t.To, mode: "normal", t: commitWrites(t, true)}
		case t.Phase == "trial":
			backOut(t, "rolled-back", "trial-interrupted")
		case t.Phase == "committed":
			return &plan{r: t.To, mode: "normal", t: t}
		default:
			return &plan{r: t.From, mode: "rollback", t: t}
		}
	}
}

// ---- crash loop, fallback, hold (§I1.14, §I1.15) ----

var (
	consecutive int
	holding     string
)

func onSteady() {
	consecutive = 0
	holding = ""
	if bs.Crash != nil {
		saveState(func(s *bootState) { s.Crash = nil })
	}
}

func crashEntry(r *Ref) crashRecord {
	if bs.Crash != nil && bs.Crash.ID == r.ID {
		return *bs.Crash
	}
	return crashRecord{ID: r.ID, Failures: []string{}}
}

// tryFallback is §I1.14's writes 1–3 when allowed: the fallback's trial plan.
func tryFallback(reason string) *plan {
	crash := crashEntry(sel.Current)
	if readTransition(sel, true) != nil || crash.FallbackTried || sel.Previous == nil {
		return nil
	}
	if _, _, err := verifyRelease(dirOf(sel.Previous), sel.Previous.Version, true); err != nil {
		logEvent("release-rejected", "id", sel.Previous.ID, "code", err.(*Failure).Code)
		return nil
	}
	crash.FallbackTried = true
	saveState(func(s *bootState) { s.Crash = &crash })
	saveSelection(&Selection{Current: sel.Current, Previous: sel.Previous, Pending: copyRef(sel.Previous)})
	t := newTransition("fallback", copyRef(sel.Current), copyRef(sel.Previous), reason)
	logEvent("fallback", "transition", t.ID, "from", t.From.ID, "to", t.To.ID)
	return &plan{r: t.To, mode: "fallback", t: t, trial: t}
}


// sleepUntil waits for a deadline taken before the event that announces the wait
// was logged: a test moves the clock as soon as it reads that event.
func sleepUntil(end float64) {
	for !stopping.Load() && mono() < end {
		waitAny(end - mono())
	}
}

func parseISO(s string) time.Time { t, _ := time.Parse(time.RFC3339Nano, s); return t }

// crashed handles a crash of r outside a trial: a fallback plan, or nil after the
// backoff or hold wait.
func crashed(r *Ref, c *child, reason string) *plan {
	consecutive++
	startup := c == nil || !c.ready || mono()-c.readyAt < T.startup
	crash := bs.Crash
	if startup {
		entry := crashEntry(r)
		entry.Failures = append(slices.Clone(entry.Failures), iso())
		if len(entry.Failures) > 5 {
			entry.Failures = entry.Failures[len(entry.Failures)-5:]
		}
		crash = &entry
		saveState(func(s *bootState) { s.Crash = crash })
	}
	span := math.Inf(1)
	if crash != nil && len(crash.Failures) == 5 {
		span = float64(parseISO(crash.Failures[4]).Sub(parseISO(crash.Failures[0])).Milliseconds())
	}
	loop := startup && crash.ID == sel.Current.ID && span <= T.loop || reason == "verify"
	delay := math.Min(math.Pow(2, float64(consecutive-1))*1000*scale, T.backoffMax)
	if holding != "" || loop {
		delay = T.hold
	}
	end := mono() + delay
	logEvent("crash", "id", r.ID, "n", consecutive, "delay", int64(math.Round(delay)))
	if loop && holding == "" {
		why := "crash-loop"
		if reason == "verify" {
			why = "release-rejected"
		}
		if p := tryFallback(why); p != nil {
			return p
		}
		holding = why
		saveState(func(s *bootState) { s.State, s.Running = "hold", nil })
		logEvent("hold", "reason", holding)
	} else {
		state := "backoff"
		if holding != "" {
			state = "hold"
		}
		saveState(func(s *bootState) { s.State, s.Running = state, nil })
	}
	sleepUntil(end)
	return nil
}

func supervise(p *plan) {
	for {
		if stopping.Load() {
			return
		}
		if p == nil {
			p = decide()
		}
		next := *p
		p = nil
		if next.trial == nil {
			begin := mono()
			if _, _, err := verifyRelease(dirOf(next.r), next.r.Version, true); err != nil {
				logEvent("release-rejected", "id", next.r.ID, "code", err.(*Failure).Code)
				p = crashed(next.r, nil, "verify")
				continue
			}
			logEvent("release-verified", "id", next.r.ID, "ms", int64(math.Round(mono()-begin)))
		}
		c := runStage1(next)
		if c.commitFail {
			// The X7 write failed: decide as B7 would on the next boot, from what is on disk.
			if s, ok := readSelection(); ok && s != nil {
				sel = s
			}
			continue
		}
		if c.trial != nil && !c.committed {
			reason := c.fail
			switch {
			case reason != "":
			case c.stopped:
				reason = "trial-interrupted"
			case c.spawnErr:
				reason = "trial-spawn-failed"
			case c.reason == "watchdog":
				reason = "trial-watchdog"
			case c.reason == "ready-timeout":
				reason = "trial-timeout"
			default:
				reason = "trial-exit"
			}
			backOut(c.trial, "rolled-back", reason)
			continue
		}
		if c.stopped {
			return
		}
		clean := c.fail == "" && c.reason == "" && c.code != nil
		if clean && *c.code == 75 {
			if t := readTransition(sel, true); t != nil && t.Phase == "requested" && same(t.From, next.r) {
				continue
			}
		}
		if clean && *c.code == 76 {
			sleepUntil(c.exitedAt + T.restart)
			continue
		}
		why := c.fail
		if why == "" {
			why = c.reason
		}
		if why == "" {
			why = "exit"
		}
		p = crashed(next.r, c, why)
	}
}
