package test

// Only the fixture repository supplies a procedure. The session must run it
// locally, with the station granting admission and recording evidence.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// v29ReleaseScript is the fake release procedure the task repo carries
// (the lane's procedure contract: `version=`, `commit=`, `notes=` lines on
// a release, exit 0 on `--verify <v>`). It records each call — the
// arguments, the cwd, the PATH it ran under and the step environment —
// one line per call in the capsule's artifacts, nothing else.
const v29ReleaseScript = `#!/usr/bin/env bash
# fake release procedure (e2e): records each call with the environment the
# step ran it under; publishes nothing. It declares the --pins convention
# in its --help (the lane probes it) and records the pins file it was
# handed (polyforge#154).
set -eu
log=../../artifacts/fake-release-calls.log
printf 'argv=%s|cwd=%s|path=%s|command_path=%s|tool_window_ms=%s|step=%s|spawn=%s\n' \
  "$*" "$(pwd)" "$PATH" "${PF_COMMAND_PATH+set}" "${PF_TOOL_WINDOW_MS-}" "${PF_STEP-}" "${PF_ROUND-}" >> "$log"
if [ "${1-}" = "--verify" ]; then
  echo "fake release: verified ${2-}"
  exit 0
fi
if [ "${1-}" = "--help" ] || [ "${1-}" = "-h" ]; then
  echo "usage: release.sh [bump] --pins <file>   cut a release (the green batch's pins)"
  exit 0
fi
pins=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--pins" ]; then pins="$2"; shift 2; else shift; fi
done
echo "fake release: releasing the pinned commit (pins file: ${pins:-none})"
echo "version=v0.9.1"
echo "commit=$(git rev-parse HEAD)"
echo "notes=RELEASE-NOTES.md"
`

const (
	v29Version = "v0.9.1"

	v29Repo   = "demo-src"
	v29Global = 7 * time.Minute
)

const v29ReleaseLine = `set -e
pin=$(git -C repos/demo-src rev-parse HEAD)
jq -n --arg c "$pin" '{batch:"wi_b29",repos:{"demo-src":$c}}' > artifacts/release-pins.json
pf step run --heavy --label release --repo demo-src -- bash -ec '
  .polyforge/release.sh --pins ../../artifacts/release-pins.json
  if [ "$1" != 0 ]; then
    sleep "$1"
    until [ -f ../../artifacts/release-slot ]; do test "$SECONDS" -lt 60; sleep 0.1; done
  fi' _ "$hold"
cp artifacts/runs/1.log artifacts/release.log
test "$(grep '^commit=' artifacts/release.log)" = "commit=$pin"
jq -n --arg c "$pin" --arg v "$(sed -n 's/^version=//p' artifacts/release.log)" '{version:$v,commit:$c}' > artifacts/release-record.json`

// v29VerifyLine is verify's check (e): the repo's own verifier on the
// released tree, under the step's PATH.
const v29VerifyLine = `set -e
v=$(jq -er .version artifacts/release-record.json)
pf step run --label release-verify --repo demo-src -- .polyforge/release.sh --verify "$v"
jq --arg override "$override" 'if $override=="" then . else .version=$override end' artifacts/release-record.json > artifacts/verified-version.json`

// v29DeployCheck is the deploy agent's read-first check as its own
// commands: the verified version (verified-version.json) against the
// version of the release script's record (artifacts/release-record.json —
// a result file, never execution.json, which no step reads), then — the
// capsule carries no deploy procedure — nothing deployed (state none); a
// mismatch is the gate's FAIL naming both, nothing deployed. The file it
// writes is the scripted hand-off's output (its fail_reason the
// hand-off's --reason).
const v29DeployCheck = `rv=$(jq -r .version artifacts/release-record.json) && vv=$(jq -r .version artifacts/verified-version.json) && ` +
	`if [ -n "$vv" ] && [ "$vv" = "$rv" ]; then printf '{"state":"none","summary":"no repo carries a deploy procedure: nothing deployed"}' > artifacts/deploy-out.json; ` +
	`else printf '{"state":"not_changed","fail_reason":"verified version %s is not the version of the release record (%s): nothing deployed"}' "$vv" "$rv" > artifacts/deploy-out.json; fi`

