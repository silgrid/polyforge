// carries: packages/settings/src/model/config-file.ts, packages/settings/src/store/config-*.ts

package test

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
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

// fixtureProjectFile is where a host keeps its settings of a project on the default AIHub.
func fixtureProjectFile(config, project string) string {
	return filepath.Join(filepath.Dir(config), "projects", "default", project+".json")
}

func fixtureProjectSettings(t *testing.T, config, project string, settings map[string]any) {
	t.Helper()
	if settings == nil {
		settings = map[string]any{}
	}
	raw, err := json.Marshal(settings)
	if err != nil {
		t.Fatal(err)
	}
	w079Edit(t, fixtureProjectFile(config, project), string(raw))
}

func setFixtureProject(t *testing.T, d *v1Daemon, project map[string]any) {
	t.Helper()
	fixtureProjectSettings(t, d.configPath(), v1Project, project)
}

func stepModels(step string, models ...string) map[string]any {
	return w079Steps(map[string]any{step: w079Models(models...)})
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
