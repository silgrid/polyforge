package daemon

// reload.go: the daemon's config reload entry point. A
// reload re-reads the daemon's own cli.toml, runs the SAME shared
// validator `pf config` runs, and applies each key by its class:
//
//   - live: max_concurrent_jobs (the queue), max_concurrent_tasks (the
//     task lane's one bound), max_concurrent_bars/
//     bar_load_threshold (the heavy-run admission),
//     command_path (the next step process's PATH and the daemon's own
//     git and gh),
//     step_timeout/stall_window/claude_bin/agent_language (the live state
//     the runtime reads);
//   - live: summarize.models|language|interval_sec (the [summarize] table
//     the summarize lane reads from the live state) and the whole
//     [step_tiers] catalog (polyforge#143: a Host-only family — the
//     Host's reload swaps the live snapshot every dispatch's composition
//     reads, polyforge#81/#286; doctor, `pf config list` and `pf
//     workflows` read the file);
//   - next-claim: the [workspace] mapping (additions take effect at the
//     next claim; a removal/re-route that would strand a held job is
//     refused and the work items are listed; removing the Cell's last
//     mapping leaves it unbound — refused while the Cell holds work, else
//     its execution plane closes at once, and the first mapping opens it
//     again, polyforge#286) and the whole [memory_policy] family (the
//     next claim writes the new effective policy into its capsule; a
//     running job keeps its own);
//   - restart-only: server, api_key, daemon_socket, harness_root,
//     operator_agent_dir — recorded as pending against the running
//     baseline, never applied;
//   - cli-only: user_id (the daemon never reads it).
//
// A failure applies NOTHING, emits one redacted event (key names only)
// and answers a typed error while the daemon keeps running.
//
// Locking (AGENTS.md runtime locking): all file I/O and validation run
// BEFORE any lock a reader takes. `reloadApplyMu` serializes reloads and
// guards lastAppliedFile; no reader takes it, so a reload never blocks
// GET /status. `reloadMu` guards only the in-memory reload bookkeeping
// and is held for the publish, never across I/O.

import (
	"fmt"
	"os"
	"reflect"
	"sort"
	"strings"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/polyforge/cellcfg"
	"github.com/silgrid/polyforge/internal/polyforge/cli"
	"github.com/silgrid/polyforge/internal/polyforge/mapping"
	"github.com/silgrid/polyforge/internal/polyforge/observe"
)

// plan answers the live mapping (never nil).
func (d *Daemon) plan() *mapping.Plan {
	if d.live != nil {
		return d.live.Mapping()
	}
	if d.cfg.Mapping == nil {
		return &mapping.Plan{}
	}
	return d.cfg.Mapping
}

// reloadPath answers the file this daemon reloads.
func (d *Daemon) reloadPath() string {
	return d.configFile()
}

