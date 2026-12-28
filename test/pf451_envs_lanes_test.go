// carries: packages/execution/src/step/stepenvdeploy.ts, packages/execution/src/envs/deploy.ts, apps/pf/src/verbs/step/verbs_step.ts, apps/station/src/engine/station.ts

package test

// pf451_envs_lanes_test.go: a step deploys a declared personal environment
// through the station — one real AIHub, one station, a fake agent whose
// step runs `pf step env deploy dev` in a project repository declaring
// `.polyforge/envs/dev.json`.
//
//   - a deploy lacking the credential is refused naming it, and runs nothing;
//   - the deploy's process gets the credential (the sha256 it writes
//     outside the capsule matches) and the work item's attrs env_deploy
//     records the run at the work item's commit;
//   - the step process's own environment carries neither the credential's
//     name nor its value, and no byte of the capsule, the station's data
//     dir (the step sessions and transcripts included), the workspace or
//     the AIHub's data dir and tables does.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/internal/common/api"
)

func TestStepEnvDeployKeepsTheCredentialOutOfTheStep(t *testing.T) {
	remote := pf450Remote(t)
	inst := newV1InstallRepos(t, []api.ProjectRepo{{Name: "app", URL: remote.url}})
	commandPath := inst.binDir + string(os.PathListSeparator) + os.Getenv("PATH")
	d := newSessionDaemon(t, inst, optHostConfig(map[string]any{"command_path": filepath.SplitList(commandPath)}), optHostChain())
	d.start()
	outDir := t.TempDir()
	pf450MustPf(t, inst, d, "", "set", "dev", "OUT_DIR="+outDir)
	// without its credential the deploy is refused by name and runs nothing
	_, errOut, code := pf450Pf(t, inst, d, "", "deploy", "dev")
	if _, err := os.Stat(filepath.Join(outDir, "token.sha")); code == 0 || err == nil ||
		!strings.Contains(errOut, "env dev: missing credential DEPLOY_TOKEN") || strings.Contains(errOut, "OUT_DIR") {
		t.Fatalf("a deploy without its credential: exit %d, its output %v\n%s", code, err, errOut)
	}
	if got := pf450MustPf(t, inst, d, pf450Token+"\n", "credential", "set", "dev", "DEPLOY_TOKEN"); strings.Contains(got, pf450Token) {
		t.Fatalf("credential set echoes the value: %s", got)
	}

	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project: v1Project, Goal: "pf451: a step deploys its environment", Content: strPtr(v1AcceptanceContent), BundleName: strPtr(vehicleLane),
	})
	if err != nil {
		t.Fatalf("create work item: %v", err)
	}
	var item struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &item); err != nil {
		t.Fatalf("create work item answer: %v (%s)", err, raw)
	}
	wi := item.ID
	inst.setPlanFull(t, wi, []map[string]any{
		{"do": "envelope", "id": "fix", "run": []string{
			"mkdir -p artifacts && env > artifacts/step-env.txt",
			"pf step env deploy dev > artifacts/deploy.txt 2>&1; echo exit=$? >> artifacts/deploy.txt",
		}},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}, nil)
	prepareSessionPlan(t, inst, wi)
	awaitOwner(t, inst, wi)
	inst.trackWI(wi)
	runNotesDump(t, d, wi)
	if out := d.pf(t, "submit", wi); !strings.Contains(out, "accepted") {
		t.Fatalf("submit answer: %q", out)
	}
	inst.waitWIStatus(t, wi, "done", 180*time.Second)

	capsule := d.capsuleDir(wi)
	deployOut, _ := os.ReadFile(filepath.Join(capsule, "artifacts", "deploy.txt"))
	if !strings.Contains(string(deployOut), "env dev (personal) at "+remote.head[:12]+": ok") || !strings.Contains(string(deployOut), "deploying with [masked credential]") || !strings.Contains(string(deployOut), "exit=0") {
		t.Fatalf("pf step env deploy printed:\n%s\n%s", deployOut, d.logTail())
	}
	// the deploy's process had the credential
	sha, err := os.ReadFile(filepath.Join(outDir, "token.sha"))
	sum := sha256.Sum256([]byte(pf450Token))
	if err != nil || strings.TrimSpace(string(sha)) != hex.EncodeToString(sum[:]) {
		t.Fatalf("the deploy's credential hash %q (%v), want sha256 of the credential", sha, err)
	}
	// the step's own environment had neither the name nor the value
	stepEnv, err := os.ReadFile(filepath.Join(capsule, "artifacts", "step-env.txt"))
	if err != nil || !strings.Contains(string(stepEnv), "PF_STEP_TOKEN=") {
		t.Fatalf("the step's environment was not captured: %v\n%s", err, stepEnv)
	}
	if strings.Contains(string(stepEnv), "DEPLOY_TOKEN") || strings.Contains(string(stepEnv), pf450Token) {
		t.Fatal("the step process's environment carries the credential")
	}
	// nowhere else: the capsule (the call ledger, the fake agent's journal), the station (sessions, transcripts, log),
	// the workspace, the AIHub
	for _, root := range []string{capsule, d.dataDir, d.workspace, inst.dataDir} {
		if hits := pf450Leaks(t, root, pf450Token); len(hits) > 0 {
			t.Errorf("files carry the credential: %v", hits)
		}
	}
	for what, text := range map[string]string{"pf ops envs show": pf450MustPf(t, inst, d, "", "show", "dev"), "daemon log": v1ReadString(d.logPath), "AIHub table dump": pf450TableDump(t, inst)} {
		if strings.Contains(text, pf450Token) {
			t.Errorf("the %s carries the credential", what)
		}
	}
	got, err := inst.client.GetWorkItem(wi)
	if err != nil {
		t.Fatal(err)
	}
	rawEv, _ := json.Marshal(got.Attrs["env_deploy"])
	var ev []map[string]string
	if err := json.Unmarshal(rawEv, &ev); err != nil {
		t.Fatalf("attrs env_deploy %s: %v", rawEv, err)
	}
	if len(ev) != 1 || ev[0]["env"] != "dev" || ev[0]["result"] != "ok" || ev[0]["commit"] != remote.head || ev[0]["machine"] != d.machineID || ev[0]["kind"] != "personal" || len(ev[0]) != 6 {
		t.Fatalf("attrs env_deploy = %v, want one ok run of dev at %s by %s", ev, remote.head, d.machineID)
	}
}
