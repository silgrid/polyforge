package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
)

type projectWake struct {
	Kind, WI string
	// Data is the owner answer a park's question is acknowledged with.
	Data struct {
		ID, From, Text string
	} `json:"data"`
}

type projectAnswer struct{ WI, ID, Text string }

var ownerAnswerBlock = regexp.MustCompile(`(?m)^# 正式答复 (\S+) — (\S+)\n([\s\S]*?)\n冻结车道：`)

// Owner answers ride the wake prompt as trailing blocks; the JSON event
// batch records them only as run.recovered/run.resumed.
func ownerAnswers(message string) map[string]projectAnswer {
	out := map[string]projectAnswer{}
	for _, m := range ownerAnswerBlock.FindAllStringSubmatch(message, -1) {
		out[m[1]] = projectAnswer{WI: m[1], ID: m[2], Text: m[3]}
	}
	return out
}

type projectRun struct {
	Step, Status, Awaiting string
	Round                  int
	Handoff                struct {
		Step, Status, Body, Session string
		Header                      map[string]string
		Round                       int
	}
	Settings projectSettings
}

type projectSettings struct {
	Models []string
	Step   map[string]struct {
		Models []string
		Skip   bool
	}
}

func (s projectSettings) candidates(step string) []string {
	if models := s.Step[step].Models; models != nil {
		return models
	}
	return s.Models
}

// stepEntry is one entry of the scripted project step list (plan.
// ProjectSteps): a step name, with the `:tool` suffix naming a tool step
// the butler drives with `pf run <name>` — sync, publish, merge — instead
// of a session dispatch (`pf agent start --role step`).
type stepEntry struct {
	name string
	tool bool
}

func parseSteps(raw []string) []stepEntry {
	out := make([]stepEntry, 0, len(raw))
	for _, s := range raw {
		entry := stepEntry{name: s}
		if name, ok := strings.CutSuffix(s, ":tool"); ok && name != "" {
			entry.name, entry.tool = name, true
		}
		out = append(out, entry)
	}
	return out
}

func stepIndex(steps []stepEntry, name string) int {
	for i, s := range steps {
		if s.name == name {
			return i
		}
	}
	return -1
}

// ticketQueue serializes one ticket's plays in arrival order: one wake
// batch can carry two events for the same ticket — an owner reply and the
// resume its acknowledging ack already made — and the reply's dispatch
// must not race the resume's. One queue per work item; different tickets
// still play concurrently (admission may wait for a slot another ticket's
// play releases).
type ticketQueue struct {
	mu   sync.Mutex
	jobs []func()
	live bool
}

func (q *ticketQueue) enqueue(job func()) {
	q.mu.Lock()
	q.jobs = append(q.jobs, job)
	if q.live {
		q.mu.Unlock()
		return
	}
	q.live = true
	q.mu.Unlock()
	go func() {
		for {
			q.mu.Lock()
			if len(q.jobs) == 0 {
				q.live = false
				q.mu.Unlock()
				return
			}
			job := q.jobs[0]
			q.jobs = q.jobs[1:]
			q.mu.Unlock()
			job()
		}
	}()
}

var ticketTurns sync.Map

func (d *driveEnv) recordButlerPrompt(role, message string) {
	d.journal("butler_prompt", map[string]any{
		"role": role, "wi": os.Getenv("PF_BUTLER_WI"), "bytes": len(message),
		"sha256": promptDigest(message), "headings": promptHeadings(message), "text": message,
	})
	plans := os.Getenv("FAKEPI_PLANS")
	if plans == "" {
		return
	}
	for _, line := range strings.Split(message, "\n") {
		rest, ok := strings.CutPrefix(line, "# ")
		if !ok {
			continue
		}
		wi, path, ok := strings.Cut(rest, " — ")
		if !ok || !strings.HasSuffix(path, "/lane/LANE.md") {
			continue
		}
		dir := filepath.Dir(filepath.Dir(strings.TrimPrefix(path, "开跑后读 ")))
		_ = os.WriteFile(filepath.Join(plans, "lane-"+wi+".txt"), []byte(dir), 0o600)
	}
}

