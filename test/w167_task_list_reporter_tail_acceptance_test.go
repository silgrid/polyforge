package test

// w167_task_list_reporter_tail_acceptance_test.go: the real-binary e2e
// acceptance suite — `pf --json task list` gains
// `reporter` (the spawn-time display-name snapshot, else `machine`) and
// `report_tail` (one bounded report line), while the text table and every
// existing row field stay unchanged.
//
// Authored BEFORE `code`, from the capsule's artifacts/spec.md only. Every
// bar boots the shipped aihub + a real `pf daemon` + the shipped fakepi and
// drives the real `pf` CLI and task report store, so the baseline reds are
// assertion-level (the two keys are absent from the list row), never build
// errors. The wire shape of the aihub include-caller request is deliberately
// not referenced: it is the plan's decision, and the owner-resolution
// scenario drives it only through `pf task spawn`.
//
// Scenario map (artifacts/e2e-scenarios.md carries GIVEN/WHEN/THEN):
//   S1  Caller id source: PF_USER_ID wins over cli.toml user_id; config is the fallback
//   S2  A human member of the task's project yields that member's display name
//   S3  No id / unresolved / another project's member / machine member / legacy row => machine
//   S4  reporter is a spawn-time snapshot: rename and aihub outage leave it unchanged
//   S5  aihub unavailable at spawn: spawn succeeds, reporter = machine
//   S6  Include-caller resolves the daemon-key owner; the default member face still excludes the caller
//   S7  report_tail equals a short last non-empty line verbatim
//   S8  An over-long last line is `…` plus its last 199 code points
//   S9  Running/empty reports give "", with no error fallback and no second truncation marker
//   S10 Markdown last line is plain text
//   S11 Text table is unchanged; the two new fields are JSON-only
//   S12 A 2 MiB report's row is at most 800 bytes larger than a one-line report's row
//   S13 report_tail is a verbatim substring of `pf task show`'s report; list keeps full report/prompt off
//   S14 The coupled route and verb docs state the fields, reach, trust and snapshot

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const w167Yaml = "steps:\n  e2e:\n    task: { models: [pi:w167/m] }\n"

type w167Rig struct {
	inst *v1Install
	d    *v1Daemon
}

// w167Daemon boots a real daemon on inst, optionally with a dedicated
// aihub key (the daemon-key owner the include-caller request resolves).
func w167Daemon(t *testing.T, inst *v1Install, apiKey string) *w167Rig {
	t.Helper()
	var opts []daemonOpt
	if apiKey != "" {
		opts = append(opts, optAPIKey(apiKey))
	}
	d := newV1Daemon(t, inst, opts...)
	w33Yaml(t, d.workspace, w167Yaml)
	d.start()
	return &w167Rig{inst: inst, d: d}
}

func w167Start(t *testing.T) *w167Rig {
	t.Helper()
	return w167Daemon(t, newV1Install(t), "")
}

