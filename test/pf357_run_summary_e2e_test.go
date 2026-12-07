package test

// pf357_run_summary_e2e_test.go: the run summary a real station writes at
// its done end validates against the schema and lands once per end — a
// station killed after writing it, before the end, writes it again on the
// restart into the same row.

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/santhosh-tekuri/jsonschema/v5"
	_ "modernc.org/sqlite"
)

type runSummaryRow struct {
	outcome, laneName, laneSource, summary string
}

func runSummariesOf(t *testing.T, inst *v1Install, wi string) []runSummaryRow {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+filepath.Join(inst.dataDir, "aihub.db")+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	rows, err := db.Query(`SELECT outcome, lane_name, lane_source, summary FROM run_summaries WHERE work_item_id=?1 ORDER BY created_at`, wi)
	if err != nil {
		t.Fatalf("run summaries of %s: %v", wi, err)
	}
	defer rows.Close()
	var out []runSummaryRow
	for rows.Next() {
		var r runSummaryRow
		if err := rows.Scan(&r.outcome, &r.laneName, &r.laneSource, &r.summary); err != nil {
			t.Fatal(err)
		}
		out = append(out, r)
	}
	return out
}

func TestPF357RunSummaryKill9BeforeTheDoneEnd(t *testing.T) {
	inst := newV1Install(t)
	d := armed(runNotesDaemon(t, inst), "seal.summary-written")
	d.start()
	wi := runNotesWI(t, inst, "pf357: kill -9 after the run summary")
	t.Cleanup(func() { killOrphans(wi) })
	runNotesDump(t, d, wi)
	d.pfAnyExit("submit", wi)
	d.waitCrashed(120 * time.Second)
	if st := inst.wiStatus(t, wi); st != "wrapping" {
		t.Fatalf("work item %s at the crash, want wrapping (the summary is written before done)", st)
	}
	if got := runSummariesOf(t, inst, wi); len(got) != 1 || got[0].outcome != "done" {
		t.Fatalf("summaries at the crash = %+v, want the done one", got)
	}

	d2 := d.restarted()
	d2.start()
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	got := runSummariesOf(t, inst, wi)
	if len(got) != 1 || got[0].outcome != "done" || got[0].laneName != vehicleLane || got[0].laneSource == "" {
		t.Fatalf("summaries after the restart = %+v, want the one done row", got)
	}
	schemaRaw, err := os.ReadFile(filepath.Join(v1Root(t), "conformance", "tables", "run-summary.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	c := jsonschema.NewCompiler()
	if err := c.AddResource("run-summary.schema.json", bytes.NewReader(schemaRaw)); err != nil {
		t.Fatal(err)
	}
	s, err := c.Compile("run-summary.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	dec := json.NewDecoder(bytes.NewReader([]byte(got[0].summary)))
	dec.UseNumber()
	var doc any
	if err := dec.Decode(&doc); err != nil {
		t.Fatal(err)
	}
	if err := s.Validate(doc); err != nil {
		t.Fatalf("the stored summary is off the schema: %v\n%s", err, got[0].summary)
	}
}