// reloadConfig re-reads and applies the file. The read, parse, validation
// and mapping-stranding check all run before the bookkeeping lock is
// taken; the apply happens under reloadApplyMu (which no reader takes),
// and the result is published under a short-held reloadMu.
func (d *Daemon) reloadConfig() (*cli.ConfigReloadResponse, error) {
	d.reloadApplyMu.Lock()
	defer d.reloadApplyMu.Unlock()

	newCfg, err := d.readReloadFile()
	if err != nil {
		return nil, err
	}
	newServer, newKey := newCfg.Server, newCfg.APIKey
	if d.cfg.FlagPinned["server"] {
		newServer = d.cfg.Server // an explicit launch flag pins it (reported overridden)
	}
	if d.cfg.FlagPinned["api_key"] {
		d.reloadMu.Lock()
		newKey = d.effectiveKey
		d.reloadMu.Unlock()
	}
	if err := cli.ValidateConfigForDaemon(newCfg); err != nil {
		return nil, d.reloadFailed(api.ErrDaemonBadInput, "config reload: "+err.Error(), nil)
	}
	// The cross-Cell conflict check (against every other serving Cell's
	// live mapping; a named Cell's file is judged against the others'
	// files by LoadHostSet too) and the mapping removal/re-route check run
	// before anything is applied: all-or-nothing.
	if d.cfg.CrossCellConflict != nil && !d.plan().Equal(newCfg.Mapping) {
		if why := d.cfg.CrossCellConflict(newCfg.Mapping); why != "" {
			return nil, d.reloadFailed(api.ErrDaemonConflict, "config reload: the [workspace] mapping conflicts with a serving Cell — "+why+"; nothing was applied: a directory may be a workspace of several Cells only with disjoint projects, and no Cell's workspace may lie inside another Cell's", []string{"[workspace]"})
		}
	}
	// Removing the last mapping closes the execution plane BEFORE the
	// held-work check: a submit, claim or spawn after this point is refused
	// or takes nothing, so the check's answer cannot go stale before the
	// mapping goes. A refused reload reopens it; a Cell already closed for
	// another reason keeps that reason.
	reopen := d.closeForUnbind(newCfg.Mapping)
	defer func() {
		if reopen {
			d.setExecDisabled(execDisabledNoWorkspace, "")
		}
	}()
	if err := d.checkMappingRemoval(newCfg.Mapping); err != nil {
		return nil, d.reloadFailed(api.ErrDaemonConflict, err.Detail, nil)
	}
	// The connection check is the last refusal: on success it records an
	// adopted key or a pending rotation (effective.json), so it runs only
	// once every side-effect-free check above has passed — a refused
	// reload leaves no rotation behind.
	connOutcome, err := d.checkConnectionChange(newServer, newKey)
	if err != nil {
		return nil, d.reloadFailed(api.ErrDaemonConflict, err.(*api.Error).Detail, []string{"server", "api_key"})
	}

	// Everything validated — apply. startup is the FILE-ONLY baseline the
	// running daemon started from; prev is the file config as of the last
	// successful reload. Restart-only keys compare against startup (they
	// never apply until a restart, so setting one back to the baseline
	// clears it from pending); live and CLI-only keys compare against
	// prev (a subsequent unrelated reload must not reapply or re-report
	// them).
	startup := d.cfg.StartupFile
	prev := d.lastAppliedFile

	keys := cli.ConfigKeys()
	outcomes := make([]cli.ConfigKeyOutcome, 0, len(keys)+1)
	var pending, overridden []string
	add := func(key string, class cli.ConfigClass, status, detail string) {
		outcomes = append(outcomes, cli.ConfigKeyOutcome{Key: key, Class: string(class), Status: status, Detail: detail})
	}

	// Every key's class AND the path a change takes (apply live / record
	// pending / report cli-only) come from the one key model in cli; this
	// loop only knows how to read and apply a key's value.
	for _, key := range keys {
		class, ok := cli.ConfigClassOf(key)
		if !ok {
			continue
		}
		if d.cfg.Profile != "" && d.cfg.Profile != cellcfg.DefaultProfile && cellcfg.HostOnly(keySectionOf(key), key) {
			continue // a Host key: the Host's reload reports it, never a named Cell's
		}
		baseline := prev
		if class == cli.ConfigRestartOnly || class == cli.ConfigCLIOnly {
			baseline = startup
		}
		if !configValueChanged(newCfg, baseline, key) {
			continue
		}
		if d.cfg.FlagPinned[key] {
			overridden = append(overridden, key)
			add(key, class, "overridden", pinnedDetail(key))
			continue
		}
		if key == "server" || key == "api_key" {
			// the connection's own rules (drain.go): an unchanged server, a
			// same-identity key rotation pending until the Cell is idle
			switch {
			case key != "api_key" || connOutcome == "":
			case connOutcome == keyAppliedOutcome:
				add(key, cli.ConfigClass(cellcfg.ClassConnection), "applied", connOutcome)
			case connOutcome == keyRemovedOutcome:
				pending = append(pending, key)
				add(key, cli.ConfigClass(cellcfg.ClassConnection), "pending-restart", connOutcome)
			default:
				pending = append(pending, key)
				add(key, cli.ConfigClass(cellcfg.ClassConnection), "pending-drain", connOutcome)
			}
			continue
		}
		switch class {
		case cli.ConfigCLIOnly:
			// CLI-only: never reaches the daemon; report only a change.
			add(key, class, "cli-only", "")
		case cli.ConfigRestartOnly:
			pending = append(pending, key)
			add(key, class, "pending-restart", "")
		case cli.ConfigLive:
			if err := d.applyLive(key, newCfg); err != nil {
				return nil, d.reloadFailed(api.ErrDaemonBadInput, "config reload: "+err.Error(), []string{key})
			}
			add(key, class, "applied", "")
		}
	}

	// The mapping is next-claim: report it only when it actually changed
	// (a set that rewrites the same projects is handled by the CLI
	// fallback, which still reports the next-claim class). Its detail
	// names an execution plane the change closes or opens.
	unbinding := newCfg.Mapping.Empty() && !d.plan().Empty()
	binding := !newCfg.Mapping.Empty() && d.plan().Empty()
	if !d.plan().Equal(newCfg.Mapping) {
		detail := ""
		switch {
		case unbinding:
			detail = "this Cell is now unbound: no workspace is mapped, its execution plane is closed (nothing is claimed or started; reads are served) until a [workspace] mapping is added"
		case binding && d.executionDisabled() == execDisabledNoWorkspace:
			detail = "this Cell's first workspace is mapped: its execution plane is open"
		}
		add("[workspace]", cli.ConfigSectionClass, "next-claim", detail)
	}
	if !reflect.DeepEqual(prev.MemoryPolicy, newCfg.MemoryPolicy) {
		add(cli.MemoryPolicyLabel, cli.MemoryPolicyClass, "next-claim", "")
	}
	// polyforge#143 (85b): the [step_tiers] catalog is a Host-only live
	// family — a changed catalog reports applied/live (the classification
	// is the proof no restart is needed), and only the Host's (the default
	// Cell's) reload reports it.
	if d.profile() == cellcfg.DefaultProfile && !reflect.DeepEqual(prev.StepTiers, newCfg.StepTiers) {
		// polyforge#81, #286: every dispatch's composition reads the
		// catalog — an overlay tier's expansion and the chain's catalog
		// levels — so the Host's reload swaps the live snapshot and the
		// next dispatch of every Cell sees it. A named Cell's reload never
		// reports or writes it.
		d.live.SetStepTiers(newCfg.StepTiers)
		add(cli.StepTiersLabel, cli.ConfigLive, "applied", "")
	}
	mappingChanged := !d.plan().Equal(newCfg.Mapping)
	reopen = false // applied: an unbinding reload's plane stays closed
	d.live.SetMapping(newCfg.Mapping)
	// The first mapping opens a plane closed only for want of a
	// workspace, once the mapping is in place.
	if !newCfg.Mapping.Empty() {
		d.setExecDisabled(execDisabledNoWorkspace, "")
	}
	d.live.SetMemoryPolicy(newCfg.MemoryPolicy)
	if mappingChanged {
		d.reportUserLanes() // a newly mapped workspace's user lanes are judged now
	}
	d.lastAppliedFile = newCfg

	sort.Strings(pending)
	sort.Strings(overridden)
	resp := &cli.ConfigReloadResponse{
		Outcomes:   outcomes,
		Pending:    pending,
		Overridden: overridden,
	}
	// Publish the reload bookkeeping under the short-held status lock —
	// no I/O here.
	d.reloadMu.Lock()
	d.reloadStatus = cli.ReloadStatus{Pending: pending, Overridden: overridden, Outcomes: outcomes}
	d.reloadMu.Unlock()

	_ = d.obs.Events().Append("", observe.EvConfigReload, map[string]any{
		"applied_keys": liveKeys(outcomes),
		"pending":      pending,
		"overridden":   overridden,
	})
	return resp, nil
}

