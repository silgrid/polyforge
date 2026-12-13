// carries: packages/settings/src/store/config-*.ts, packages/hub/src/cells/*

package test

import (
	"path/filepath"
	"testing"
)

func TestHubConnectionUpdatePreservesSharedProjects(t *testing.T) {
	h := w348NewHost(t)
	shared, other := t.TempDir(), t.TempDir()
	h.writeHost("http://127.0.0.1:1", "fixture-default", 3, []w348WS{{shared, []string{"first"}}})
	h.writeCell("alpha", "http://127.0.0.1:2", "fixture-alpha", 2, []w348WS{{shared, []string{"second"}}, {other, []string{"first"}}})
	path := filepath.Join(h.xdg, "polyforge", "config.toml")
	section := map[string]string{"hub": "alpha"}
	before, cas := fixtureSection(t, path, section)
	if before["server"] != "http://127.0.0.1:2" || before["api_key"] != nil {
		t.Fatal("missing named connection or exposed key")
	}
	if err := fixtureUpdate(t, path, section, map[string]any{"api_key": "fixture-next"}, cas); err != nil {
		t.Fatal(err)
	}
	after, next := fixtureSection(t, path, section)
	if next == cas || after["max_jobs"] != float64(2) || after["server"] != before["server"] || after["api_key"] != nil {
		t.Fatal("rotation did not preserve the public connection settings")
	}
	for _, check := range []struct{ path, project, hub string }{{shared, "first", "default"}, {shared, "second", "alpha"}, {other, "first", "alpha"}} {
		ws, _ := fixtureSection(t, path, map[string]string{"workspace": check.path})
		if got, ok := w348Field(ws, "project", check.project, "hub"); !ok || got != check.hub {
			t.Fatalf("%s/%s maps to %v, want %s", check.path, check.project, got, check.hub)
		}
	}
}
