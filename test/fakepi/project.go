package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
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

func (d *driveEnv) recordButlerPrompt(message string) {
	d.journal("butler_prompt", map[string]any{
		"wi": os.Getenv("PF_BUTLER_WI"), "bytes": len(message),
		"sha256": promptDigest(message), "headings": promptHeadings(message), "text": message,
	})
}

// claimedHere reports whether these wakes are the first of a claim on this host: a run just opened, or one another host
// drove last (its capsule was elsewhere). A restart of the same host is neither.
func claimedHere(wi, dir string, events []projectWake) bool {
	first := slices.ContainsFunc(events, func(e projectWake) bool { return e.Kind == "run.opened" })
	plans := os.Getenv("FAKEPI_PLANS")
	if plans == "" {
		return first
	}
	path := filepath.Join(plans, "holder-"+wi)
	last, _ := os.ReadFile(path)
	_ = os.WriteFile(path, []byte(dir), 0o600)
	return first || string(last) != dir
}

// ticketPrompt plays one wake inside its turn, as a real butler does: the station sees it busy until the step is out.
func (d *driveEnv) ticketPrompt(message string) {
	emitUserMessage(message)
	d.recordButlerPrompt(message)
	var batch struct {
		Project string
		Events  []projectWake
	}
	wi := os.Getenv("PF_BUTLER_WI")
	var dir string
	for _, line := range strings.Split(message, "\n") {
		if strings.HasPrefix(line, "{") && batch.Events == nil {
			_ = json.Unmarshal([]byte(line), &batch)
		}
		// Wake prompts include the pinned lane path for the ticket.
		if path, ok := strings.CutPrefix(line, "# "+wi+" — "); ok && dir == "" {
			dir = filepath.Dir(filepath.Dir(path))
		}
	}
	if batch.Project != os.Getenv("PF_BUTLER_PROJECT") || batch.Events == nil {
		emitAssistantTurn(d, "已处理来信", "")
		return
	}
	if dir == "" {
		emitAssistantTurn(d, "", "missing lane path")
		return
	}
	newClaim, answers := claimedHere(wi, dir, batch.Events), ownerAnswers(message)
	for _, event := range batch.Events {
		switch event.Kind {
		case "run.opened", "step.handed_off", "step.ended", "step.overtime", "run.recovered", "run.resumed", "run.stuck":
		default:
			continue
		}
		if a, ok := answers[event.WI]; ok && (event.Kind == "run.recovered" || event.Kind == "run.resumed") {
			event.Kind, event.Data.ID, event.Data.From, event.Data.Text = "owner.answer", a.ID, "owner", a.Text
		}
		if err := event.play(d, dir, newClaim); err != nil {
			d.journal("butler_error", map[string]any{"wi": event.WI, "event": event.Kind, "detail": err.Error()})
		}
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

// parkAskingNothing parks the run on the station's own route.
func (e projectWake) parkAskingNothing(r projectRun, why string) error {
	body, err := json.Marshal(map[string]any{"wi": e.WI, "action": "park", "why": why, "expect": map[string]any{"step": r.Step, "round": r.Round}})
	if err != nil {
		return err
	}
	req, err := http.NewRequest(http.MethodPost, "http://daemon/run/decide", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+os.Getenv("PF_BUTLER_TOKEN"))
	req.Header.Set("X-PF-Profile", os.Getenv("PF_PROFILE"))
	client := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", os.Getenv("PF_DAEMON_SOCKET"))
	}}}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		out, _ := io.ReadAll(resp.Body)
		return fmt.Errorf("run decide: HTTP %d: %s", resp.StatusCode, out)
	}
	return nil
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
// re-dispatches a second time. With project_notes a step mid-flight gets the
// reply in its running session, and the station sends one note once.
func (e projectWake) answer(d *driveEnv, dir string, newClaim bool) error {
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
	script, _ := loadPlan(e.WI)
	running := r.Awaiting == "session" && script != nil && script.ProjectNotes
	if r.Status != "active" || !running && r.Awaiting != "butler" || r.Step == "" || r.Handoff.Round == r.Round {
		return nil
	}
	d.journal("owner_answer", map[string]any{"wi": e.WI, "id": e.Data.ID, "text": e.Data.Text})
	if err := e.recordDecision(); err != nil {
		return err
	}
	if running {
		_, err = e.start(r.Step, "--resume", "--context", e.Data.Text)
		return err
	}
	history, err := readDispatches(dir, r.Step)
	if err != nil {
		return err
	}
	_, err = e.start(r.Step, history.answerFlags(e.Data.Text, newClaim)...)
	return err
}

// answerFlags dispatches the parked step with the owner's words. After the owner's own pause the step goes on in its
// session, as it does when the resume wakes the butler before the words arrive.
func (h dispatchHistory) answerFlags(text string, newClaim bool) []string {
	flags := []string{"--context", text}
	if h.ownerResume && !newClaim {
		flags = append(flags, "--resume")
	}
	return flags
}

