package test

// pf388_lane_analysis_two_hosts_test.go: two hosts on one AIHub each run a
// work item of the same lane to done; each writes its run summary, AIHub
// answers both for the lane, and a lane analysis started on either host
// counts both work items.

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

// engineDo sends one request to the engine at endpoint as the user face and
// answers its status and body.
func engineDo(t *testing.T, endpoint, method, path, body string) (int, []byte) {
	t.Helper()
	client := &http.Client{Timeout: 120 * time.Second, Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", endpoint)
		},
	}}
	req, err := http.NewRequest(method, "http://daemon"+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, raw
}

func laneAnalysisWI(t *testing.T, inst *v1Install, goal string) string {
	t.Helper()
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project: v1Project, Goal: goal, Content: strPtr(v1AcceptanceContent), BundleName: strPtr(vehicleLane),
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
	inst.setPlanFull(t, item.ID, []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}, nil)
	inst.trackWI(item.ID)
	return item.ID
}

func TestPF388LaneAnalysisSeesEveryHostsWorkItems(t *testing.T) {
	inst := newV1Install(t)
	a := runNotesDaemon(t, inst)
	a.start()
	first := laneAnalysisWI(t, inst, "pf388: run on host A")
	t.Cleanup(func() { killOrphans(first) })
	runNotesDump(t, a, first)
	a.pf(t, "submit", first)
	inst.waitWIStatus(t, first, "done", 120*time.Second)

	commandPath := inst.binDir + string(os.PathListSeparator) + os.Getenv("PATH")
	b := newV1Daemon(t, inst, optDaemonKeys("command_path = "+strconv.Quote(commandPath)), optHostChain(), optMachineID("m-e2e-b"))
	b.start()
	pf468Primary(t, inst, "m-e2e-b")
	second := laneAnalysisWI(t, inst, "pf388: run on host B")
	t.Cleanup(func() { killOrphans(second) })
	runNotesDump(t, b, second)
	b.pf(t, "submit", second)
	inst.waitWIStatus(t, second, "done", 120*time.Second)

	// AIHub holds one summary per host's session end, each its own machine's.
	var page struct {
		Items []struct {
			WorkItemID string          `json:"work_item_id"`
			Summary    json.RawMessage `json:"summary"`
		} `json:"items"`
	}
	if err := inst.client.Do("GET", "/api/v1/run-summaries?lane="+url.QueryEscape(vehicleLane), nil, &page); err != nil {
		t.Fatal(err)
	}
	machines := map[string]string{}
	for _, it := range page.Items {
		var doc struct {
			Capsule struct {
				Machine string `json:"machine"`
			} `json:"capsule"`
		}
		if err := json.Unmarshal(it.Summary, &doc); err != nil {
			t.Fatal(err)
		}
		machines[it.WorkItemID] = doc.Capsule.Machine
	}
	if len(page.Items) != 2 || machines[first] != "m-e2e" || machines[second] != "m-e2e-b" {
		t.Fatalf("summaries by work item and machine: %v (%d rows)", machines, len(page.Items))
	}

	// An analysis on either host reads both work items.
	for name, d := range map[string]*v1Daemon{"A": a, "B": b} {
		code, raw := engineDo(t, d.sock, "POST", "/lane-analysis", `{"project":"`+v1Project+`","lane":"`+vehicleLane+`"}`)
		if code != http.StatusOK {
			t.Fatalf("host %s: POST /lane-analysis: %d %s", name, code, raw)
		}
		var got struct {
			Rows  int `json:"rows"`
			Stats struct {
				Tickets int `json:"tickets"`
			} `json:"stats"`
			Verdict string `json:"verdict"`
		}
		if err := json.Unmarshal(raw, &got); err != nil {
			t.Fatalf("host %s: %v %s", name, err, raw)
		}
		if got.Rows != 2 || got.Stats.Tickets != 2 || got.Verdict != "insufficient" {
			t.Fatalf("host %s counts %d summaries of %d work items (%s), want 2 of 2", name, got.Rows, got.Stats.Tickets, got.Verdict)
		}
	}
}