func loadLaneDir(wi string) string {
	plans := os.Getenv("FAKEPI_PLANS")
	if plans == "" || wi == "" {
		return ""
	}
	raw, err := os.ReadFile(filepath.Join(plans, "lane-"+wi+".txt"))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

func acceptanceRounds(dir string) int {
	raw, err := os.ReadFile(filepath.Join(dir, "ledger.jsonl"))
	if err != nil {
		return 0
	}
	n := 0
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		var row struct {
			Change struct{ Kind, Action string }
		}
		if json.Unmarshal([]byte(line), &row) == nil && row.Change.Kind == "decision" && row.Change.Action == "accept" {
			n++
		}
	}
	return n
}

func (d *driveEnv) projectPrompt(message string) {
	emitUserMessage(message)
	d.recordButlerPrompt("project", message)
	var batch struct {
		Project string
		AutoRun bool `json:"auto_run"`
		Events  []projectWake
	}
	for _, line := range strings.Split(message, "\n") {
		if strings.HasPrefix(line, "{") && json.Unmarshal([]byte(line), &batch) == nil && batch.Events != nil {
			break
		}
	}
	if batch.Project != os.Getenv("PF_BUTLER_PROJECT") || batch.Events == nil {
		emitAssistantTurn(d, "", "missing project wake")
		return
	}
	for _, event := range batch.Events {
		switch event.Kind {
		case "wi.ready":
			// workflows/_butler/project.md: a ready ticket starts by itself only under auto_run; a submitted one always does.
			if !batch.AutoRun {
				continue
			}
		case "wi.submitted", "ticket.accept_requested", "ticket.finished", "ticket.start_failed":
		default:
			continue
		}
		queue, _ := ticketTurns.LoadOrStore(event.WI, &ticketQueue{})
		queue.(*ticketQueue).enqueue(func() {
			if err := event.playProject(d); err != nil {
				d.journal("project_error", map[string]any{"wi": event.WI, "event": event.Kind, "detail": err.Error()})
			}
		})
	}
	emitAssistantTurn(d, "Project wake received.", "")
}

func (e projectWake) startTicketButler() error {
	cmd := exec.Command(harnessPf(), "--json", "agent", "start", "--role", "ticket-butler", e.WI)
	_, err := cmd.Output()
	return err
}

func (e projectWake) playProject(d *driveEnv) error {
	switch e.Kind {
	case "wi.ready", "wi.submitted":
		if script, _ := loadPlan(e.WI); script == nil {
			return nil
		}
		if plans := os.Getenv("FAKEPI_PLANS"); plans != "" {
			_ = os.WriteFile(filepath.Join(plans, "newclaim-"+e.WI), []byte("1"), 0o600)
		}
		return e.startTicketButler()
	case "ticket.accept_requested":
		raw, err := e.call("show")
		if err != nil {
			return err
		}
		var r projectRun
		if err := json.Unmarshal(raw, &r); err != nil {
			return err
		}
		if r.Status != "active" || r.Awaiting != "acceptance" {
			return nil
		}
		if script, _ := loadPlan(e.WI); script != nil && script.AcceptanceReworks > 0 {
			if dir := loadLaneDir(e.WI); dir != "" && acceptanceRounds(dir) <= script.AcceptanceReworks {
				target := "fix"
				if steps := parseSteps(script.ProjectSteps); len(steps) > 0 {
					target = steps[0].name
				}
				note := script.AcceptanceNote
				if note == "" {
					note = "验收退回：缺少交付物"
				}
				_, err := e.call("decide", "--rework", target, "--note", note, "--why", "acceptance: "+note,
					"--expect", fmt.Sprintf("%s@%d", r.Step, r.Round))
				return err
			}
		}
		if _, err := e.call("wrap"); err != nil {
			return err
		}
		_, err = e.call("decide", "--done", "--why", "验收通过", "--expect", fmt.Sprintf("%s@%d", r.Step, r.Round))
		return err
	case "ticket.finished":
		d.journal("ticket_finished", map[string]any{"wi": e.WI})
		return nil
	case "ticket.start_failed":
		d.journal("ticket_start_failed", map[string]any{"wi": e.WI})
		return nil
	default:
		return nil
	}
}