// reloadFailed records one redacted failure event (key names only) and
// answers the typed error.
func (d *Daemon) reloadFailed(code, detail string, keys []string) error {
	if len(keys) == 0 {
		keys = errKeyNames(detail)
	}
	if d.obs != nil {
		_ = d.obs.Events().Append("", observe.EvConfigReloadFailed, map[string]any{
			"keys": keys,
		})
	}
	return &api.Error{Code: code, Detail: detail}
}

// errKeyNames extracts the known key names an error message mentions —
// the redacted event carries names only, never a value.
func errKeyNames(detail string) []string {
	var out []string
	for _, key := range cli.ConfigKeys() {
		if strings.Contains(detail, key) {
			out = append(out, key)
		}
	}
	return out
}

func liveKeys(outs []cli.ConfigKeyOutcome) []string {
	var out []string
	for _, o := range outs {
		if o.Status == "applied" {
			out = append(out, o.Key)
		}
	}
	return out
}

// pinnedDetail names the explicit flag that pins a key's value.
func pinnedDetail(key string) string {
	switch key {
	case "claude_bin":
		return "the daemon was started with --claude-bin"
	case "max_concurrent_jobs":
		return "the daemon was started with --max-concurrent-jobs"
	}
	return "the daemon was started with an explicit flag"
}

