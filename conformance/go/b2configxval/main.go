// Command b2configxval is the Go half of the Go↔TS cross-implementation test
// of the config layer (polyforge#286 dev.29 B2,
// packages/pf-core/test/config-xval.test.ts). It reads one JSON request on
// stdin — a list of operations — runs each through the Go pf's exported API
// (cli.ParseConfigBytes / LoadFileConfig / LoadHostSet / Run, cellcfg,
// mapping) and prints one JSON answer per operation. The TS test runs the
// same operations through @polyforge/pf-core/config and compares.
//
// Every string in an answer is strconv.Quote'd (so invalid UTF-8 survives the
// JSON hop byte for byte), every duration is its int64 nanoseconds in
// decimal and every float its IEEE bits in hex.
//
// Safety: it refuses to run unless HOME, XDG_CONFIG_HOME and
// POLYFORGE_DATA_DIR all lie under the system temp dir — `pf config set`
// through cli.Run must never reach a real configuration. It changes no
// product code; it is test tooling only.
package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/polyforge/cellcfg"
	"github.com/silgrid/polyforge/internal/polyforge/cli"
	"github.com/silgrid/polyforge/internal/polyforge/mapping"
	"github.com/silgrid/polyforge/internal/polyforge/workspace"
)

// op is one requested operation; only the fields its kind reads are set.
type op struct {
	Op      string            `json:"op"`
	Path    string            `json:"path,omitempty"`
	B64     string            `json:"b64,omitempty"`
	Args    []string          `json:"args,omitempty"`
	Stdin   string            `json:"stdin,omitempty"`
	Raw     string            `json:"raw,omitempty"`
	Entries []mapping.Entry   `json:"entries,omitempty"`
	Index   []indexEntry      `json:"index,omitempty"`
	Cwd     string            `json:"cwd,omitempty"`
	Project string            `json:"project,omitempty"`
	Def     *party            `json:"def,omitempty"`
	Named   []party           `json:"named,omitempty"`
	Env     map[string]string `json:"env,omitempty"`
}

type indexEntry struct {
	Profile   string   `json:"profile"`
	Workspace string   `json:"workspace"`
	Projects  []string `json:"projects"`
}

type party struct {
	Profile    string      `json:"profile"`
	Server     string      `json:"server"`
	Workspaces []wsProject `json:"workspaces"`
}

type wsProject struct {
	Path     string   `json:"path"`
	Projects []string `json:"projects"`
}