func (d *driveEnv) ticketPrompt(message string) {
	emitUserMessage(message)
	d.recordButlerPrompt("ticket", message)
	var batch struct {
		Project string
		Events  []projectWake
	}
	for _, line := range strings.Split(message, "\n") {
		if strings.HasPrefix(line, "{") && json.Unmarshal([]byte(line), &batch) == nil && batch.Events != nil {
			break
		}
	}
	if batch.Project != os.Getenv("PF_BUTLER_PROJECT") || batch.Events == nil {
		// An acceptance-rework note delivered straight into the ticket session resumes its workflow.
		if wi := os.Getenv("PF_BUTLER_WI"); wi != "" {
			dir := loadLaneDir(wi)
			if script, _ := loadPlan(wi); dir != "" && script != nil && script.AcceptanceNote != "" && strings.Contains(message, script.AcceptanceNote) {
				queue, _ := ticketTurns.LoadOrStore(wi, &ticketQueue{})
				queue.(*ticketQueue).enqueue(func() {
					if err := (projectWake{Kind: "note", WI: wi}).play(d, dir); err != nil {
						d.journal("project_error", map[string]any{"wi": wi, "event": "note", "detail": err.Error()})
					}
				})
			}
		}
		emitAssistantTurn(d, "已处理来信", "")
		return
	}
	answers := ownerAnswers(message)
	for _, event := range batch.Events {
		switch event.Kind {
		case "run.opened", "step.handed_off", "step.ended", "step.overtime", "run.recovered", "run.resumed":
		default:
			continue
		}
		// Wake prompts include the pinned lane path for the ticket.
		prefix := "# " + event.WI + " — "
		var dir string
		for _, line := range strings.Split(message, "\n") {
			if path, ok := strings.CutPrefix(line, prefix); ok {
				dir = filepath.Dir(filepath.Dir(strings.TrimPrefix(path, "开跑后读 ")))
				break
			}
		}
		if dir == "" {
			emitAssistantTurn(d, "", "missing lane path")
			return
		}
		queue, _ := ticketTurns.LoadOrStore(event.WI, &ticketQueue{})
		queue.(*ticketQueue).enqueue(func() {
			if a, ok := answers[event.WI]; ok && (event.Kind == "run.recovered" || event.Kind == "run.resumed") {
				event.Kind, event.Data.ID, event.Data.From, event.Data.Text = "owner.answer", a.ID, "owner", a.Text
			}
			if err := event.play(d, dir); err != nil {
				d.journal("project_error", map[string]any{"wi": event.WI, "event": event.Kind, "detail": err.Error()})
			}
		})
	}
	emitAssistantTurn(d, "Ticket wake received.", "")
}

func (e projectWake) call(verb string, args ...string) ([]byte, error) {
	cmd := exec.Command(harnessPf(), append([]string{"run", verb, e.WI}, args...)...)
	out, err := cmd.Output()
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			return nil, fmt.Errorf("run %s: %w: %s", verb, err, ee.Stderr)
		}
		return nil, err
	}
	return out, nil
}

func (e projectWake) start(step string, args ...string) ([]byte, error) {
	cmd := exec.Command(harnessPf(), append([]string{"--json", "agent", "start", "--role", "step", e.WI, step}, args...)...)
	out, err := cmd.Output()
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			return nil, fmt.Errorf("start %s: %w: %s", step, err, ee.Stderr)
		}
		return nil, err
	}
	return out, nil
}

func (r projectRun) nextStep(steps []stepEntry, start int) stepEntry {
	if start < 0 {
		start = 0
	}
	for _, name := range steps[start:] {
		if !r.Settings.Step[name.name].Skip {
			return name
		}
	}
	return stepEntry{}
}

func (r projectRun) reworkTarget(steps []stepEntry, current int) string {
	target := r.Handoff.Header["back"]
	if target == "" && current > 0 {
		target = steps[current-1].name
	}
	for i := 0; i < current && i < len(steps); i++ {
		if steps[i].name == target && !r.Settings.Step[target].Skip {
			return target
		}
	}
	return ""
}

var acceptanceHeading = regexp.MustCompile(`(?i)^##\s+(?:acceptance\b|验收)`)

// Compare nonblank lines, excluding the heading and unrelated ticket sections.
func specLines(text string, acceptance bool) []string {
	var lines []string
	inside := !acceptance
	for raw := range strings.SplitSeq(text, "\n") {
		line := strings.TrimSpace(raw)
		if !inside {
			inside = acceptanceHeading.MatchString(line)
			continue
		}
		if acceptance && (strings.HasPrefix(line, "# ") || strings.HasPrefix(line, "## ")) {
			break
		}
		if line != "" {
			lines = append(lines, line)
		}
	}
	return lines
}

