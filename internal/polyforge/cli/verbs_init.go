package cli

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/polyforge/cellcfg"
	"github.com/silgrid/polyforge/internal/polyforge/workspace"
)

// verbs_init.go: `pf init [<workspace-dir>]` — the local half of
// workspace init (polyforge#177). It gives an existing workspace its
// runtime-artifact layout: scratch/, the convention section of the
// notes file's polyforge-managed block (workspace.Notes: AGENTS.md, else
// CLAUDE.md; a fresh workspace gets AGENTS.md) and, for a workspace the
// routed Cell maps, that Cell's own file's default
// [memory_policy."<path>".default] block (idempotent, an existing entry
// is never rewritten; cli.toml for the default Cell, cli-<profile>.toml
// for a named one — the same scope selection `pf config` makes). Without
// --profile, PF_PROFILE, --host or --config the block goes to every Cell
// file whose mapping carries the target directory (one directory may be
// a workspace of several Cells, polyforge#291 — each Cell's policy for it
// lives in its own file); a directory no Cell maps falls back to the
// routed Cell's file and its "unmapped" hint. It never writes
// .polyforge.yaml and needs no aihub; mapping the workspace stays the
// operator's config edit (skills/polyforge/verbs/init.md). Machine install
// is tools/install.sh, not this verb.
var cmdInit = &Command{
	Name:         "init",
	Group:        GroupDiag,
	Summary:      "Give a workspace its local layout: scratch/, the layout section of AGENTS.md (else CLAUDE.md), the default memory_policy block in the routed Cell's config file",
	Usage:        "pf init [<workspace-dir>]   (default: the current directory)",
	NoConfigLoad: true,
	Setup:        func(*flag.FlagSet) {},
	Run: func(ctx *Context, fs *flag.FlagSet, args []string) error {
		var dirs []string
		host := false
		for _, a := range args {
			if a == "--host" || a == "-host" {
				host = true
				continue
			}
			dirs = append(dirs, a)
		}
		if len(dirs) > 1 {
			return fmt.Errorf("init: at most one workspace directory, got %v", dirs)
		}
		dir := "."
		if len(dirs) == 1 {
			dir = dirs[0]
		}
		abs, err := filepath.Abs(dir)
		if err != nil {
			return fmt.Errorf("init: %w", err)
		}
		if st, err := os.Stat(abs); err != nil || !st.IsDir() {
			return fmt.Errorf("init: workspace directory %s does not exist — create it first (pf init never creates the workspace itself)", abs)
		}
		// Every Cell mapping the directory gets its block in its own file
		// (polyforge#291), unless the invocation names one scope itself.
		var targets []initTarget
		if !host && ctx.ConfigPath == "" && !ctx.explicitProfile() {
			if set, err := LoadHostSet(""); err == nil {
				targets = initTargets(set, abs)
			}
		}
		if len(targets) > 0 {
			res, err := workspace.Init(abs)
			if err != nil {
				return fmt.Errorf("init: %w", err)
			}
			return initCells(ctx, res, abs, targets)
		}
		// The memory_policy write addresses the routed Cell's own file —
		// the same scope selection `pf config` makes (polyforge#18): a
		// named Cell's init never writes the Host file.
		if _, err := selectConfigScope(ctx, args); err != nil {
			return fmt.Errorf("init: %w", err)
		}
		res, err := workspace.Init(abs)
		if err != nil {
			return fmt.Errorf("init: %w", err)
		}
		cfgPath := configPath(ctx)
		policy, err := initMemoryPolicy(cfgPath, abs)
		if err != nil {
			return fmt.Errorf("init: %w", err)
		}
		hint := ""
		switch policy {
		case "unmapped":
			hint = fmt.Sprintf("%s is not mapped in %s: map it first with a [workspace.%q] section (`pf config set '[workspace.%q]' projects=<a,b>`), then re-run `pf init` to write its default memory_policy block", abs, cfgPath, abs, abs)
		case "inserted":
			if note := notifyPolicyReload(ctx); note != "" {
				hint = note
			}
		}
		if ctx.JSON {
			b, err := json.Marshal(struct {
				workspace.InitResult
				MemoryPolicy string `json:"memory_policy"`
				Hint         string `json:"hint,omitempty"`
			}{res, policy, hint})
			if err != nil {
				return err
			}
			ctx.Out(b)
			return nil
		}
		fmt.Fprintf(ctx.Stdout, "workspace %s\n", res.Workspace)
		fmt.Fprintf(ctx.Stdout, "  %s/  %s\n", workspace.ScratchDir, res.Scratch)
		fmt.Fprintf(ctx.Stdout, "  %s  layout section %s\n", res.NotesPath, res.NotesFile)
		fmt.Fprintf(ctx.Stdout, "  %s  [memory_policy.%q.default] %s\n", cfgPath, abs, policy)
		if hint != "" {
			fmt.Fprintf(ctx.Stdout, "  note: %s\n", hint)
		}
		return nil
	},
}

