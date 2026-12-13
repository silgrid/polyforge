package server

import (
	"reflect"
	"testing"
)

func TestLaneVersionsStayImmutableAndProjectSelectsVersion(t *testing.T) {
	e := newSrvEnv(t)
	const catalog = "/api/v1/workflows"
	const versions = catalog + "/demo/versions"
	const install = "/api/v1/projects/alpha/workflow-installs/demo"
	request := func(method, path, key string, in, out any, want int) {
		t.Helper()
		if code, raw := e.doRaw(t, method, path, key, in, out); code != want {
			t.Fatalf("%s %s: %d %s, want %d", method, path, code, raw, want)
		}
	}
	request("GET", catalog, "", nil, nil, 401)
	files := map[string]string{"LANE.md": "---\nformat: 1\n---\n", "steps/check.md": "test"}
	body := map[string]any{"files": files}
	for _, v := range []int{1, 1, 2} {
		if v == 2 {
			files["steps/check.md"] = "revised"
		}
		var reply struct{ Version int }
		request("POST", versions, e.key, body, &reply, 200)
		if reply.Version != v {
			t.Fatal(reply)
		}
	}
	var archive map[string]string
	request("GET", versions+"/1", e.key, nil, &archive, 200)
	if archive["steps/check.md"] != "test" {
		t.Fatal(archive)
	}
	var list []map[string]any
	request("GET", catalog, e.key, nil, &list, 200)
	if !reflect.DeepEqual(list, []map[string]any{{"name": "demo", "version": float64(2)}}) {
		t.Fatal(list)
	}
	request("GET", versions+"/3", e.key, nil, nil, 404)
	request("PUT", install, e.key, map[string]int{"version": 3}, nil, 404)
	for _, v := range []int{1, 2, 2} {
		request("PUT", install, e.key, map[string]int{"version": v}, nil, 200)
	}
	var selected int
	if err := e.db.QueryRow(`SELECT version FROM workflow_installs WHERE name='demo'`).Scan(&selected); err != nil || selected != 2 {
		t.Fatal(err, selected)
	}
	other, err := e.admin.CreateUser("peer", "peer@example.com", "writer", "human")
	if err != nil {
		t.Fatal(err)
	}
	key, err := e.admin.CreateAPIKey(other.ID, "peer", "")
	if err != nil {
		t.Fatal(err)
	}
	request("GET", catalog, key.Plain, nil, nil, 200)
	request("POST", versions, key.Plain, body, nil, 403)
	request("PUT", install, key.Plain, map[string]int{"version": 1}, nil, 403)
}