// v29ReleaseActions scripts the three steps of one release lane: release
// runs the fake procedure and writes its record, verify runs `--verify V`
// and writes the verified version (verifiedVersion; "" = the released
// one), deploy follows its read-first check and, with no procedure in the
// capsule, deploys nothing —
// done when the versions agree, fail when they do not (the scripted
// agent's status is the one its check computes). releaseDelay
// keeps the release process alive that long after the procedure ran
// (the admission scenario's lever); extraDeploy, when set, is an envelope
// action dispatched BEFORE the final deploy (the refused-waiver shape).
func v29ReleaseActions(releaseDelay time.Duration, extraDeploy []map[string]any, verifiedVersion ...string) []map[string]any {
	vv := ""
	if len(verifiedVersion) > 0 {
		vv = verifiedVersion[0]
	}
	actions := []map[string]any{
		{"do": "envelope", "id": "release", "run": []string{"hold=" + strconv.Itoa(int(releaseDelay/time.Second)) + "; " + v29ReleaseLine}},
		{"do": "envelope", "id": "verify", "run": []string{"override=" + vv + "; " + v29VerifyLine}},
	}
	actions = append(actions, extraDeploy...)
	return append(actions, map[string]any{"do": "envelope", "id": "deploy", "run": []string{v29DeployCheck + ` &&
if jq -e .fail_reason artifacts/deploy-out.json; then
  jq -r .fail_reason artifacts/deploy-out.json | pf step handoff --status fail --body -
else
  jq -r .summary artifacts/deploy-out.json | pf step handoff --status done --body -
fi`}, "park": true})
}

// v29DeployPrompt answers the fake's copy of a dispatch's prompt.
func v29DeployPrompt(t *testing.T, capDir string, spawnN int) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(capDir, "logs", "fakepi-prompt-"+strconv.Itoa(spawnN)+".txt"))
	if err != nil {
		t.Fatalf("the deploy dispatch's prompt: %v", err)
	}
	return string(raw)
}

// v29AssertDeployReadsFirst checks a fresh deploy dispatch's prompt for
// its definition's read-first section (workflow contract 4: the step's
// own text, no daemon-rendered `# Verify first` or input list): the
// verified version from artifacts/verified-version.json, checked against
// the release record's version (artifacts/release-record.json, the release
// script's result file — a check, never a source), a mismatch the gate's
// fail; and no step reads execution.json.
func v29AssertDeployReadsFirst(t *testing.T, capDir string, spawnN int) {
	t.Helper()
	prompt := v29DeployPrompt(t, capDir, spawnN)
	i := strings.Index(prompt, "# Deploy：只部署通过独立核验的版本")
	if i < 0 {
		t.Fatalf("no deploy brief in prompt:\n%s", prompt)
	}
	section := prompt[i:]
	if j := strings.Index(section[1:], "\n## "); j >= 0 {
		section = section[:j+1]
	}
	for _, want := range []string{
		"`artifacts/verified-version.json`",
		"`artifacts/release-record.json`",
		"只从 `artifacts/verified-version.json` 取版本 V 和提交 C，逐项与 `artifacts/release-record.json` 对照",
		"两者不符立即停止", "变更前拒绝记 not_changed", "其余异常用 `fail`",
	} {
		if !strings.Contains(section, want) {
			t.Errorf("the deploy prompt's 开工前读什么、核对什么 lacks %q:\n%s", want, section)
		}
	}
	for _, gone := range []string{"\n# Verify first\n", "steps.release.output.version"} {
		if strings.Contains(prompt, gone) {
			t.Errorf("the deploy prompt still carries the contract 3 %q", gone)
		}
	}
}

type v29Evidence struct {
	Label, Step, Session string
	Started, Ended       time.Time
	Exit                 int
}