// applyLive applies one live key's file value to the running daemon.
// max_concurrent_jobs is re-applied ONLY when its file value changed
// since the last applied config (the caller's change check), so an
// unrelated reload never undoes a later `pf ops max` (last action wins);
// an unset cap restores the documented default.
func (d *Daemon) applyLive(key string, cfg cli.Config) error {
	switch key {
	case "claude_bin":
		d.live.SetClaudeBin(cfg.ClaudeBin)
	case "step_timeout":
		d.live.SetStepTimeout(cfg.Daemon.StepTimeout)
	case "ask_auto_reply_enabled":
		d.live.SetAskAutoReplyEnabled(cfg.Daemon.AskAutoReplyEnabled)
	case "ask_auto_reply_timeout":
		d.live.SetAskAutoReplyTimeout(cfg.Daemon.AskAutoReplyTimeout)
	case "stall_window":
		d.live.SetStallWindow(cfg.Daemon.StallWindow)
	case "agent_language":
		// a new conversation dispatched from now on takes it; a running
		// dispatch keeps the language it started with
		d.live.SetAgentLanguage(cfg.Daemon.AgentLanguage)
	case "transient_error_patterns":
		// polyforge#51: the next text classification reads the new rules
		return d.live.SetTransientErrorPatterns(cfg.Daemon.TransientErrorPatterns)
	case "model_error_patterns":
		return d.live.SetModelErrorPatterns(cfg.Daemon.ModelErrorPatterns)
	case "slow_model_median_latency":
		d.live.SetSlowModelMedianLatency(cfg.Daemon.SlowModelMedianLatency)
	case "slow_model_p90_latency":
		d.live.SetSlowModelP90Latency(cfg.Daemon.SlowModelP90Latency)
	case "summarize.models", "summarize.language", "summarize.interval_sec":
		// the table is one value: any changed key swaps the whole table
		d.live.SetSummarize(cfg.Summarize)
	case "max_concurrent_jobs":
		n := cfg.Daemon.MaxConcurrentJobs
		if n <= 0 {
			n = cli.DefaultMaxConcurrentJobs
		}
		if d.cfg.HostSlots != nil && d.profile() == cellcfg.DefaultProfile {
			// max_concurrent_jobs is the Host-only ceiling (cli.toml): the
			// Host gate takes it; this Cell's own share stays below its
			// optional cell ceiling
			d.cfg.HostSlots.SetMax(n)
		}
		cellN := n
		if c := d.cellMaxConcurrentJobs(); c > 0 && c < cellN {
			cellN = c
		}
		if err := d.q.SetMaxConcurrent(cellN); err != nil {
			return err
		}
		d.reloadMu.Lock()
		d.maxConfigured = n
		d.reloadMu.Unlock()
		return nil
	case "max_concurrent_tasks":
		// Host-only, live: the default Cell's file moves the ONE shared
		// task bound every Cell's spawns read (0 = the default) — the
		// next spawn is judged by the new value; a lowered bound refuses
		// only new spawns, nothing running is stopped. An unhosted daemon
		// owns the bound itself.
		if d.cfg.HostSlots != nil {
			if d.profile() == cellcfg.DefaultProfile {
				d.cfg.HostSlots.tasks.SetMax(cfg.Daemon.MaxConcurrentTasks)
			}
		} else {
			d.ownTaskSlots.SetMax(cfg.Daemon.MaxConcurrentTasks)
		}
	case "cell_max_concurrent_jobs":
		// the Cell's own ceiling governs its admission at once: the file
		// value clamped to the Host's current ceiling (unset = that
		// ceiling; unhosted, the Cell's applied cap). A raise admits
		// queued work on the next dispatch tick, a lower one only stops
		// new starts (nothing is killed); other Cells are untouched.
		c := cfg.Daemon.CellMaxConcurrentJobs
		if c < 0 {
			c = 0
		}
		limit := d.maxConfiguredSnapshot()
		if d.cfg.HostSlots != nil {
			limit = d.cfg.HostSlots.Max()
		}
		if c > 0 && c < limit {
			limit = c
		}
		if err := d.q.SetMaxConcurrent(limit); err != nil {
			return err
		}
		d.reloadMu.Lock()
		d.cfg.CellMaxConcurrentJobs = c
		d.reloadMu.Unlock()
		return nil
	case "max_concurrent_bars", "bar_load_threshold":
		// Host-only: the heavy-run admission is the Host's,
		// set by the default Cell's file; the next dispatch tick honours it
		if d.cfg.SharedAdmission == nil || d.profile() == cellcfg.DefaultProfile {
			d.verifyQ.SetLimits(cfg.Daemon.MaxConcurrentBars, cfg.Daemon.BarLoadThreshold)
		}
	case "command_path":
		// the next step process and the daemon's own git and gh start
		// with it as their PATH
		d.reloadMu.Lock()
		d.commandPath = cfg.Daemon.CommandPath
		d.reloadMu.Unlock()
	}
	return nil
}

