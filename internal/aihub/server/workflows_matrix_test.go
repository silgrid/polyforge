package server

// workflows_matrix_test.go — the workflow registry's permission matrix
// (polyforge#301 REG-SCOPE; the scope rules of owner 12-05, shipped in
// dev.31): every caller against every registry operation on a PROJECT
// workflow of project alpha, one explicit expected answer per cell, so the
// acceptance reads off one table. A caller who cannot see the workflow
// (no alpha reader, or a key scoped to another project) must get exactly
// what the same operation on a name that was never published gets — the
// status and the body, byte for byte with the name swapped. Each cell runs
// on its own freshly published workflow, so a delete or a widen in one
// cell leaves the others untouched. The narrative tests of each rule stay
// in workflows_scope_test.go.

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

// matrixOps are the registry operations, in the table's column order.
var matrixOps = []string{"catalog", "show", "version", "archive", "publish-next", "delete", "widen", "install", "uninstall"}

// hidden marks a cell whose answer must equal the never-published name's
// (the caller cannot see the workflow); the status is checked as well.
type cell struct {
	status int
	hidden bool
}

func TestScopePermissionMatrix(t *testing.T) {
	e := newScopeEnv(t)
	const (
		ok      = http.StatusOK
		created = http.StatusCreated
		denied  = http.StatusForbidden
		missing = http.StatusNotFound
	)
	see := func(s int) cell { return cell{status: s} }
	hide := func(s int) cell { return cell{status: s, hidden: true} }
	// "catalog" lists it (200) or not (404 = not listed); the rest are HTTP statuses.
	type row struct {
		who   string
		key   string
		cells []cell // in matrixOps order
	}
	rows := []row{
		//                                                catalog     show        version     archive     publish-next  delete      widen       install     uninstall
		{"the publisher (human writer of alpha)", e.alice, []cell{see(ok), see(ok), see(ok), see(ok), see(created), see(ok), see(ok), see(denied), see(denied)}},
		{"the publisher's key scoped to alpha", e.aliceScoped, []cell{see(ok), see(ok), see(ok), see(ok), see(denied), see(denied), see(denied), see(denied), see(denied)}},
		{"another writer of alpha", e.bob, []cell{see(ok), see(ok), see(ok), see(ok), see(denied), see(denied), see(denied), see(denied), see(denied)}},
		{"a viewer of alpha", e.carol, []cell{see(ok), see(ok), see(ok), see(ok), see(denied), see(denied), see(denied), see(denied), see(denied)}},
		{"alpha's maintainer", e.pmaint, []cell{see(ok), see(ok), see(ok), see(ok), see(denied), see(ok), see(denied), see(ok), see(ok)}},
		{"a global admin", e.key, []cell{see(ok), see(ok), see(ok), see(ok), see(denied), see(ok), see(denied), see(ok), see(ok)}},
		{"a machine user writing alpha (a host's credential)", e.machine, []cell{see(ok), see(ok), see(ok), see(ok), see(denied), see(denied), see(denied), see(denied), see(denied)}},
		{"a human writer of another project only", e.mallory, []cell{hide(missing), hide(missing), hide(missing), hide(missing), hide(missing), hide(missing), hide(missing), hide(denied), hide(denied)}},
		{"the publisher's key scoped to another project", e.aliceBeta, []cell{hide(missing), hide(missing), hide(missing), hide(missing), hide(denied), hide(denied), hide(denied), hide(denied), hide(denied)}},
	}

	type answer struct {
		status int
		body   string
	}
	// run performs op as key on name (whose archive hashes to hex); the
	// catalog answers 200 when name is listed, 404 when it is not.
	run := func(key, op, name, hex string) answer {
		var path, method string
		var body any
		switch op {
		case "catalog":
			var cat api.WorkflowCatalog
			code, raw := e.do(t, "GET", "/api/v1/workflows?include_deleted=1", key, nil, &cat)
			if code != ok {
				t.Fatalf("catalog: %d %s", code, raw)
			}
			if slices.ContainsFunc(cat.Workflows, func(w api.Workflow) bool { return w.Name == name }) {
				return answer{ok, ""}
			}
			return answer{missing, ""}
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
		case "widen":
			method, path, body = "POST", "/api/v1/workflows/"+name+"/widen", map[string]any{}
		case "install":
			method, path, body = "PUT", "/api/v1/projects/alpha/workflows/"+name, api.WorkflowInstallRequest{}
		case "uninstall":
			method, path = "DELETE", "/api/v1/projects/alpha/workflows/"+name
		default:
			t.Fatalf("unknown op %s", op)
		}
		code, raw := e.do(t, method, path, key, body, nil)
		return answer{code, string(raw)}
	}

	for i, r := range rows {
		if len(r.cells) != len(matrixOps) {
			t.Fatalf("%s: %d cells, want %d", r.who, len(r.cells), len(matrixOps))
		}
		for j, op := range matrixOps {
			want := r.cells[j]
			name, never := fmt.Sprintf("m-%d-%d", i, j), fmt.Sprintf("n-%d-%d", i, j)
			_, neverHash := regArchive(regLane(never))
			neverHex := strings.TrimPrefix(neverHash, "sha256:")
			// the never-published name's answer first: nothing of the cell exists yet
			before := run(r.key, op, never, neverHex)
			v := e.publishInto(t, e.alice, name, "alpha", regLane(name))
			hex := strings.TrimPrefix(v.ContentHash, "sha256:")
			got := run(r.key, op, name, hex)
			if got.status != want.status {
				t.Errorf("%s / %s: %d %s, want %d", r.who, op, got.status, got.body, want.status)
				continue
			}
			if want.hidden {
				// byte for byte the unknown name's answer, the name (or hash) swapped
				if swapped := strings.NewReplacer(never, name, neverHex, hex).Replace(before.body); before.status != got.status || swapped != got.body {
					t.Errorf("%s / %s: %d %q, want the never-published name's %d %q", r.who, op, got.status, got.body, before.status, swapped)
				}
			}
		}
	}
}