// w167Config writes the isolated CLI config, optionally with user_id.
func w167Config(t *testing.T, userID string) string {
	t.Helper()
	body := "# w167 isolated config\n"
	if userID != "" {
		body += "user_id = " + fmt.Sprintf("%q", userID) + "\n"
	}
	path := filepath.Join(t.TempDir(), "w167-cli.toml")
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func w167RowsRaw(t *testing.T, r *w167Rig) string {
	t.Helper()
	return r.d.pf(t, "task", "list", "--json")
}

func w167String(t *testing.T, row map[string]any, field string) string {
	t.Helper()
	v, ok := row[field].(string)
	if !ok {
		t.Fatalf("list row carries no %s string: %v", field, row)
	}
	return v
}

// S3 (legacy half, polyforge#286 dev.29 T0: split from
// TestW167ReporterMachineFallbacks, whose spawned half goes with `pf task
// spawn`, cut-list D10): a pre-field (legacy) stored record — no caller_id,
// no reporter (corpus_test.go) — reads `machine`.
func TestW167LegacyRecordReadsMachine(t *testing.T) {
	r := w167Start(t)
	seedCorpusTask(t, r.d, "task_1670000000000001")
	legacy := w123TaskRow(t, w167RowsRaw(t, r), "task_1670000000000001")
	if got := w167String(t, legacy, "reporter"); got != "machine" {
		t.Fatalf("legacy record: reporter = %q, want machine", got)
	}
}

// S4 (outage half, polyforge#286 dev.29 T0: the stored-record part of
// TestW167ReporterSnapshotSurvivesRenameAndOutage without its spawn, cut-list
// D10): with the AIHub down the station's task list still answers from its
// own store, the row's stored reporter unchanged.
func TestW167TaskListAnswersWithAihubDown(t *testing.T) {
	r := w167Start(t)
	seedCorpusTask(t, r.d, "task_1670000000000007")
	before := w167String(t, w123TaskRow(t, w167RowsRaw(t, r), "task_1670000000000007"), "reporter")
	r.d.inst.stopAihub()
	row := w123TaskRow(t, w167RowsRaw(t, r), "task_1670000000000007")
	if got := w167String(t, row, "reporter"); got != before {
		t.Fatalf("the stored reporter changed with the AIHub down: %q -> %q", before, got)
	}
}

// S1 (source half, polyforge#286 dev.29 T0: the caller-id precedence
// TestW167CallerIDSource pinned through `pf task spawn`, cut-list D10): an
// exported PF_USER_ID wins over cli.toml's user_id, as every caller-id read.
func TestW167CallerIDEnvWinsOverTheFile(t *testing.T) {
	cfg := w167Config(t, "usr_w167_file")
	out, code := w113Pf(t, nil, w113Env{home: t.TempDir(), config: cfg, noConn: true, json: true,
		extra: []string{"PF_USER_ID=usr_w167_env"}}, "config", "get", "user_id")
	if code != 0 {
		t.Fatalf("pf --json config get user_id: exit %d (%q)", code, out)
	}
	var doc struct {
		Value, Source string
	}
	if err := json.Unmarshal([]byte(out), &doc); err != nil || doc.Value != "usr_w167_env" || doc.Source != "env" {
		t.Fatalf("config get user_id = %+v (%v), want the env's usr_w167_env (source env): %q", doc, err, out)
	}
}

// S7: a short last non-empty line is report_tail verbatim (trimmed).
func TestW167ReportTailShortLine(t *testing.T) {
	r := w167Start(t)
	// Report "first line\n  the last short line  \n\n" (corpus_test.go).
	seedCorpusTask(t, r.d, "task_1670000000000007")
	row := w123TaskRow(t, w167RowsRaw(t, r), "task_1670000000000007")
	if got := w167String(t, row, "report_tail"); got != "the last short line" {
		t.Fatalf("report_tail = %q, want %q", got, "the last short line")
	}
	fmt.Println("PASS W167-S7")
}

// S8: an over-long last line is `…` plus its last 199 code points.
func TestW167ReportTailLongLine(t *testing.T) {
	r := w167Start(t)
	runes := []rune(w167LongTailLine())
	want := "…" + string(runes[len(runes)-199:])
	// Report "header\n" + w167LongTailLine() (corpus_test.go).
	seedCorpusTask(t, r.d, "task_1670000000000008")
	row := w123TaskRow(t, w167RowsRaw(t, r), "task_1670000000000008")
	if got := w167String(t, row, "report_tail"); got != want {
		t.Fatalf("report_tail = %q (%d runes), want %q (%d runes)",
			got, len([]rune(got)), want, len([]rune(want)))
	}
	fmt.Println("PASS W167-S8")
}

// S9: running and empty reports give "", with no error fallback and no extra
// truncation marker.
func TestW167ReportTailEmptyAndNoFallback(t *testing.T) {
	r := w167Start(t)
	// 09 running with a report body, 10 completed with no report, 11 failed
	// with error w167-boom, 12 capped and truncated (corpus_test.go).
	for _, id := range []string{
		"task_1670000000000009", "task_1670000000000010",
		"task_1670000000000011", "task_1670000000000012",
	} {
		seedCorpusTask(t, r.d, id)
	}
	raw := w167RowsRaw(t, r)
	for _, id := range []string{
		"task_1670000000000009", "task_1670000000000010",
		"task_1670000000000011", "task_1670000000000012",
	} {
		row := w123TaskRow(t, raw, id)
		got := w167String(t, row, "report_tail")
		if got != "" {
			t.Fatalf("%s report_tail = %q, want empty (no error fallback, no extra marker)", id, got)
		}
		if strings.Contains(got, "truncated") || strings.Contains(got, "w167-boom") {
			t.Fatalf("%s report_tail carries a fallback/marker: %q", id, got)
		}
	}
	fmt.Println("PASS W167-S9")
}

// S10: a markdown last line is returned as plain text, unchanged.
func TestW167ReportTailMarkdownLine(t *testing.T) {
	r := w167Start(t)
	// Report "intro\n```json\n" (corpus_test.go).
	seedCorpusTask(t, r.d, "task_1670000000000013")
	row := w123TaskRow(t, w167RowsRaw(t, r), "task_1670000000000013")
	if got := w167String(t, row, "report_tail"); got != "```json" {
		t.Fatalf("markdown report_tail = %q, want %q", got, "```json")
	}
	fmt.Println("PASS W167-S10")
}

// S11: the text table is unchanged; the two new fields are JSON-only.
func TestW167TextTableUnchangedFieldsJSONOnly(t *testing.T) {
	r := w167Start(t)
	seedCorpusTask(t, r.d, "task_1670000000000014")
	text := r.d.pf(t, "task", "list")
	header := strings.Fields(strings.Split(strings.TrimSpace(text), "\n")[0])
	if len(header) != 4 || header[0] != "ID" || header[1] != "PROJECT" || header[2] != "STATE" || header[3] != "AGE" {
		t.Fatalf("text table header = %v, want ID PROJECT STATE AGE (unchanged)", header)
	}
	if strings.Contains(text, "reporter") || strings.Contains(text, "report_tail") {
		t.Fatalf("text table carries a new JSON field: %q", text)
	}
	row := w123TaskRow(t, w167RowsRaw(t, r), "task_1670000000000014")
	w167String(t, row, "reporter")
	w167String(t, row, "report_tail")
	fmt.Println("PASS W167-S11")
}

// S12: the list row stays bounded by report size: a 2 MiB report's row is at
// most 800 bytes larger than a one-line report's row.
func TestW167LargeReportRowBounded(t *testing.T) {
	r := w167Start(t)
	// 15 carries a 2 MiB one-line report, 16 the report "one line"
	// (corpus_test.go).
	seedCorpusTask(t, r.d, "task_1670000000000015")
	seedCorpusTask(t, r.d, "task_1670000000000016")
	var doc struct {
		Tasks []json.RawMessage `json:"tasks"`
	}
	if err := json.Unmarshal([]byte(w167RowsRaw(t, r)), &doc); err != nil {
		t.Fatalf("task list --json: %v", err)
	}
	rows := map[string]map[string]any{}
	for _, raw := range doc.Tasks {
		var row map[string]any
		if err := json.Unmarshal(raw, &row); err != nil {
			t.Fatalf("row: %v", err)
		}
		if id, _ := row["id"].(string); id != "" {
			rows[id] = row
		}
	}
	bigRow, smallRow := rows["task_1670000000000015"], rows["task_1670000000000016"]
	if bigRow == nil || smallRow == nil {
		t.Fatalf("the bounded-row pin misses a seeded task: %v", rows)
	}
	w167String(t, bigRow, "report_tail")
	w167String(t, smallRow, "report_tail")
	bigJSON, _ := json.Marshal(bigRow)
	smallJSON, _ := json.Marshal(smallRow)
	if diff := len(bigJSON) - len(smallJSON); diff > 800 {
		t.Fatalf("2 MiB report row is %d bytes larger than the one-line row, want <= 800", diff)
	}
	fmt.Println("PASS W167-S12")
}

// S13: report_tail is a verbatim substring of `pf task show`'s report (no
// masking), and list still keeps the full report and prompt off.
func TestW167ReportTailSameTextAsShow(t *testing.T) {
	r := w167Start(t)
	prompt, first, last := w167S13Prompt, w167S13First, w167S13Last
	// Prompt w167S13Prompt, report w167S13First + "\n" + w167S13Last
	// (corpus_test.go).
	seedCorpusTask(t, r.d, "task_1670000000000017")
	raw := w167RowsRaw(t, r)
	row := w123TaskRow(t, raw, "task_1670000000000017")
	tail := w167String(t, row, "report_tail")
	if tail != last {
		t.Fatalf("credential-looking last line = %q, want it unmasked as %q", tail, last)
	}
	var shown struct {
		Report string `json:"report"`
	}
	if err := json.Unmarshal([]byte(r.d.pf(t, "task", "show", "task_1670000000000017", "--json")), &shown); err != nil {
		t.Fatalf("task show --json: %v", err)
	}
	if !strings.Contains(shown.Report, tail) {
		t.Fatalf("report_tail %q is not a substring of the shown report %q", tail, shown.Report)
	}
	for _, leak := range []string{prompt, first} {
		if strings.Contains(raw, leak) {
			t.Fatalf("task list leaks %q: %s", leak, raw)
		}
	}
	fmt.Println("PASS W167-S13")
}

// S14: the coupled docs state the two fields, the every-caller reach, and
// reporter's self-asserted snapshot trust.
func TestW167CoupledDocsStateFieldsAndTrust(t *testing.T) {
	routes := strings.ToLower(w103Doc(t, "docs/reference/uds-routes.md"))
	verb := strings.ToLower(w103Doc(t, "skills/polyforge/verbs/task.md"))
	routeLine := ""
	for _, line := range strings.Split(routes, "\n") {
		if strings.Contains(line, "/task/list") {
			routeLine = line
			break
		}
	}
	if routeLine == "" {
		t.Fatalf("docs/reference/uds-routes.md has no /task/list row")
	}
	// dev.29 (polyforge#286): the reach is stated by token — a step or task
	// token may read, like any user-face caller
	for _, want := range []string{"reporter", "report_tail", "step and task tokens may read"} {
		if !strings.Contains(routeLine, want) {
			t.Fatalf("the /task/list route row does not state %q: %s", want, routeLine)
		}
	}
	for _, want := range []string{"reporter", "report_tail", "self-asserted", "snapshot", "pf task show"} {
		if !strings.Contains(verb, want) {
			t.Fatalf("skills/polyforge/verbs/task.md does not state %q", want)
		}
	}
	fmt.Println("PASS W167-S14")
}
