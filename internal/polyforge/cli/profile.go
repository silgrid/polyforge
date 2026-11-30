package cli

// profile.go: the CLI's deterministic profile resolver. Every Cell-scoped
// command resolves its Cell here, first hit wins:
//
//	--profile (the global flag) → PF_PROFILE → the cwd match in the
//	Host's EFFECTIVE workspace index (GET /profiles) → default
//
// The cwd match (cellcfg.MatchCwd) takes the Cells whose workspace is the
// cwd or one of its ancestors. None falls through to default, one is the
// answer. Several — one directory mapped by more than one Cell, each with
// its own projects (polyforge#291) — are told apart by the project the
// invocation names (Context.bindProject / bindRef: --project, a
// <project>#<seq> work item, a project-keyed config key); without one, or
// when it picks no single Cell, the command is refused DAEMON-400 naming
// every candidate Cell and its projects, and nothing is sent.
//
// A follow-up on a work item (answer, watch --once) resolves like every
// other Cell-scoped command (the chat-subscription step that once came
// right after --profile is retired).
//
// No LLM, prompt or skill ever infers a profile, and the Host never guesses
// one from a cwd, a work item or a server: the CLI resolves, the Host
// routes. The cwd step reads the Host's effective index and nothing else
// (a file on disk never demotes or re-routes a command). When that index
// cannot be read, a business command fails closed (DAEMON-410 naming the
// index, nothing sent); only local verbs that run with the daemon down
// (pf config, pf profile) may match the cwd against the index built from
// the files on disk — that source is labelled "disk".

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/polyforge/cellcfg"
	"github.com/silgrid/polyforge/internal/polyforge/mapping"
)

// Profile sources, in resolution order.
const (
	ProfileSourceFlag    = "flag"
	ProfileSourceEnv     = "env"
	ProfileSourceCwd     = "cwd"
	ProfileSourceDisk    = "disk"
	ProfileSourceDefault = "default"
)

// profileEnv is the environment default of the resolver. The harness never
// sets it; a user may.
const profileEnv = "PF_PROFILE"

// Resolution is one resolved profile and where it came from.
type Resolution struct {
	Profile string `json:"profile"`
	Source  string `json:"source"`
}

// resolveProfile resolves the invocation's Cell. allowDisk lets a local
// verb fall back to the on-disk index when no Host answers; without it an
// unreadable effective index is the typed indexUnreadable refusal.
func (ctx *Context) resolveProfile(allowDisk bool) (Resolution, error) {
	if p := strings.TrimSpace(ctx.FlagProfile); p != "" {
		if err := cellcfg.ValidName(p); err != nil {
			return Resolution{}, err
		}
		return Resolution{p, ProfileSourceFlag}, nil
	}
	if p := strings.TrimSpace(os.Getenv(profileEnv)); p != "" {
		if err := cellcfg.ValidName(p); err != nil {
			return Resolution{}, err
		}
		return Resolution{p, ProfileSourceEnv}, nil
	}
	cwd, _ := os.Getwd()
	idx, err := ctx.hostIndex()
	if err == nil {
		p, hit, aerr := cellcfg.MatchCwd(idx, cwd, ctx.projectHint)
		if aerr != nil {
			return Resolution{}, ctx.ambiguousCwd(aerr)
		}
		if hit {
			return Resolution{p, ProfileSourceCwd}, nil
		}
		return Resolution{cellcfg.DefaultProfile, ProfileSourceDefault}, nil
	}
	if !allowDisk {
		return Resolution{}, indexUnreadable(err)
	}
	if set, lerr := LoadHostSet(""); lerr == nil {
		p, hit, aerr := cellcfg.MatchCwd(set.DiskIndex(), cwd, ctx.projectHint)
		if aerr != nil {
			return Resolution{}, ctx.ambiguousCwd(aerr)
		}
		if hit {
			return Resolution{p, ProfileSourceDisk}, nil
		}
	}
	return Resolution{cellcfg.DefaultProfile, ProfileSourceDefault}, nil
}

