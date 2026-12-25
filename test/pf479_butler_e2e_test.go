package test

// carries: packages/execution/src/butler.ts, packages/execution/src/butler/*, apps/station/src/station.ts, apps/station/src/engine/projects.ts, apps/station/src/faces/butler.ts, packages/messaging/src/mailbox/*, packages/session/src/adapters/pi.ts, packages/session/src/adapters/claude.ts, workflows/_butler/*, apps/pf/src/verbs/file/butler.ts, apps/pf/src/verbs/file/create.ts, packages/workitem/src/verbs/file/ops.ts, test/fixtures/butler/*, test/pf479_butler_e2e.mjs

// The page, bus, mailbox and session must share the release entry. Only model
// turns are scripted: both wire fixtures run real pf commands as station children.

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// butlerHost is a station started from the release entry, its sessions' Pi the scripted butler, and a client logged in
// to its pages.
type butlerHost struct {
	d       *v1Daemon
	origin  string
	state   string
	control string
	xdg     string // its config.toml: polyforge/config.toml in here
	http    *http.Client
}

const butlerCell = "default"

// butlerChains give the project a chain whose one candidate the scripted harness runs; steps keep fakepi.
var butlerChains = map[string]map[string]any{"pi": butlerChain("pi:fixture/butler-model"), "claude": butlerChain("claude:opus")}

func butlerChain(model string) map[string]any {
	return map[string]any{
		"butler": map[string]any{"auto_run": true, "ticket": w079Models(model)},
		"workflows": map[string]any{vehicleLane: map[string]any{"step": map[string]any{
			"fix": w079Models("pi:fixture/butler-model"), "review": w079Models("pi:fixture/butler-model"),
		}}},
	}
}

func freeLoopbackPort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

