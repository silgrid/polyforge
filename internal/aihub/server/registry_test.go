package server

import (
	"slices"
	"testing"
)

func TestRegistryServesAStoredLaneVersionReadOnly(t *testing.T) {
	e := newSrvEnv(t)
	if _, err := e.db.Exec(`INSERT INTO workflows(name,publisher_user_id,created_at) VALUES('demo',?,'t')`, e.adminID); err != nil {
		t.Fatal(err)
	}
	if _, err := e.db.Exec(`INSERT INTO workflow_versions(name,version,content_hash,contract,manifest,archive,size,published_at)
 VALUES('demo',1,'sha256:1',1,'[]','{"LANE.md":"lane","steps/check.md":"test"}',8,'t')`); err != nil {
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

	// No listing, publishing or choosing a version for a project.
	request("GET", catalog, e.key, nil, nil, 404, 405)
	request("POST", versions, e.key, map[string]any{"files": map[string]string{"LANE.md": "lane"}}, nil, 404, 405)
	request("PUT", "/api/v1/projects/alpha/workflow-installs/demo", e.key, map[string]int{"version": 1}, nil, 404, 405)
}
