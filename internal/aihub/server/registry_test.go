package server

import (
	"reflect"
	"slices"
	"testing"
)

func TestRegistryServesAStoredLaneVersionReadOnly(t *testing.T) {
	e := newSrvEnv(t)
	if _, err := e.db.Exec(`INSERT INTO workflows(name,publisher_user_id,created_at) VALUES('demo',?,'t')`, e.adminID); err != nil {
		t.Fatal(err)
	}
	if _, err := e.db.Exec(`INSERT INTO workflow_versions(name,version,content_hash,contract,manifest,archive,size,published_at)
 VALUES('demo',1,'sha256:1',1,'[]','{"LANE.md":"lane","steps/check.md":"test"}',8,'t'),
 ('demo',2,'sha256:2',1,'[]','{"LANE.md":"lane"}',4,'t')`); err != nil {
		t.Fatal(err)
	}
	const catalog = "/api/v1/workflows"
	const versions = catalog + "/demo/versions"
	request := func(method, path, key string, in, out any, want ...int) {
		t.Helper()
		if code, raw := e.doRaw(t, method, path, key, in, out); !slices.Contains(want, code) {
			t.Errorf("%s %s: %d %s, want %v", method, path, code, raw, want)
		}
	}
	var archive map[string]string
	request("GET", versions+"/1", e.key, nil, &archive, 200)
	if archive["steps/check.md"] != "test" {
		t.Error(archive)
	}
	request("GET", versions+"/3", e.key, nil, nil, 404)
	request("GET", versions+"/1", "", nil, nil, 401)
	var list []map[string]any
	request("GET", catalog, e.key, nil, &list, 200)
	if !reflect.DeepEqual(list, []map[string]any{{"name": "demo", "version": float64(2)}}) {
		t.Error(list)
	}
	request("GET", catalog, "", nil, nil, 401)

	// No publishing or choosing a version for a project.
	request("POST", versions, e.key, map[string]any{"files": map[string]string{"LANE.md": "lane"}}, nil, 404, 405)
	request("PUT", "/api/v1/projects/alpha/workflow-installs/demo", e.key, map[string]int{"version": 1}, nil, 404, 405)
}
