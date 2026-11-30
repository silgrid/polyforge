package daemon

// harnesses.go: the daemon's view of the step harnesses, reported on
// GET /status?harnesses=1 so `pf doctor` — which runs CLI-side and cannot
// see the daemon's environment — judges what the daemon will actually
// run: whether each binary resolves, claude's version (cached per binary
// path + mtime), whether the credential variables are SET, the harness
// dirs' existence, and the facts of the operator's ~/.claude/settings.json
// the claude steps run on (polyforge#292: its env block keys, its
// permission rule counts) with its warnings. Values are read in-memory
// only and never reported; no login is attempted, no model is called.

import (
	"cmp"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/silgrid/polyforge/internal/polyforge/cli"
	"github.com/silgrid/polyforge/internal/polyforge/runtime"
)

// minClaudeVersion is the oldest Claude Code version the adapter's
// argv/stream contract was verified against. The CLI auto-updates, so a
// newer version passes; an older or unparsable one is a doctor warning,
// never a dispatch refusal (decision 2026-10-16 G15).
const minClaudeVersion = "2.1.296"

// claudeVersionAtLeast reports whether the dotted numeric version v is
// >= min. An unparsable v is false.
func claudeVersionAtLeast(v, min string) bool {
	a, okA := parseDotted(v)
	b, okB := parseDotted(min)
	if !okA || !okB {
		return false
	}
	for len(a) < len(b) {
		a = append(a, 0)
	}
	for len(b) < len(a) {
		b = append(b, 0)
	}
	return slices.Compare(a, b) >= 0
}

// parseDotted parses "1.2.3" into its numeric parts; anything else fails.
func parseDotted(v string) ([]int, bool) {
	var out []int
	for _, p := range strings.Split(v, ".") {
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 {
			return nil, false
		}
		out = append(out, n)
	}
	return out, true
}

// The /status harness entry is the CLI's wire shape.
type (
	harnessStatus    = cli.HarnessStatus
	harnessDirStatus = cli.HarnessDir
)

// settingsEnvKeys are the env block keys the doctor reports facts about.
// CLAUDE_CODE_OAUTH_TOKEN joined with 85a2 (polyforge#142): a setup-token
// mint is one of the three credential kinds the account page writes and
// shows; the two Bash timeouts with polyforge#292 (the operator's value
// wins over the adapter's, so the doctor shows whether one is set); still
// set/unset only, never a value.
var settingsEnvKeys = []string{"ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR",
	"BASH_DEFAULT_TIMEOUT_MS", "BASH_MAX_TIMEOUT_MS"}

// settingsTokenPrefix is the OAuth setup-token prefix Claude Code mints
// (`claude setup-token`).
const settingsTokenPrefix = "sk-ant-oat01-"

// versionCache memoizes `claude --version` per binary path + mtime.
type versionCache struct {
	mu    sync.Mutex
	key   string
	ver   string
	error string
}

func setOrUnset(v string) string {
	if v != "" {
		return "set"
	}
	return "unset"
}

// filePresence answers "present"/"absent" for one path's existence — the
// doctor's shape for a credential file the daemon does not read.
func filePresence(path string) string {
	if _, err := os.Stat(path); err == nil {
		return "present"
	}
	return "absent"
}

// modelSourceFacts answers the Cell's model-credential source directory and
// its kind (polyforge#142, 85a2 AC2): the default Cell's source is the
// operator agent dir ("operator"); a named Cell's is its declared [model]
// source — "shared-default" (the default Cell's source, marked as shared)
// or an absolute directory ("directory"); no declaration is "none" (the
// execution plane is closed, the execution_disabled reason says so).
func (d *Daemon) modelSourceFacts() (string, string) {
	src := d.cfg.OperatorAgentDir
	if d.cfg.Profile == "" {
		return src, "operator"
	}
	switch d.cfg.StartupFile.ModelSource {
	case "":
		return src, "none"
	case cli.ModelSourceShared:
		return src, "shared-default"
	default:
		return src, "directory"
	}
}