// configValueChanged reports whether one key's FILE value differs from a
// baseline (startup for restart-only/CLI-only keys, the last applied file
// for live ones).
func configValueChanged(newCfg, baseline cli.Config, key string) bool {
	switch key {
	case "server":
		return newCfg.Server != baseline.Server
	case "api_key":
		return newCfg.APIKey != baseline.APIKey
	case "daemon_socket":
		return newCfg.DaemonSocket != baseline.DaemonSocket
	case "user_id":
		return newCfg.UserID != baseline.UserID
	case "claude_bin":
		return newCfg.ClaudeBin != baseline.ClaudeBin
	case "step_timeout":
		return newCfg.Daemon.StepTimeout != baseline.Daemon.StepTimeout
	case "ask_auto_reply_enabled":
		return !sameBoolPtr(newCfg.Daemon.AskAutoReplyEnabled, baseline.Daemon.AskAutoReplyEnabled)
	case "ask_auto_reply_timeout":
		return newCfg.Daemon.AskAutoReplyTimeout != baseline.Daemon.AskAutoReplyTimeout
	case "stall_window":
		return newCfg.Daemon.StallWindow != baseline.Daemon.StallWindow
	case "harness_root":
		return newCfg.Daemon.HarnessRoot != baseline.Daemon.HarnessRoot
	case "operator_agent_dir":
		return newCfg.Daemon.OperatorAgentDir != baseline.Daemon.OperatorAgentDir
	case "python":
		return newCfg.Daemon.Python != baseline.Daemon.Python
	case "container_engine":
		return newCfg.Daemon.ContainerEngine != baseline.Daemon.ContainerEngine
	case "max_concurrent_jobs":
		return newCfg.Daemon.MaxConcurrentJobs != baseline.Daemon.MaxConcurrentJobs
	case "max_concurrent_tasks":
		return newCfg.Daemon.MaxConcurrentTasks != baseline.Daemon.MaxConcurrentTasks
	case "max_concurrent_bars":
		return newCfg.Daemon.MaxConcurrentBars != baseline.Daemon.MaxConcurrentBars
	case "bar_load_threshold":
		return newCfg.Daemon.BarLoadThreshold != baseline.Daemon.BarLoadThreshold
	case "command_path":
		return newCfg.Daemon.CommandPath != baseline.Daemon.CommandPath
	case "cell_max_concurrent_jobs":
		return newCfg.Daemon.CellMaxConcurrentJobs != baseline.Daemon.CellMaxConcurrentJobs
	case "agent_language":
		return newCfg.Daemon.AgentLanguage != baseline.Daemon.AgentLanguage
	case "transient_error_patterns":
		return !reflect.DeepEqual(newCfg.Daemon.TransientErrorPatterns, baseline.Daemon.TransientErrorPatterns)
	case "model_error_patterns":
		return !reflect.DeepEqual(newCfg.Daemon.ModelErrorPatterns, baseline.Daemon.ModelErrorPatterns)
	case "slow_model_median_latency":
		return newCfg.Daemon.SlowModelMedianLatency != baseline.Daemon.SlowModelMedianLatency
	case "slow_model_p90_latency":
		return newCfg.Daemon.SlowModelP90Latency != baseline.Daemon.SlowModelP90Latency
	case "summarize.models", "summarize.language", "summarize.interval_sec":
		a, b := summarizeKeyValue(newCfg, key), summarizeKeyValue(baseline, key)
		return !reflect.DeepEqual(a, b)
	}
	return false
}

// summarizeKeyValue answers one [summarize] key's effective value (the
// documented default for an absent optional key; nil models when the
// table is absent).
func summarizeKeyValue(cfg cli.Config, key string) any {
	models, language, interval := cfg.Summarize.Lane()
	switch key {
	case "summarize.models":
		return models
	case "summarize.language":
		return language
	}
	return interval
}

