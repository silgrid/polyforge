package test

// corpus_test.go: the dev.28 on-disk corpus (PFTS plan-test §1.1). A few
// black-box acceptance tests need state on disk that no CLI verb writes —
// a stored task report, a forged step-call ledger hand-off. They used to
// write it at run time with the dev.28 Go writers (task.Store.Save,
// stepcall.Append); against a reimplemented engine that would test the
// engine with its own format. Instead the dev.28 writers wrote the bytes
// ONCE into conformance/corpus/dev28/ and the tests copy those frozen
// bytes in:
//
//   - task-reports/<id>.json: one task record exactly as Store.Save wrote
//     it, created_at a sentinel the seeder sets to the seed time (the
//     report store prunes records older than its retention window);
//   - step-calls/<name>.jsonl: ledger lines exactly as Append wrote them,
//     seq / call / at sentinels the seeder sets to the ledger's next seq,
//     the call's seq and the append time.
//
// The fixture sources (the records the writers were given) live here.
// TestCorpusRecordDev28 (PF_RECORD_CORPUS=1) re-records the corpus with
// the oracle writers; TestCorpusIsTheDev28Writers fails when a committed
// fixture is not exactly what they write, or is missing or extra.

import (
	"bytes"
	"encoding/json"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/stepcall"
	"github.com/silgrid/polyforge/conformance/go/oracle/task"
)

const (
	// corpusTimeSentinel is the time a fixture carries where the dev.28
	// writer stamped "now" (a task's created_at, a ledger line's at).
	corpusTimeSentinel = "2000-01-01T00:00:00Z"
	// corpusSeqBase is the ledger seq floor the fixtures were recorded
	// at: a fixture's n-th line (1-based) carries seq corpusSeqBase+n,
	// and a result line names its call by that sentinel seq.
	corpusSeqBase int64 = 9000000000

	corpusTaskReports = "task-reports"
	corpusStepCalls   = "step-calls"
)

// corpusRoot answers the committed corpus directory.
func corpusRoot(t *testing.T) string {
	t.Helper()
	return filepath.Join(v1Root(t), "conformance", "corpus", "dev28")
}

// ---------------------------------------------------------------------------
// Fixture sources.
// ---------------------------------------------------------------------------

// The S13 report: a credential-looking first and last line, and a prompt
// the list must keep off (TestW167ReportTailSameTextAsShow asserts on all
// three).
const (
	w167S13Prompt = "w167 prompt\nPROMPT-SECRET body"
	w167S13First  = "token: w167-SECRET-TOKEN"
	w167S13Last   = "last line AKIAW167SECRET"
)

// w167LongTailLine is the S8 report's over-long last line
// (TestW167ReportTailLongLine derives its expected tail from it).
func w167LongTailLine() string {
	return strings.Repeat("字", 210) + "TAIL-" + strings.Repeat("尾", 80)
}

