package core

// pf295_ready_items_test.go (polyforge#295 QUEUE-LOAD): the items view
// reads only queued rows, yet its executable segment is the full queue's —
// the same members in the same order — and SlimReadyItems drops content
// and attrs, adds content_facts and echoes the view.

import (
	"encoding/json"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/workflow"
)

func TestPF295ItemsOnlyIsTheFullQueuesItems(t *testing.T) {
	env := newEnv(t)
	reposProject(t, env)
	mk := func(project, goal string, bundle, parent *string, content string) string {
		t.Helper()
		var c *string
		if content != "" {
			c = &content
		}
		wi, err := fileWI(env, CreateRequest{Project: project, Goal: goal, Reporter: env.UserID, BundleName: bundle, ParentID: parent, Content: c})
		if err != nil {
			t.Fatalf("create %s: %v", goal, err)
		}
		return wi.ID
	}
	const marked = "## 验收\n\n- AC1 x\n\n## 分析\n\nfine\n"
	urgent := strPtrTest("q-u")
	mk("alpha", "executable", strPtrTest("q-x"), nil, marked)
	mk("alpha", "registration", nil, nil, "")
	w := mk("alpha", "waiting", strPtrTest("q-w"), nil, "")
	bq := mk("alpha", "blocker", strPtrTest("q-bq"), nil, "")
	d := mk("alpha", "blocked", strPtrTest("q-d"), nil, "")
	e := mk("alpha", "epic", nil, nil, "")
	mk("alpha", "epic child", strPtrTest("q-ec"), strPtrTest(e), "")
	u := mk("alpha", "urgent", urgent, nil, "body")
	run := mk("alpha", "running", strPtrTest("q-r"), nil, "big body")
	pau := mk("alpha", "paused", strPtrTest("q-p"), nil, "big body")
	if _, err := env.WIs.Patch(w, map[string]json.RawMessage{"waiting_on": json.RawMessage(`"owner"`)}, env.UserID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.WIs.Patch(u, map[string]json.RawMessage{"priority": json.RawMessage(`"urgent"`)}, env.UserID); err != nil {
		t.Fatal(err)
	}
	if err := env.WIs.AddDependency(bq, d, "blocks"); err != nil {
		t.Fatal(err)
	}
	// running / paused: the segment membership reads the status column alone
	for id, st := range map[string]string{run: "running", pau: "paused"} {
		if _, err := env.DB.Exec(`UPDATE work_items SET status=?1 WHERE id=?2`, st, id); err != nil {
			t.Fatal(err)
		}
	}
	gone, err := fileWI(env, invCreate(env, names("big")))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fileWI(env, invCreate(env, nil)); err != nil {
		t.Fatal(err)
	}
	if _, err := env.DB.Exec(`UPDATE projects SET repos=?1 WHERE name='bravo'`, `[{"name":"app","url":"file:///srv/app.git"}]`); err != nil {
		t.Fatal(err)
	}

	for _, p := range []string{"alpha", "bravo"} {
		full, err := env.WIs.ReadyQueue(p)
		if err != nil {
			t.Fatal(err)
		}
		only, err := env.WIs.ReadyQueueItems(p)
		if err != nil {
			t.Fatal(err)
		}
		a, _ := json.Marshal(full.Items)
		b, _ := json.Marshal(only.Items)
		if string(a) != string(b) {
			t.Fatalf("%s: items-only segment\n%s\nthe full queue's\n%s", p, b, a)
		}
		if len(only.Running) != 0 || len(only.Paused) != 0 {
			t.Fatalf("%s: items-only read running %d / paused %d rows", p, len(only.Running), len(only.Paused))
		}
		if p == "alpha" && (len(full.Running) != 1 || len(full.Paused) != 1 || len(full.Items) != 4 || full.Items[0].ID != bq || full.Items[1].ID != u) {
			// the ready order: the waited-on blocker first, then the urgent one
			t.Fatalf("alpha full queue: %d items (first %s %s), %d running, %d paused", len(full.Items), full.Items[0].Goal, full.Items[0].Priority, len(full.Running), len(full.Paused))
		}
		if p == "bravo" {
			for _, it := range full.Items {
				if it.ID == gone.ID {
					t.Fatalf("bravo: the inventory-gone ticket is executable")
				}
			}
		}

		slim := SlimReadyItems(only)
		if slim.View != ReadyQueueViewItems || slim.Project != full.Project || len(slim.Items) != len(full.Items) {
			t.Fatalf("%s: slim = %+v", p, slim)
		}
		for i, row := range slim.Items {
			src := full.Items[i]
			if row.ID != src.ID || row.Content != nil || row.Attrs != nil {
				t.Fatalf("%s row %d: id %s content %v attrs %v", p, i, row.ID, row.Content, row.Attrs)
			}
			content := ""
			if src.Content != nil {
				content = *src.Content
			}
			if row.ContentFacts != workflow.ContentFactsOf(content) {
				t.Fatalf("%s row %s: facts %+v", p, row.ID, row.ContentFacts)
			}
		}
		if p == "alpha" {
			var marked api.ContentFacts
			for _, row := range slim.Items {
				if row.Goal == "executable" {
					marked = row.ContentFacts
				}
			}
			if !marked.Acceptance || !marked.Analysis || marked.AnalysisUnconfirmed {
				t.Fatalf("the analysed ticket's facts = %+v", marked)
			}
			// slimming copies the rows: its input keeps the bodies
			if only.Items[1].ID != u || only.Items[1].Content == nil {
				t.Fatalf("SlimReadyItems cleared its input's content")
			}
		}
	}
}
