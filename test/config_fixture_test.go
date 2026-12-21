// carries: packages/settings/src/model/config-file.ts, packages/settings/src/store/config-*.ts

package test

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func fixtureConfigPath(home string) string {
	return filepath.Join(home, ".config", "polyforge", "config.toml")
}

func fixtureHub(server, apiKey string) map[string]any {
	hub := map[string]any{"server": server, "user_id": "usr_root"}
	if apiKey != "" {
		hub["api_key"] = apiKey
	}
	return hub
}

func fixtureWorkspace(hub string, projects ...string) map[string]any {
	entries := map[string]any{}
	for _, p := range projects {
		entries[p] = map[string]any{"hub": hub}
	}
	return map[string]any{"project": entries}
}

// Keep fixture credentials on stdin. Only the public snapshot may cross back to Go.
const fixtureSettings = `
import {configFile, ConfigConflict} from '@polyforge/settings';
import {readFileSync} from 'node:fs';
const {path, initial, section, patch, cas} = JSON.parse(readFileSync(0, 'utf8'));
const file = configFile(path);
try {
  if (initial) {
    const put = (s, value) => file.update(s, value, file.read(s));
    if (initial.host) await put('host', initial.host);
    for (const [hub, value] of Object.entries(initial.hubs ?? {})) await put({hub}, value);
    for (const [workspace, value] of Object.entries(initial.workspaces)) await put({workspace}, value);
  } else if (cas !== undefined) {
    await file.update(section, patch, {cas});
  } else {
    process.stdout.write(JSON.stringify(file.read(section)));
  }
} catch (error) {
  process.stderr.write(error instanceof ConfigConflict ? 'ConfigConflict' : error.message);
  process.exitCode = 1;
}`

func fixtureCall(t *testing.T, path string, input map[string]any) ([]byte, error) {
	t.Helper()
	input["path"] = path
	data, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("node", "--conditions=source", "--input-type=module", "-e", fixtureSettings)
	cmd.Dir = ".."
	cmd.Stdin = bytes.NewReader(data)
	out, err := cmd.Output()
	if exit, ok := err.(*exec.ExitError); ok {
		return nil, fmt.Errorf("config.toml: %w: %s", err, exit.Stderr)
	}
	return out, err
}