// ambiguousCwd is the resolver's refusal of a cwd several Cells map that
// the invocation's project does not tell apart (polyforge#291): DAEMON-400
// naming every candidate Cell and its projects there, exit 1, nothing
// sent. The candidates are kept (ctx.ambiguity) for the verbs that answer
// over every candidate Cell instead (queue, msg contacts, task list, the
// --cwd reads, workflows validate).
func (ctx *Context) ambiguousCwd(err error) error {
	var ae *cellcfg.AmbiguousCwdError
	if errors.As(err, &ae) {
		ctx.ambiguity = ae
	}
	return &api.Error{Code: api.ErrDaemonBadInput, Detail: err.Error()}
}

// bindProject records the project the invocation names (--project, a
// project-keyed config key, a file create's inferred project) as the
// resolver's hint. A verb binds it before its first Cell-scoped request:
// the resolution is made once per invocation. "" binds nothing; the
// first bound project wins.
func (ctx *Context) bindProject(project string) {
	if p := strings.TrimSpace(project); p != "" && ctx.projectHint == "" {
		ctx.projectHint = p
	}
}

// bindRef binds the project a work item reference names: the
// <project>#<seq> slug or its path-safe <project>-<seq> form (the aihub
// resolver's two shapes). A wi_ id names no project and binds nothing —
// in a directory several Cells map it is refused as ambiguous, never
// probed Cell by Cell.
func (ctx *Context) bindRef(ref string) {
	ctx.bindProject(projectOfRef(ref))
}

// projectOfRef answers the project of a <project>#<seq> or
// <project>-<seq> reference ("" for a wi_ id or any other shape): the
// part before the last separator whose remainder is a sequence number.
func projectOfRef(ref string) string {
	ref = strings.TrimSpace(ref)
	if ref == "" || strings.HasPrefix(ref, "wi_") {
		return ""
	}
	for _, sep := range []byte{'#', '-'} {
		i := strings.LastIndexByte(ref, sep)
		if i <= 0 || i == len(ref)-1 {
			continue
		}
		if _, err := strconv.ParseUint(ref[i+1:], 10, 63); err == nil {
			return ref[:i]
		}
	}
	return ""
}

// indexUnreadable is a business command's refusal when the Host's
// effective workspace index cannot be read: the command's Cell is
// unknown, so nothing is sent anywhere (DAEMON-410, exit 1).
func indexUnreadable(cause error) error {
	return &api.Error{Code: api.ErrDaemonGone, Detail: fmt.Sprintf(
		"the Host's effective workspace index could not be read (GET /profiles: %v), so this command's Cell is unknown and nothing was sent — start or repair the daemon with `pf daemon ensure` and retry, or name the Cell with --profile; local commands (pf config, pf doctor, pf init, pf profile) work without it", cause)}
}

// hostIndex reads the Host's effective workspace index (an error: no Host
// answered it), once per invocation: the resolution and the verbs that
// look at the cwd's candidate Cells read the same answer. A short bound:
// resolution must never hang on a wedged socket.
func (ctx *Context) hostIndex() ([]cellcfg.IndexEntry, error) {
	if ctx.index != nil {
		return ctx.index.rows, ctx.index.err
	}
	d := NewDaemonClient(ctx.hostSocket())
	d.HTTP.Timeout = 5 * time.Second
	resp, err := d.Profiles()
	ctx.index = &hostIndexRead{err: err}
	if err == nil {
		ctx.index.rows = resp.Index
	}
	return ctx.index.rows, ctx.index.err
}

// hostIndexRead is one invocation's read of the Host's effective index.
type hostIndexRead struct {
	rows []cellcfg.IndexEntry
	err  error
}