// corpusTasks are the task records the acceptance tests seed, created_at
// left zero (the recorder stamps the sentinel).
func corpusTasks() []task.Task {
	spec := func(prompt, model string) task.Spec {
		return task.Spec{Project: v1Project, Prompt: prompt, Candidates: []string{model},
			MaxDuration: time.Minute, MaxTokens: 1000}
	}
	const w123Model, w167Model = "pi:e2e/m", "pi:w167/m"
	return []task.Task{
		// TestW123TaskListPromptSummary (T1)
		{ID: "task_1234123412341234", State: task.StateCompleted,
			Spec:   spec(strings.Repeat("字", 130)+" TAIL-SECRET\nsecond line PROMPT-SECRET", w123Model),
			Report: "REPORT-SECRET body\nreport end"},
		// TestW123TaskListEmptyPromptSummary (T2)
		{ID: "task_5678567856785678", State: task.StateFailed,
			Spec: spec(" \n\t \n", w123Model)},
		// TestW167ReporterMachineFallbacks (S3): a pre-field (legacy) record
		{ID: "task_1670000000000001", State: task.StateCompleted,
			Spec: spec("w167 legacy", w167Model), Report: "legacy report"},
		// TestW167ReportTailShortLine (S7)
		{ID: "task_1670000000000007", State: task.StateCompleted,
			Spec: spec("w167 short tail", w167Model), Report: "first line\n  the last short line  \n\n"},
		// TestW167ReportTailLongLine (S8)
		{ID: "task_1670000000000008", State: task.StateCompleted,
			Spec: spec("w167 long tail", w167Model), Report: "header\n" + w167LongTailLine()},
		// TestW167ReportTailEmptyAndNoFallback (S9): running, empty, error, truncated
		{ID: "task_1670000000000009", State: task.StateRunning,
			Spec: spec("w167 running", w167Model), Report: "running body"},
		{ID: "task_1670000000000010", State: task.StateCompleted,
			Spec: spec("w167 empty", w167Model)},
		{ID: "task_1670000000000011", State: task.StateFailed, Error: "w167-boom",
			Spec: spec("w167 error", w167Model)},
		{ID: "task_1670000000000012", State: task.StateCapped, Truncated: true,
			Spec: spec("w167 truncated", w167Model)},
		// TestW167ReportTailMarkdownLine (S10)
		{ID: "task_1670000000000013", State: task.StateCompleted,
			Spec: spec("w167 markdown", w167Model), Report: "intro\n```json\n"},
		// TestW167TextTableUnchangedFieldsJSONOnly (S11)
		{ID: "task_1670000000000014", State: task.StateCompleted,
			Spec: spec("w167 table", w167Model), Report: "table report line"},
		// TestW167LargeReportRowBounded (S12): a 2 MiB report and a one-line one
		{ID: "task_1670000000000015", State: task.StateCompleted,
			Spec: spec("w167 big", w167Model), Report: strings.Repeat("x", 2<<20)},
		{ID: "task_1670000000000016", State: task.StateCompleted,
			Spec: spec("w167 small", w167Model), Report: "one line"},
		// TestW167ReportTailSameTextAsShow (S13)
		{ID: "task_1670000000000017", State: task.StateCompleted,
			Spec: spec(w167S13Prompt, w167Model), Report: w167S13First + "\n" + w167S13Last},
	}
}

// corpusLedgers are the step-call ledger excerpts the acceptance tests
// append, by name: each an accepted `done` hand-off of step fix under the
// named spawn, staged the way the daemon records one — its call line,
// then its ok result line.
var corpusLedgers = map[string]int64{
	"fix-handoff-done-spawn2":   2,   // TestV2TwoRulesAtOnceOneVerdictOneFailure
	"fix-handoff-done-spawn999": 999, // TestV1S10LedgerSpawnFence
}

// corpusWrite writes every fixture with the dev.28 (oracle) writers under
// a temp dir and answers the bytes by corpus-relative slash path.
func corpusWrite(t *testing.T) map[string][]byte {
	t.Helper()
	at, err := time.Parse(time.RFC3339, corpusTimeSentinel)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string][]byte{}
	data := t.TempDir()
	for _, tk := range corpusTasks() {
		tk.CreatedAt = at
		if err := task.NewStore(data).Save(tk); err != nil {
			t.Fatalf("record task %s: %v", tk.ID, err)
		}
		raw, err := os.ReadFile(filepath.Join(data, task.ReportsDirName, tk.ID+".json"))
		if err != nil {
			t.Fatal(err)
		}
		out[path.Join(corpusTaskReports, tk.ID+".json")] = raw
	}
	for name, spawn := range corpusLedgers {
		capDir := t.TempDir()
		call, err := stepcall.Append(capDir, stepcall.Line{Seq: corpusSeqBase, At: corpusTimeSentinel,
			Kind: stepcall.KindCall, Step: "fix", Spawn: spawn, Verb: stepcall.VerbHandoff,
			Args: json.RawMessage(`{"status":"done"}`)})
		if err != nil {
			t.Fatalf("record ledger %s: %v", name, err)
		}
		if _, err := stepcall.Append(capDir, stepcall.Line{At: corpusTimeSentinel,
			Kind: stepcall.KindResult, Step: "fix", Spawn: spawn, Verb: stepcall.VerbHandoff,
			Call: call.Seq, Outcome: stepcall.OutcomeOK, Handoff: &stepcall.Handoff{Status: stepcall.StatusDone}}); err != nil {
			t.Fatalf("record ledger %s: %v", name, err)
		}
		raw, err := os.ReadFile(stepcall.Path(capDir))
		if err != nil {
			t.Fatal(err)
		}
		out[path.Join(corpusStepCalls, name+".jsonl")] = raw
	}
	return out
}