func v29Result(t *testing.T, dir, status string) v29Evidence {
	t.Helper()
	type handoff struct{ Step, Status, Session, Body string }
	hs := committedRows[handoff](t, filepath.Join(dir, "handoffs.jsonl"))
	if len(hs) != 3 || hs[0].Step != "release" || hs[1].Step != "verify" || hs[2].Step != "deploy" || hs[0].Status != "done" || hs[1].Status != "done" || hs[2].Status != status {
		t.Fatalf("unexpected handoffs: %+v", hs)
	}
	if hs[0].Session == hs[1].Session || hs[2].Session == "" || hs[2].Session == hs[0].Session || hs[2].Session == hs[1].Session {
		t.Fatalf("steps not isolated: %+v", hs)
	}
	if status == "fail" && (!strings.Contains(hs[2].Body, "v0.9.2") || !strings.Contains(hs[2].Body, v29Version)) {
		t.Fatalf("deploy's FAIL must name both versions: %q", hs[2].Body)
	}
	rows := committedRows[v29Evidence](t, filepath.Join(dir, "evidence.jsonl"))
	if len(rows) != 2 || rows[0].Label != "release" || rows[1].Label != "release-verify" {
		t.Fatalf("expected exactly two commands: %+v", rows)
	}
	for i, row := range rows {
		if row.Step != hs[i].Step || row.Session == "" || row.Session != hs[i].Session || row.Exit != 0 || !row.Ended.After(row.Started) {
			t.Fatalf("invalid evidence: %+v for %+v", row, hs[i])
		}
	}
	var run struct {
		Status, Step string
		Lane         struct {
			Header struct{ Steps []struct{ ID, Budget string } }
		}
	}
	if err := json.Unmarshal([]byte(v1ReadString(filepath.Join(dir, "run.json"))), &run); err != nil || run.Status != status || run.Step != "deploy" {
		t.Fatalf("expected %s on deploy: %+v (%v)", status, run, err)
	}
	for i, budget := range []string{"135m", "30m", "60m"} {
		if steps := run.Lane.Header.Steps; len(steps) <= i || steps[i].ID != hs[i].Step || steps[i].Budget != budget {
			t.Fatalf("wrong guard budget for %s: %+v", hs[i].Step, steps)
		}
	}
	return rows[0]
}

// v29DeployOut reads the deploy check's file.
func v29DeployOut(t *testing.T, capDir string) map[string]any {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(capDir, "artifacts", "deploy-out.json"))
	if err != nil {
		t.Fatalf("the deploy check's file: %v", err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("the deploy check's file: %v", err)
	}
	return out
}

var v29WaiveAttempt = []map[string]any{
	{"do": "envelope", "id": "deploy", "outcome": "waive"},
}

// v29PlantReleaseScript commits the fake release procedure (executable)
// on the task remote's main, so the claim's clone carries it.
func v29PlantReleaseScript(t *testing.T, remote taskRemote) {
	t.Helper()
	dir := filepath.Join(remote.dir, ".polyforge")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "release.sh"), []byte(v29ReleaseScript), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(remote.dir, "RELEASE-NOTES.md"), []byte("# notes\n\nthe fake release\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitRun(t, remote.dir, "add", "-A")
	gitRun(t, remote.dir, "commit", "-q", "-m", "fake release procedure")
}

// v29Call is one recorded call of the fake procedure.
type v29Call map[string]string

// v29Calls reads the fake procedure's call log of a capsule.
func v29Calls(t *testing.T, capDir string) []v29Call {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(capDir, "artifacts", "fake-release-calls.log"))
	if err != nil {
		t.Fatalf("the fake release procedure left no call log: %v", err)
	}
	var out []v29Call
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		c := v29Call{}
		for _, kv := range strings.Split(line, "|") {
			k, v, _ := strings.Cut(kv, "=")
			c[k] = v
		}
		out = append(out, c)
	}
	return out
}