// scriptedHarnesses is a directory with the scripted Pi and Claude around one model (a file of test/). They name their
// node: the station's PATH leaves out a directory that holds a pf (stationPath), node's own included.
func scriptedHarnesses(t *testing.T, node, model string) string {
	t.Helper()
	dir, fixtures := t.TempDir(), filepath.Join(v1Root(t), "test", "fixtures", "butler")
	for name, file := range map[string]string{
		"brain.mjs":       filepath.Join(v1Root(t), "test", model),
		"fake-pi.mjs":     filepath.Join(fixtures, "fake-pi.mjs"),
		"fake-claude.mjs": filepath.Join(fixtures, "fake-claude.mjs"),
	} {
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		body := strings.Replace(string(raw), "#!/usr/bin/env node\n", "#!"+node+"\n", 1)
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

// newPageHost prepares a station from the release entry, whose pages and engine read one config.toml (the caller's to
// write); its sessions run on the scripted Pi in fakes, and on claudeBin.
func newPageHost(t *testing.T, inst *v1Install, node, fakes, claudeBin string, opts ...daemonOpt) *butlerHost {
	t.Helper()
	h := &butlerHost{state: t.TempDir(), control: t.TempDir(), xdg: t.TempDir()}
	entry := tsStationHost{argv: []string{node, "--conditions=source", filepath.Join(v1Root(t), "apps", "station", "src", "src.ts")}}
	h.d = newV1Daemon(t, inst, append([]daemonOpt{optEntry(entry)}, opts...)...)
	h.d.extraEnv = append(h.d.extraEnv,
		"XDG_CONFIG_HOME="+h.xdg,
		"PF_STATION_PASSWORD=butler-e2e",
		"PF_STATION_STATE="+h.state,
		"PF_STATION_WORKSPACE="+h.d.workspace,
		"PF_STATION_PI="+filepath.Join(fakes, "fake-pi.mjs"),
		// never the machine's own claude
		"PF_STATION_CLAUDE="+claudeBin,
		"PF_DAEMON_SOCKET="+h.d.sock,
		"FAKE_BUTLER_CONTROL="+h.control,
	)
	return h
}

// writeConfig registers the host's one workspace on its AIHub connections.
func (h *butlerHost) writeConfig(t *testing.T, hubs map[string]map[string]any, workspace map[string]any) {
	t.Helper()
	h.d.config = fixtureConfig(t, filepath.Join(h.xdg, "polyforge", "config.toml"),
		map[string]any{"socket": h.d.sock}, hubs, map[string]map[string]any{h.d.workspace: workspace})
}

// start starts the station on a free port and logs in to its pages. The port is probed free and bound by the station a
// moment later: one that another process took in between is given up for the next.
func (h *butlerHost) start(t *testing.T) {
	t.Helper()
	for attempt := 1; ; attempt++ {
		port := freeLoopbackPort(t)
		h.origin = fmt.Sprintf("http://127.0.0.1:%d", port)
		h.d.extraEnv = append(h.d.extraEnv, fmt.Sprintf("PF_STATION_PORT=%d", port), "PF_STATION_ORIGIN="+h.origin)
		h.d.launch()
		answered, exited, err := awaitAnsweredFace(h.d.sock, time.Now().Add(20*time.Second), h.d.waitedExit)
		if answered {
			h.d.up = true
			break
		}
		if !exited {
			t.Fatalf("the station never answered (log tail: %s)", h.d.logTail())
		}
		h.d.cmd = nil // it ended by itself: nothing for the cleanup to stop
		if attempt == 5 || !strings.Contains(h.d.logTail(), "Could not listen on the configured workstation address") {
			t.Fatalf("the station exited during startup: %v (log tail: %s)", err, h.d.logTail())
		}
	}
	jar, _ := cookiejar.New(nil)
	h.http = &http.Client{Jar: jar, Timeout: 30 * time.Second}
	waitUntil(t, 60*time.Second, "the station's pages to take the login", func() bool {
		code, _ := h.call(t, "POST", "/api/web-auth", map[string]any{"password": "butler-e2e"})
		return code == 200
	})
}

func newButlerHost(t *testing.T, inst *v1Install, project map[string]any, claude bool, prepare ...func(*butlerHost)) *butlerHost {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal(err)
	}
	fakes := scriptedHarnesses(t, node, "pf479_butler_e2e.mjs")
	claudeBin := "/nonexistent/claude-test-guard"
	if claude {
		claudeBin = filepath.Join(fakes, "fake-claude.mjs")
	}
	h := newPageHost(t, inst, node, fakes, claudeBin)
	pi := filepath.Join(fakes, "step-pi")
	script := fmt.Sprintf("#!/bin/sh\nexec %q %q %q \"$@\"\n", node, filepath.Join(fakes, "brain.mjs"), inst.fakepiPath)
	if err := os.WriteFile(pi, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	h.d.extraArgs = append(h.d.extraArgs, "--pi-bin", pi)
	w348WriteFile(t, filepath.Join(h.state, "butler", "settings.json"), `{"handoverThreshold":50000}`)
	ws := fixtureWorkspace("default", v1Project)
	ws["name"] = v1Project
	h.writeConfig(t, map[string]map[string]any{"default": fixtureHub(inst.url, inst.adminKey)}, ws)
	setFixtureProject(t, h.d, project)
	for _, f := range prepare {
		f(h)
	}
	h.start(t)
	t.Cleanup(func() {
		if t.Failed() {
			for _, turn := range h.turns(t) {
				t.Logf("%s %s session=%s pid=%d events=%+v", turn.At, turn.Kind, turn.Session, turn.PID, turn.Events)
			}
			t.Logf("butler rows: %+v", h.rows(t, ""))
			faults, _ := os.ReadFile(filepath.Join(h.control, "errors.log"))
			t.Logf("scripted butler faults:\n%s", faults)
			launches, _ := os.ReadFile(filepath.Join(h.control, "launches.jsonl"))
			t.Logf("scripted Claude launches:\n%s", launches)
		}
	})
	return h
}

func (h *butlerHost) call(t *testing.T, method, path string, body any) (int, map[string]any) {
	t.Helper()
	var r io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		r = strings.NewReader(string(raw))
	}
	req, err := http.NewRequest(method, h.origin+path, r)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Origin", h.origin)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := h.http.Do(req)
	if err != nil {
		return 0, nil
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	if out == nil {
		out = map[string]any{"raw": string(raw)}
	}
	return resp.StatusCode, out
}

// butlerRow is one project's row of GET /api/butler with the ticket butler asked for, as the run pane reads it.
type butlerRow struct {
	Cell    string `json:"cell"`
	Project string `json:"project"`
	Ticket  struct {
		State          string `json:"state"`
		Reason         string `json:"reason"`
		SessionID      string `json:"sessionId"`
		Harness        string `json:"harness"`
		Model          string `json:"model"`
		Generation     int    `json:"generation"`
		LastHandoverAt string `json:"lastHandoverAt"`
	} `json:"ticket"`
	Pending []struct {
		ID      string `json:"id"`
		Title   string `json:"title"`
		Slug    string `json:"slug"`
		Options []struct {
			ID, Label string
		} `json:"options"`
		From string `json:"from"`
	} `json:"pending"`
}

func (h *butlerHost) rows(t *testing.T, wi string) []butlerRow {
	t.Helper()
	code, body := h.call(t, "GET", "/api/butler?wi="+wi, nil)
	if code != 200 {
		t.Fatalf("GET /api/butler: %d %v", code, body)
	}
	raw, _ := json.Marshal(body["rows"])
	var rows []butlerRow
	if err := json.Unmarshal(raw, &rows); err != nil {
		t.Fatalf("GET /api/butler rows: %v (%s)", err, raw)
	}
	return rows
}

func (h *butlerHost) row(t *testing.T, wi string) butlerRow {
	t.Helper()
	rows := h.rows(t, wi)
	if len(rows) != 1 {
		t.Fatalf("butler rows %+v, want the one mapped project's", rows)
	}
	return rows[0]
}

// butlerSessions maps every butler session the host stored to its ticket, "" for one that serves no ticket.
func butlerSessions(t *testing.T, state string) map[string]string {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(state, "sessions", "*", "meta.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for _, path := range paths {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var meta struct {
			ID, Kind string
			Butler   *struct{ Wi string }
		}
		if json.Unmarshal(raw, &meta) != nil || meta.Kind != "butler" {
			continue
		}
		wi := ""
		if meta.Butler != nil {
			wi = meta.Butler.Wi
		}
		out[filepath.Base(filepath.Dir(path))] = wi
	}
	return out
}

// butlerTurn is one line the scripted butler writes per turn of its own.
type butlerTurn struct {
	Session                       string `json:"session"`
	Kind                          string `json:"kind"`
	PID                           int    `json:"pid"`
	Text, Actor, Hub, Project, WI string
	Events                        []struct {
		Kind, WI string
		Data     struct{ ID, Step, From, Text, Lane string }
	}
	ID      string `json:"id"`
	Slug    string `json:"slug"`
	Harness string `json:"harness"`
	At      string `json:"at"`
}

func (h *butlerHost) turns(t *testing.T) []butlerTurn {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(h.control, "turns.jsonl"))
	if err != nil {
		return nil
	}
	var out []butlerTurn
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		var turn butlerTurn
		if json.Unmarshal([]byte(line), &turn) == nil {
			out = append(out, turn)
		}
	}
	return out
}