func main() {
	if err := guardTemp(); err != nil {
		fmt.Fprintln(os.Stderr, "b2configxval:", err)
		os.Exit(3)
	}
	raw, err := io.ReadAll(os.Stdin)
	if err != nil {
		fmt.Fprintln(os.Stderr, "b2configxval: read stdin:", err)
		os.Exit(3)
	}
	var ops []op
	if err := json.Unmarshal(raw, &ops); err != nil {
		fmt.Fprintln(os.Stderr, "b2configxval: request:", err)
		os.Exit(3)
	}
	out := make([]any, 0, len(ops))
	for _, o := range ops {
		out = append(out, run(o))
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(out); err != nil {
		os.Exit(3)
	}
}

func guardTemp() error {
	tmp, err := filepath.EvalSymlinks(os.TempDir())
	if err != nil {
		return err
	}
	for _, k := range []string{"HOME", "XDG_CONFIG_HOME", "POLYFORGE_DATA_DIR"} {
		v := os.Getenv(k)
		if v == "" {
			return fmt.Errorf("%s is unset: refusing to run outside a temp dir", k)
		}
		r, err := filepath.EvalSymlinks(v)
		if err != nil {
			return fmt.Errorf("%s=%s: %v", k, v, err)
		}
		if !strings.HasPrefix(r, tmp+string(os.PathSeparator)) {
			return fmt.Errorf("%s=%s is not under %s: refusing to touch a real configuration", k, v, tmp)
		}
	}
	return nil
}

func q(s string) string { return strconv.Quote(s) }

func qs(l []string) any {
	if l == nil {
		return nil
	}
	out := make([]string, len(l))
	for i, s := range l {
		out[i] = q(s)
	}
	return out
}

func errAnswer(err error) map[string]any {
	m := map[string]any{"ok": false, "error": q(err.Error()), "types": errTypes(err)}
	var ae *api.Error
	if errors.As(err, &ae) {
		m["code"] = q(ae.Code)
	}
	return m
}

// errTypes names the typed errors errors.As finds in err's chain.
func errTypes(err error) []string {
	var out []string
	var a *mapping.AmbiguityError
	var d *mapping.DuplicateError
	var k *mapping.KeyError
	var dk *cli.DaemonKeyError
	var tk *cli.TableKeyError
	var amb *cellcfg.AmbiguousCwdError
	if errors.As(err, &a) {
		out = append(out, "AmbiguityError")
	}
	if errors.As(err, &d) {
		out = append(out, "DuplicateError")
	}
	if errors.As(err, &k) {
		out = append(out, "KeyError")
	}
	if errors.As(err, &dk) {
		out = append(out, "DaemonKeyError")
	}
	if errors.As(err, &tk) {
		out = append(out, "TableKeyError")
	}
	if errors.As(err, &amb) {
		out = append(out, "AmbiguousCwdError")
	}
	if out == nil {
		out = []string{}
	}
	return out
}

func dur(d time.Duration) string { return strconv.FormatInt(int64(d), 10) }

func dumpPlan(p *mapping.Plan) any {
	out := []any{}
	if p == nil {
		return out
	}
	for _, ws := range p.Workspaces() {
		out = append(out, map[string]any{"workspace": q(ws), "projects": qs(p.ProjectsOf(ws))})
	}
	return out
}

func dumpConfig(c cli.Config) map[string]any {
	d := c.Daemon
	var enabled any
	if d.AskAutoReplyEnabled != nil {
		enabled = *d.AskAutoReplyEnabled
	}
	m := map[string]any{
		"server": q(c.Server), "api_key": q(c.APIKey), "daemon_socket": q(c.DaemonSocket), "user_id": q(c.UserID),
		"claude_bin": q(c.ClaudeBin), "model_source": q(c.ModelSource), "mapping": dumpPlan(c.Mapping),
		"daemon": map[string]any{
			"step_timeout": dur(d.StepTimeout), "stall_window": dur(d.StallWindow), "ask_warm_window": dur(d.AskWarmWindow),
			"ask_auto_reply_enabled": enabled, "ask_auto_reply_timeout": dur(d.AskAutoReplyTimeout),
			"harness_root": q(d.HarnessRoot), "operator_agent_dir": q(d.OperatorAgentDir), "python": q(d.Python),
			"max_concurrent_jobs": strconv.Itoa(d.MaxConcurrentJobs), "max_concurrent_tasks": strconv.Itoa(d.MaxConcurrentTasks),
			"max_concurrent_bars": strconv.Itoa(d.MaxConcurrentBars),
			"bar_load_threshold":  strconv.FormatUint(math.Float64bits(d.BarLoadThreshold), 16),
			"command_path":        q(d.CommandPath), "container_engine": q(d.ContainerEngine),
			"cell_max_concurrent_jobs": strconv.Itoa(d.CellMaxConcurrentJobs), "machine_id": q(d.MachineID),
			"heartbeat_every": dur(d.HeartbeatEvery), "agent_language": q(d.AgentLanguage),
			"transient_error_patterns": qs(d.TransientErrorPatterns), "model_error_patterns": qs(d.ModelErrorPatterns),
			"slow_model_median_latency": dur(d.SlowModelMedianLatency), "slow_model_p90_latency": dur(d.SlowModelP90Latency),
		},
		"summarize": nil, "memory_policy": nil, "step_tiers": nil,
	}
	if c.Summarize != nil {
		m["summarize"] = map[string]any{"models": qs(c.Summarize.Models), "language": q(c.Summarize.Language), "interval_sec": strconv.Itoa(c.Summarize.IntervalSec)}
	}
	if c.MemoryPolicy != nil {
		mp := map[string]any{}
		for ws, entries := range c.MemoryPolicy {
			em := map[string]any{}
			for name, e := range entries {
				em[q(name)] = map[string]any{"record": qs(e.Record), "skip": qs(e.Skip)}
			}
			mp[q(ws)] = em
		}
		m["memory_policy"] = mp
	}
	if c.StepTiers != nil {
		st := map[string]any{}
		for tier, list := range c.StepTiers {
			st[q(tier)] = qs(list)
		}
		m["step_tiers"] = st
	}
	return m
}

// dumpWS answers a workspace yaml config with every map's keys quoted
// (encoding/json then sorts them, so the answer is order-independent).
func dumpWS(c *workspace.Config) any {
	if c == nil {
		return nil
	}
	lists := func(m map[string]map[string][]string) any {
		if m == nil {
			return nil
		}
		out := map[string]any{}
		for p, keys := range m {
			km := map[string]any{}
			for k, l := range keys {
				km[q(k)] = qs(l)
			}
			out[q(p)] = km
		}
		return out
	}
	var skip, by, params any
	if c.Skip != nil {
		m := map[string]any{}
		for p, keys := range c.Skip {
			km := map[string]any{}
			for k, v := range keys {
				km[q(k)] = v
			}
			m[q(p)] = km
		}
		skip = m
	}
	if c.By != nil {
		m := map[string]any{}
		for p, keys := range c.By {
			km := map[string]any{}
			for k, v := range keys {
				km[q(k)] = q(v)
			}
			m[q(p)] = km
		}
		by = m
	}
	if c.Params != nil {
		m := map[string]any{}
		for p, keys := range c.Params {
			km := map[string]any{}
			for k, vals := range keys {
				vm := map[string]any{}
				for n, v := range vals {
					vm[q(n)] = q(v)
				}
				km[q(k)] = vm
			}
			m[q(p)] = km
		}
		params = m
	}
	return map[string]any{"models": lists(c.Models), "skip": skip, "by": by, "params": params, "tiers": lists(c.Tiers), "project_keys": qs(c.ProjectKeys())}
}

func run(o op) any {
	for k, v := range o.Env {
		os.Setenv(k, v)
	}
	switch o.Op {
	case "parse":
		data, err := base64.StdEncoding.DecodeString(o.B64)
		if err != nil {
			return map[string]any{"ok": false, "error": q("bad b64")}
		}
		cfg, err := cli.ParseConfigBytes(o.Path, data)
		if err != nil {
			return errAnswer(err)
		}
		return map[string]any{"ok": true, "config": dumpConfig(cfg)}
	case "load":
		cfg, err := cli.LoadFileConfig(o.Path)
		if err != nil {
			return errAnswer(err)
		}
		return map[string]any{"ok": true, "config": dumpConfig(cfg)}
	case "validate":
		cfg, err := cli.LoadFileConfig(o.Path)
		if err != nil {
			return errAnswer(err)
		}
		if err := cli.ValidateConfigForDaemon(cfg); err != nil {
			return errAnswer(err)
		}
		return map[string]any{"ok": true}
	case "hostset":
		set, err := cli.LoadHostSet(o.Path)
		if err != nil {
			return errAnswer(err)
		}
		cells := []any{}
		for _, c := range set.Cells {
			cell := map[string]any{"profile": q(c.Profile), "path": q(c.Path), "invalid": q(c.Invalid)}
			if c.Invalid == "" {
				cell["config"] = dumpConfig(c.Cfg)
			}
			cells = append(cells, cell)
		}
		idx := []any{}
		for _, e := range set.DiskIndex() {
			idx = append(idx, map[string]any{"profile": q(e.Profile), "workspace": q(e.Workspace), "projects": qs(e.Projects)})
		}
		return map[string]any{"ok": true, "host": dumpConfig(set.Host), "cells": cells, "index": idx}
	case "pf":
		var stdout, stderr bytes.Buffer
		code := cli.Run(o.Args, strings.NewReader(o.Stdin), &stdout, &stderr)
		return map[string]any{"code": code, "stdout": q(stdout.String()), "stderr": q(stderr.String())}
	case "read":
		data, err := os.ReadFile(o.Path)
		if err != nil {
			return errAnswer(err)
		}
		return map[string]any{"ok": true, "b64": base64.StdEncoding.EncodeToString(data)}
	case "normalize_server":
		s, err := cellcfg.NormalizeServer(o.Raw)
		if err != nil {
			return errAnswer(err)
		}
		return map[string]any{"ok": true, "value": q(s)}
	case "discover":
		files, err := cellcfg.Discover(o.Path)
		if err != nil {
			return errAnswer(err)
		}
		out := []any{}
		for _, f := range files {
			ne := ""
			if f.NameErr != nil {
				ne = f.NameErr.Error()
			}
			out = append(out, map[string]any{"profile": q(f.Profile), "path": q(f.Path), "name_err": q(ne)})
		}
		return map[string]any{"ok": true, "files": out}
	case "match_cwd":
		idx := make([]cellcfg.IndexEntry, 0, len(o.Index))
		for _, e := range o.Index {
			idx = append(idx, cellcfg.IndexEntry{Profile: e.Profile, Workspace: e.Workspace, Projects: e.Projects})
		}
		p, ok, err := cellcfg.MatchCwd(idx, o.Cwd, o.Project)
		if err != nil {
			return errAnswer(err)
		}
		return map[string]any{"ok": true, "matched": ok, "profile": q(p)}
	case "conflicts":
		conv := func(p party) cellcfg.Party {
			var ws []cellcfg.WorkspaceProjects
			for _, w := range p.Workspaces {
				ws = append(ws, cellcfg.WorkspaceProjects{Path: w.Path, Projects: w.Projects})
			}
			return cellcfg.Party{Profile: p.Profile, Server: p.Server, Workspaces: ws}
		}
		var def *cellcfg.Party
		if o.Def != nil {
			d := conv(*o.Def)
			def = &d
		}
		var named []cellcfg.Party
		for _, p := range o.Named {
			named = append(named, conv(p))
		}
		got := cellcfg.Conflicts(def, named)
		keys := make([]string, 0, len(got))
		for k := range got {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		out := map[string]any{}
		for _, k := range keys {
			out[q(k)] = q(got[k])
		}
		return map[string]any{"ok": true, "invalid": out}
	case "mapping":
		p, err := mapping.Build(o.Entries)
		if err != nil {
			return errAnswer(err)
		}
		return map[string]any{"ok": true, "mapping": dumpPlan(p), "projects": qs(p.Projects()), "match": q(p.MatchWorkspace(o.Cwd))}
	case "wsyaml":
		data, err := base64.StdEncoding.DecodeString(o.B64)
		if err != nil {
			return map[string]any{"ok": false, "error": q("bad b64")}
		}
		cfg, err := workspace.LoadBytes(data, o.Path)
		if err != nil {
			var we *workspace.Error
			m := errAnswer(err)
			if errors.As(err, &we) {
				m["path"], m["reason"] = q(we.Path), q(we.Reason)
			}
			return m
		}
		return map[string]any{"ok": true, "config": dumpWS(cfg)}
	case "memory_policy_for":
		cfg, err := cli.LoadFileConfig(o.Path)
		if err != nil {
			return errAnswer(err)
		}
		eff := workspace.MemoryPolicyFor(cfg.MemoryPolicy[o.Cwd], o.Project)
		return map[string]any{"ok": true, "record": qs(eff.Record), "skip": qs(eff.Skip)}
	}
	return map[string]any{"ok": false, "error": q("unknown op " + o.Op)}
}