func TestReleaseLaneRunsTheProceduresItself(t *testing.T) {
	inst, remote := newV1InstallTaskRepo(t)
	v29PlantReleaseScript(t, remote)
	wi := newWIWithBundle(t, inst, "v2 change 9: the release lane runs release.sh itself", "release",
		v29ReleaseActions(0, v29WaiveAttempt))
	t.Cleanup(func() { killOrphans(wi) })

	// the daemon's command PATH: a directory of its own first, the rest of
	// this process's PATH — every step process starts with it as its PATH
	commandPath := t.TempDir() + string(os.PathListSeparator) + os.Getenv("PATH")
	d := newSessionDaemon(t, inst, optSupervision(supBounds{tool: v29Global}), optHostConfig(map[string]any{"command_path": filepath.SplitList(commandPath)}))
	capDir := submitSessionPlan(t, d, wi)
	inst.waitWIStatus(t, wi, "done", 300*time.Second)
	d.settleClose(wi)
	v29Result(t, capDir, "done")
	refused := 0
	for _, row := range fakeJournal(t, capDir) {
		args, _ := json.Marshal(row["args"])
		if row["type"] == "step_handoff_failed" && strings.Contains(string(args), `"--status","waive"`) && strings.Contains(row["output"].(string), "Invalid status") {
			refused++
		}
	}
	if refused != 1 {
		t.Fatalf("expected one refused waiver, got %d", refused)
	}
	if st, _ := v29DeployOut(t, capDir)["state"].(string); st != "none" {
		t.Fatalf("deploy without a procedure deploys nothing (state none), got %v", v29DeployOut(t, capDir))
	}
	// the deploy dispatch was told what to read first; its resumed session
	// (after the refused waiver) was reminded to hand off
	v29AssertDeployReadsFirst(t, capDir, 5)
	if p := v29DeployPrompt(t, capDir, 6); !strings.Contains(p, "pf step handoff --status done") {
		t.Errorf("the resumed deploy dispatch was not reminded to hand off:\n%s", p)
	}

	// the procedure ran twice, by the steps themselves, in the owner repo,
	// under the daemon's command PATH
	calls := v29Calls(t, capDir)
	if len(calls) != 2 {
		t.Fatalf("the fake procedure recorded %d calls, want 2 (release, --verify): %v", len(calls), calls)
	}
	if calls[0]["argv"] != "--pins ../../artifacts/release-pins.json" || calls[0]["step"] != "release" || calls[0]["spawn"] != "1" {
		t.Errorf("the first call is not the release step's pinned run: %v", calls[0])
	}
	if calls[1]["argv"] != "--verify "+v29Version || calls[1]["step"] != "verify" {
		t.Errorf("the second call is not verify's `--verify V`: %v", calls[1])
	}
	wantCwd := filepath.Join(capDir, "repos", v29Repo)
	// the station takes the pf a step calls from its own PATH, the link
	// itself (never its target: a linked pf under test stays <bin>/pf;
	// apps/station/src/engine/station.ts), and the harness puts the
	// pf under test first there (engine_host_test.go stationPath)
	pfDir, harnessDir := filepath.Dir(inst.pfPath), filepath.Dir(inst.fakepiPath)
	for i, c := range calls {
		if got, _ := filepath.EvalSymlinks(c["cwd"]); got != wantCwd {
			if want, _ := filepath.EvalSymlinks(wantCwd); got != want {
				t.Errorf("call %d ran in %q, want the owner repo %q", i, c["cwd"], wantCwd)
			}
		}
		// the step's PATH is the daemon's pf directory, the harness binary's
		// directory and the command PATH, each entry once; the fake harness
		// puts its own bin dir first again for the commands it runs. The
		// harness binary the station launches is the harness's per-launch
		// wrapper of fakepi (engine_host_test.go tsHarnessWrappers,
		// <bin>/ts-launch-<n>/), so its directory is that wrapper's.
		stepHarnessDir := harnessDir
		for _, d := range filepath.SplitList(c["path"]) {
			if strings.HasPrefix(d, harnessDir+string(os.PathSeparator)+"ts-launch-") {
				stepHarnessDir = d
				break
			}
		}
		if want := harnessDir + string(os.PathListSeparator) + v29JoinPath(pfDir, stepHarnessDir, commandPath); c["path"] != want || c["command_path"] != "" {
			t.Errorf("call %d ran under PATH %q (PF_COMMAND_PATH %q), want the step PATH behind the harness's bin dir, %q, and no PF_COMMAND_PATH", i, c["path"], c["command_path"], want)
		}
	}
	// the procedure's output is the step's log, as the step text tees it
	if log, err := os.ReadFile(filepath.Join(capDir, "artifacts", "release.log")); err != nil || !strings.Contains(string(log), "version="+v29Version) {
		t.Errorf("artifacts/release.log does not carry the procedure's output: %q (%v)", log, err)
	}
	// Evidence alone would not prove that the step process launched the commands.
	var commands []string
	for _, row := range fakeJournal(t, capDir) {
		if row["type"] == "run_start" {
			commands = append(commands, row["cmd"].(string))
		}
	}
	if len(commands) != 3 || !strings.HasSuffix(commands[0], v29ReleaseLine) || !strings.HasSuffix(commands[1], v29VerifyLine) || !strings.HasPrefix(commands[2], v29DeployCheck) {
		t.Fatalf("expected exactly the three step commands, got %q", commands)
	}
}