func (r projectRun) parkReason() string {
	body := r.Handoff.Body
	if strings.HasPrefix(strings.TrimSpace(body), "replan: ") {
		return r.Step + " handoff: " + body
	}
	return body
}

func hubUnavailable(err error) bool {
	exit, ok := err.(*exec.ExitError)
	var refusal struct{ Code string }
	return ok && json.Unmarshal(exit.Stderr, &refusal) == nil && refusal.Code == "DAEMON-503"
}

func (e projectWake) replanReason(dir string, data []byte) (string, error) {
	var item struct {
		ID, Project, Status string
		Goal                *string
		Content             json.RawMessage
	}
	if err := json.Unmarshal(data, &item); err != nil {
		return "", err
	}
	if item.ID != e.WI || item.Project != os.Getenv("PF_BUTLER_PROJECT") || item.Goal == nil {
		return "", fmt.Errorf("expected project ticket %s with goal", e.WI)
	}
	if item.Status != "running" {
		return "", nil
	}
	var content string // A null body is empty; a summary without the field is not a detail record.
	if err := json.Unmarshal(item.Content, &content); err != nil {
		return "", err
	}
	goal, err := os.ReadFile(filepath.Join(dir, "work-item.goal"))
	if err != nil {
		return "", err
	}
	body, err := os.ReadFile(filepath.Join(dir, "work-item.md"))
	if err != nil {
		return "", err
	}
	if !slices.Equal(specLines(string(goal), false), specLines(*item.Goal, false)) {
		return "replan: goal changed since claim", nil
	}
	if !slices.Equal(specLines(string(body), true), specLines(content, true)) {
		return "replan: acceptance changed since claim", nil
	}
	return "", nil
}

// answer plays an owner reply (the park question's answer path): the
// acknowledging ack already resumed the run, and the reply rides the next
// dispatch of the parked step as its note. A run another wake of the same
// batch has already moved past the reply — its step mid-flight, or its
// current round already handed off — is left to that wake: the reply never
// re-dispatches a second time.
func (e projectWake) answer(d *driveEnv) error {
	if e.Data.From != "owner" || e.Data.Text == "" {
		return nil
	}
	raw, err := e.call("show")
	if err != nil {
		return err
	}
	var r projectRun
	if err := json.Unmarshal(raw, &r); err != nil {
		return err
	}
	if r.Status != "active" || r.Awaiting != "butler" || r.Step == "" || r.Handoff.Round == r.Round {
		return nil
	}
	d.journal("owner_answer", map[string]any{"wi": e.WI, "id": e.Data.ID, "text": e.Data.Text})
	_, err = e.start(r.Step, "--context", e.Data.Text)
	return err
}

// stepOwes reads the step's declared owes off the frozen run (run.json).
func stepOwes(dir, step string) ([]any, error) {
	var run struct {
		Lane struct {
			Header struct {
				Steps []struct {
					ID   string
					Owes []any
				}
			}
		}
	}
	raw, err := os.ReadFile(filepath.Join(dir, "run.json"))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	if err := json.Unmarshal(raw, &run); err != nil {
		return nil, err
	}
	for _, spec := range run.Lane.Header.Steps {
		if spec.ID == step {
			return spec.Owes, nil
		}
	}
	return nil, nil
}

// checkOwes is the butler's own check of what a step owes before its done
// hand-off advances the run: every declared owe must be ok (fresh at the
// current heads). A step that owes nothing checks nothing.
func (e projectWake) checkOwes(d *driveEnv, dir, step string) error {
	owed, err := stepOwes(dir, step)
	if err != nil || len(owed) == 0 {
		return err
	}
	raw, err := e.call("check", step)
	if err != nil {
		return err
	}
	var rows []struct{ Owe, Status string }
	if err := json.Unmarshal(raw, &rows); err != nil {
		return err
	}
	d.journal("check", map[string]any{"wi": e.WI, "step": step, "rows": rows})
	for _, row := range rows {
		if row.Status != "ok" {
			return fmt.Errorf("check of %s %s: %s is %s", e.WI, step, row.Owe, row.Status)
		}
	}
	return nil
}

