package daemon

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/polyforge/cli"
	"github.com/silgrid/polyforge/internal/polyforge/mapping"
)

// TestCellModelSourceDecidesExecution: a named Cell without a declaration
// or with an unusable one keeps its execution plane disabled with the
// reason; a usable absolute directory opens it; shared-default shares the
// default Cell's pi source and nothing of claude's (polyforge#292).
func TestCellModelSourceDecidesExecution(t *testing.T) {
	root := t.TempDir()
	build := func(source string) Config {
		t.Helper()
		cfg, err := cellConfig(Config{}, cellBuildInput{profile: "alpha", hostRoot: root,
			file: cli.Config{Server: "http://hub-alpha:1", Mapping: &mapping.Plan{}, ModelSource: source}})
		if err != nil {
			t.Fatal(err)
		}
		return cfg
	}
	if cfg := build(""); !strings.Contains(cfg.ExecutionDisabled, "no model-credential source") {
		t.Fatalf("no declaration: %q", cfg.ExecutionDisabled)
	}
	if cfg := build("relative/dir"); !strings.Contains(cfg.ExecutionDisabled, "not an absolute") {
		t.Fatalf("a relative source: %q", cfg.ExecutionDisabled)
	}
	src := t.TempDir()
	if cfg := build(src); !strings.Contains(cfg.ExecutionDisabled, "no readable auth.json") || cfg.OperatorAgentDirExplicit {
		t.Fatalf("a source without auth.json: %q", cfg.ExecutionDisabled)
	}
	if err := os.WriteFile(filepath.Join(src, "auth.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if cfg := build(src); cfg.ExecutionDisabled != "" || cfg.OperatorAgentDir != src || !cfg.OperatorAgentDirExplicit {
		t.Fatalf("a usable source: %q %q", cfg.ExecutionDisabled, cfg.OperatorAgentDir)
	}

	// shared-default shares the pi source only: claude needs nothing (every
	// Cell's claude steps run on the operator's ~/.claude, polyforge#292) —
	// no claude-config dir is made for the Cell
	cfg := build(cli.ModelSourceShared)
	if cfg.ExecutionDisabled != "" {
		t.Fatalf("shared-default: %q", cfg.ExecutionDisabled)
	}
	if _, err := os.Stat(filepath.Join(cfg.DataDir, "claude-config")); !os.IsNotExist(err) {
		t.Fatalf("a shared-default Cell got a claude-config dir: %v", err)
	}
}