// The station reserves a log before waiting for heavy admission. Only the
// step's admitted command can enter the procedure and write its call log.
func TestReleaseStepHoldsTheHeavyAdmission(t *testing.T) {
	inst, remote := newV1InstallTaskRepo(t)
	v29PlantReleaseScript(t, remote)
	const hold = 6 * time.Second
	first := newWIWithBundle(t, inst, "v2 change 9: the first release holds the slot", "release", v29ReleaseActions(hold, nil))
	t.Cleanup(func() { killOrphans(first) })
	d := newSessionDaemon(t, inst, optHostConfig(map[string]any{"heavy_slots": 1, "max_jobs": 2}))
	a := submitSessionPlan(t, d, first)
	calls := "artifacts/fake-release-calls.log"
	waitUntil(t, 60*time.Second, "first release not running", func() bool { return v1ReadString(filepath.Join(a, calls)) != "" })
	second := newWIWithBundle(t, inst, "v2 change 9: the second release waits for it", "release", v29ReleaseActions(0, nil))
	t.Cleanup(func() { killOrphans(second) })
	prepareSessionPlan(t, inst, second)
	b := filepath.Join(d.dataDir, "cells", "default", "capsules", second)
	d.pf(t, "submit", second)
	waitUntil(t, 60*time.Second, "second release never queued", func() bool {
		_, err := os.Stat(filepath.Join(b, "artifacts/runs/1.log"))
		return err == nil
	})
	if _, err := os.Stat(filepath.Join(b, calls)); !os.IsNotExist(err) || v1ReadString(filepath.Join(a, "evidence.jsonl")) != "" {
		t.Fatal("expected second release pending while the first holds the heavy slot")
	}
	if err := os.WriteFile(filepath.Join(a, "artifacts/release-slot"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	waitUntil(t, 60*time.Second, "second release never admitted", func() bool { return v1ReadString(filepath.Join(b, calls)) != "" })
	for _, wi := range []string{first, second} {
		inst.waitWIStatus(t, wi, "done", 240*time.Second)
		d.settleClose(wi)
	}
	x, y := v29Result(t, a, "done"), v29Result(t, b, "done")
	if x.Ended.Sub(x.Started) < hold || !y.Started.After(x.Ended) {
		t.Fatalf("release command admission: first %+v, second %+v", x, y)
	}
	for _, dir := range []string{a, b} {
		if calls := v29Calls(t, dir); len(calls) != 2 || calls[0]["step"] != "release" || calls[1]["step"] != "verify" {
			t.Fatalf("%s: the procedure's calls %v", dir, calls)
		}
	}
}

// TestDeployRefusesAVerifiedVersionThatIsNotReleases: verify hands
// over a verified version that is not the release record's; deploy's
// read-first check (its definition, in its prompt: the version from the
// release script's record, a result file) does not hold, so the gate
// hands off fail and the lane stops on deploy,
// nothing deployed.
func TestDeployRefusesAVerifiedVersionThatIsNotReleases(t *testing.T) {
	inst, remote := newV1InstallTaskRepo(t)
	v29PlantReleaseScript(t, remote)
	const wrong = "v0.9.2"
	wi := newWIWithBundle(t, inst, "v2 change 9: deploy verifies the verified version against release's", "release",
		v29ReleaseActions(0, nil, wrong))
	t.Cleanup(func() { killOrphans(wi) })

	d := newSessionDaemon(t, inst)
	capDir := submitSessionPlan(t, d, wi)
	waitUntil(t, 240*time.Second, "deploy never stopped", func() bool {
		status := inst.wiStatus(t, wi)
		return status == "failed" || status == "paused"
	})
	if got := inst.wiStatus(t, wi); got != "failed" {
		t.Errorf("version mismatch must be terminal: got %s, want failed", got)
	}
	if st, _ := v29DeployOut(t, capDir)["state"].(string); st != "not_changed" {
		t.Fatalf("nothing is deployed on a refused version: %v", v29DeployOut(t, capDir))
	}
	v29AssertDeployReadsFirst(t, capDir, 5)
	if spawns := committedRows[map[string]any](t, filepath.Join(capDir, "logs", "fake-dispatches.jsonl")); len(spawns) != 3 {
		t.Fatalf("the FAIL is terminal (no rewind, no re-dispatch): %d spawns", len(spawns))
	}
	v29Result(t, capDir, "fail")
}

// v29JoinPath is the dev.28 step-PATH join (internal/polyforge/runtime
// JoinPath, frozen here as the expectation): every list's entries in
// order, each directory once, empty entries dropped.
func v29JoinPath(paths ...string) string {
	var out []string
	seen := map[string]bool{}
	for _, p := range paths {
		for _, dir := range filepath.SplitList(p) {
			if dir == "" || seen[dir] {
				continue
			}
			seen[dir] = true
			out = append(out, dir)
		}
	}
	return strings.Join(out, string(os.PathListSeparator))
}
