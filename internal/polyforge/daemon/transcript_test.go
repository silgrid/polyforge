package daemon

// transcript_test.go: the transcript read face (polyforge#287) — the
// dispatch index and the step/round/spawn selection over a capsule whose
// steps ran under both harnesses, the split of a conversation that spans
// dispatches, paging, a capsule with no record, a running dispatch read
// from its live harness file, the journal's untrusted paths, and the
// route: a held job, a terminal work item's capsule, the step-process
// refusal and the bad query.

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/capsule"
	"github.com/silgrid/polyforge/internal/common/protocol"
	"github.com/silgrid/polyforge/internal/polyforge/cli"
)

// transcriptCapsuleFixture is one capsule's journal and session files.
type transcriptCapsuleFixture struct {
	dir     string
	entries []capsule.SpawnJournalEntry
}

func newTranscriptFixture(t *testing.T) *transcriptCapsuleFixture {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "capsule")
	for _, d := range []string{capsule.DirSession, capsule.DirRuntimeState} {
		if err := os.MkdirAll(filepath.Join(dir, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return &transcriptCapsuleFixture{dir: dir}
}

// dispatch appends one journal line; transcriptToken names the session
// file the line declares (its own token, or a predecessor's for a resumed
// pi dispatch).
func (f *transcriptCapsuleFixture) dispatch(t *testing.T, spawn int, step string, round int64, h string, resume bool, started, transcriptToken string) {
	t.Helper()
	token := fmt.Sprintf("hdl#%d", spawn)
	if transcriptToken == "" {
		transcriptToken = token
	}
	f.entries = append(f.entries, capsule.SpawnJournalEntry{
		At: started, StartedAt: started, StepID: step, SpawnToken: token, SpawnN: spawn, Round: round,
		Harness: h, Resume: resume, PID: 0,
		Transcript: filepath.Join(f.dir, capsule.DirSession, "session-"+transcriptToken+".jsonl"),
	})
	var b strings.Builder
	for _, e := range f.entries {
		raw, _ := json.Marshal(e)
		b.Write(raw)
		b.WriteByte('\n')
	}
	if err := os.WriteFile(filepath.Join(f.dir, capsule.DirRuntimeState, capsule.SpawnJournalFile), []byte(b.String()), 0o644); err != nil {
		t.Fatal(err)
	}
}

// appendSession appends records to the capsule copy of token.
func (f *transcriptCapsuleFixture) appendSession(t *testing.T, token string, lines ...string) {
	t.Helper()
	appendLines(t, filepath.Join(f.dir, capsule.DirSession, "session-"+token+".jsonl"), lines...)
}

func appendLines(t *testing.T, path string, lines ...string) {
	t.Helper()
	fh, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	defer fh.Close()
	for _, l := range lines {
		if _, err := fh.WriteString(l + "\n"); err != nil {
			t.Fatal(err)
		}
	}
}

func piUser(at, text string) string {
	return fmt.Sprintf(`{"type":"message","timestamp":%q,"message":{"role":"user","content":%q}}`, at, text)
}

func piSay(at, text string) string {
	return fmt.Sprintf(`{"type":"message","timestamp":%q,"message":{"role":"assistant","content":[{"type":"text","text":%q}]}}`, at, text)
}

func claudeUser(at, text string) string {
	return fmt.Sprintf(`{"type":"user","message":{"role":"user","content":%q},"timestamp":%q}`, text, at)
}

func claudeTool(at, id, name, cmd string) string {
	return fmt.Sprintf(`{"type":"assistant","message":{"role":"assistant","model":"m","content":[{"type":"tool_use","id":%q,"name":%q,"input":{"command":%q}}]},"timestamp":%q}`, id, name, cmd, at)
}

func claudeResult(at, id, out string) string {
	return fmt.Sprintf(`{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":%q,"content":%q}]},"timestamp":%q}`, id, out, at)
}

func entryTexts(es []protocol.TranscriptEntry) string {
	var out []string
	for _, e := range es {
		s := e.Text
		if e.Kind == protocol.TranscriptKindToolCall {
			s = e.Tool + ":" + e.Input
		}
		out = append(out, fmt.Sprintf("%d/s%d %s", e.Seq, e.Spawn, s))
	}
	return strings.Join(out, " | ")
}

func readT(t *testing.T, f *transcriptCapsuleFixture, q transcriptQuery) protocol.TranscriptAnswer {
	t.Helper()
	if q.limit == 0 {
		q.limit = protocol.TranscriptDefaultLimit
	}
	if q.maxChars == 0 {
		q.maxChars = protocol.TranscriptDefaultMaxChars
	}
	ans, err := readTranscript(f.dir, nil, nil, q)
	if err != nil {
		t.Fatal(err)
	}
	return ans
}

// twoHarnessCapsule: build (pi) round 1, review (claude) round 1, build
// round 2 resuming round 1's pi conversation (the same capsule file),
// review round 2 in a new claude conversation.
func twoHarnessCapsule(t *testing.T) *transcriptCapsuleFixture {
	f := newTranscriptFixture(t)
	f.dispatch(t, 1, "build", 1, "pi", false, "2026-11-30T10:00:00Z", "")
	f.appendSession(t, "hdl#1",
		`{"type":"session","timestamp":"2026-11-30T10:00:00.100Z","cwd":"/capsule"}`,
		piUser("2026-11-30T10:00:00.200Z", "build round 1 prompt"),
		piSay("2026-11-30T10:05:00Z", "built r1"))
	f.dispatch(t, 2, "review", 1, "claude", false, "2026-11-30T10:10:00Z", "")
	f.appendSession(t, "hdl#2",
		claudeUser("2026-11-30T10:10:00.300Z", "review round 1 prompt"),
		claudeTool("2026-11-30T10:10:01Z", "toolu_1", "Bash", "go test"),
		claudeResult("2026-11-30T10:10:02Z", "toolu_1", "FAIL"))
	f.dispatch(t, 3, "build", 2, "pi", true, "2026-11-30T10:20:00Z", "hdl#1")
	f.appendSession(t, "hdl#1",
		piUser("2026-11-30T10:20:00.400Z", "build round 2: fix the FAIL"),
		piSay("2026-11-30T10:25:00Z", "fixed r2"))
	f.dispatch(t, 4, "review", 2, "claude", false, "2026-11-30T10:30:00Z", "")
	f.appendSession(t, "hdl#4", claudeUser("2026-11-30T10:30:00.300Z", "review round 2 prompt"))
	return f
}

func TestTranscriptSelectsStepRoundAcrossHarnesses(t *testing.T) {
	f := twoHarnessCapsule(t)

	// default: the latest dispatch's step, its latest round
	ans := readT(t, f, transcriptQuery{})
	if len(ans.Dispatches) != 4 || ans.Dispatches[1].Harness != "claude" || ans.Dispatches[2].Round != 2 || !ans.Dispatches[2].Resume {
		t.Fatalf("dispatch index: %+v", ans.Dispatches)
	}
	if ans.Selection.Step != "review" || ans.Selection.Round != 2 || fmt.Sprint(ans.Selection.Spawns) != "[4]" {
		t.Fatalf("default selection: %+v", ans.Selection)
	}
	if got := entryTexts(ans.Entries); got != "1/s4 review round 2 prompt" {
		t.Fatalf("review round 2: %s", got)
	}

	// a step without a round: its latest; the resumed pi dispatch shows
	// only its own part of the shared conversation file
	ans = readT(t, f, transcriptQuery{step: "build"})
	if ans.Selection.Round != 2 || fmt.Sprint(ans.Selection.Spawns) != "[3]" {
		t.Fatalf("build latest round: %+v", ans.Selection)
	}
	if got := entryTexts(ans.Entries); got != "1/s3 build round 2: fix the FAIL | 2/s3 fixed r2" {
		t.Fatalf("build round 2: %s", got)
	}
	// round 1 ends where the resume starts
	ans = readT(t, f, transcriptQuery{step: "build", round: 1})
	if got := entryTexts(ans.Entries); got != "1/s1 build round 1 prompt | 2/s1 built r1" {
		t.Fatalf("build round 1: %s", got)
	}
	// one dispatch by spawn: the claude review, its tool result named
	ans = readT(t, f, transcriptQuery{spawn: 2})
	if ans.Selection.Step != "review" || ans.Selection.Round != 1 {
		t.Fatalf("spawn selection: %+v", ans.Selection)
	}
	if got := entryTexts(ans.Entries); got != `1/s2 review round 1 prompt | 2/s2 Bash:{"command":"go test"} | 3/s2 FAIL` {
		t.Fatalf("review round 1: %s", got)
	}
	if e := ans.Entries[2]; e.Role != "tool" || e.Tool != "Bash" || e.ToolCallID != "toolu_1" {
		t.Fatalf("the tool result: %+v", e)
	}
	// a selection matching nothing is an empty page, not an error
	ans = readT(t, f, transcriptQuery{step: "deploy"})
	if len(ans.Entries) != 0 || len(ans.Selection.Spawns) != 0 || len(ans.Dispatches) != 4 {
		t.Fatalf("an unknown step: %+v", ans)
	}
}

// A claude resume's file holds the whole conversation: each dispatch of
// the round shows its own part, the round shows every record once.
func TestTranscriptClaudeResumeSplitsByDispatch(t *testing.T) {
	f := newTranscriptFixture(t)
	first := []string{
		claudeUser("2026-11-30T11:00:00.300Z", "review prompt"),
		claudeTool("2026-11-30T11:00:05Z", "toolu_a", "Read", "x"),
	}
	f.dispatch(t, 1, "review", 1, "claude", false, "2026-11-30T11:00:00Z", "")
	f.appendSession(t, "hdl#1", first...)
	f.dispatch(t, 2, "review", 1, "claude", true, "2026-11-30T11:10:00Z", "")
	f.appendSession(t, "hdl#2", append(first, claudeUser("2026-11-30T11:10:00.500Z", "Owner reply: A"))...)

	if got := entryTexts(readT(t, f, transcriptQuery{spawn: 2}).Entries); got != "1/s2 Owner reply: A" {
		t.Fatalf("the resumed dispatch: %s", got)
	}
	if got := entryTexts(readT(t, f, transcriptQuery{step: "review", round: 1}).Entries); got != `1/s1 review prompt | 2/s1 Read:{"command":"x"} | 3/s2 Owner reply: A` {
		t.Fatalf("the round: %s", got)
	}
}

func TestTranscriptPaging(t *testing.T) {
	f := newTranscriptFixture(t)
	f.dispatch(t, 1, "build", 1, "pi", false, "2026-11-30T10:00:00Z", "")
	var lines []string
	for i := 1; i <= 5; i++ {
		lines = append(lines, piSay(fmt.Sprintf("2026-11-30T10:00:0%dZ", i), fmt.Sprintf("m%d", i)))
	}
	f.appendSession(t, "hdl#1", lines...)

	ans := readT(t, f, transcriptQuery{limit: 2})
	if got := entryTexts(ans.Entries); got != "1/s1 m1 | 2/s1 m2" || ans.Total != 5 || ans.NextAfter != 2 || !ans.More {
		t.Fatalf("page 1: %s total=%d next=%d more=%v", got, ans.Total, ans.NextAfter, ans.More)
	}
	ans = readT(t, f, transcriptQuery{limit: 2, after: ans.NextAfter})
	if got := entryTexts(ans.Entries); got != "3/s1 m3 | 4/s1 m4" || ans.NextAfter != 4 || !ans.More {
		t.Fatalf("page 2: %s next=%d more=%v", got, ans.NextAfter, ans.More)
	}
	ans = readT(t, f, transcriptQuery{limit: 2, after: ans.NextAfter})
	if got := entryTexts(ans.Entries); got != "5/s1 m5" || ans.NextAfter != 5 || ans.More {
		t.Fatalf("page 3: %s next=%d more=%v", got, ans.NextAfter, ans.More)
	}
	ans = readT(t, f, transcriptQuery{limit: 2, after: 5})
	if len(ans.Entries) != 0 || ans.NextAfter != 5 || ans.More || ans.Total != 5 {
		t.Fatalf("past the end: %+v", ans)
	}
	// the per-field cut rides the page
	ans = readT(t, f, transcriptQuery{limit: 1, maxChars: 1})
	if e := ans.Entries[0]; e.Text != "m" || !e.Truncated || e.FullChars != 2 {
		t.Fatalf("cut entry: %+v", e)
	}
}

func TestTranscriptNoRecords(t *testing.T) {
	f := newTranscriptFixture(t)
	ans := readT(t, f, transcriptQuery{})
	raw, _ := json.Marshal(ans)
	if len(ans.Dispatches) != 0 || len(ans.Entries) != 0 || ans.Total != 0 || ans.More ||
		!strings.Contains(string(raw), `"dispatches":[]`) || !strings.Contains(string(raw), `"entries":[]`) {
		t.Fatalf("a capsule with no journal: %s", raw)
	}
	// a dispatch whose transcript never reached disk
	f.dispatch(t, 1, "build", 1, "pi", false, "2026-11-30T10:00:00Z", "")
	ans = readT(t, f, transcriptQuery{})
	if len(ans.Dispatches) != 1 || !ans.Dispatches[0].Missing || len(ans.Entries) != 0 || fmt.Sprint(ans.Selection.Spawns) != "[1]" {
		t.Fatalf("a dispatch without a transcript: %+v", ans)
	}
}

// The running dispatch reads its live harness file (outside the capsule;
// the capsule copy lags until the next boundary sync), and a later read
// sees what the harness appended since — a torn last line not yet.
func TestTranscriptRunningDispatchReadsLiveFile(t *testing.T) {
	f := newTranscriptFixture(t)
	f.dispatch(t, 1, "review", 1, "claude", false, "2026-11-30T12:00:00Z", "")
	f.appendSession(t, "hdl#1", claudeUser("2026-11-30T12:00:00.300Z", "review prompt"))
	live := filepath.Join(t.TempDir(), "native.jsonl")
	appendLines(t, live,
		claudeUser("2026-11-30T12:00:00.300Z", "review prompt"),
		claudeTool("2026-11-30T12:00:02Z", "toolu_1", "Bash", "make"))
	locate := func(entries []capsule.SpawnJournalEntry) string {
		if len(entries) != 1 {
			t.Fatalf("the locator gets the whole journal: %d", len(entries))
		}
		return live
	}
	running := func(last capsule.SpawnJournalEntry) bool { return last.SpawnN == 1 }
	q := transcriptQuery{limit: 50, maxChars: 100}
	ans, err := readTranscript(f.dir, locate, running, q)
	if err != nil {
		t.Fatal(err)
	}
	if !ans.Dispatches[0].Running || ans.Total != 2 || ans.Entries[1].Tool != "Bash" {
		t.Fatalf("the running dispatch: %+v", ans)
	}
	// the harness writes on: one complete record and a torn one
	fh, _ := os.OpenFile(live, os.O_APPEND|os.O_WRONLY, 0o644)
	_, _ = fh.WriteString(claudeResult("2026-11-30T12:00:03Z", "toolu_1", "ok") + "\n" + `{"type":"assistant","mess`)
	_ = fh.Close()
	q.after = ans.NextAfter
	ans, err = readTranscript(f.dir, locate, running, q)
	if err != nil {
		t.Fatal(err)
	}
	if got := entryTexts(ans.Entries); got != "3/s1 ok" || ans.Total != 3 || ans.More {
		t.Fatalf("the next poll: %s total=%d more=%v", got, ans.Total, ans.More)
	}
	// no live file resolves: the capsule copy
	ans, _ = readTranscript(f.dir, func([]capsule.SpawnJournalEntry) string { return "" }, nil, transcriptQuery{limit: 50, maxChars: 100})
	if ans.Total != 1 || ans.Dispatches[0].Running {
		t.Fatalf("the capsule copy: %+v", ans)
	}
}

// The journal is agent-writable: a line naming a file outside the
// capsule's session directory, or a symlink inside it, reads as missing.
func TestTranscriptJournalPathsAreNotTrusted(t *testing.T) {
	f := newTranscriptFixture(t)
	secret := filepath.Join(t.TempDir(), "secret.jsonl")
	appendLines(t, secret, piUser("2026-11-30T10:00:01Z", "SECRET"))
	f.dispatch(t, 1, "build", 1, "pi", false, "2026-11-30T10:00:00Z", "")
	f.entries[0].Transcript = secret // forged: outside the capsule
	f.dispatch(t, 2, "build", 1, "pi", false, "2026-11-30T10:01:00Z", "")
	if err := os.Symlink(secret, filepath.Join(f.dir, capsule.DirSession, "session-hdl#2.jsonl")); err != nil {
		t.Fatal(err)
	}
	ans := readT(t, f, transcriptQuery{step: "build", round: 1})
	if !ans.Dispatches[0].Missing || !ans.Dispatches[1].Missing || len(ans.Entries) != 0 {
		t.Fatalf("an untrusted transcript path was read: %+v", ans)
	}
}

// The route: a held job's capsule, a terminal work item's capsule named
// by its hub record, the step-process refusal, the bad query and the
// work item with no capsule here.
func TestTranscriptRoute(t *testing.T) {
	td := newTestDaemon(t, nil)
	td.submitClaim(t, "wi_tr")
	ji, _ := td.rt.Info("wi_tr")
	f := &transcriptCapsuleFixture{dir: ji.CapsuleDir}
	if err := os.MkdirAll(filepath.Join(f.dir, capsule.DirSession), 0o755); err != nil {
		t.Fatal(err)
	}
	f.dispatch(t, 1, "build", 1, "pi", false, "2026-11-30T10:00:00Z", "")
	f.appendSession(t, "hdl#1", piUser("2026-11-30T10:00:01Z", "held prompt"))
	raw, err := td.client.WatchTranscript("wi_tr", cli.TranscriptQuery{Step: "build", Limit: 10})
	if err != nil {
		t.Fatalf("held job: %v", err)
	}
	var ans protocol.TranscriptAnswer
	if err := json.Unmarshal(raw, &ans); err != nil || ans.WorkItem != "wi_tr" || entryTexts(ans.Entries) != "1/s1 held prompt" {
		t.Fatalf("held job answer: %s %v", raw, err)
	}

	// a wrapped work item this daemon holds no job of: its capsule under
	// the mapped workspace
	const wi, slug = "wi_trdone", "proj#9"
	td.hub.mu.Lock()
	if td.hub.slugs == nil {
		td.hub.slugs = map[string]string{}
	}
	td.hub.slugs[wi] = slug
	td.hub.status[wi] = api.StatusWrapped
	td.hub.mu.Unlock()
	ws, err := td.Daemon.cfg.Mapping.WorkspaceFor("proj")
	if err != nil {
		t.Fatal(err)
	}
	done := &transcriptCapsuleFixture{dir: filepath.Join(ws, "capsules", api.PathName(slug, wi))}
	for _, d := range []string{capsule.DirSession, capsule.DirRuntimeState} {
		if err := os.MkdirAll(filepath.Join(done.dir, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(done.dir, capsule.CapsuleJSON), []byte(`{"work_item_id":"`+wi+`"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	done.dispatch(t, 1, "merge", 1, "claude", false, "2026-11-30T10:00:00Z", "")
	done.appendSession(t, "hdl#1", claudeUser("2026-11-30T10:00:01Z", "merge prompt"))
	code, body := udsGet(t, td.sock, "/jobs/"+wi+"/transcript")
	if code != http.StatusOK || !strings.Contains(string(body), "merge prompt") || !strings.Contains(string(body), `"slug":"proj#9"`) {
		t.Fatalf("terminal work item: %d %s", code, body)
	}

	// the bad query and the work item with no capsule here
	if code, body := udsGet(t, td.sock, "/jobs/wi_tr/transcript?spawn=1&step=build"); code != http.StatusBadRequest || !strings.Contains(string(body), "DAEMON-400") {
		t.Fatalf("spawn with step: %d %s", code, body)
	}
	if code, body := udsGet(t, td.sock, "/jobs/wi_tr/transcript?limit=0"); code != http.StatusBadRequest {
		t.Fatalf("limit 0: %d %s", code, body)
	}
	td.hub.mu.Lock()
	td.hub.slugs["wi_elsewhere"] = "proj#10"
	td.hub.status["wi_elsewhere"] = api.StatusRunning
	td.hub.mu.Unlock()
	if code, body := udsGet(t, td.sock, "/jobs/wi_elsewhere/transcript"); code != http.StatusNotFound || !strings.Contains(string(body), "no capsule on this machine") {
		t.Fatalf("no capsule here: %d %s", code, body)
	}

	// a step process is refused before anything is read
	marks := []string{"PF_WI_ID=wi_st", "PF_DAEMON_ID=" + td.cfg.MachineID}
	if out := stepOriginRequest(t, td, "GET", "/jobs/wi_tr/transcript?"+url.Values{"step": {"build"}}.Encode(), marks...); !strings.Contains(out, "PFSO-STATUS 403") || !strings.Contains(out, "DAEMON-403") {
		t.Fatalf("a step process read a transcript: %s", out)
	}
}
