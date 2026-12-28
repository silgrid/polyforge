package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
)

func harnessBinDir() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", fmt.Errorf("fakepi cannot locate itself: %v", err)
	}
	return filepath.Dir(exe), nil
}

func harnessPf() string {
	dir, err := harnessBinDir()
	if err != nil {
		return "pf"
	}
	return filepath.Join(dir, "pf")
}

// harnessEnv puts the harness's bin dir first on PATH, so a bare `pf` in a script is always the binary under test, never the
// machine's installed CLI.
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
