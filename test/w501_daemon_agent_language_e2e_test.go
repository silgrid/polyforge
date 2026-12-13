// carries: apps/station/src/engine/connect.ts, packages/execution/src/tools/start.ts, packages/settings/src/config/daemon.ts

package test

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

const (
	w501SentenceZhCN = "Language: Simplified Chinese (zh-CN)."
	w501SentenceEN   = "Language: English."
)

func w501Config(t *testing.T, d *v1Daemon, lang string) {
	t.Helper()
	path := filepath.Join(filepath.Dir(d.logPath), "language.toml")
	body := "[workspace.\"" + d.workspace + "\"]\nprojects = [\"" + v1Project + "\"]\n\n[daemon]\nagent_language = \"" + lang + "\"\n"
	if err := os.WriteFile(path, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
	if d.cmd == nil {
		d.extraArgs = append(d.extraArgs, "--config", path)
		return
	}
	engineReloadOK(t, d.sock, "")
}

func w501RunOne(t *testing.T, inst *v1Install, d *v1Daemon, goal, lang, sentence string) {
	t.Helper()
	wi := inst.newWI(t, goal, []map[string]any{w222Env("fix"), w222Env("review")}, nil)
	prepareSessionPlan(t, inst, wi)
	if out := d.pf(t, "submit", wi); !strings.Contains(out, "accepted") {
		t.Fatalf("submit answer: %q", out)
	}
	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	dir := filepath.Join(d.dataDir, "cells", "default", "capsules", wi)
	spawns := supervisedEvents(t, dir, "spawn")
	if len(spawns) != 2 {
		t.Fatalf("expected two dispatches: %v", spawns)
	}
	n := 0
	for _, e := range supervisedLedger(t, dir) {
		if e.Change.Kind != "step.started" {
			continue
		}
		if n >= len(spawns) || !strings.Contains(w159Argv(spawns[n]), "--session-id "+e.Change.Session) {
			t.Fatalf("Guard dispatch has no matching step process: %+v", e.Change)
		}
		ordinal := strconv.Itoa(int(spawns[n]["spawn_n"].(float64)))
		n++
		for _, path := range []string{supervisedHistory(d, e.Change.Session), filepath.Join(dir, "logs", "fakepi-prompt-"+ordinal+".txt")} {
			text, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(text), sentence) {
				t.Errorf("%s: %s dispatch %s lacks %s in %s", goal, e.Change.Step, ordinal, lang, filepath.Base(path))
			}
		}
	}
	if n != len(spawns) {
		t.Fatalf("Guard recorded %d dispatches for %d spawns", n, len(spawns))
	}
}

func TestDaemonHandsConfiguredLanguageToDispatches(t *testing.T) {
	inst, _ := newV1InstallTaskRepo(t)
	d := newSessionDaemon(t, inst)
	w501Config(t, d, "zh-CN")
	d.start()
	w501RunOne(t, inst, d, "zh-CN at startup", "zh-CN", w501SentenceZhCN)
	w501Config(t, d, "en")
	w501RunOne(t, inst, d, "en after reload", "en", w501SentenceEN)
}