// explicitProfile reports whether the invocation names its Cell itself
// (--profile or PF_PROFILE): the cwd then selects nothing.
func (ctx *Context) explicitProfile() bool {
	return strings.TrimSpace(ctx.FlagProfile) != "" || strings.TrimSpace(os.Getenv(profileEnv)) != ""
}

// hostSocket answers the Host's socket for this invocation: --socket >
// PF_DAEMON_SOCKET > the Host file's daemon_socket > the default. A verb
// that loads no config (NoConfigLoad) still finds the Host this way.
func (ctx *Context) hostSocket() string {
	if ctx.FlagSocket != "" {
		return ctx.FlagSocket
	}
	if v := os.Getenv("PF_DAEMON_SOCKET"); v != "" {
		return v
	}
	if host, err := LoadFileConfig(""); err == nil && host.DaemonSocket != "" {
		return host.DaemonSocket
	}
	return ctx.Cfg.DaemonSocket
}

// routedCellMapping answers the [workspace] mapping the invocation's
// placement actions (file create, recall, remember) validate against:
// the mapping of the Cell this call routes to — the resolution above —
// not the Host file's (polyforge#17: --profile or the cwd match selects a
// named Cell, and a project mapped only there must place through it).
// The default Cell reads the Host file's mapping; a step or task agent
// reads it too (its Cell is the Host's own ownership record, never a CLI
// resolution — and its placement verbs are refused or go through the
// daemon anyway); a named Cell reads its own cli-<profile>.toml. file is
// the mapping file's base name, for messages. An unreadable effective
// index is the resolver's fail-closed refusal (the Cell is unknown, so
// nothing is sent anywhere); a profile no Cell is configured under — a
// name that is invalid or whose Cell file does not exist — is the Host's
// typed DAEMON-404 refusal (cellcfg.UnknownProfileDetail), still nothing
// sent; any other read or parse error of a present Cell file is a loud
// local error — placement never validates against a mapping it could
// not read.
func (ctx *Context) routedCellMapping() (plan *mapping.Plan, file string, err error) {
	if ctx.Step != "" || ctx.Task != "" {
		return ctx.Cfg.Mapping, cellcfg.HostFileName, nil
	}
	profile := ctx.cellProfile()
	if ctx.resolveErr != nil {
		return nil, "", ctx.resolveErr
	}
	if profile == "" || profile == cellcfg.DefaultProfile {
		return ctx.Cfg.Mapping, cellcfg.HostFileName, nil
	}
	hostPath := ctx.ConfigPath
	if hostPath == "" {
		hostPath = DefaultConfigPath()
	}
	dir := filepath.Dir(hostPath)
	// an invalid spelling is never a configured Cell (and never reaches a
	// path): the Host's registry has no such row, so its typed refusal is
	// the answer here too
	if verr := cellcfg.ValidName(profile); verr != nil {
		return nil, "", &api.Error{Code: api.ErrDaemonNotFound, Detail: cellcfg.UnknownProfileDetail(profile, dir)}
	}
	path := filepath.Join(dir, cellcfg.CellFileName(profile))
	cfg, err := LoadCellFile(ctx.Cfg, path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, "", &api.Error{Code: api.ErrDaemonNotFound, Detail: cellcfg.UnknownProfileDetail(profile, dir)}
	}
	if err != nil {
		return nil, "", err
	}
	return cfg.Mapping, filepath.Base(path), nil
}

