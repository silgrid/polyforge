// carries: internal/aihub/core/workflows.go, internal/aihub/server/workflows.go, packages/pf-engine/src/runtime/scene/publiclanes.ts
// carries: packages/pf-station/src/engine/cell.ts, packages/pf-station/src/jobs/daemon.ts, packages/pf-cli/src/shared/lanes.ts

package test

// pf391_lanes_every_project_test.go: a lane installed once on an AIHub is every project's. One station maps two
// projects of the same AIHub to its workspace; a public lane is published and installed once (no project named); a
// work item filed through the station in each project carries the installed version's pin and runs to wrapped.
//
// Run (targeted): GOWORK=off go test ./test/ -run '^TestPF391' -count=1 -v

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

const pf391Second = "e2e-two"

func TestPF391OneInstallServesEveryProject(t *testing.T) {
	inst := newV1Install(t)
	if _, err := inst.client.CreateProject(aihubclient.ProjectCreateRequest{Name: pf391Second, Description: "the second project"}); err != nil {
		t.Fatalf("create %s: %v", pf391Second, err)
	}
	d := newV1Daemon(t, inst, optProjects(v1Project, pf391Second))
	d.start()
	v1 := publishLane(t, inst, pubLane, 0, pubLaneFiles(t, inst, pubLane, ""))
	installLane(t, inst, pubLane, 0, false)

	for _, project := range []string{v1Project, pf391Second} {
		out := pfViaStation(t, d, "--json", "file", "create", "--project", project, "--goal", "pf391: the one install in "+project, "--bundle", pubLane,
			"--content", v1AcceptanceContent)
		var wi struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &wi); err != nil || wi.ID == "" {
			t.Fatalf("file create in %s answered %q: %v", project, out, err)
		}
		inst.setPlan(t, wi.ID, twoSteps)
		inst.trackWI(wi.ID)
		t.Cleanup(func() { killOrphans(wi.ID) })
		samePinAs(t, "filed in "+project, wiPin(t, inst, wi.ID), 1, v1.ContentHash)
		d.pf(t, "submit", wi.ID)
		inst.waitWIStatus(t, wi.ID, "wrapped", 120*time.Second)
	}
}