func (e projectWake) play(d *driveEnv, dir string) error {
	if e.Kind == "owner.answer" {
		return e.answer(d)
	}
	script, path := loadPlan(e.WI)
	if script == nil {
		return fmt.Errorf("no project plan at %s", path)
	}
	steps := parseSteps(script.ProjectSteps)
	if len(steps) == 0 {
		steps = []stepEntry{{name: "fix"}, {name: "review"}}
	}
	var newClaim bool
	if plans := os.Getenv("FAKEPI_PLANS"); plans != "" {
		marker := filepath.Join(plans, "newclaim-"+e.WI)
		if _, err := os.Stat(marker); err == nil {
			newClaim = true
			_ = os.Remove(marker)
		}
	}
	// A tool step's call answers synchronously — no wake follows it — so
	// one play drives past every tool step until a session step is
	// dispatched (the next wake's business) or the run closes.
	toolDone := ""
	for {
		raw, err := e.call("show")
		if err != nil {
			return err
		}
		var r projectRun
		if err := json.Unmarshal(raw, &r); err != nil {
			return err
		}
		if r.Status != "active" || r.Awaiting != "butler" {
			return nil
		}
		step := func(name string, flags ...string) error {
			_, err := e.start(name, flags...)
			return err
		}
		decide := func(why string, args ...string) error {
			_, err := e.call("decide", append(args, "--expect", fmt.Sprintf("%s@%d", r.Step, r.Round), "--why", why)...)
			return err
		}
		var target stepEntry
		switch {
		case toolDone != "":
			// The tool step finished; the script advances from it. No
			// hand-off ever lands for a tool step, so the hand-off branch
			// below cannot see it.
			next := r.nextStep(steps, stepIndex(steps, r.Step)+1)
			toolDone = ""
			if next.name == "" {
				if r.Step == "wrap" {
					if _, err := e.call("wrap"); err != nil {
						return err
					}
				}
				return decide(r.Step+" landed", "--accept")
			}
			if err := decide(r.Step+" landed", "--next", next.name); err != nil {
				return err
			}
			target = next
		case r.Step == "":
			first := r.nextStep(steps, 0)
			if first.name == "" {
				return fmt.Errorf("no enabled step for %s", e.WI)
			}
			target = first
		case r.Handoff.Round == r.Round && r.Handoff.Step == r.Step:
			i := stepIndex(steps, r.Step)
			if i < 0 {
				return fmt.Errorf("unexpected handoff step %q", r.Step)
			}
			live, err := exec.Command(harnessPf(), "--json", "file", "show", e.WI).Output()
			// An unreachable hub defers the comparison to the next hand-off, not local work.
			if err == nil {
				why, err := e.replanReason(dir, live)
				if err != nil {
					return err
				}
				if why != "" {
					return decide(why, "--park", "--question", "Replan the ticket for the changed goal?")
				}
			} else if !hubUnavailable(err) {
				return fmt.Errorf("file show %s: %w", e.WI, err)
			}
			if r.Handoff.Status == "fail" {
				if i == len(steps)-1 && r.Handoff.Header["back"] == "" {
					terminal, err := terminalFailure(dir, r.Step)
					if err != nil {
						return err
					}
					if terminal {
						return decide(r.Step+": "+r.Handoff.Body, "--fail")
					}
				}
				name := r.reworkTarget(steps, i)
				if name != "" {
					if err := decide(r.Step+": "+r.Handoff.Body, "--rework", name); err != nil {
						return err
					}
					// The guard may have exhausted its rework budget instead of advancing.
					data, err := e.call("show")
					if err != nil {
						return err
					}
					var after projectRun
					if err := json.Unmarshal(data, &after); err != nil {
						return err
					}
					if after.Status == "needs_owner" {
						return nil
					}
					if after.Status != "active" || after.Awaiting != "butler" || after.Step != name {
						return fmt.Errorf("unexpected rework state for %s", e.WI)
					}
					return step(name)
				}
			}
			if r.Handoff.Status != "done" {
				return decide(r.parkReason(), "--park", "--question", r.Handoff.Body)
			}
			// The step's declared owes are checked before its done hand-off
			// advances the run: the check reads the evidence it cites.
			if err := e.checkOwes(d, dir, r.Step); err != nil {
				return err
			}
			next := r.nextStep(steps, i+1)
			if next.name == "" {
				if r.Step == "wrap" {
					if _, err := e.call("wrap"); err != nil {
						return err
					}
				}
				return decide(r.Step+" handed off", "--accept")
			}
			if err := decide(r.Step+" handed off", "--next", next.name); err != nil {
				return err
			}
			target = next
		default:
			// Only production observations can distinguish a crash from a model failure.
			history, err := readDispatches(dir, r.Step)
			if err != nil {
				return err
			}
			if history.ownerResume && !newClaim {
				return step(r.Step, "--resume")
			}
			if history.cause == "" {
				return step(r.Step)
			}
			// A claim can bring another station's ledger, not its live session store.
			// Use the accepted hand-off and interrupted dispatch as references only.
			if newClaim && history.cause == "station_restart" {
				h := r.Handoff
				if h.Session == "" || h.Session != history.handedOff || h.Status != "done" || h.Round >= r.Round || h.Body == "" || history.session == "" {
					return fmt.Errorf("missing confirmed handoff or interrupted session for %s", e.WI)
				}
				note := fmt.Sprintf("Previous attempt (read-only reference): %s\nHandoff %s@%d (%s): %s", history.session, h.Step, h.Round, h.Session, h.Body)
				return step(r.Step, "--context", note)
			}
			history.exitLimit = script.ProjectExitLimit
			flags, park := history.retry(r)
			if park != "" {
				return decide(park, "--park", "--question", "How should this stuck step proceed?")
			}
			return step(r.Step, flags...)
		}
		if target.tool {
			if _, err := e.call(target.name); err != nil {
				return err
			}
			toolDone = target.name
			continue
		}
		return step(target.name)
	}
}