// harnessStatuses answers the /status harnesses section.
func (d *Daemon) harnessStatuses() map[string]harnessStatus {
	pi := harnessStatus{Bin: cmp.Or(d.cfg.PiBin, "pi")}
	if p, err := exec.LookPath(pi.Bin); err == nil {
		pi.Found, pi.Path = true, p
	}
	// the per-Cell credential facts (85a2 AC2): set/unset and provenance,
	// never a value. The step-agent auth.json is stat'ed, never read.
	root := d.cfg.HarnessRoot
	pi.ConfigRoot = filepath.Join(root, "step-agent")
	if filePresence(filepath.Join(root, "step-agent", "auth.json")) == "present" {
		pi.Credential = "set"
	} else {
		pi.Credential = "unset"
	}
	pi.Source, pi.SourceKind = d.modelSourceFacts()
	cl := harnessStatus{
		// the live value, never the startup copy: a reloaded claude_bin is
		// what the daemon spawns with and what doctor/ops status judge
		// (F2)
		Bin:             cmp.Or(d.live.ClaudeBin(), "claude"),
		AuthTokenEnv:    setOrUnset(os.Getenv("ANTHROPIC_AUTH_TOKEN")),
		APIKeyEnv:       setOrUnset(os.Getenv("ANTHROPIC_API_KEY")),
		BaseURLEnv:      setOrUnset(os.Getenv("ANTHROPIC_BASE_URL")),
		BackgroundTasks: "disabled by the adapter (CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1, --tools allowlist)",
	}
	// claude's facts are the operator's (polyforge#292): every Cell's
	// claude steps run on ~/.claude — its config root and source — and
	// its OAuth login (.credentials.json; a macOS login lives in the
	// Keychain instead) is stat'ed, never read.
	ccDir := runtime.ClaudeConfigDir()
	d.claudeConfigFacts(ccDir, &cl)
	cl.ConfigRoot = ccDir
	cl.CredentialsFile = "absent"
	if ccDir != "" { // never a cwd-relative stat
		cl.CredentialsFile = filePresence(filepath.Join(ccDir, ".credentials.json"))
	}
	cl.Source, cl.SourceKind = ccDir, "operator"
	if p, err := exec.LookPath(cl.Bin); err == nil {
		cl.Found, cl.Path = true, p
		cl.Version, cl.VersionError = d.claudeVersion(p)
		cl.MinVersion = minClaudeVersion
		cl.Verified = claudeVersionAtLeast(cl.Version, minClaudeVersion)
	}
	return map[string]harnessStatus{"pi": pi, "claude": cl}
}

// claudeConfigFacts fills the claude entry's settings facts from the
// operator's ccDir/settings.json, read in-memory through
// runtime.ReadClaudeSettingsEnv, the claude spawner's own read
// (polyforge#223). It never carries a value. Absent: no facts, no
// warning (nothing configured is exactly the doctor's "carries nothing"
// verdict). Unusable: no facts, the spawner's refusal as the warning.
// The warnings name what in the operator's settings shapes a claude step
// against the adapter (polyforge#292, without touching the argv): the
// env block applies over the step's process env, so a key of the
// adapter's own switches with another value overrides it
// (runtime.ClaudeStepEnv); CLAUDE_CONFIG_DIR there moves the native
// sessions away from the dir the locators read; sandbox.enabled runs the
// steps' Bash sandboxed. The permission rule counts are facts: under
// dontAsk a deny or ask rule refuses the step's matching tool call.
func (d *Daemon) claudeConfigFacts(ccDir string, cl *harnessStatus) {
	root := d.cfg.HarnessRoot
	cl.HarnessDirs = map[string]harnessDirStatus{
		"step_agent":          {Path: filepath.Join(root, "step-agent")},
		"step_agent_sessions": {Path: filepath.Join(root, "step-agent-sessions")},
		"claude_config":       {Path: ccDir},
	}
	for k, s := range cl.HarnessDirs {
		st, err := os.Stat(s.Path)
		cl.HarnessDirs[k] = harnessDirStatus{Path: s.Path, Exists: s.Path != "" && err == nil && st.IsDir()}
	}
	env, err := runtime.ReadClaudeSettingsEnv(ccDir)
	if err != nil {
		cl.SettingsWarning = err.Error() + " — claude steps are refused until it is fixed"
		return
	}
	if env == nil {
		return
	}
	cl.SettingsEnv = map[string]string{}
	for _, k := range settingsEnvKeys {
		cl.SettingsEnv[k] = setOrUnset(env[k])
	}
	var warns []string
	token, baseUrl := env["ANTHROPIC_AUTH_TOKEN"], env["ANTHROPIC_BASE_URL"]
	if strings.HasPrefix(token, settingsTokenPrefix) && baseUrl != "" {
		warns = append(warns, "OAuth token (sk-ant-oat01-, a `claude setup-token` mint) paired with a gateway BASE_URL — that combination is rejected by Claude Code: use either the official API with no BASE_URL, or a gateway token; this is the doctor's pairing clause")
	}
	if env["CLAUDE_CONFIG_DIR"] != "" {
		warns = append(warns, "the env block of "+filepath.Join(ccDir, "settings.json")+" sets CLAUDE_CONFIG_DIR: remove it — claude steps run on "+ccDir+" and the daemon reads their sessions there, while the env block value would move them")
	}
	var overrides []string
	for _, kv := range runtime.ClaudeStepEnv() {
		name, want, _ := strings.Cut(kv, "=")
		if v, ok := env[name]; ok && v != want {
			overrides = append(overrides, name)
		}
	}
	if len(overrides) > 0 {
		warns = append(warns, "the env block of "+filepath.Join(ccDir, "settings.json")+" sets "+strings.Join(overrides, ", ")+" to another value than the claude adapter's: the env block wins over the step's environment, so claude steps lose that switch — remove the key or give it the adapter's value")
	}
	rules, sandbox := claudeSettingsRules(filepath.Join(ccDir, "settings.json"))
	cl.SettingsPermissions = rules
	if sandbox {
		warns = append(warns, filepath.Join(ccDir, "settings.json")+" turns sandbox.enabled on: claude steps' Bash then runs in Claude Code's sandbox too, which may refuse a step's writes or network")
	}
	cl.SettingsWarning = strings.Join(warns, "; ")
}