func turnsOf(turns []butlerTurn, kind string) []butlerTurn {
	var out []butlerTurn
	for _, turn := range turns {
		if turn.Kind == kind {
			out = append(out, turn)
		}
	}
	return out
}

func (h *butlerHost) waitTurn(t *testing.T, kind string, n int, bound time.Duration) []butlerTurn {
	t.Helper()
	var got []butlerTurn
	waitUntil(t, bound, fmt.Sprintf("the butler's turn %q #%d", kind, n), func() bool {
		got = turnsOf(h.turns(t), kind)
		return len(got) >= n
	})
	return got
}

func TestButlerMainLine(t *testing.T) { butlerMainLine(t, "pi") }

func TestButlerMainLineClaude(t *testing.T) { butlerMainLine(t, "claude") }

// butlerLaunch is one start of the scripted Claude: --session-id for a new session, --resume for one it goes on with.
type butlerLaunch struct {
	Session string `json:"session"`
	Mode    string `json:"mode"`
	PID     int    `json:"pid"`
}

func (h *butlerHost) launches(t *testing.T) []butlerLaunch {
	t.Helper()
	raw, _ := os.ReadFile(filepath.Join(h.control, "launches.jsonl"))
	var out []butlerLaunch
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		var l butlerLaunch
		if json.Unmarshal([]byte(line), &l) == nil {
			out = append(out, l)
		}
	}
	return out
}