// recordDecision writes the owner's words back to the ticket as the handbook has it: one line at the end of the
// body's 已定 section, once per message.
func (e projectWake) recordDecision() error {
	live, err := exec.Command(harnessPf(), "--json", "file", "show", e.WI).Output()
	if hubUnavailable(err) {
		return nil
	}
	var item struct{ Content string }
	if err == nil {
		err = json.Unmarshal(live, &item)
	}
	if err != nil {
		return fmt.Errorf("file show %s: %w", e.WI, err)
	}
	if strings.Contains(item.Content, e.Data.ID) {
		return nil
	}
	line := fmt.Sprintf("- %s（%s，消息 %s）", e.Data.Text, time.Now().UTC().Format(time.RFC3339), e.Data.ID)
	edit := exec.Command(harnessPf(), "file", "edit", e.WI, "--content", "-")
	edit.Stdin = strings.NewReader(appendRuling(item.Content, line))
	if out, err := edit.CombinedOutput(); err != nil {
		return fmt.Errorf("file edit %s: %w: %s", e.WI, err, out)
	}
	return nil
}

// appendRuling adds line at the end of content's 已定 section, which it opens when there is none.
func appendRuling(content, line string) string {
	lines := strings.Split(strings.TrimRight(content, "\n"), "\n")
	at := slices.IndexFunc(lines, func(l string) bool { return strings.HasPrefix(l, "## 已定") })
	if at < 0 {
		lines = append(lines, "", "## 已定", "")
		at = len(lines) - 1
	}
	end := at + 1
	for end < len(lines) && !strings.HasPrefix(lines[end], "## ") {
		end++
	}
	for end > at+1 && strings.TrimSpace(lines[end-1]) == "" {
		end--
	}
	return strings.Join(slices.Insert(lines, end, line), "\n") + "\n"
}

type owingStep struct {
	ID   string
	Owes []map[string]string
}

// frozenSteps reads the steps of the frozen run (run.json) with their declared owes.
func frozenSteps(dir string) ([]owingStep, error) {
	var run struct {
		Lane struct {
			Header struct{ Steps []owingStep }
		}
	}
	raw, err := os.ReadFile(filepath.Join(dir, "run.json"))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	err = json.Unmarshal(raw, &run)
	return run.Lane.Header.Steps, err
}

// missingFrom is the first step that owes an item the completion check misses.
func missingFrom(dir, refusal string) (string, error) {
	steps, err := frozenSteps(dir)
	for _, step := range steps {
		for _, owe := range step.Owes {
			for kind, name := range owe {
				if strings.Contains(refusal, "- 缺 "+kind+":"+name+"：") {
					return step.ID, nil
				}
			}
		}
	}
	return "", err
}

// checkOwes is the butler's own check of what a step owes before its done
// hand-off advances the run: every declared owe must be ok (fresh at the
// current heads). A step that owes nothing checks nothing.
func (e projectWake) checkOwes(d *driveEnv, dir, step string) error {
	steps, err := frozenSteps(dir)
	owes := slices.ContainsFunc(steps, func(s owingStep) bool { return s.ID == step && len(s.Owes) > 0 })
	if err != nil || !owes {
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

// finish closes the run as the handbook has it: the wrap-up, then --done. A refused completion check names what is
// missing; the step that owes it runs again.
func (e projectWake) finish(d *driveEnv, dir, why string, decide func(string, ...string) error) error {
	if _, err := e.call("wrap"); err != nil {
		return err
	}
	refused := decide(why, "--done")
	if refused == nil || !strings.Contains(refused.Error(), "完成检查没过") {
		return refused
	}
	d.journal("done_refused", map[string]any{"wi": e.WI, "detail": refused.Error()})
	step, err := missingFrom(dir, refused.Error())
	if err != nil {
		return err
	}
	if step == "" {
		return refused
	}
	if err := decide("the completion check wants "+step+" again", "--rework", step); err != nil {
		return err
	}
	_, err = e.start(step)
	return err
}

func (e projectWake) play(d *driveEnv, dir string, newClaim bool) error {
	if e.Kind == "owner.answer" {
		return e.answer(d, dir, newClaim)
	}
	script, path := loadPlan(e.WI)
	if script == nil {
		return fmt.Errorf("no project plan at %s", path)
	}
	steps := parseSteps(script.ProjectSteps)
	if len(steps) == 0 {
		steps = []stepEntry{{name: "fix"}, {name: "review"}}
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
		park := func(why, question string) error {
			if script.ParkAsksNothing {
				return e.parkAskingNothing(r, why)
			}
			return decide(why, "--park", "--question", question)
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
				return e.finish(d, dir, r.Step+" landed", decide)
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
				return park(r.parkReason(), r.Handoff.Body)
			}
			// The step's declared owes are checked before its done hand-off
			// advances the run: the check reads the evidence it cites.
			if err := e.checkOwes(d, dir, r.Step); err != nil {
				return err
			}
			next := r.nextStep(steps, i+1)
			if next.name == "" {
				return e.finish(d, dir, r.Step+" handed off", decide)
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
			flags, stuck := history.retry(r)
			if stuck != "" {
				return park(stuck, "How should this stuck step proceed?")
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