// claudeSettingsRules answers the operator settings' permission rule
// counts ({"deny": n, "ask": m}) and whether sandbox.enabled is true —
// leniently: a key of another shape counts as absent (the spawner's own
// read judges the file's usability).
func claudeSettingsRules(path string) (map[string]int, bool) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, false
	}
	var doc struct {
		Permissions json.RawMessage `json:"permissions"`
		Sandbox     json.RawMessage `json:"sandbox"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return nil, false
	}
	var perms struct {
		Deny []json.RawMessage `json:"deny"`
		Ask  []json.RawMessage `json:"ask"`
	}
	_ = json.Unmarshal(doc.Permissions, &perms)
	var sandbox struct {
		Enabled bool `json:"enabled"`
	}
	_ = json.Unmarshal(doc.Sandbox, &sandbox)
	return map[string]int{"deny": len(perms.Deny), "ask": len(perms.Ask)}, sandbox.Enabled
}

// modelsEnvRefRe matches pi's models.json environment interpolation:
// `$NAME` or `${NAME}`.
var modelsEnvRefRe = regexp.MustCompile(`\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)`)

// piModelsEnvRefs (env hygiene) answers the variable NAMES the step agent
// dir's models.json references through `$NAME` / `${NAME}` interpolation
// in an apiKey or header value — pi resolves them from the step's
// environment, which an ensure-started daemon limits to the allow-list.
// Sorted, deduplicated; never a value (a literal key or a `!command`
// value contributes nothing). Absent or unparsable file: none.
func (d *Daemon) piModelsEnvRefs() []string {
	raw, err := os.ReadFile(filepath.Join(d.cfg.HarnessRoot, "step-agent", "models.json"))
	if err != nil {
		return nil
	}
	var doc any
	if json.Unmarshal(raw, &doc) != nil {
		return nil
	}
	seen := map[string]bool{}
	var walk func(v any, key string, inHeaders bool)
	walk = func(v any, key string, inHeaders bool) {
		switch t := v.(type) {
		case map[string]any:
			for k, c := range t {
				walk(c, k, inHeaders || k == "headers")
			}
		case []any:
			for _, c := range t {
				walk(c, key, inHeaders)
			}
		case string:
			if (key != "apiKey" && !inHeaders) || strings.HasPrefix(t, "!") {
				return
			}
			for _, m := range modelsEnvRefRe.FindAllStringSubmatch(t, -1) {
				seen[m[1]+m[2]] = true
			}
		}
	}
	walk(doc, "", false)
	out := make([]string, 0, len(seen))
	for n := range seen {
		out = append(out, n)
	}
	sort.Strings(out)
	return out
}

// claudeVersion runs `<path> --version` (bounded), cached per
// path+mtime. The probe runs outside the cache lock.
func (d *Daemon) claudeVersion(path string) (string, string) {
	st, err := os.Stat(path)
	if err != nil {
		return "", err.Error()
	}
	key := path + "@" + st.ModTime().UTC().Format(time.RFC3339Nano)
	c := &d.claudeVer
	c.mu.Lock()
	if c.key == key {
		defer c.mu.Unlock()
		return c.ver, c.error
	}
	c.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var ver, verr string
	if out, err := exec.CommandContext(ctx, path, "--version").Output(); err != nil {
		verr = "claude --version: " + err.Error()
	} else if f := strings.Fields(string(out)); len(f) > 0 {
		ver = f[0]
	}
	c.mu.Lock()
	c.key, c.ver, c.error = key, ver, verr
	c.mu.Unlock()
	return ver, verr
}