func butlerMainLine(t *testing.T, harness string) {
	inst := newV1Install(t)
	claude := harness == "claude"
	question := "fix needs the owner: keep the old wording or take the new one?"
	wi := inst.newWI(t, "a ready ticket whose step asks", nil, nil)
	step := func(id, status, body string) map[string]any {
		command := fmt.Sprintf("printf '%%s' %q > result.md && pf step handoff --status %s --body @result.md", body, status)
		return map[string]any{"do": "envelope", "id": id, "end_turn": true, "run": []string{command}}
	}
	t.Cleanup(func() { killOrphans(wi) })
	h := newButlerHost(t, inst, butlerChains[harness], claude, func(h *butlerHost) {
		// The second fix waits here, so its butler can be watched while the step runs.
		held := step("fix", "done", "fixed")
		held["run"] = append([]string{fmt.Sprintf("while [ -e %q ]; do sleep 0.1; done", filepath.Join(h.control, "fix-hold"))}, held["run"].([]string)...)
		if err := os.WriteFile(filepath.Join(h.control, "fix-hold"), nil, 0600); err != nil {
			t.Fatal(err)
		}
		writePlanExtra(t, inst, wi, nil, nil, map[string]any{"by_step": map[string][]map[string]any{
			"fix":    {step("fix", "ask", question), held},
			"review": {step("review", "done", "reviewed")},
		}})
	})
	dir := filepath.Join(h.d.dataDir, "cells", butlerCell, "capsules", wi)
	t.Cleanup(func() {
		if t.Failed() {
			for _, r := range fakeJournal(t, dir) {
				t.Logf("step: %v round %v code %v: %v", r["type"], r["spawn_n"], r["exit_code"], r["output"])
			}
		}
	})
	hold := filepath.Join(h.control, "hold")
	if claude {
		if err := os.WriteFile(hold, nil, 0600); err != nil {
			t.Fatal(err)
		}
		defer os.Remove(hold)
	}

	opening := h.waitTurn(t, "prompt", 1, 60*time.Second)[0]
	var books []string
	for _, name := range []string{"ticket", "common"} {
		raw, err := os.ReadFile(filepath.Join(v1Root(t), "workflows", "_butler", name+".md"))
		if err != nil {
			t.Fatal(err)
		}
		books = append(books, string(raw))
	}
	ticketHandbook := strings.Join(books, "\n\n")
	if opening.Actor != "butler" || opening.Harness != harness || opening.Project != v1Project || opening.Hub != butlerCell ||
		!strings.HasPrefix(opening.Text, ticketHandbook) || strings.Count(opening.Text, ticketHandbook) != 1 ||
		len(opening.Events) != 1 || opening.Events[0].Kind != "run.opened" || opening.Events[0].WI != wi {
		t.Fatalf("unexpected ticket opening: %+v", opening)
	}
	ticketSession := opening.Session
	start := h.waitTurn(t, "started", 1, 30*time.Second)[0]
	if start.WI != wi || start.Session != ticketSession || start.Actor != "butler" || start.Harness != harness {
		t.Fatalf("wrong ticket start: %+v", start)
	}
	model := map[string]string{"pi": "fixture/butler-model", "claude": "opus"}[harness]
	if first := h.row(t, wi); first.Cell != butlerCell || first.Project != v1Project || first.Ticket.SessionID != ticketSession ||
		first.Ticket.Harness != harness || first.Ticket.Model != model || first.Ticket.Generation != 1 {
		t.Errorf("the ticket butler's row: %+v", first)
	}
	inst.waitWIStatus(t, wi, "paused", 180*time.Second)
	slug := wiSlug(t, inst, wi)
	var parked struct {
		Step, Status, Awaiting string
		Handoff                struct{ Status, Body string }
	}
	code, out, stderr := pfAs(t, h.d, "--json", "run", "show", wi)
	if code != 0 || json.Unmarshal([]byte(out), &parked) != nil || parked.Step != "fix" || parked.Status != "needs_owner" ||
		parked.Awaiting != "owner" || parked.Handoff.Status != "ask" || !strings.Contains(parked.Handoff.Body, question) {
		t.Fatalf("parked fix: %d %s %s", code, out, stderr)
	}
	wake := h.waitTurn(t, "wake", 1, 60*time.Second)[0]
	var ticketPrompts []butlerTurn
	for _, turn := range turnsOf(h.turns(t), "prompt") {
		if turn.Session == ticketSession {
			ticketPrompts = append(ticketPrompts, turn)
		}
	}
	if len(ticketPrompts) != 2 || len(ticketPrompts[1].Events) != 1 ||
		ticketPrompts[1].Events[0].Kind != "step.handed_off" || ticketPrompts[1].Events[0].WI != wi || ticketPrompts[1].Events[0].Data.Step != "fix" ||
		strings.Contains(ticketPrompts[1].Text, ticketHandbook) || !strings.Contains(ticketPrompts[1].Text, "# "+wi+" — "+filepath.Join(h.d.capsuleDir(wi), "lane", "LANE.md")) ||
		wake.WI != wi || wake.Slug != slug || wake.Text != question || wake.ID == "" || wake.Session != ticketSession {
		t.Fatalf("unexpected wake: %+v, prompts %v", wake, len(ticketPrompts))
	}
	var row butlerRow
	waitUntil(t, 10*time.Second, "the 「待你确认」 on the host's row", func() bool {
		row = h.row(t, wi)
		return len(row.Pending) == 1
	})
	q := row.Pending[0]
	if q.ID != wake.ID || q.Slug != wi || q.From != "butler:"+butlerCell+"/"+v1Project || len(q.Options) != 0 ||
		!strings.Contains(q.Title, question) {
		t.Fatalf("the pending item: %+v, want the parked question %q on %s", q, question, wake.ID)
	}
	t.Log("The step handoff woke the butler; the owner question is on the host's row")

	// past the threshold: the session writes its handover, and generation 2 opens from it with what it carries
	waitTurnWhere := func(what string, match func(butlerTurn) bool) butlerTurn {
		t.Helper()
		var found *butlerTurn
		waitUntil(t, 60*time.Second, what, func() bool {
			for _, turn := range h.turns(t) {
				if match(turn) {
					copy := turn
					found = &copy
					return true
				}
			}
			return false
		})
		return *found
	}
	handedOver := func(carries ...string) butlerTurn {
		t.Helper()
		note := waitTurnWhere("the ticket session's handover", func(turn butlerTurn) bool {
			return turn.Kind == "handover" && turn.Session == ticketSession
		})
		second := waitTurnWhere("generation 2's opening", func(turn butlerTurn) bool {
			return turn.Kind == "inherit" && strings.HasPrefix(turn.Text, ticketHandbook)
		})
		if note.Session != ticketSession || second.Session == ticketSession || second.Actor != "butler" || second.Harness != harness ||
			!strings.HasPrefix(second.Text, ticketHandbook) || strings.Count(second.Text, ticketHandbook) != 1 {
			t.Fatalf("generation 2's opening: %+v", second)
		}
		for _, c := range carries {
			if !strings.Contains(note.Text, c) || !strings.Contains(second.Text, c) {
				t.Fatalf("generation 2's opening inherits no %q: %+v", c, second)
			}
		}
		history, err := os.ReadFile(filepath.Join(h.state, "sessions", ticketSession, "history.jsonl"))
		if err != nil || !strings.Contains(string(history), note.Text) {
			t.Fatalf("generation 1 handover not persisted: %v", err)
		}
		rawMeta, err := os.ReadFile(filepath.Join(h.state, "sessions", second.Session, "meta.json"))
		var meta struct {
			Butler struct {
				Generation int
				Wi         string
			}
		}
		if err != nil || json.Unmarshal(rawMeta, &meta) != nil || meta.Butler.Generation != 2 || meta.Butler.Wi != wi {
			t.Fatalf("generation 2's session meta: %v %s", err, rawMeta)
		}
		return second
	}
	var second butlerTurn
	if claude {
		h.waitTurn(t, "holding", 1, 30*time.Second)
	}
	reply := "照步骤的建议继续"
	before := len(turnsOf(h.turns(t), "prompt"))
	if code, body := h.call(t, "POST", "/api/inbox/ack", map[string]any{"id": q.ID, "reply": reply}); code != 200 {
		t.Fatalf("POST answer: %d %v", code, body)
	}
	if claude {
		if len(h.row(t, wi).Pending) != 0 {
			t.Fatal("answered item still unread")
		}
		incoming, err := os.ReadFile(filepath.Join(h.state, "mailbox", "butler%3Adefault%2Fe2e.jsonl"))
		if err != nil || !strings.Contains(string(incoming), `"id":"reply:`+q.ID+`"`) || !strings.Contains(string(incoming), reply) || strings.Contains(string(incoming), `"ack":"reply:`+q.ID+`"`) {
			t.Fatalf("missing queued reply: %v %s", err, incoming)
		}
		time.Sleep(2 * time.Second)
		_, dispatched := os.Stat(filepath.Join(dir, "logs", "fakepi-prompt-4.txt"))
		if got := turnsOf(h.turns(t), "answer"); len(got) != 0 || len(turnsOf(h.turns(t), "prompt")) != before || !os.IsNotExist(dispatched) {
			t.Fatalf("the answer reached the butler before its turn ended: %+v", got)
		}
		if err := os.Remove(hold); err != nil {
			t.Fatal(err)
		}
		t.Log("Claude: answer queued during a busy turn")
	}
	if !claude {
		second = handedOver(q.ID, slug)
		t.Log("generation 2 inherited the open item")
	}
	answer := h.waitTurn(t, "answer", 1, 30*time.Second)[0]
	if answer.Text != reply || answer.WI != wi || answer.Slug != slug || answer.ID != q.ID || !claude && answer.Session != second.Session {
		t.Fatalf("the butler's answer: %+v", answer)
	}

	// 6. the ticket butler's process killed while its step runs: the host starts it again after its backoff, the same
	// generation
	var pid int
	var successor string
	waitUntil(t, 30*time.Second, "generation 2 idle beside the running fix", func() bool {
		view := h.row(t, wi).Ticket
		successor = view.SessionID
		raw, _ := os.ReadFile(filepath.Join(h.control, "pids", successor))
		pid, _ = strconv.Atoi(strings.TrimSpace(string(raw)))
		r := gateRun(t, dir)
		return view.State == "running" && view.Generation == 2 && pid > 1 && r.Step == "fix" && r.Session != ""
	})
	letter := func(text string) butlerTurn {
		t.Helper()
		before := len(turnsOf(h.turns(t), "prompt"))
		code, out, stderr := pfAs(t, h.d, "--json", "msg", "send", "--project", v1Project, "--to", "butler", "--about-wi", wi, "--text", text)
		var sent struct{ ID string }
		if code != 0 || json.Unmarshal([]byte(out), &sent) != nil || sent.ID == "" {
			t.Fatalf("letter %q: %d %s %s", text, code, out, stderr)
		}
		read := h.waitTurn(t, "prompt", before+1, 30*time.Second)[before]
		if read.Session != successor || len(read.Events) != 0 ||
			!strings.Contains(read.Text, "[local message id="+sent.ID+" from=user:owner@localhost source=user]\n"+text) {
			t.Fatalf("letter %q was read as %+v", text, read)
		}
		return read
	}
	letter("say hello before the kill")
	if claude {
		second = handedOver(q.ID, reply, slug)
		t.Log("generation 2 inherited the decision")
	}
	if second.Session != successor || h.row(t, wi).Ticket.LastHandoverAt == "" {
		t.Fatalf("the row's generation 2 is %s, its opening was read by %s: %+v", successor, second.Session, h.row(t, wi).Ticket)
	}
	killed := time.Now()
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	waitUntil(t, 5*time.Second, "the row to say restarting", func() bool { return h.row(t, wi).Ticket.State == "restarting" })
	restart := waitTurnWhere("the ticket butler's restart", func(turn butlerTurn) bool {
		at, _ := time.Parse(time.RFC3339Nano, turn.At)
		return turn.Kind == "restart" && turn.Session == successor && at.After(killed)
	})
	at, _ := time.Parse(time.RFC3339Nano, restart.At)
	if restart.PID == pid || at.Sub(killed) < 4*time.Second {
		t.Fatalf("the restart: %+v (%s after the kill), want the same session in a new process after the 5 s backoff", restart, at.Sub(killed))
	}
	if claude {
		var mode string
		for _, l := range h.launches(t) {
			if l.PID == restart.PID {
				mode = l.Mode
			}
		}
		if mode != "--resume" {
			t.Fatalf("the restarted Claude was launched %q, want --resume of its session", mode)
		}
	}
	waitUntil(t, 30*time.Second, "the row to run again", func() bool {
		view := h.row(t, wi).Ticket
		return view.State == "running" && view.Generation == 2 && view.SessionID == successor
	})
	if syscall.Kill(restart.PID, 0) != nil {
		t.Fatal("restarted process is not live")
	}
	// A live PID alone does not establish that the subscription survived the restart.
	if read := letter("confirm the ticket butler resumed"); read.PID != restart.PID ||
		!strings.HasPrefix(read.Text, ticketHandbook) || strings.Count(read.Text, ticketHandbook) != 1 {
		t.Fatalf("read by process %d, want the restarted %d with the handbook once: %.300q", read.PID, restart.PID, read.Text)
	}
	if err := os.Remove(filepath.Join(h.control, "fix-hold")); err != nil {
		t.Fatal(err)
	}

	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	prompt, err := os.ReadFile(filepath.Join(dir, "logs", "fakepi-prompt-4.txt"))
	if err != nil || !strings.HasSuffix(string(prompt), reply) {
		t.Fatalf("owner answer absent from fix prompt: %v", err)
	}
	if got := len(h.row(t, wi).Pending); got != 0 {
		t.Fatalf("the answered item is still listed (%d)", got)
	}
	ownerMail, err := os.ReadFile(filepath.Join(h.state, "mailbox", "owner.jsonl"))
	if err != nil || !strings.Contains(string(ownerMail), `"ack":"`+q.ID+`"`) {
		t.Fatalf("owner question not acknowledged: %v %s", err, ownerMail)
	}
	mail, err := os.ReadFile(filepath.Join(h.state, "mailbox", "butler%3Adefault%2Fe2e.jsonl"))
	if err != nil || !strings.Contains(string(mail), `"id":"reply:`+q.ID+`"`) ||
		strings.Count(string(mail), `{"status":"reply:`+q.ID+`","state":"delivered"`) != 1 ||
		strings.Contains(string(mail), `"ack":"reply:`+q.ID+`"`) {
		t.Fatalf("answer reply not delivered: %v %s", err, mail)
	}
	for session, served := range butlerSessions(t, h.state) {
		if served != wi || session != ticketSession && session != second.Session {
			t.Fatalf("butler session %s serves %q, want the two generations of %s only", session, served, wi)
		}
	}
	// Every wake of the run, by session; the letter above woke nobody but its reader.
	wakes := map[string][]string{}
	var ownerWake string
	for _, turn := range turnsOf(h.turns(t), "prompt") {
		if len(turn.Events) == 0 {
			continue
		}
		var kinds []string
		for _, event := range turn.Events {
			if event.WI != wi {
				t.Fatalf("wake for another ticket: %+v", turn.Events)
			}
			kinds = append(kinds, strings.TrimSuffix(event.Kind+":"+event.Data.Step, ":"))
		}
		wake := strings.Join(kinds, "+")
		if strings.HasPrefix(wake, "run.recovered") {
			wake, ownerWake = "owner", turn.Text
			if len(turn.Events) != 2 || turn.Events[1].Kind != "run.resumed" {
				t.Fatalf("owner wake: %+v", turn.Events)
			}
		}
		if strings.HasPrefix(wake, "run.opened") {
			wake = "opened"
		}
		wakes[turn.Session] = append(wakes[turn.Session], wake)
	}
	wantFirst, wantSecond := []string{"opened", "step.handed_off:fix"}, []string{"owner", "step.handed_off:fix", "step.handed_off:review"}
	if claude {
		wantFirst, wantSecond = append(wantFirst, wantSecond[0]), wantSecond[1:]
	}
	if len(wakes) != 2 || !slices.Equal(wakes[ticketSession], wantFirst) || !slices.Equal(wakes[second.Session], wantSecond) {
		t.Fatalf("ticket wakes per session: %v, want %v then %v", wakes, wantFirst, wantSecond)
	}
	if !strings.Contains(ownerWake, "# 正式答复 "+wi+" — reply:"+q.ID+"\n"+reply+"\n冻结车道：") {
		t.Fatalf("the owner's answer in its wake: %s", ownerWake)
	}
	if answers := turnsOf(h.turns(t), "answer"); len(answers) != 1 {
		t.Fatalf("relayed %d answers, want one", len(answers))
	}
	fmt.Println("PASS B6/B7 same generation resumed without extra work")
}