func fixtureConfig(t *testing.T, path string, host map[string]any, hubs, workspaces map[string]map[string]any) string {
	t.Helper()
	if path == "" {
		path = filepath.Join(t.TempDir(), "config.toml")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	if host == nil && len(hubs) == 0 && len(workspaces) == 0 {
		return path
	}
	sections := map[string]map[string]any{}
	for ws, fields := range workspaces {
		section := map[string]any{"name": filepath.Base(ws)}
		maps.Copy(section, fields)
		sections[ws] = section
	}
	initial := map[string]any{"host": host, "hubs": hubs, "workspaces": sections}
	if _, err := fixtureCall(t, path, map[string]any{"initial": initial}); err != nil {
		t.Fatal(err)
	}
	return path
}

func fixtureSection(t *testing.T, path string, section any) (map[string]any, string) {
	t.Helper()
	out, err := fixtureCall(t, path, map[string]any{"section": section})
	if err != nil {
		t.Fatal(err)
	}
	var result struct {
		Value map[string]any
		CAS   string
	}
	if err := json.Unmarshal(out, &result); err != nil {
		t.Fatal(err)
	}
	return result.Value, result.CAS
}

func fixtureUpdate(t *testing.T, path string, section any, patch map[string]any, cas string) error {
	t.Helper()
	_, err := fixtureCall(t, path, map[string]any{"section": section, "patch": patch, "cas": cas})
	return err
}

func fixtureProject(t *testing.T, path, ws, project string, value map[string]any) error {
	t.Helper()
	section := map[string]string{"workspace": ws}
	current, cas := fixtureSection(t, path, section)
	if current == nil {
		return errors.New("workspace not registered: " + ws)
	}
	entries, _ := current["project"].(map[string]any)
	if entries == nil {
		entries = map[string]any{}
	}
	if value == nil {
		delete(entries, project)
	} else {
		entry := map[string]any{"hub": "default"}
		if old, ok := entries[project].(map[string]any); ok {
			entry["hub"] = old["hub"]
		}
		maps.Copy(entry, value)
		entries[project] = entry
	}
	return fixtureUpdate(t, path, section, map[string]any{"project": entries}, cas)
}

func fixtureProjectSettings(t *testing.T, inst *v1Install, project string, settings map[string]any) {
	t.Helper()
	if settings == nil {
		settings = map[string]any{}
	}
	raw, err := inst.client.GetProject(project)
	if err != nil {
		t.Fatalf("read project %s for settings: %v", project, err)
	}
	var row struct {
		SettingsRev int `json:"settings_rev"`
	}
	if err := json.Unmarshal(raw, &row); err != nil {
		t.Fatalf("decode project %s settings_rev: %v", project, err)
	}
	if err := inst.client.Do("PUT", "/api/v1/projects/"+url.PathEscape(project)+"/settings",
		map[string]any{"settings": settings, "expected_rev": row.SettingsRev}, nil); err != nil {
		t.Fatalf("write project %s settings: %v", project, err)
	}
}

func setFixtureProject(t *testing.T, d *v1Daemon, project map[string]any) {
	t.Helper()
	fixtureProjectSettings(t, d.inst, v1Project, project)
}

func stepModels(step string, models ...string) map[string]any {
	return w079Steps(map[string]any{step: w079Models(models...)})
}

func taskModels(models ...string) map[string]any {
	return map[string]any{"task": w079Models(models...)}
}

// Malformed input must reach the reader under test, not fail in the writer first.
func fixtureRawConfig(t *testing.T, path, body string) string {
	t.Helper()
	if path == "" {
		path = filepath.Join(t.TempDir(), "config.toml")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestMappingFixtureUsesHostHubAndProjectSections(t *testing.T) {
	home, ws := t.TempDir(), t.TempDir()
	path := fixtureConfigPath(home)
	sock := filepath.Join(home, "station.sock")
	other := t.TempDir()
	fixtureConfig(t, path, map[string]any{"socket": sock}, map[string]map[string]any{
		"default": fixtureHub("http://127.0.0.1:1", "fixture-key"),
		"second":  fixtureHub("http://127.0.0.1:2", "second-key"),
	}, map[string]map[string]any{
		ws:    fixtureWorkspace("default", "e2e"),
		other: fixtureWorkspace("second", "e2e", "sibling"),
	})
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, header := range []string{"[host]", "[hub.default]", "[workspace."} {
		if !strings.Contains(string(raw), header) {
			t.Fatalf("missing %s", header)
		}
	}
	host, cas := fixtureSection(t, path, "host")
	if host["socket"] != sock {
		t.Fatalf("host socket = %v", host["socket"])
	}
	hub, _ := fixtureSection(t, path, map[string]string{"hub": "default"})
	if _, exposed := hub["api_key"]; exposed || !bytes.Contains(raw, []byte("fixture-key")) {
		t.Fatal("expected a disk-only API key")
	}
	section := map[string]string{"workspace": other}
	before, prior := fixtureSection(t, path, section)
	if before["name"] != filepath.Base(other) {
		t.Fatal("missing workspace name")
	}
	if err := fixtureProject(t, path, other, "added", map[string]any{}); err != nil {
		t.Fatal(err)
	}
	after, next := fixtureSection(t, path, section)
	projects := after["project"].(map[string]any)
	updated := projects["added"].(map[string]any)
	if next == prior || updated["hub"] != "default" || len(updated) != 1 || projects["sibling"].(map[string]any)["hub"] != "second" || projects["e2e"].(map[string]any)["hub"] != "second" {
		t.Fatalf("project update lost its mapping or sibling: %v", projects)
	}
	if err := fixtureProject(t, path, other, "e2e", nil); err != nil {
		t.Fatal(err)
	}
	removed, _ := fixtureSection(t, path, section)
	removedProjects := removed["project"].(map[string]any)
	if _, ok := removedProjects["e2e"]; ok || removedProjects["sibling"].(map[string]any)["hub"] != "second" || removedProjects["added"].(map[string]any)["hub"] != "default" {
		t.Fatalf("project removal lost its sibling: %v", removedProjects)
	}
	first, _ := fixtureSection(t, path, map[string]string{"workspace": ws})
	unchanged := first["project"].(map[string]any)["e2e"].(map[string]any)
	if unchanged["hub"] != "default" || len(unchanged) != 1 {
		t.Fatal("same-named project on the default hub changed")
	}
	if err := fixtureUpdate(t, path, "host", map[string]any{"max_jobs": 2}, cas); err != nil {
		t.Fatal(err)
	}
	if err := fixtureUpdate(t, path, "host", map[string]any{"max_jobs": 3}, cas); err == nil || !strings.Contains(err.Error(), "ConfigConflict") {
		t.Fatalf("stale host CAS: %v", err)
	}
	got, _ := fixtureSection(t, path, "host")
	if got["max_jobs"] != float64(2) || got["socket"] != sock {
		t.Fatal("stale host write changed the file")
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("fixture permissions: %v (%v)", info, err)
	}
}