// checkMappingRemoval refuses a mapping change that unmaps or re-routes a
// project with a held (in-flight) job, listing the affected work items. A
// change that removes the Cell's last mapping (it leaves the Cell unbound,
// polyforge#286) is refused while the Cell holds any work — the held-work
// rule a Cell removal applies: a job record of any state (a paused one, or
// one whose blocked close the hub has not taken, keeps its capsule here),
// a queued or claiming submit, a running task (it runs in the workspace).
// A blocked work item holds nothing here: `pf resume` claims it afresh and
// clones its capsule into the workspace mapped then.
func (d *Daemon) checkMappingRemoval(proposed *mapping.Plan) *api.Error {
	if proposed.Empty() && !d.plan().Empty() {
		if held := d.heldWork(); len(held) > 0 {
			return &api.Error{Code: api.ErrDaemonConflict, Detail: fmt.Sprintf(
				"refusing the mapping change: it removes this Cell's last workspace while the Cell holds work (%s) — finish, wrap or cancel it first, or keep a [workspace] mapping; nothing was applied",
				strings.Join(held, ", "))}
		}
		return nil
	}
	var affected []string
	for _, ji := range d.rt.List() {
		oldWS, err := d.plan().WorkspaceFor(ji.Project)
		if err != nil {
			continue
		}
		newWS, err := proposed.WorkspaceFor(ji.Project)
		if err != nil || newWS != oldWS {
			affected = append(affected, ji.WorkItem)
		}
	}
	if len(affected) == 0 {
		return nil
	}
	sort.Strings(affected)
	return &api.Error{Code: api.ErrDaemonConflict, Detail: fmt.Sprintf(
		"refusing the mapping change: it removes or re-routes project(s) held by in-flight work item(s) %s — finish or cancel them first, or leave the mapping unchanged",
		strings.Join(affected, ", "))}
}

// closeForUnbind closes an open execution plane with the no-workspace
// reason when proposed removes the Cell's last mapping, and answers
// whether it did (the caller reopens it if the reload is refused).
func (d *Daemon) closeForUnbind(proposed *mapping.Plan) bool {
	if !proposed.Empty() || d.plan().Empty() {
		return false
	}
	return d.setExecDisabled("", execDisabledNoWorkspace)
}

// setExecDisabled moves the execution-disabled reason from one value to
// another under reloadMu, and answers whether it was at from.
func (d *Daemon) setExecDisabled(from, to string) bool {
	d.reloadMu.Lock()
	defer d.reloadMu.Unlock()
	if d.execDisabled != from {
		return false
	}
	d.execDisabled = to
	return true
}

// checkMappingProposal is POST /config/check's half: validate a proposed
// mapping and refuse a stranding removal without writing anything.
func (d *Daemon) checkMappingProposal(entries []cli.ConfigMappingEntry) error {
	me := make([]mapping.Entry, 0, len(entries))
	for _, e := range entries {
		me = append(me, mapping.Entry{Workspace: e.Workspace, Projects: e.Projects})
	}
	plan, err := mapping.Build(me)
	if err != nil {
		return &api.Error{Code: api.ErrDaemonBadInput, Detail: err.Error()}
	}
	if err := d.checkMappingRemoval(plan); err != nil {
		return err
	}
	return nil
}

// readReloadFile reads this Cell's file config (the Host's loader when
// bound, else ConfigPath parsed on its own).
func (d *Daemon) readReloadFile() (cli.Config, error) {
	if d.cfg.LoadFile != nil {
		cfg, err := d.cfg.LoadFile()
		if err != nil {
			return cfg, d.reloadFailed(api.ErrDaemonBadInput, "config reload: "+err.Error(), nil)
		}
		return cfg, nil
	}
	path := d.reloadPath()
	raw, err := os.ReadFile(path)
	if err != nil {
		return cli.Config{}, d.reloadFailed(api.ErrDaemonBadInput,
			fmt.Sprintf("config reload: cannot read %s: %v", path, err), nil)
	}
	cfg, err := cli.ParseConfigBytes(path, raw)
	if err != nil {
		return cfg, d.reloadFailed(api.ErrDaemonBadInput, "config reload: "+err.Error(), nil)
	}
	return cfg, nil
}

// keySectionOf maps a reload key name onto its cellcfg section.
func keySectionOf(key string) string {
	switch key {
	case "step_timeout", "stall_window", "harness_root", "operator_agent_dir", "python",
		"max_concurrent_jobs", "max_concurrent_tasks", "max_concurrent_bars", "bar_load_threshold",
		"command_path", "cell_max_concurrent_jobs", "machine_id", "heartbeat_every", "agent_language",
		"transient_error_patterns", "model_error_patterns", "slow_model_median_latency", "slow_model_p90_latency":
		return "daemon"
	}
	return ""
}

// sameBoolPtr reports whether two optional booleans are the same value
// (nil = unset, distinct from an explicit false).
func sameBoolPtr(a, b *bool) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}
