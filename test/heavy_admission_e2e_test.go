// carries: packages/workflow/src/engine/slots.ts, packages/workflow/src/engine/commands.ts, packages/execution/src/station/connect.ts, packages/hub/src/cells/reload.ts
package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

const heavyCheckScript = `#!/usr/bin/env bash
set -eu
log=../../artifacts/heavy-calls.log
printf 'argv=%s|step=%s|spawn=%s\n' "$*" "${PF_STEP-}" "${PF_ROUND-}" >> "$log"
if [ "${1-}" != "0" ]; then
  sleep "$1"
  until [ -f ../../artifacts/heavy-slot ]; do test "$SECONDS" -lt 60; sleep 0.1; done
fi
echo "heavy check ok"
`

const heavyLaneMD = `---
format: 1
lane: heavy-lane
summary: test heavy command admission
acceptance: none
done: [{evidence: heavy-run}]
steps:
  - id: check
    run: session
    brief: steps/check.md
    budget: 30m
    owes: [{evidence: heavy-run}]
---
# heavy-lane

Run check, then wrap and finish.
`

func writeHeavyLane(t *testing.T, d *v1Daemon) {
	t.Helper()
	dir := filepath.Join(customWorkflows(d), "heavy-lane")
	if err := os.MkdirAll(filepath.Join(dir, "steps"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "LANE.md"), []byte(heavyLaneMD), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "steps", "check.md"), []byte("Run heavy check.\n"), 0o644); err != nil {
		t.Fatal(err)
	}
}

func plantHeavyScript(t *testing.T, remote taskRemote) {
	t.Helper()
	dir := filepath.Join(remote.dir, ".polyforge")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "heavy-check.sh"), []byte(heavyCheckScript), 0o755); err != nil {
		t.Fatal(err)
	}
	gitRun(t, remote.dir, "add", "-A")
	gitRun(t, remote.dir, "commit", "-q", "-m", "add heavy check script")
}

func heavyActions(hold time.Duration) []map[string]any {
	cmd := "pf step run --heavy --label heavy-run --repo demo-src -- .polyforge/heavy-check.sh " + strconv.Itoa(int(hold/time.Second))
	return []map[string]any{
		{"do": "envelope", "id": "check", "run": []string{cmd}},
	}
}

type heavyEvidence struct {
	Label, Step, Session string
	Started, Ended       time.Time
	Exit                 int
}

func heavyCalls(t *testing.T, dir string) []map[string]string {
	t.Helper()
	raw := strings.TrimSpace(v1ReadString(filepath.Join(dir, "artifacts", "heavy-calls.log")))
	if raw == "" {
		return nil
	}
	var out []map[string]string
	for _, line := range strings.Split(raw, "\n") {
		row := map[string]string{}
		for _, field := range strings.Split(line, "|") {
			if k, v, ok := strings.Cut(field, "="); ok {
				row[k] = v
			}
		}
		out = append(out, row)
	}
	return out
}

func heavyResult(t *testing.T, dir string) heavyEvidence {
	t.Helper()
	type handoff struct{ Step, Status, Session string }
	hs := committedRows[handoff](t, filepath.Join(dir, "handoffs.jsonl"))
	if len(hs) != 1 || hs[0].Step != "check" || hs[0].Status != "done" || hs[0].Session == "" {
		t.Fatalf("unexpected handoffs: %+v", hs)
	}
	rows := committedRows[heavyEvidence](t, filepath.Join(dir, "evidence.jsonl"))
	if len(rows) != 1 || rows[0].Label != "heavy-run" {
		t.Fatalf("expected one heavy-run evidence: %+v", rows)
	}
	if rows[0].Step != hs[0].Step || rows[0].Session == "" || rows[0].Session != hs[0].Session || rows[0].Exit != 0 || !rows[0].Ended.After(rows[0].Started) {
		t.Fatalf("invalid evidence %+v for handoff %+v", rows[0], hs[0])
	}
	var run struct {
		Status, Step string
	}
	if err := json.Unmarshal([]byte(v1ReadString(filepath.Join(dir, "run.json"))), &run); err != nil || run.Status != "done" || run.Step != "check" {
		t.Fatalf("expected done on check: %+v (%v)", run, err)
	}
	return rows[0]
}

func TestHeavyStepHoldsTheHeavyAdmission(t *testing.T) {
	inst, remote := newV1InstallTaskRepo(t)
	plantHeavyScript(t, remote)
	const hold = 6 * time.Second
	d := newSessionDaemon(t, inst, optHostConfig(map[string]any{"heavy_slots": 1, "max_jobs": 2}))
	writeHeavyLane(t, d)

	first := newWIWithBundle(t, inst, "heavy admission: first holds the slot", "heavy-lane", heavyActions(hold))
	t.Cleanup(func() { killOrphans(first) })
	a := submitSessionPlan(t, d, first)
	calls := "artifacts/heavy-calls.log"
	waitUntil(t, 60*time.Second, "first heavy command not running", func() bool { return v1ReadString(filepath.Join(a, calls)) != "" })

	second := newWIWithBundle(t, inst, "heavy admission: second waits for the slot", "heavy-lane", heavyActions(0))
	t.Cleanup(func() { killOrphans(second) })
	prepareSessionPlan(t, inst, second)
	b := filepath.Join(d.dataDir, "cells", "default", "capsules", second)
	d.pf(t, "submit", second)
	waitUntil(t, 60*time.Second, "second heavy command never queued", func() bool {
		_, err := os.Stat(filepath.Join(b, "artifacts/runs/1.log"))
		return err == nil
	})
	if _, err := os.Stat(filepath.Join(b, calls)); !os.IsNotExist(err) || v1ReadString(filepath.Join(a, "evidence.jsonl")) != "" {
		t.Fatal("expected second heavy command pending while the first holds the heavy slot")
	}
	if err := os.WriteFile(filepath.Join(a, "artifacts/heavy-slot"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	waitUntil(t, 60*time.Second, "second heavy command never admitted", func() bool { return v1ReadString(filepath.Join(b, calls)) != "" })

	for _, wi := range []string{first, second} {
		inst.waitWIStatus(t, wi, "done", 240*time.Second)
		d.settleClose(wi)
	}
	x, y := heavyResult(t, a), heavyResult(t, b)
	if x.Ended.Sub(x.Started) < hold || !y.Started.After(x.Ended) {
		t.Fatalf("heavy command admission: first %+v, second %+v", x, y)
	}
	for _, dir := range []string{a, b} {
		got := heavyCalls(t, dir)
		if len(got) != 1 || got[0]["step"] != "check" || got[0]["spawn"] != "1" {
			t.Fatalf("%s: expected one heavy call on check spawn 1, got %+v", dir, got)
		}
	}
}