// routedCellPlanLocal answers the [workspace] mapping of the Cell this
// invocation routes to, resolved the way the local verbs resolve (pf
// config, pf profile: with no Host answering, the index built from the
// files on disk) and read from that Cell's own file — the Host file for
// the default Cell, cli-<profile>.toml for a named one. It is the mapping
// face for the read paths that must keep working with the daemon down
// (pf workflows --cwd, pf workflows validate, pf init): a business verb
// reads routedCellMapping instead (fail-closed on an unreadable
// effective index; a NoConfigLoad verb's Cfg.Mapping is empty, the
// polyforge#17 pitfall this helper exists for). file is the mapping
// file's base name, for messages. A named Cell no file configures is the
// Host's typed DAEMON-404 refusal (cellcfg.UnknownProfileDetail); any
// other read or parse error is a loud local error; a missing Host file
// is no mapping (a fresh machine reads none), like every local face.
func (ctx *Context) routedCellPlanLocal() (plan *mapping.Plan, file string, err error) {
	res, err := ctx.resolveProfile(true)
	if err != nil {
		return nil, "", err
	}
	hostPath := ctx.ConfigPath
	if hostPath == "" {
		hostPath = DefaultConfigPath()
	}
	dir := filepath.Dir(hostPath)
	if res.Profile == "" || res.Profile == cellcfg.DefaultProfile {
		cfg, err := LoadFileConfig(hostPath)
		if err != nil {
			return nil, "", err
		}
		return cfg.Mapping, cellcfg.HostFileName, nil
	}
	// an invalid spelling is never a configured Cell (and never reaches a
	// path): the Host's registry has no such row, so its typed refusal is
	// the answer here too
	if verr := cellcfg.ValidName(res.Profile); verr != nil {
		return nil, "", &api.Error{Code: api.ErrDaemonNotFound, Detail: cellcfg.UnknownProfileDetail(res.Profile, dir)}
	}
	host, err := LoadFileConfig(hostPath)
	if err != nil {
		return nil, "", err
	}
	path := filepath.Join(dir, cellcfg.CellFileName(res.Profile))
	cfg, err := LoadCellFile(host, path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, "", &api.Error{Code: api.ErrDaemonNotFound, Detail: cellcfg.UnknownProfileDetail(res.Profile, dir)}
	}
	if err != nil {
		return nil, "", err
	}
	return cfg.Mapping, filepath.Base(path), nil
}

// candidateCells answers the Cells an over-every-Cell verb (queue without
// --project, msg contacts, task list, the --cwd reads) iterates: the
// candidates of an ambiguous cwd resolution — a directory several Cells
// map, with no project named (polyforge#291) — sorted by profile. nil
// when the invocation resolves one Cell, cannot resolve at all (the
// caller then meets the refusal), or runs in a step or task.
func (ctx *Context) candidateCells() []string {
	if ctx.Step != "" || ctx.Task != "" {
		return nil
	}
	ctx.cellProfile()
	if ctx.resolveErr == nil || ctx.ambiguity == nil {
		return nil
	}
	var out []string
	for _, c := range ctx.ambiguity.Candidates {
		out = append(out, c.Profile)
	}
	return out
}

// forCell answers a copy of the invocation routed to one Cell, the way
// --profile routes it: every client it builds carries that Cell.
func (ctx *Context) forCell(profile string) *Context {
	c := *ctx
	c.FlagProfile = profile
	c.resolved = &Resolution{Profile: profile, Source: ProfileSourceFlag}
	c.resolveErr, c.ambiguity = nil, nil
	return &c
}

// dirCandidates answers the Cells whose workspace is dir or one of its
// ancestors, for the --cwd reads of an invocation that names no Cell
// itself (no --profile, PF_PROFILE or --config, not in a step or task):
// two or more is a directory several Cells map (polyforge#291), which
// those reads answer over as a union naming each project's Cell. The
// Host's effective index, else the files on disk (these reads work with
// the daemon down); nil when neither can be read.
func (ctx *Context) dirCandidates(dir string) []cellcfg.CwdCandidate {
	if ctx.explicitProfile() || ctx.ConfigPath != "" || ctx.Step != "" || ctx.Task != "" {
		return nil
	}
	idx, err := ctx.hostIndex()
	if err != nil {
		set, lerr := LoadHostSet("")
		if lerr != nil {
			return nil
		}
		idx = set.DiskIndex()
	}
	return cellcfg.Candidates(idx, dir)
}
