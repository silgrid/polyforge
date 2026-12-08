package test

// carries: apps/workstation/service/butler.ts, apps/workstation/service/station.ts, apps/workstation/service/adapters/pi.ts, workflows/_butler/*, packages/pf-cli/src/verbs/file/butler.ts, packages/pf-cli/src/verbs/file/create.ts, packages/pf-cli/src/verbs/file/ops.ts, packages/pf-station/src/engine/pull.ts, test/fixtures/butler/*

// pf479_butler_e2e_test.go — the butler end to end: a real AIHub, the station
// started from the release entry (the workstation service: its pages, its
// sessions and the engine in one process, as the launcher starts it), the
// butler's session run on a scripted harness (fixtures/butler: the Pi RPC or
// the Claude stream-json the host's adapters read, around one fixed rule set
// for a model, brain.mjs), the step agents played by fakepi. Nothing calls a
// model.
//
//   - TestPF479ButlerMainLine (Pi) and TestPF479ButlerMainLineClaude: the
//     host starts one butler session for its
//     mapped project; its watcher (workflows/_butler/watch.mjs) pulls the
//     ready ticket with `pf ops pull` — nobody submits it — and the model
//     sleeps meanwhile; the step parks on a question; the watcher wakes the
//     session, which puts a 「待你确认」 on its list (the count the page's
//     badges show); the answer through the host's route reaches the session,
//     which sends it to the step with `pf answer`, and the ticket runs to
//     done; past the handover threshold the session writes its handover and
//     the next generation opens from it; a killed session process comes back
//     after the backoff, the same generation. Under Claude the watcher also
//     runs with its run limit (shortened for the test): each exit 75 is a turn
//     that only starts it again — no item, no pf command.
//   - TestPF479ButlerNoModelStartsNoSession: a project whose chain names no
//     model this host runs gets no session, and its row says why.
//   - TestPF479ButlerSourceSparesOnlyBatchRehearsalAndFixes: what the butler
//     files is stamped butler; only the declared batch and rehearsal lanes
//     are filed ready (once per key), and a fix a step files for a culprit
//     runs without approval; any other ticket of the butler's waits for a
//     person's approval like an agent's.
//
// The butler runs only in the release entry: whatever ENGINE_UNDER_TEST says,
// these scenarios start src.ts (optEntry).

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
	http    *http.Client
}

const butlerCell = "default"