// notifyPolicyReload asks a running daemon to reload after `pf init`
// wrote a policy block (the family is next-claim). No daemon is no note;
// a refused reload is reported, the written block stands.
func notifyPolicyReload(ctx *Context) string {
	if _, err := ctx.configDaemon().ConfigReload(); err != nil {
		var ae *api.Error
		if errors.As(err, &ae) {
			return "the running daemon refused the reload: " + err.Error()
		}
	}
	return ""
}

// initTarget is one Cell whose mapping carries the init directory.
type initTarget struct {
	Profile      string `json:"profile"`
	Path         string `json:"path"`
	MemoryPolicy string `json:"memory_policy"`
}

// initTargets answers every Cell of the set — the default Cell first, then
// the valid named Cells in profile order — whose mapping carries ws.
func initTargets(set *HostSet, ws string) []initTarget {
	var out []initTarget
	if set.Host.Mapping.ProjectsOf(ws) != nil {
		out = append(out, initTarget{Profile: cellcfg.DefaultProfile, Path: set.HostPath})
	}
	for _, c := range set.Cells {
		if c.Invalid == "" && c.Cfg.Mapping.ProjectsOf(ws) != nil {
			out = append(out, initTarget{Profile: c.Profile, Path: c.Path})
		}
	}
	return out
}

// initCells writes ws's default memory_policy block into every target
// Cell's file (each idempotent) and asks the running Host to reload each
// Cell that got one: the layout result, one line (or one `cells` row)
// per Cell. memory_policy sums them up — inserted when any Cell got its
// block, unchanged otherwise.
func initCells(ctx *Context, res workspace.InitResult, ws string, targets []initTarget) error {
	summary, hints := "unchanged", []string{}
	for i := range targets {
		t := &targets[i]
		policy, err := initMemoryPolicy(t.Path, ws)
		if err != nil {
			return fmt.Errorf("init: Cell %s: %w", t.Profile, err)
		}
		t.MemoryPolicy = policy
		if policy != "inserted" {
			continue
		}
		summary = "inserted"
		d := NewDaemonClient(ctx.hostSocket())
		d.Profile = t.Profile
		if _, err := d.ConfigReload(); err != nil {
			var ae *api.Error
			if errors.As(err, &ae) {
				hints = append(hints, fmt.Sprintf("Cell %s: the running daemon refused the reload: %v", t.Profile, err))
			}
		}
	}
	if ctx.JSON {
		b, err := json.Marshal(struct {
			workspace.InitResult
			MemoryPolicy string       `json:"memory_policy"`
			Cells        []initTarget `json:"cells"`
			Hint         string       `json:"hint,omitempty"`
		}{res, summary, targets, strings.Join(hints, "; ")})
		if err != nil {
			return err
		}
		ctx.Out(b)
		return nil
	}
	fmt.Fprintf(ctx.Stdout, "workspace %s\n", res.Workspace)
	fmt.Fprintf(ctx.Stdout, "  %s/  %s\n", workspace.ScratchDir, res.Scratch)
	fmt.Fprintf(ctx.Stdout, "  %s  layout section %s\n", res.NotesPath, res.NotesFile)
	for _, t := range targets {
		fmt.Fprintf(ctx.Stdout, "  %s  [memory_policy.%q.default] %s\n", t.Path, ws, t.MemoryPolicy)
	}
	for _, h := range hints {
		fmt.Fprintf(ctx.Stdout, "  note: %s\n", h)
	}
	return nil
}
