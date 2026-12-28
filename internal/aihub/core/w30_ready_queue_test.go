package core

import (
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func TestReadyQueueExcludesDeactivated(t *testing.T) {
	env := w30StatusEnv(t)
	w30Terminal(t, env, "w30 wrapped history", api.StatusDone)
	if _, err := env.Admin.DeactivateProject("w30"); err != nil {
		t.Fatalf("deactivate w30: %v", err)
	}
	// Seeded directly: the API refuses to create it in a deactivated project.
	projID := projectIDOfTest(t, env, "w30")
	queued := "wi_w30_rqueue"
	if _, err := env.DB.Exec(`INSERT INTO work_items(id,seq,project_id,goal,reporter,bundle_name,status,created_at,updated_at)
		VALUES(?1,2,?2,'w30 ready-queue candidate',?3,'demo-bundle','ready',?4,?4)`,
		queued, projID, env.UserID, Now()); err != nil {
		t.Fatalf("seed queued wi: %v", err)
	}

	q, err := env.WIs.ReadyQueue("w30")
	if err != nil {
		t.Fatalf("ready queue of a deactivated project: %v", err)
	}
	for _, it := range q.Items {
		if it.ID == queued {
			t.Fatalf("the ready queue proposes %s of the deactivated project (items %v): the auto-claim source must exclude it", queued, q.Items)
		}
	}
	if len(q.Running) != 0 || len(q.Paused) != 0 {
		t.Fatalf("the visibility segments moved: running %v, paused %v", q.Running, q.Paused)
	}

	if _, err := env.Admin.RestoreProject("w30"); err != nil {
		t.Fatalf("restore w30: %v", err)
	}
	q, err = env.WIs.ReadyQueue("w30")
	if err != nil {
		t.Fatalf("ready queue after restore: %v", err)
	}
	if len(q.Items) != 1 || q.Items[0].ID != queued {
		t.Fatalf("after restore the ready queue must propose exactly the seeded item, got %v", q.Items)
	}
}
