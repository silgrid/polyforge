package main

// harness.go: what the scripted agent reads of its capsule and the
// environment its scripted commands run with.

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"

	"gopkg.in/yaml.v3"
)

// gate reports whether step is a gate of the capsule's pinned lane: its
// entry in the lane snapshot's workflow.yaml (capsule.json names the lane)
// says `gate: true`. fakepi reads the file itself — it is the black-box
// suite's stand-in agent and links no engine package (polyforge#286 R0); a
// lane the yaml parse refuses has no gate, as the engine's strict loader
// answered before.
func (d *driveEnv) gate(step string) bool {
	root := d.capsuleRoot()
	raw, err := os.ReadFile(filepath.Join(root, "capsule.json"))
	if err != nil {
		return false
	}
	var idn struct {
		BundleName string `json:"bundle_name"`
	}
	if json.Unmarshal(raw, &idn) != nil || idn.BundleName == "" {
		return false
	}
	body, err := os.ReadFile(filepath.Join(root, "workflows", idn.BundleName, "workflow.yaml"))
	if err != nil {
		return false
	}
	var lane struct {
		Steps []struct {
			ID   string `yaml:"id"`
			Gate bool   `yaml:"gate"`
		} `yaml:"steps"`
	}
	if yaml.Unmarshal(body, &lane) != nil {
		return false
	}
	for _, s := range lane.Steps {
		if s.ID == step {
			return s.Gate
		}
	}
	return false
}

// harnessBinDir answers this binary's dir (the harness's bin dir).
func harnessBinDir() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", fmt.Errorf("fakepi cannot locate itself: %v", err)
	}
	return filepath.Dir(exe), nil
}

// harnessPf answers the harness's pf (the binary under test beside this
// one), else a bare "pf" when this binary cannot locate itself.
func harnessPf() string {
	dir, err := harnessBinDir()
	if err != nil {
		return "pf"
	}
	return filepath.Join(dir, "pf")
}

// harnessEnv is the environment a scripted command runs with: the
// harness's bin dir first on PATH, so a bare `pf` in a script is always the
// binary under test, never the machine's installed CLI.
func harnessEnv() []string {
	dir, err := harnessBinDir()
	if err != nil {
		return os.Environ()
	}
	return append(os.Environ(), "PATH="+dir+string(os.PathListSeparator)+os.Getenv("PATH"))
}

func exitOf(err error) int {
	if err == nil {
		return 0
	}
	if ee, ok := err.(*exec.ExitError); ok {
		return ee.ExitCode()
	}
	return -1
}