// A final failure without a return path must not implicitly repeat a side effect.
func terminalFailure(dir, step string) (bool, error) {
	var run struct {
		Lane struct {
			Header struct {
				Steps []struct {
					ID   string
					Back []string
				}
			}
		}
	}
	data, err := os.ReadFile(filepath.Join(dir, "run.json"))
	if err != nil {
		return false, err
	}
	if err := json.Unmarshal(data, &run); err != nil {
		return false, err
	}
	for _, spec := range run.Lane.Header.Steps {
		if spec.ID == step {
			return len(spec.Back) == 0, nil
		}
	}
	return false, fmt.Errorf("missing frozen step %q", step)
}

type dispatchHistory struct {
	ownerResume                      bool
	cause, model, session, handedOff string
	failures, exits, overtime        int
	exitLimit, resumes               int
}

func readDispatches(dir, step string) (dispatchHistory, error) {
	var h dispatchHistory
	var pausedSession string
	var current, dispatched []string
	raw, err := os.ReadFile(filepath.Join(dir, "ledger.jsonl"))
	if err != nil {
		return h, err
	}
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		var row struct {
			Change struct {
				Kind, Step, Session, Cause, Model, Action, Why string
				Settings                                       *projectSettings
			}
		}
		if err := json.Unmarshal([]byte(line), &row); err != nil {
			return h, err
		}
		c := row.Change
		if c.Settings != nil {
			current = c.Settings.candidates(step)
		}
		switch c.Kind {
		case "decision":
			pausedSession = ""
			if c.Action == "park" && c.Why == "owner 暂停" && h.cause == "stopped" {
				pausedSession = h.session
			}
			h = dispatchHistory{handedOff: h.handedOff}
		case "run.resumed":
			// --resume keeps the old model. A new holder or a changed chain needs a fresh step session.
			resume := pausedSession != "" && c.Settings == nil && slices.Equal(current, dispatched)
			h = dispatchHistory{handedOff: h.handedOff, ownerResume: resume}
			pausedSession = ""
		case "step.handed_off":
			h = dispatchHistory{handedOff: c.Session}
		case "step.started":
			h.ownerResume = false
			if c.Step == step {
				if h.cause == "exit_other" && c.Session != "" && c.Session == h.session {
					h.resumes++
				}
				dispatched = current
				h.model = c.Model
				h.session = c.Session
			}
		case "step.ended", "step.overtime":
			if c.Session == h.session {
				if c.Kind == "step.overtime" {
					c.Cause = c.Kind
				}
				if h.cause != c.Cause {
					h.failures, h.exits, h.overtime, h.resumes = 0, 0, 0, 0
				}
				h.cause = c.Cause
				switch h.cause {
				case "ended_without_result":
					h.failures++
				case "exit_other":
					h.exits++
				case "step.overtime":
					h.overtime++
				}
			}
		}
	}
	return h, nil
}