func TestButlerNoModelStartsNoSession(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "model availability wake", nil, nil)
	h := newButlerHost(t, inst, map[string]any{"butler": map[string]any{
		"auto_run": true, "ticket": w079Models("pi:fixture/not-listed", "claude:claude-opus-5-5"),
	}}, false)
	var row butlerRow
	waitUntil(t, 60*time.Second, "the ticket butler's row to say no model", func() bool {
		rows := h.rows(t, wi)
		if len(rows) == 1 {
			row = rows[0]
		}
		return row.Ticket.State == "no-model"
	})
	if row.Ticket.Reason != "票管家的模型链里没有本机可用的模型" || row.Ticket.SessionID != "" {
		t.Fatalf("the row: %+v, want the reason and no session", row)
	}
	time.Sleep(3 * time.Second)
	if turns := h.turns(t); len(turns) != 0 {
		t.Fatalf("a session ran without a model: %+v", turns)
	}
	if entries, _ := os.ReadDir(filepath.Join(h.control, "pids")); len(entries) != 0 {
		t.Fatalf("a session process started: %v", entries)
	}
	fmt.Println("PASS N1 no runnable model: no session, and the row says why")
}

func pfAs(t *testing.T, d *v1Daemon, args ...string) (int, string, string) {
	t.Helper()
	cmd := exec.Command(d.inst.pfPath, append([]string{"--config", d.configPath()}, args...)...)
	cmd.Env = append(append(os.Environ(), "PF_USER_ID=usr_root"), underTest.cliEnv(d.sock)...)
	cmd.Dir = d.workspace
	v1BusinessCmd(t, cmd)
	var stdout, stderr strings.Builder
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	code := 0
	if err := cmd.Run(); err != nil {
		ee, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("pf %v: %v", args, err)
		}
		code = ee.ExitCode()
	}
	return code, stdout.String(), stderr.String()
}