// butlerChains give the project a chain whose one candidate the scripted harness runs.
var butlerChains = map[string]string{
	"pi": "steps:\n  e2e:\n    default: { models: [pi:fixture/butler-model] }\n",
	// the butler follows the default row; the lane's steps keep fakepi
	"claude": "steps:\n  e2e:\n    default: { models: [claude:opus] }\n    fix: { models: [pi:fixture/butler-model] }\n    review: { models: [pi:fixture/butler-model] }\n",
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

// newButlerHost starts the station; files are written under its state directory (PF_STATION_STATE) before it starts.
// claude names whether the host has the scripted Claude (else no claude at all); env goes to the station's
// environment.
func newButlerHost(t *testing.T, inst *v1Install, yaml string, files map[string]string, claude bool, env []string, opts ...daemonOpt) *butlerHost {
	t.Helper()
	root := v1Root(t)
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal(err)
	}
	fakes := t.TempDir()
	for _, name := range []string{"brain.mjs", "fake-pi.mjs", "fake-claude.mjs"} {
		raw, err := os.ReadFile(filepath.Join(root, "test", "fixtures", "butler", name))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(fakes, name), raw, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	claudeBin := "/nonexistent/claude-test-guard"
	if claude {
		claudeBin = filepath.Join(fakes, "fake-claude.mjs")
	}
	h := &butlerHost{state: t.TempDir(), control: t.TempDir()}
	port := freeLoopbackPort(t)
	h.origin = fmt.Sprintf("http://127.0.0.1:%d", port)
	entry := tsStationHost{argv: []string{node, "--conditions=source", filepath.Join(root, "apps", "workstation", "service", "src.ts")}}
	h.d = newV1Daemon(t, inst, append([]daemonOpt{optEntry(entry)}, opts...)...)
	if yaml != "" {
		w079Yaml(t, h.d.workspace, yaml)
	}
	registry, _ := json.Marshal(map[string]any{"version": 1, "workspaces": []map[string]any{
		{"path": h.d.workspace, "name": "e2e", "addedAt": time.Now().UTC().Format(time.RFC3339)}}})
	files = mergeFiles(files, map[string]string{"workspaces.json": string(registry)})
	for rel, body := range files {
		path := filepath.Join(h.state, rel)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// The pages read the default Cell and its mapping from the Host file, as the launcher's station does; the engine
	// reads its own --config.
	xdg := t.TempDir()
	if err := os.MkdirAll(filepath.Join(xdg, "polyforge"), 0o700); err != nil {
		t.Fatal(err)
	}
	projects := h.d.projects
	if len(projects) == 0 {
		projects = []string{v1Project}
	}
	quoted := make([]string, len(projects))
	for i, p := range projects {
		quoted[i] = strconv.Quote(p)
	}
	hostFile := fmt.Sprintf("server = %q\napi_key = %q\nuser_id = \"usr_root\"\n\n[workspace.%q]\nprojects = [%s]\n", inst.url, inst.adminKey, h.d.workspace, strings.Join(quoted, ", "))
	if err := os.WriteFile(filepath.Join(xdg, "polyforge", "cli.toml"), []byte(hostFile), 0o600); err != nil {
		t.Fatal(err)
	}
	h.d.extraEnv = append(h.d.extraEnv,
		"XDG_CONFIG_HOME="+xdg,
		"PF_STATION_PASSWORD=butler-e2e",
		fmt.Sprintf("PF_STATION_PORT=%d", port),
		"PF_STATION_ORIGIN="+h.origin,
		"PF_STATION_STATE="+h.state,
		"PF_STATION_WORKSPACE="+h.d.workspace,
		"PF_STATION_PI="+filepath.Join(fakes, "fake-pi.mjs"),
		// never the machine's own claude
		"PF_STATION_CLAUDE="+claudeBin,
		// the butler's pf (its watcher, its answers) reaches this station
		"PF_DAEMON_SOCKET="+h.d.sock,
		"FAKE_BUTLER_CONTROL="+h.control,
	)
	h.d.extraEnv = append(h.d.extraEnv, env...)
	h.d.start()
	jar, _ := cookiejar.New(nil)
	h.http = &http.Client{Jar: jar, Timeout: 30 * time.Second}
	waitUntil(t, 60*time.Second, "the station's pages to take the login", func() bool {
		code, _ := h.call(t, "POST", "/api/web-auth", map[string]any{"password": "butler-e2e"})
		return code == 200
	})
	t.Cleanup(func() {
		if t.Failed() {
			raw, _ := os.ReadFile(filepath.Join(h.control, "turns.jsonl"))
			t.Logf("butler turns:\n%s", raw)
			log, _ := os.ReadFile(filepath.Join(h.dir(), "watch.log"))
			t.Logf("watch.log:\n%s", log)
			faults, _ := os.ReadFile(filepath.Join(h.control, "errors.log"))
			t.Logf("scripted butler faults:\n%s", faults)
			launches, _ := os.ReadFile(filepath.Join(h.control, "launches.jsonl"))
			t.Logf("scripted Claude launches:\n%s", launches)
		}
	})
	return h
}

func mergeFiles(a, b map[string]string) map[string]string {
	out := map[string]string{}
	for k, v := range a {
		out[k] = v
	}
	for k, v := range b {
		out[k] = v
	}
	return out
}

// dir is the project's butler state directory.
func (h *butlerHost) dir() string { return filepath.Join(h.state, "butler", butlerCell, v1Project) }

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

// butlerRow is one row of GET /api/butler (the 设置 › AIHub panel and the 运行态 tabs read it).
type butlerRow struct {
	Cell       string `json:"cell"`
	Project    string `json:"project"`
	State      string `json:"state"`
	Reason     string `json:"reason"`
	SessionID  string `json:"sessionId"`
	Harness    string `json:"harness"`
	Model      string `json:"model"`
	Generation int    `json:"generation"`
	Context    *struct {
		Used      int `json:"used"`
		Threshold int `json:"threshold"`
	} `json:"context"`
	LastHandoverAt string `json:"lastHandoverAt"`
	Pending        []struct {
		ID      string `json:"id"`
		Title   string `json:"title"`
		Slug    string `json:"slug"`
		Options []struct {
			ID string `json:"id"`
		} `json:"options"`
		Answered *struct {
			Reply string `json:"reply"`
			At    string `json:"at"`
		} `json:"answered"`
	} `json:"pending"`
}

func (h *butlerHost) rows(t *testing.T) []butlerRow {
	t.Helper()
	code, body := h.call(t, "GET", "/api/butler", nil)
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

func (h *butlerHost) row(t *testing.T) butlerRow {
	t.Helper()
	rows := h.rows(t)
	if len(rows) != 1 {
		t.Fatalf("butler rows %+v, want the one mapped project's", rows)
	}
	return rows[0]
}

// butlerTurn is one line the scripted butler writes per turn of its own.
type butlerTurn struct {
	Session    string   `json:"session"`
	Kind       string   `json:"kind"`
	PID        int      `json:"pid"`
	Generation int      `json:"generation"`
	Inherited  string   `json:"inherited"`
	Actor      string   `json:"actor"`
	Events     []string `json:"events"`
	Added      []string `json:"added"`
	Handbook   bool     `json:"handbook"`
	ID         string   `json:"id"`
	Slug       string   `json:"slug"`
	Code       int      `json:"code"`
	Harness    string   `json:"harness"`
	Watch      string   `json:"watch"`
	Background string   `json:"background"`
	Timeout    string   `json:"timeout"`
	Out        string   `json:"out"`
	Err        string   `json:"err"`
	At         string   `json:"at"`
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

// butlerWatch is the watcher's settings for a test: the same checks, seconds apart instead of minutes.
const butlerWatch = `{"pullSeconds":1,"statusSeconds":1,"settleSeconds":1,"heartbeatSeconds":2}`

func TestPF479ButlerMainLine(t *testing.T) { butlerMainLine(t, "pi") }

func TestPF479ButlerMainLineClaude(t *testing.T) { butlerMainLine(t, "claude") }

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
	wi := inst.newWI(t, "pf479: a ticket the butler pulls, whose step asks", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "incomplete", "blocker": map[string]any{"reason": question, "park": "question"}},
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}, nil)
	t.Cleanup(func() { killOrphans(wi) })
	var env []string
	if claude {
		// the watcher's 25-minute run limit, as 3 s
		env = append(env, "FAKE_BUTLER_MINUTES=0.05")
	}
	h := newButlerHost(t, inst, butlerChains[harness], map[string]string{
		filepath.Join("butler", butlerCell, v1Project, "watch.json"): butlerWatch,
		filepath.Join("butler", "settings.json"):                     `{"handoverThreshold":50000}`,
	}, claude, env)
	// Past the threshold, and below the overrun at which the host would compose the handover itself, the session is
	// asked at the end of a turn after the context was reported. Pi reports it after a turn: past from the start, the
	// ask follows the wake, and generation 2 inherits the open item it answers. Claude reports it within a turn: past
	// once the answer is in, the ask follows the next turn (a run-limit restart), and generation 2 inherits the
	// decision.
	overThreshold := func() {
		if err := os.WriteFile(filepath.Join(h.control, "tokens"), []byte("52000\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if !claude {
		overThreshold()
	}

	// 1. one session for the one mapped project, its opening from the handbook, its watcher running
	opening := h.waitTurn(t, "opening", 1, 60*time.Second)[0]
	if opening.Generation != 1 || opening.Inherited != "" || opening.Actor != "butler" || opening.Harness != harness {
		t.Fatalf("the first opening: %+v, want generation 1 on %s, nothing inherited, PF_ACTOR=butler", opening, harness)
	}
	// how the opening has the watcher run: Claude's background command, under its run limit, with the timeout the
	// limit fits in; Pi's bg_run, unlimited
	if claude && (opening.Background != "run_in_background" || opening.Timeout != "1800000" || !strings.Contains(opening.Watch, "--max-minutes 25")) ||
		!claude && (opening.Background != "bg_run" || strings.Contains(opening.Watch, "--max-minutes")) {
		t.Fatalf("the opening's watcher command on %s: %+v", harness, opening)
	}
	model := map[string]string{"pi": "fixture/butler-model", "claude": "opus"}[harness]
	first := h.row(t)
	if first.Cell != butlerCell || first.Project != v1Project || first.SessionID != opening.Session || first.Harness != harness ||
		first.Model != model || first.Generation != 1 {
		t.Fatalf("the butler row: %+v", first)
	}
	waitUntil(t, 30*time.Second, "the watcher's heartbeat", func() bool {
		_, err := os.Stat(filepath.Join(h.dir(), "heartbeat.json"))
		return err == nil
	})
	fmt.Println("PASS B1 one butler session for the mapped project, its watcher started from the opening")

	// 2. the watcher pulls the ready ticket — nobody submits it — and the step parks on its question
	inst.waitWIStatus(t, wi, "parked", 180*time.Second)
	slug := wiSlug(t, inst, wi)
	if raw, _ := os.ReadFile(filepath.Join(h.dir(), "watch.log")); !strings.Contains(string(raw), "pulled "+slug) {
		t.Fatalf("the watcher's log names no pull of %s:\n%s", slug, raw)
	}
	if x := readExecution(t, h.d.capsuleDir(wi)); x.CurrentStep != "fix" || !strings.Contains(x.BlockedReason, question) {
		t.Fatalf("the park is fix's, on its question: %+v", x)
	}
	fmt.Println("PASS B2 the watcher's pf ops pull claimed the ready ticket; its step parked on a question")

	// 3. the watcher wakes the session; the question becomes a 「待你确认」, which the host reports
	wake := h.waitTurn(t, "wake", 1, 60*time.Second)[0]
	if len(wake.Added) != 1 || !wake.Handbook || !strings.Contains(strings.Join(wake.Events, "\n"), "处于 parked") {
		t.Fatalf("the wake: %+v, want the parked ticket among its events, the handbook printed, one item added", wake)
	}
	for _, turn := range h.turns(t) {
		if turn.Kind == "wake" {
			break
		}
		if turn.Kind != "opening" && turn.Kind != "renew" {
			t.Fatalf("the model was woken before the park: %+v", turn)
		}
	}
	var row butlerRow
	waitUntil(t, 10*time.Second, "the 「待你确认」 on the host's row", func() bool {
		row = h.row(t)
		return len(row.Pending) == 1
	})
	q := row.Pending[0]
	if q.ID != wake.Added[0] || q.Slug != slug || len(q.Options) != 2 || !strings.Contains(q.Title, slug) {
		t.Fatalf("the pending item: %+v, want %s on %s with two options", q, wake.Added[0], slug)
	}
	fmt.Println("PASS B3 the park woke the butler; its 「待你确认」 is on the host's row (the badges' count)")

	// past the threshold: the session writes its handover, and generation 2 opens from it with what it carries
	handedOver := func(carries ...string) butlerTurn {
		t.Helper()
		h.waitTurn(t, "handover", 1, 60*time.Second)
		second := h.waitTurn(t, "opening", 2, 60*time.Second)[1]
		if second.Generation != 2 || second.Session == opening.Session {
			t.Fatalf("generation 2's opening: %+v", second)
		}
		for _, c := range carries {
			if !strings.Contains(second.Inherited, c) {
				t.Fatalf("generation 2's opening inherits no %q: %+v", c, second)
			}
		}
		if _, err := os.Stat(filepath.Join(h.dir(), "handover", "1.md")); err != nil {
			t.Fatalf("generation 1's handover: %v", err)
		}
		if r := h.row(t); r.Generation != 2 || r.SessionID != second.Session || r.LastHandoverAt == "" {
			t.Fatalf("the row after the handover: %+v", r)
		}
		return second
	}
	var second butlerTurn
	if !claude {
		second = handedOver(q.ID, slug)
		fmt.Println("PASS B5 past the threshold the butler handed over; generation 2 opened with the open item")
	}

	// 4. the answer through the host reaches the session, which sends it to the step with pf answer; the ticket runs on.
	// Under Claude it is given while a turn of the butler's own runs: it waits on its item, marked answered, and goes
	// as the next prompt once that turn ends.
	hold := filepath.Join(h.control, "hold")
	if claude {
		if err := os.WriteFile(hold, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		h.waitTurn(t, "holding", 1, 30*time.Second)
	}
	if code, body := h.call(t, "POST", "/api/butler/"+butlerCell+"/"+v1Project+"/answer", map[string]any{"id": q.ID, "option": "go"}); code != 200 {
		t.Fatalf("POST answer: %d %v", code, body)
	}
	if claude {
		held := h.row(t).Pending
		if len(held) != 1 || held[0].ID != q.ID || held[0].Answered == nil || held[0].Answered.Reply != "选项 go「照步骤的建议继续」" {
			t.Fatalf("the answer given mid-turn: %+v, want it on its item, marked answered", held)
		}
		time.Sleep(2 * time.Second)
		if got := turnsOf(h.turns(t), "answer"); len(got) != 0 || inst.wiStatus(t, wi) != "parked" {
			t.Fatalf("the answer reached the butler before its turn ended: %+v", got)
		}
		if err := os.Remove(hold); err != nil {
			t.Fatal(err)
		}
		fmt.Println("PASS B4a Claude: an answer given mid-turn waits on its item, marked answered")
	}
	answer := h.waitTurn(t, "answer", 1, 30*time.Second)[0]
	if answer.Code != 0 || answer.Slug != slug || answer.ID != q.ID || !claude && answer.Session != second.Session {
		t.Fatalf("the butler's pf answer: %+v", answer)
	}
	if claude {
		overThreshold()
	}
	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	if kinds := h.d.eventKinds(t, wi); !contains(kinds, "owner_message") {
		t.Fatalf("the relayed answer is on the event record: %v", kinds)
	}
	if got := len(h.rows(t)[0].Pending); got != 0 {
		t.Fatalf("the answered item is still listed (%d)", got)
	}
	fmt.Println("PASS B4 the answer went through the butler's pf answer; the ticket ran to done")
	if claude {
		second = handedOver(q.ID+"：用户选「照步骤的建议继续」", slug)
		fmt.Println("PASS B5 past the threshold the butler handed over; generation 2 opened with its decision")
	}

	// 6. the session's process killed: the host starts it again after its backoff, the same generation
	raw, err := os.ReadFile(filepath.Join(h.control, "pids", second.Session))
	if err != nil {
		t.Fatal(err)
	}
	pid, _ := strconv.Atoi(strings.TrimSpace(string(raw)))
	if pid != second.PID {
		t.Fatalf("generation 2's process %d, its opening's %d", pid, second.PID)
	}
	killed := time.Now()
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	waitUntil(t, 5*time.Second, "the row to say restarting", func() bool { return h.row(t).State == "restarting" })
	restart := h.waitTurn(t, "restart", 1, 30*time.Second)[0]
	at, _ := time.Parse(time.RFC3339Nano, restart.At)
	if restart.Session != second.Session || restart.PID == pid || at.Sub(killed) < 4*time.Second {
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
		r := h.row(t)
		return r.State == "running" && r.Generation == 2 && r.SessionID == second.Session
	})
	waitUntil(t, 30*time.Second, "the watcher restarted by the new process", func() bool {
		raw, _ := os.ReadFile(filepath.Join(h.dir(), "watch.pid"))
		p, _ := strconv.Atoi(strings.TrimSpace(string(raw)))
		return p > 0 && syscall.Kill(p, 0) == nil
	})
	fmt.Println("PASS B6 a killed session process came back after the backoff, the same generation, its watcher started again")

	if !claude {
		return
	}
	// 7. the run limit: each exit 75 was a turn that only started the watcher again
	// past the restart too: the restarted process's watcher keeps its limit
	h.waitTurn(t, "renew", 1+len(turnsOf(h.turns(t), "renew")), 30*time.Second)
	renews := turnsOf(h.turns(t), "renew")
	if len(renews) < 2 || renews[len(renews)-1].PID != restart.PID {
		t.Fatalf("run-limit turns %+v, want several, the last in the restarted process %d", renews, restart.PID)
	}
	for _, r := range renews {
		if r.Code != 75 || !strings.Contains(r.Out, "到时续起") || len(r.Added) != 0 {
			t.Fatalf("a run-limit turn: %+v, want exit 75 with the restart line and nothing judged", r)
		}
	}
	if n := strings.Count(func() string { raw, _ := os.ReadFile(filepath.Join(h.dir(), "watch.log")); return string(raw) }(), "run limit: exit 75"); n < len(renews) {
		t.Fatalf("watch.log names %d run-limit exits, the butler turned on %d", n, len(renews))
	}
	if got := len(h.rows(t)[0].Pending); got != 0 {
		t.Fatalf("a run-limit turn left %d items on the list", got)
	}
	answers := turnsOf(h.turns(t), "answer")
	if len(answers) != 1 {
		t.Fatalf("pf answer ran %d times, want only the relayed answer's", len(answers))
	}
	fmt.Println("PASS B7 Claude: each run-limit exit (75) was a turn that only started the watcher again")
}

func TestPF479ButlerNoModelStartsNoSession(t *testing.T) {
	inst := newV1Install(t)
	h := newButlerHost(t, inst, "steps:\n  e2e:\n    default: { models: [pi:fixture/not-listed, claude:claude-opus-5-5] }\n", nil, false, nil)
	var row butlerRow
	waitUntil(t, 60*time.Second, "the butler row to say no model", func() bool {
		rows := h.rows(t)
		if len(rows) == 1 {
			row = rows[0]
		}
		return row.State == "no-model"
	})
	if row.Reason != "项目的模型链里没有本机可用的模型" || row.SessionID != "" {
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

// pfAs runs the pf under test at d, with d's workspace mapping and extra environment entries; it answers the exit code
// and both outputs.
func pfAs(t *testing.T, d *v1Daemon, env []string, args ...string) (int, string, string) {
	t.Helper()
	cmd := exec.Command(d.inst.pfPath, append([]string{"--config", mappingConfigPath(t, d.workspace, []string{v1Project})}, args...)...)
	// through the station, which stamps the source of a create, as the butler's pf runs
	cmd.Env = append(append(os.Environ(), "PF_USER_ID=usr_root"), underTest.cliEnv(d.sock)...)
	cmd.Env = append(cmd.Env, env...)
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

func TestPF479ButlerSourceSparesOnlyBatchRehearsalAndFixes(t *testing.T) {
	inst := newV1Install(t)
	d := newV1Daemon(t, inst)
	conf := filepath.Join(d.workspace, ".repo", "app", ".polyforge")
	if err := os.MkdirAll(conf, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(conf, "butler.conf"), []byte("ready_lanes=integrate,rehearse\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	d.start()
	butler := []string{"PF_ACTOR=butler"}
	created := func(args ...string) map[string]any {
		t.Helper()
		code, out, errText := pfAs(t, d, butler, append([]string{"--json", "file", "create", "--project", v1Project}, args...)...)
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
	read := func(wi string) map[string]any {
		t.Helper()
		var item map[string]any
		if err := inst.client.Do("GET", "/api/v1/work-items/"+wi, nil, &item); err != nil {
			t.Fatalf("get %s: %v", wi, err)
		}
		return item
	}

	// the batch and the rehearsal: filed ready, stamped butler, once per key
	batch := created("--bundle", "integrate", "--goal", "pf479: a batch", "--ready", "--idem", "butler:integrate:b1")
	again := created("--bundle", "integrate", "--goal", "pf479: a batch", "--ready", "--idem", "butler:integrate:b1")
	rehearsal := created("--bundle", "rehearse", "--goal", "pf479: a rehearsal", "--ready", "--idem", "butler:rehearse:r1")
	if again["id"] != batch["id"] {
		t.Fatalf("the same key filed a second batch: %v, %v", batch["id"], again["id"])
	}
	for _, item := range []map[string]any{batch, rehearsal} {
		got := read(fmt.Sprint(item["id"]))
		if got["status"] != "ready" || got["source"] != "butler" {
			t.Fatalf("the butler's %v: status %v source %v, want ready, butler", got["bundle_name"], got["status"], got["source"])
		}
	}
	fmt.Println("PASS S1 the batch and the rehearsal are filed ready, stamped butler, once per key")

	// any other lane: not ready, and its draft waits for a person's approval as an agent's does
	code, _, errText := pfAs(t, d, butler, "file", "create", "--project", v1Project, "--bundle", "develop", "--goal", "pf479: a change", "--ready", "--idem", "butler:develop:x")
	if code == 0 || !strings.Contains(errText, "files ready only on integrate, rehearse") {
		t.Fatalf("a ready develop ticket from the butler: exit %d %s", code, errText)
	}
	change := created("--bundle", "develop", "--goal", "pf479: a change the butler proposes", "--content", v1AcceptanceContent)
	changeID := fmt.Sprint(change["id"])
	// its analysis hands it to a person
	waitOwner := func(wi string) {
		t.Helper()
		waitUntil(t, 60*time.Second, wi+" to wait on a person", func() bool { return read(wi)["status"] == "needs_owner" })
		if got := read(wi); got["source"] != "butler" {
			t.Fatalf("%s: source %v, want butler", wi, got["source"])
		}
	}
	waitOwner(changeID)
	code, _, errText = pfAs(t, d, nil, "file", "analysis", "confirm", changeID)
	if code == 0 || !strings.Contains(errText, "needs a maintainer's approval") || !strings.Contains(errText, "source butler") {
		t.Fatalf("confirming the butler's develop ticket without approval: exit %d %s", code, errText)
	}
	if code, out, errText := pfAs(t, d, nil, "file", "analysis", "confirm", changeID, "--approve"); code != 0 {
		t.Fatalf("confirming it with the approval: exit %d %s %s", code, out, errText)
	}
	if got := read(changeID); got["status"] != "ready" {
		t.Fatalf("the approved ticket: %v, want ready", got["status"])
	}
	fmt.Println("PASS S2 any other lane: refused ready; its draft needs a person's approval, as an agent's")

	// a fix filed for what a step found (it names whose host claims it): the butler's, and no approval asked
	fix := created("--bundle", "develop", "--goal", "pf479: fix the red the batch found", "--content", v1AcceptanceContent)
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
	if code, out, errText := pfAs(t, d, nil, "file", "analysis", "confirm", fixID); code != 0 {
		t.Fatalf("confirming the butler's fix without approval: exit %d %s %s", code, out, errText)
	}
	if got := read(fixID); got["status"] != "ready" || got["source"] != "butler" {
		t.Fatalf("the butler's fix: %v / %v, want ready, butler", got["status"], got["source"])
	}
	fmt.Println("PASS S3 the butler's fix for a culprit needs no approval")
}