func (h dispatchHistory) retry(r projectRun) ([]string, string) {
	switch h.cause {
	case "exit_model_class", "model_hung":
		candidates := r.Settings.candidates(r.Step)
		i := slices.Index(candidates, h.model)
		if i < 0 || i+1 >= len(candidates) {
			return nil, "model_wait: " + h.cause
		}
		harness, model, _ := strings.Cut(candidates[i+1], ":")
		return []string{"--harness", harness, "--model", model, "--context", "Previous attempt (read-only reference): " + h.session}, ""
	case "ended_without_result":
		if h.failures >= 3 {
			return nil, "step " + r.Step + " ended without handoff 3 times: " + h.cause
		}
		return []string{"--resume", "--context", "The turn ended without `pf step handoff`. Please hand off."}, ""
	case "exit_other":
		limit := 2
		if h.exitLimit == 3 {
			limit = 3
		}
		if h.exits >= limit {
			why := fmt.Sprintf("%s: %d exit_other", r.Step, h.exits)
			switch h.resumes {
			case 1:
				why += " after one resume"
			case 2:
				why += " after two resumes"
			}
			return nil, why
		}
	case "step.overtime":
		if h.overtime >= 2 {
			return nil, r.Step + " twice: " + h.cause
		}
	}
	return []string{"--resume"}, ""
}

func sessionResult(act planAction) (string, string) {
	status, body := act.Outcome, act.ID+" completed."
	if (status == "completed" || status == "") && str(act.Output, "verdict") == "fail" {
		status = "gate_failed"
	}
	switch status {
	case "completed", "":
		status = "done"
	case "incomplete", "ask":
		status = "ask"
		body = str(act.Blocker, "reason")
		if body == "" {
			body = act.Question
		}
	case "gate_failed", "fail":
		status = "fail"
		body = str(act.Output, "fail_reason")
		if body == "" {
			body = act.ID + " failed review"
		}
		if back := str(act.Output, "back"); back != "" {
			body = "---\nback: " + back + "\n---\n" + body
		}
	}
	if summary := str(act.Output, "summary"); status == "done" && summary != "" {
		body = summary
	}
	return status, body
}

func (d *driveEnv) sessionHandoff(act planAction) int {
	if act.OutputFile != "" {
		act.Output = d.scriptedFile(act.OutputFile, "output")
		if act.Output == nil {
			return 1
		}
	}
	status, body := sessionResult(act)
	return d.pfStepIn("handoff", body, "handoff", "--status", status, "--body", "-")
}

func (d *driveEnv) stepPrompt(act planAction) {
	if act.Silent {
		d.journal("silent", map[string]any{"step": act.ID, "spawn_n": d.spawnN, "pid": os.Getpid()})
		if act.Noise != "" {
			d.startNoise(act.Noise, act.NoiseMS)
		}
		return
	}
	if act.ErrorTurn != "" || act.EndTurn {
		d.emitScriptedTurn(act)
		return
	}
	d.runCommands(act.Run)
	if act.ToolMS > 0 || act.ToolHang {
		d.emitToolRun(act.ToolName, act.ToolMS, act.ToolHang)
	}
	if act.Park {
		d.journal("park", map[string]any{"step": act.ID, "pid": os.Getpid(), "spawn_n": d.spawnN})
		emitOpenTurn()
		return
	}
	if act.OpenTurn {
		d.beginOpenTurn("open_turn")
	}
	if act.Noise != "" {
		d.startNoise(act.Noise, act.NoiseMS)
	}
	if act.MS > 0 {
		sleepMS(act.MS)
	}
	if act.Crash == "before" {
		d.journal("crash_before", map[string]any{"step": act.ID, "spawn_n": d.spawnN})
		if act.CrashStderr != "" {
			fmt.Fprintln(os.Stderr, act.CrashStderr)
		}
		os.Exit(101)
	}
	if d.sessionHandoff(act) != 0 {
		// A tool refusal ends this turn without a hand-off, not with a provider error.
		emitAssistantTurn(d, "handoff failed", "")
	}
	if act.Crash == "after" {
		os.Exit(101)
	}
}
