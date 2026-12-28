package core

// The server handler checks too, but a deactivation can commit between that
// check and the create's transaction.

import (
	"encoding/json"
	"errors"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func TestCreateRefusesDeactivatedProject(t *testing.T) {
	env := w30StatusEnv(t)
	if _, err := env.Admin.DeactivateProject("w30"); err != nil {
		t.Fatalf("deactivate w30: %v", err)
	}
	w30ID := projectIDOfTest(t, env, "w30")
	for _, spelling := range []string{"w30", w30ID} {
		_, _, err := env.WIs.CreateIdempotent(CreateRequest{
			Project: spelling, Goal: "w30 must not take new work", Reporter: env.UserID,
		})
		var ae *api.Error
		if !errors.As(err, &ae) || ae.Code != api.ErrCoreForbidden {
			t.Fatalf("Create(%s) on the deactivated project: %v, want CORE-403", spelling, err)
		}
		if ae.Detail != "project "+spelling+" is deactivated: it is read-only until an admin or project maintainer restores it" {
			t.Fatalf("Create(%s) restore guidance: %q", spelling, ae.Detail)
		}
		var extra struct {
			Reason string `json:"reason"`
		}
		if len(ae.Extra) == 0 || json.Unmarshal(ae.Extra, &extra) != nil || extra.Reason != "PROJECT_DEACTIVATED" {
			t.Fatalf("Create(%s) extra %s, want the typed PROJECT_DEACTIVATED reason", spelling, ae.Extra)
		}
		if projID := projectIDOfTest(t, env, "w30"); countOf(t, env, `SELECT COUNT(*) FROM work_items WHERE project_id=?`, projID) != 0 {
			t.Fatal("the refused create left a work item behind")
		}
	}
	if id, _, err := env.WIs.CreateIdempotent(CreateRequest{
		Project: "alpha", Goal: "w30 create gate sibling", Reporter: env.UserID,
	}); err != nil || id == nil || id.ID == "" {
		t.Fatalf("Create on the active sibling: %v", err)
	}
}