func TestButlerSourceSparesOnlyBatchAndFixes(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "wake for filing", nil, nil)
	counted := filepath.Join(t.TempDir(), "counted")
	h := newButlerHost(t, inst, map[string]any{"butler": map[string]any{
		"ticket": w079Models("pi:fixture/butler-model"),
		"file": []map[string]any{{"lane": "integrate", "goal": "pf479: a batch", "min": 1, "every_minutes": 60,
			"count": []string{"sh", "-c", `echo run >> "$1"; echo '{"count":1,"key":"b1"}'`, "count", counted}}},
	}}, false, func(h *butlerHost) {
		w348WriteFile(t, filepath.Join(h.d.workspace, ".repo", "app", ".polyforge", "butler.conf"), "ready_lanes=integrate\n")
		w348WriteFile(t, filepath.Join(h.control, "filing"), "")
	})
	d := h.d
	read := func(t *testing.T, wi string) map[string]any {
		t.Helper()
		var item map[string]any
		if err := inst.client.Do("GET", "/api/v1/work-items/"+wi, nil, &item); err != nil {
			t.Fatalf("get %s: %v", wi, err)
		}
		return item
	}
	batches := func() (out []string) {
		db := w11DB(t, inst)
		defer db.Close()
		rows, err := db.Query(`SELECT id FROM work_items WHERE bundle_name='integrate'`)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				t.Fatal(err)
			}
			out = append(out, id)
		}
		return out
	}
	t.Run("ready lanes", func(t *testing.T) {
		runs := func() int { return strings.Count(v1ReadString(counted), "run") }
		waitUntil(t, 60*time.Second, "the schedule to file its batch", func() bool { return len(batches()) == 1 })
		// A host restart counts again and finds the same key filed.
		d.stop()
		d.start()
		waitUntil(t, 60*time.Second, "the schedule's second count", func() bool { return runs() == 2 })
		time.Sleep(2 * time.Second)
		got := batches()
		if len(got) != 1 {
			t.Fatalf("the same key filed a second batch: %v", got)
		}
		inst.trackWI(got[0])
		if item := read(t, got[0]); item["status"] != "ready" || item["source"] != "butler" {
			t.Fatalf("the scheduled batch: status %v source %v, want ready, butler", item["status"], item["source"])
		}
	})
	if code, out, errText := pfAs(t, d, "submit", wi); code != 0 {
		t.Fatalf("submit: %d %s %s", code, out, errText)
	}
	defer os.WriteFile(filepath.Join(h.control, "stop"), nil, 0600)
	h.waitTurn(t, "prompt", 1, 60*time.Second)
	n := 0
	var body string
	butler := func(t *testing.T, args ...string) (int, string, string) {
		t.Helper()
		data, err := json.Marshal(map[string]any{"args": args, "input": body})
		if err != nil {
			t.Fatal(err)
		}
		path := func(name string) string { return filepath.Join(h.control, name+strconv.Itoa(n)) }
		if err := os.WriteFile(path("tmp"), data, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(path("tmp"), path("request")); err != nil {
			t.Fatal(err)
		}
		var result struct {
			Code     int
			Out, Err string
		}
		waitUntil(t, 30*time.Second, "butler CLI", func() bool {
			raw, err := os.ReadFile(path("result"))
			return err == nil && json.Unmarshal(raw, &result) == nil
		})
		n++
		return result.Code, result.Out, result.Err
	}
	created := func(t *testing.T, args ...string) map[string]any {
		t.Helper()
		code, out, errText := butler(t, append([]string{"--json", "file", "create", "--project", v1Project}, args...)...)
		if code != 0 {
			t.Fatalf("pf file create %v as the butler: exit %d: %s %s", args, code, out, errText)
		}
		var item map[string]any
		if err := json.Unmarshal([]byte(out), &item); err != nil {
			t.Fatalf("pf file create answer: %v (%s)", err, out)
		}
		inst.trackWI(fmt.Sprint(item["id"]))
		return item
	}
	// A butler files drafts only, on whatever lane.
	for _, lane := range []string{"integrate", "develop"} {
		body = `{"status":"ready","bundle_name":"` + lane + `","goal":"pf479: a change"}`
		code, _, errText := butler(t, "file", "create", "--project", v1Project, "--stdin")
		if code == 0 || !strings.Contains(errText, "A butler files drafts only") {
			t.Errorf("a ready %s ticket from the butler: exit %d %s", lane, code, errText)
		}
	}
	change := created(t, "--bundle", "develop", "--goal", "pf479: a change the butler proposes", "--content", v1AcceptanceContent)
	changeID := fmt.Sprint(change["id"])
	waitOwner := func(wi string) {
		t.Helper()
		awaitOwner(t, inst, wi)
		waitUntil(t, 60*time.Second, wi+" to wait on a person", func() bool { return read(t, wi)["status"] == "needs_owner" })
		if got := read(t, wi); got["source"] != "butler" {
			t.Fatalf("%s: source %v, want butler", wi, got["source"])
		}
	}
	waitOwner(changeID)
	code, _, errText := pfAs(t, d, "file", "analysis", "confirm", changeID)
	if code == 0 || !strings.Contains(errText, "needs a maintainer's approval") || !strings.Contains(errText, "source butler") {
		t.Fatalf("confirming the butler's develop ticket without approval: exit %d %s", code, errText)
	}
	if code, out, errText := pfAs(t, d, "file", "analysis", "confirm", changeID, "--approve"); code != 0 {
		t.Fatalf("confirming it with the approval: exit %d %s %s", code, out, errText)
	}
	if got := read(t, changeID); got["status"] != "ready" {
		t.Fatalf("the approved ticket: %v, want ready", got["status"])
	}
	fmt.Println("PASS S2 any other lane: refused ready; its draft needs a person's approval, as an agent's")

	// a fix filed for what a step found (it names whose host claims it): the butler's, and no approval asked
	fix := created(t, "--bundle", "develop", "--goal", "pf479: fix the red the batch found", "--content", v1AcceptanceContent)
	fixID := fmt.Sprint(fix["id"])
	waitOwner(fixID)
	// claim_for is the holding daemon's write for the fix a step files (a butler-filed work item's fixes are stamped
	// butler, stephub's stepFileSource): written here as that daemon writes it
	db := w11DB(t, inst)
	if _, err := db.Exec(`UPDATE work_items SET attrs=json_set(COALESCE(attrs,'{}'),'$.claim_for',json(?1)) WHERE id=?2`,
		`{"user":"usr_root","reason":"fixes:culprit"}`, fixID); err != nil {
		t.Fatal(err)
	}
	db.Close()
	if code, out, errText := pfAs(t, d, "file", "analysis", "confirm", fixID); code != 0 {
		t.Fatalf("confirming the butler's fix without approval: exit %d %s %s", code, out, errText)
	}
	if got := read(t, fixID); got["status"] != "ready" || got["source"] != "butler" {
		t.Fatalf("the butler's fix: %v / %v, want ready, butler", got["status"], got["source"])
	}
	fmt.Println("PASS S3 the butler's fix for a culprit needs no approval")
}
