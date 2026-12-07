package server

// workflows_matrix_test.go — the workflow registry's permission matrix:
// every caller against every registry operation on alice's lane, one
// explicit expected answer per cell, so the acceptance reads off one
// table. Every key reads every workflow; a new version is the original
// publisher's; a delete the publisher's or an admin's; a lane install and
// uninstall (for the whole AIHub) an admin's or any project maintainer's,
// always with a key not scoped to one project. Each cell runs on its own
// freshly published lane, so a delete in one cell leaves the others
// untouched.

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

// matrixOps are the registry operations, in the table's column order.
var matrixOps = []string{"catalog", "show", "version", "archive", "publish-next", "delete", "install", "uninstall"}

func TestRegistryPermissionMatrix(t *testing.T) {
	e := newLaneEnv(t)
	const (
		ok      = http.StatusOK
		created = http.StatusCreated
		denied  = http.StatusForbidden
	)
	type row struct {
		who    string
		key    string
		status []int // in matrixOps order
	}
	rows := []row{
		//                                                         catalog show version archive publish-next delete install uninstall
		{"the publisher (human writer of alpha)", e.alice, []int{ok, ok, ok, ok, created, ok, denied, denied}},
		{"the publisher's key scoped to alpha", e.aliceScoped, []int{ok, ok, ok, ok, denied, denied, denied, denied}},
		{"another writer of alpha", e.bob, []int{ok, ok, ok, ok, denied, denied, denied, denied}},
		{"a viewer of alpha", e.carol, []int{ok, ok, ok, ok, denied, denied, denied, denied}},
		{"alpha's maintainer", e.maint, []int{ok, ok, ok, ok, denied, denied, ok, ok}},
		{"alpha's maintainer's key scoped to alpha", e.maintScoped, []int{ok, ok, ok, ok, denied, denied, denied, denied}},
		{"beta's maintainer", e.bmaint, []int{ok, ok, ok, ok, denied, denied, ok, ok}},
		{"a writer of beta only", e.mallory, []int{ok, ok, ok, ok, denied, denied, denied, denied}},
		{"a human member of no project", e.nobody, []int{ok, ok, ok, ok, denied, denied, denied, denied}},
		{"a global admin", e.key, []int{ok, ok, ok, ok, denied, ok, ok, ok}},
		{"a machine user writing alpha (a host's credential)", e.machine, []int{ok, ok, ok, ok, denied, denied, denied, denied}},
	}
	run := func(key, op, name, hex string) (int, string) {
		var path, method string
		var body any
		switch op {
		case "catalog":
			var cat api.WorkflowCatalog
			code, raw := e.do(t, "GET", "/api/v1/workflows", key, nil, &cat)
			if code == ok && !slices.ContainsFunc(cat.Workflows, func(w api.Workflow) bool { return w.Name == name }) {
				return http.StatusNotFound, string(raw)
			}
			return code, string(raw)
		case "show":
			method, path = "GET", "/api/v1/workflows/"+name
		case "version":
			method, path = "GET", "/api/v1/workflows/"+name+"/versions/1"
		case "archive":
			method, path = "GET", "/api/v1/workflow-archives/"+hex
		case "publish-next":
			method, path, body = "POST", "/api/v1/workflows/"+name+"/versions", regPublishBody(regLane(name+"-next"), 1)
		case "delete":
			method, path = "DELETE", "/api/v1/workflows/"+name
		case "install":
			method, path, body = "PUT", "/api/v1/lane-installs/"+name, api.WorkflowInstallRequest{}
		case "uninstall":
			if code, raw, _ := e.install(t, e.key, name, api.WorkflowInstallRequest{}); code != ok {
				t.Fatalf("the admin's install before an uninstall cell: %d %s", code, raw)
			}
			method, path = "DELETE", "/api/v1/lane-installs/"+name
		default:
			t.Fatalf("unknown op %s", op)
		}
		code, raw := e.do(t, method, path, key, body, nil)
		return code, string(raw)
	}
	for i, r := range rows {
		if len(r.status) != len(matrixOps) {
			t.Fatalf("%s: %d cells, want %d", r.who, len(r.status), len(matrixOps))
		}
		for j, op := range matrixOps {
			name := fmt.Sprintf("m-%d-%d", i, j)
			v := e.mustPublish(t, e.alice, name, regLane(name), 0)
			if got, body := run(r.key, op, name, strings.TrimPrefix(v.ContentHash, "sha256:")); got != r.status[j] {
				t.Errorf("%s / %s: %d %s, want %d", r.who, op, got, body, r.status[j])
			}
		}
	}
}
