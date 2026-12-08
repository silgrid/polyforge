package core

// carries: internal/aihub/core/queue.go, conformance/tables/ready-order.json

// ready_order_test.go: the ready queue's executable segment holds to the
// shared ready order (conformance/tables/ready-order.json, which the
// host's readyOrder holds to as well), and waited_by counts the
// unfinished work items waiting on a work item, directly or not, each
// once — a finished one no longer counts.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func TestReadyOrderTable(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "conformance", "tables", "ready-order.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Cases []struct {
			Name string `json:"name"`
			Rows []struct {
				ID        string `json:"id"`
				WaitedBy  int    `json:"waited_by"`
				Priority  string `json:"priority"`
				CreatedAt string `json:"created_at"`
			} `json:"rows"`
			Order []string `json:"order"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	for _, c := range doc.Cases {
		views := []WIView{}
		waited := map[string]int{}
		for _, r := range c.Rows {
			var v WIView
			v.ID, v.Priority, v.CreatedAt = r.ID, r.Priority, r.CreatedAt
			views = append(views, v)
			waited[r.ID] = r.WaitedBy
		}
		sort.SliceStable(views, func(i, j int) bool { return readyLess(&views[i], &views[j], waited) })
		var got []string
		for _, v := range views {
			got = append(got, v.ID)
		}
		if strings.Join(got, ",") != strings.Join(c.Order, ",") {
			t.Errorf("%s: %v, want %v", c.Name, got, c.Order)
		}
	}
}

func TestReadyQueueWaitedByAndRowAttrs(t *testing.T) {
	env := newEnv(t)
	mk := func(goal, priority string, attrs map[string]any) *WIView {
		bundle := "develop"
		wi, err := env.WIs.Create(CreateRequest{Project: "alpha", Goal: goal, Priority: priority, Reporter: env.UserID,
			BundleName: &bundle, Status: api.StatusReady, Source: api.SourceButler, Attrs: attrs})
		if err != nil {
			t.Fatalf("create %s: %v", goal, err)
		}
		return wi
	}
	root := mk("root", api.PriorityLow, map[string]any{"required_capabilities": []any{"gui"}})
	mk("urgent", api.PriorityUrgent, map[string]any{"required_capabilities": "gui"})
	mid := mk("mid", api.PriorityNormal, nil)
	leaf := mk("leaf", api.PriorityNormal, nil)
	other := mk("other", api.PriorityNormal, nil)
	for _, e := range [][2]string{{root.ID, mid.ID}, {mid.ID, leaf.ID}, {root.ID, other.ID}} {
		if _, err := env.DB.Exec(`INSERT INTO wi_dependencies(blocking_wi_id, blocked_wi_id, kind, created_at) VALUES (?1,?2,'blocks',?3)`, e[0], e[1], Now()); err != nil {
			t.Fatal(err)
		}
	}
	q, err := env.WIs.ReadyQueueItems("alpha")
	if err != nil {
		t.Fatal(err)
	}
	items := SlimReadyItems(q).Items
	var got []string
	byID := map[string]ReadyRow{}
	for _, r := range items {
		got = append(got, r.Goal)
		byID[r.Goal] = r
	}
	// root waits nobody and three wait on it (mid, leaf through mid, other)
	if strings.Join(got, ",") != "root,urgent" {
		t.Fatalf("executable order %v, want root (waited on by 3) before urgent", got)
	}
	if byID["root"].WaitedBy != 3 || byID["urgent"].WaitedBy != 0 {
		t.Fatalf("waited_by root %d urgent %d, want 3 and 0", byID["root"].WaitedBy, byID["urgent"].WaitedBy)
	}
	if strings.Join(byID["root"].RequiredCapabilities, ",") != "gui" || strings.Join(byID["urgent"].RequiredCapabilities, ",") != MalformedCapability {
		t.Fatalf("required_capabilities: %v / %v", byID["root"].RequiredCapabilities, byID["urgent"].RequiredCapabilities)
	}
	// a finished waiter no longer counts
	if _, err := env.DB.Exec(`UPDATE work_items SET status=?1 WHERE id IN (?2, ?3)`, api.StatusCanceled, other.ID, leaf.ID); err != nil {
		t.Fatal(err)
	}
	q, _ = env.WIs.ReadyQueueItems("alpha")
	for _, r := range SlimReadyItems(q).Items {
		if r.Goal == "root" && r.WaitedBy != 1 {
			t.Fatalf("root waited_by after two finished: %d, want 1 (mid)", r.WaitedBy)
		}
	}
}