// corpusCommitted answers every committed fixture by corpus-relative
// slash path.
func corpusCommitted(t *testing.T) map[string][]byte {
	t.Helper()
	root := corpusRoot(t)
	out := map[string][]byte{}
	err := filepath.WalkDir(root, func(p string, e fs.DirEntry, err error) error {
		if err != nil {
			if p == root && os.IsNotExist(err) {
				return nil
			}
			return err
		}
		if e.IsDir() {
			// go-testdata/ is not this corpus: it holds the dev.28 Go
			// packages' own testdata the TS unit tests read (moved there
			// when the Go pf was deleted, polyforge#286 dev.29 GS)
			if p == filepath.Join(root, "go-testdata") {
				return filepath.SkipDir
			}
			return nil
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return err
		}
		out[filepath.ToSlash(rel)] = raw
		return nil
	})
	if err != nil {
		t.Fatalf("read corpus: %v", err)
	}
	return out
}

// TestCorpusRecordDev28 (re)records conformance/corpus/dev28 with the
// dev.28 writers; only under PF_RECORD_CORPUS=1.
func TestCorpusRecordDev28(t *testing.T) {
	if os.Getenv("PF_RECORD_CORPUS") != "1" {
		t.Skip("PF_RECORD_CORPUS=1 re-records conformance/corpus/dev28 with the dev.28 writers")
	}
	root := corpusRoot(t)
	want := corpusWrite(t)
	for rel := range corpusCommitted(t) {
		if _, ok := want[rel]; !ok {
			if err := os.Remove(filepath.Join(root, filepath.FromSlash(rel))); err != nil {
				t.Fatal(err)
			}
		}
	}
	for rel, raw := range want {
		p := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, raw, 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// TestCorpusIsTheDev28Writers: every committed fixture is byte for byte
// what the dev.28 writers write for its source, and the corpus holds
// exactly the fixtures the sources name.
func TestCorpusIsTheDev28Writers(t *testing.T) {
	want, got := corpusWrite(t), corpusCommitted(t)
	for rel, w := range want {
		g, ok := got[rel]
		if !ok {
			t.Errorf("corpus misses %s (PF_RECORD_CORPUS=1 records it)", rel)
			continue
		}
		if !bytes.Equal(g, w) {
			i := 0
			for i < len(g) && i < len(w) && g[i] == w[i] {
				i++
			}
			t.Errorf("corpus %s differs from the dev.28 writer's bytes at byte %d (committed %d bytes, written %d)",
				rel, i, len(g), len(w))
		}
	}
	for rel := range got {
		if _, ok := want[rel]; !ok {
			t.Errorf("corpus carries %s, which no fixture source names", rel)
		}
	}
}

// ---------------------------------------------------------------------------
// Seeders: copy the frozen bytes in; no dev.28 writer runs.
// ---------------------------------------------------------------------------

func corpusFile(t *testing.T, rel string) []byte {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(corpusRoot(t), filepath.FromSlash(rel)))
	if err != nil {
		t.Fatalf("corpus %s: %v", rel, err)
	}
	return raw
}

// corpusSubst replaces old with new in b, which must hold exactly want
// copies of old.
func corpusSubst(t *testing.T, what string, b []byte, old, new string, want int) []byte {
	t.Helper()
	if n := bytes.Count(b, []byte(old)); n != want {
		t.Fatalf("corpus %s: %d copies of %s, want %d", what, n, old, want)
	}
	return bytes.ReplaceAll(b, []byte(old), []byte(new))
}

// seedCorpusTask stores the corpus task record id in d's report store the
// way the dev.28 store writes one (a 0600 temp file renamed into place),
// created_at the seed time; the running daemon's manager lists it.
func seedCorpusTask(t *testing.T, d *v1Daemon, id string) {
	t.Helper()
	raw := corpusSubst(t, id, corpusFile(t, path.Join(corpusTaskReports, id+".json")),
		`"created_at":"`+corpusTimeSentinel+`"`,
		`"created_at":"`+time.Now().UTC().Format(time.RFC3339Nano)+`"`, 1)
	dir := filepath.Join(d.dataDir, "cells", "default", "task-reports")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	tmp, err := os.CreateTemp(dir, "."+id+".tmp-*")
	if err != nil {
		t.Fatal(err)
	}
	_, werr := tmp.Write(raw)
	if cerr := tmp.Chmod(0o600); werr == nil {
		werr = cerr
	}
	if cerr := tmp.Close(); werr == nil {
		werr = cerr
	}
	if werr != nil {
		os.Remove(tmp.Name())
		t.Fatalf("seed task %s: %v", id, werr)
	}
	if err := os.Rename(tmp.Name(), filepath.Join(dir, id+".json")); err != nil {
		t.Fatalf("seed task %s: %v", id, err)
	}
}

// appendCorpusLedger appends the corpus ledger excerpt name to capDir's
// step-call ledger line by line the way the dev.28 ledger appends one:
// seq the ledger's next (max+1), a result's call the seq its call line
// got, at the append time, a newline first when the ledger ends in a
// torn line, fsynced. It answers the seq of the excerpt's first line.
func appendCorpusLedger(t *testing.T, capDir, name string) int64 {
	t.Helper()
	rel := path.Join(corpusStepCalls, name+".jsonl")
	var seqs []int64
	for i, line := range strings.Split(strings.TrimSuffix(string(corpusFile(t, rel)), "\n"), "\n") {
		lines, err := stepcall.Read(capDir)
		if err != nil {
			t.Fatal(err)
		}
		seq := int64(1)
		for _, l := range lines {
			if l.Seq >= seq {
				seq = l.Seq + 1
			}
		}
		b := corpusSubst(t, rel, []byte(line), `"seq":`+strconv.FormatInt(corpusSeqBase+int64(i)+1, 10)+`,`,
			`"seq":`+strconv.FormatInt(seq, 10)+`,`, 1)
		for j, s := range seqs {
			old := `"call":` + strconv.FormatInt(corpusSeqBase+int64(j)+1, 10) + `,`
			if n := bytes.Count(b, []byte(old)); n > 0 {
				b = corpusSubst(t, rel, b, old, `"call":`+strconv.FormatInt(s, 10)+`,`, n)
			}
		}
		b = corpusSubst(t, rel, b, `"at":"`+corpusTimeSentinel+`"`,
			`"at":"`+time.Now().UTC().Format(time.RFC3339Nano)+`"`, 1)
		if bytes.Contains(b, []byte(strconv.FormatInt(corpusSeqBase/10, 10))) {
			t.Fatalf("corpus %s line %d keeps a sentinel seq after seeding: %s", rel, i+1, b)
		}
		corpusLedgerWrite(t, stepcall.Path(capDir), b)
		seqs = append(seqs, seq)
	}
	return seqs[0]
}

// corpusLedgerWrite appends one ledger line to the ledger file at p.
func corpusLedgerWrite(t *testing.T, p string, line []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(p, os.O_APPEND|os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	// a torn trailing line (a crash mid-append) must not swallow this one
	if st, err := f.Stat(); err == nil && st.Size() > 0 {
		last := make([]byte, 1)
		if _, err := f.ReadAt(last, st.Size()-1); err == nil && last[0] != '\n' {
			line = append([]byte{'\n'}, line...)
		}
	}
	if _, err := f.Write(append(line, '\n')); err != nil {
		t.Fatal(err)
	}
	if err := f.Sync(); err != nil {
		t.Fatal(err)
	}
}
