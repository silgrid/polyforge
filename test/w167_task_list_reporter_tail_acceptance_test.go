package test

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// With the AIHub down the task list still answers from the station's own store.
func TestTaskListAnswersWithAihubDown(t *testing.T) {
	inst := newV1Install(t)
	d := newV1Daemon(t, inst)
	const id = "task_1670000000000007"
	dir := filepath.Join(d.dataDir, "cells", "default", "task-reports")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	record := `{"id":"` + id + `","spec":{"project":"e2e","prompt":"w167","reporter":"Dana"},"state":"completed","created_at":"` +
		time.Now().UTC().Format(time.RFC3339) + `","report":"done"}`
	if err := os.WriteFile(filepath.Join(dir, id+".json"), []byte(record), 0o600); err != nil {
		t.Fatal(err)
	}
	d.start()
	inst.stopAihub()
	if row := w123TaskRow(t, d.pf(t, "task", "list", "--json"), id); row["reporter"] != "Dana" {
		t.Fatalf("the stored reporter with the AIHub down: %v", row["reporter"])
	}
}

// Check the persisted author, not just the CLI's display of its own inputs.
func TestCallerIDEnvWinsOverTheFile(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	hold := t.TempDir()
	wi := inst.newWI(t, "caller identity", []map[string]any{holdAction("fix", hold)}, nil)
	t.Cleanup(func() { releaseHold(t, hold); killOrphans(wi) })
	dir := submitSessionPlan(t, d, wi)
	waitHeld(t, hold, 60*time.Second)
	relaySession(t, dir, wi)
	path := relayMailbox(d, readWokenMembers(t, d, wi).Agents["fix"])
	for _, tc := range []struct {
		text, want string
		env        []string
	}{
		{"from file", "usr_root", nil},
		{"from environment", "usr_w167_env", []string{"PF_USER_ID=usr_w167_env"}},
	} {
		w113PfWant(t, nil, 0, w113Env{config: d.configPath(), socket: d.sock, noConn: true, extra: tc.env}, "answer", wi, "--text", tc.text)
		n := 0
		for _, mail := range committedRows[relayMail](t, path) {
			if mail.Text == tc.text {
				n++
				if mail.By != tc.want || mail.Ref.WI != wi {
					t.Fatalf("%s: author=%q work item=%q", tc.text, mail.By, mail.Ref.WI)
				}
			}
		}
		if n != 1 {
			t.Fatalf("%s: got %d messages, want one", tc.text, n)
		}
	}
}
