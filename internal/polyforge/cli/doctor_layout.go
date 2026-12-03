package cli

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/silgrid/polyforge/internal/polyforge/cellcfg"
	"github.com/silgrid/polyforge/internal/polyforge/components"
	"github.com/silgrid/polyforge/internal/polyforge/supervisor"
)

// doctor_layout.go: the install-layout half of the harness family plus
// the daemon supervision and prerequisites checks.
//
//   - pi / claude install layout: pi references the machine's current
//     release root as a package — the image's components volume
//     (/components/current, polyforge#175) or tools/install.sh's
//     <data-dir>/release/current on a host — and ~/.claude/skills/polyforge
//     is a symlink into it — or, in the workstation's Bundle layout, a
//     symlink to the station skill of the Bundle release this pf runs
//     from (<release>/station/skills/polyforge beside <release>/bin/pf,
//     linked by the workstation at its start); pi passes the same
//     station skill linked at <pi agent dir>/skills/polyforge (the v0.3
//     workstation registers no pi package, piBundleSkillLink); anything
//     else warns with the fix. Inside
//     the image the pre-#162 data-dir release layout is refused with a
//     migration note (never bridged), and no fix names tools/install.sh
//     — no image runs it.
//   - v1 harness leftovers: v1 polyforge artifacts still hooked into pi
//     or Claude Code warn with backup-first cleanup commands; the doctor
//     never removes anything. Migration hygiene only: removed at v3.0
//     (decision 2026-10-16 G18) — delete docChV1Leftovers, the v1* vars
//     and their check then.
//   - daemon supervision: a live daemon under the tmux restart loop (or
//     an active systemd unit) passes, an unsupervised one warns with the
//     fix; a dead daemon is the "daemon socket" fail.
//   - prerequisites: the five tools the setup path needs (gh, curl,
//     python3, tmux, git) reported by LookPath — MISSING ones are named
//     with what to obtain; the check is warn-only (never fails, installs
//     nothing), so a host with every daemon check green is not made
//     "failing" by an absent developer tool.
//
// Like the display checks these never fail: pass, warn or skip.

const (
	docChClaudeLayout = "claude install layout"
	docChPiLayout     = "pi install layout"
	docChV1Leftovers  = "v1 harness leftovers"
	docChSupervision  = "daemon supervision"
)

// prerequisiteHints is the one place stating what a missing setup tool
// is obtained from, per OS (macOS line first — the darwin hosts are new
// territory).
var prerequisiteHints = map[string]string{
	"gh":      "macOS: brew install gh   |  Linux: apt install gh   (then: gh auth login)",
	"curl":    "macOS: xcode-select --install  |  Linux: apt install curl",
	"python3": "macOS: xcode-select --install  |  Linux: apt install python3",
	"tmux":    "macOS: brew install tmux  |  Linux: apt install tmux",
	"git":     "macOS: xcode-select --install  |  Linux: apt install git",
}

// prerequisiteOrder keeps the report's tool list stable.
var prerequisiteOrder = []string{"gh", "curl", "python3", "tmux", "git"}

// prerequisitesCheck reports the setup tools' presence on PATH —
// warn-only: every missing one is named with what to obtain, never a
// fail, and the doctor never installs anything. Under the container
// supervisor tmux is not required (polyforge#160, Q7): `pf supervise`
// watches the daemon, and the container image carries no tmux.
func prerequisitesCheck(lookPath func(string) (string, error), containerSupervised bool) doctorCheck {
	var missing []string
	for _, tool := range prerequisiteOrder {
		// polyforge#160, Q7: the container supervisor replaces the tmux
		// loop, and the container image carries no tmux — under it tmux is
		// not a required tool.
		if tool == "tmux" && containerSupervised {
			continue
		}
		if _, err := lookPath(tool); err != nil {
			missing = append(missing, tool+" — "+prerequisiteHints[tool])
		}
	}
	if len(missing) == 0 {
		detail := "all five setup tools on PATH: " + strings.Join(prerequisiteOrder, ", ")
		if containerSupervised {
			detail = "every required setup tool on PATH — tmux is not required under the container supervisor (`pf supervise`): " + strings.Join([]string{"gh", "curl", "python3", "git"}, ", ")
		}
		return doctorCheck{Name: docChPrereqs, Status: "pass", Detail: detail}
	}
	return doctorCheck{Name: docChPrereqs, Status: "warn",
		Detail: "missing (checked and reported; the doctor never installs anything): " + strings.Join(missing, "; ")}
}

// v1ClaudeSkills are the v1 Claude Code skills (archive/00-architecture.md §11.1).
var v1ClaudeSkills = []string{
	"using-polyforge", "pf-spec", "pf-plan", "pf-retro", "pf-crystallize", "pf-revise",
	"pf-project", "pf-user", "pf-sync", "pf-release", "pf-init", "pf-doctor", "pf-update",
}

// v1ExtFileRe matches a settings-listed v1 bridge extension file.
var v1ExtFileRe = regexp.MustCompile(`(^|/)polyforge/index\.(js|ts)$`)

// releaseCurrent is the root every consumer resolves current through
// (polyforge#175's one component-root convention): the workstation
// image's components volume (/components/current), or the host
// installer's release checkout (<data-dir>/release/current).
func releaseCurrent(home string) string {
	return currentRoot(DataDir(home))
}

// legacyDataRelease answers whether dataDir still carries the pre-#162
// component layout (#161's data-volume shape: release/<ver> with a
// current symlink inside) — the layout the install transaction refuses
// (fail-closed) and no doctor row ever bridges. Inside the image it is
// the machine's real finding, so the layout rows report it with the
// migration note instead of their generic hint.
func legacyDataRelease(dataDir string) bool {
	_, err := os.Lstat(filepath.Join(dataDir, components.LegacyReleaseDirname))
	return err == nil
}

// v1PkgOwnerRepoHashes pins the pi package sources that shipped the v1
// harness, by sha256 of their lower-cased owner/repo segment. The
// owner/repo itself is deliberately absent from this public tree
// (polyforge#262, the pi#123/#124 pattern); regenerate a pin with:
//
//	printf '%s' '<owner>/<repo>' | tr 'A-Z' 'a-z' | sha256sum
var v1PkgOwnerRepoHashes = []string{
	"3c2f85499b7921aebf05fe8613400bf245fb2191825aee0c77d73a7b8feef16a", // the v1 harness repo (1.1.x history)
}

// ownerRepoKey normalizes a pi package source to its lower-cased
// "owner/repo" segment: a trailing @version and .git are dropped, an
// scp-style user@host is skipped, and the last two path components are
// kept. "" when the source carries fewer than two.
func ownerRepoKey(src string) string {
	s := strings.TrimSpace(src)
	if i := strings.LastIndex(s, "@"); i > strings.LastIndexAny(s, "/:") {
		s = s[:i] // drop a @version suffix, not the user@ of an scp URL
	}
	s = strings.ReplaceAll(s, ":", "/")
	s = strings.TrimSuffix(s, ".git")
	s = strings.Trim(s, "/")
	parts := strings.Split(s, "/")
	if len(parts) < 2 {
		return ""
	}
	return strings.ToLower(parts[len(parts)-2] + "/" + parts[len(parts)-1])
}

// v1PkgKnownSource reports whether src names a pinned v1 pi package
// source (compared by sha256 of its lower-cased owner/repo segment).
func v1PkgKnownSource(src string) bool {
	key := ownerRepoKey(src)
	if key == "" {
		return false
	}
	digest := fmt.Sprintf("%x", sha256.Sum256([]byte(key)))
	for _, pin := range v1PkgOwnerRepoHashes {
		if pin == digest {
			return true
		}
	}
	return false
}

// v1PkgSource reports whether a pi settings `packages` source is a v1
// harness leftover: it either pins to a known v1 source (by hashed
// owner/repo, so the literal never enters the tree) or names polyforge —
// the generalized name rule — except the release checkout tools/install.sh
// manages (whose path itself contains polyforge) and the v2 public-repo
// clone (the pi install layout check already owns that git entry with the
// right fix). The settings `extensions` arm deliberately does not use this
// rule: a v2 extension path always contains polyforge
// (skills/polyforge/extensions/pf-chat.ts), so it would flag the supported
// v2 progress-display extension that piDisplayCheck passes; only a pinned
// v1 source or the v1 bridge file name (v1ExtFileRe) warns there.
func v1PkgSource(src, agentDir, home string) bool {
	if v1PkgKnownSource(src) {
		return true
	}
	if !strings.Contains(strings.ToLower(src), "polyforge") {
		return false
	}
	if polyforgePkgRe.MatchString(src) {
		return false
	}
	if lp := piLocalPath(src, agentDir, home); lp != "" && lp == filepath.Clean(releaseCurrent(home)) {
		return false
	}
	return true
}

// piSettings is the slice of pi's settings.json the doctor reads.
type piSettings struct {
	Packages   []json.RawMessage `json:"packages"`
	Extensions []any             `json:"extensions"`
}

// readPiSettings loads <agentDir>/settings.json (exists=false when absent).
func readPiSettings(agentDir string) (cfg piSettings, exists bool, err error) {
	exists, err = readJSONFile(filepath.Join(agentDir, "settings.json"), &cfg)
	return cfg, exists, err
}

// readJSONFile decodes a harness settings file into v: exists=false when
// it is absent; a read error as is; a parse error naming the file.
func readJSONFile(path string, v any) (exists bool, err error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return true, err
	}
	if err := json.Unmarshal(raw, v); err != nil {
		return true, fmt.Errorf("%s does not parse as a settings object: %v", path, err)
	}
	return true, nil
}

// notSetUp answers the skip detail when a harness's dir is absent.
func notSetUp(dir, harness string) (string, bool) {
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		return "no " + dir + ": " + harness + " is not set up here", true
	}
	return "", false
}

// pkgSource answers a packages entry's source (a string, or an object's
// "source").
func pkgSource(p json.RawMessage) string {
	var s string
	if json.Unmarshal(p, &s) == nil {
		return s
	}
	var o struct {
		Source string `json:"source"`
	}
	_ = json.Unmarshal(p, &o)
	return o.Source
}

// piLocalPath resolves a pi package source that is a local path the way
// pi does (`~` → home, relative → from the settings file's dir); "" for
// npm/git/url sources.
func piLocalPath(src, agentDir, home string) string {
	s := strings.TrimSpace(src)
	switch {
	case s == "", strings.HasPrefix(s, "npm:"), strings.HasPrefix(s, "git:"),
		strings.Contains(s, "://"), strings.HasPrefix(s, "git@"), strings.HasPrefix(s, "github.com"):
		return ""
	case s == "~":
		return home
	case strings.HasPrefix(s, "~/"):
		return filepath.Join(home, s[2:])
	case filepath.IsAbs(s):
		return filepath.Clean(s)
	}
	return filepath.Join(agentDir, s)
}

// piLayoutCheck judges whether pi references polyforge the way the
// machine's layout installs it: on a host one local package entry
// naming tools/install.sh's <data-dir>/release/current, inside the
// image the components volume's current (polyforge#175).
func piLayoutCheck(agentDir, home string) doctorCheck {
	c := doctorCheck{Name: docChPiLayout}
	if skip, ok := notSetUp(agentDir, "pi"); ok {
		c.Status, c.Detail = "skip", skip
		return c
	}
	rel := releaseCurrent(home)
	image := workstationImage()
	managed := "the release tools/install.sh manages"
	fix := "re-run tools/install.sh (it writes the local package entry \"" + rel + "\" in place of a git entry)"
	if image {
		if legacyDataRelease(DataDir(home)) {
			// the #161-era data-volume layout: the install transaction
			// refuses it fail-closed (84-components-A), and no row bridges
			// it — the migration note is the machine's real answer
			c.Status, c.Detail = "warn", "the data dir "+DataDir(home)+" still carries a release/ directory — the pre-#162 layout (polyforge#161's data-volume components), refused with no bridge: migrate by hand — move or copy each complete version from <data-dir>/release/<ver> into the components volume's releases/<ver> (one current symlink at its root) — or start the components volume empty and let the first boot install the image's seed"
			return c
		}
		managed = "the components volume's current"
		fix = "the first boot installs the components volume's current from the image's seed — check " + rel
	}
	link, linkNote := piBundleSkillLink(agentDir)
	if link != "" {
		c.Status, c.Detail = "pass", link
		return c
	}
	if !image {
		fix += "; " + piBundleSkillHint(agentDir)
	}
	if linkNote != "" {
		fix = linkNote + "; " + fix
	}
	cfg, exists, err := readPiSettings(agentDir)
	if err != nil {
		c.Status, c.Detail = "warn", "cannot tell: "+err.Error()
		return c
	}
	if !exists {
		c.Status, c.Detail = "warn", "no polyforge pi package: "+filepath.Join(agentDir, "settings.json")+" does not exist — "+fix
		return c
	}
	var git, other []string
	current := false
	for _, p := range cfg.Packages {
		src := pkgSource(p)
		if polyforgePkgRe.MatchString(src) {
			git = append(git, src)
			continue
		}
		lp := piLocalPath(src, agentDir, home)
		if lp == "" {
			continue
		}
		if lp == filepath.Clean(rel) {
			current = true
		} else if _, serr := os.Stat(filepath.Join(lp, "skills", "polyforge", "SKILL.md")); serr == nil {
			other = append(other, src)
		}
	}
	switch {
	case len(git) > 0:
		c.Status, c.Detail = "warn", "pi loads polyforge from a git clone ("+strings.Join(git, ", ")+"), not "+managed+" — "+fix
	case len(other) > 0:
		c.Status, c.Detail = "warn", "pi loads polyforge from "+strings.Join(other, ", ")+", not "+managed+" ("+rel+") — "+fix
	case !current:
		c.Status, c.Detail = "warn", "no polyforge pi package in "+filepath.Join(agentDir, "settings.json")+" — "+fix
	default:
		if _, serr := os.Stat(filepath.Join(rel, "package.json")); serr != nil {
			c.Status, c.Detail = "warn", "the pi package entry names "+rel+", but no release is checked out there — "+fix
			return c
		}
		what := "the local release checkout; a release switch takes effect at the next pi session"
		if image {
			what = "the components volume's current; an upgrade switch takes effect at the next pi session"
		}
		c.Status, c.Detail = "pass", "pi package "+rel+" ("+what+")"
	}
	return c
}

// claudeLayoutCheck judges whether Claude Code's polyforge skill is the
// symlink tools/install.sh creates, or the workstation's link to the
// station skill of the Bundle release this pf runs from
// (bundleStationSkill; a pass --fix-install-layout never touches). With fix (`pf doctor
// --fix-install-layout`) a missing skill is linked and a link elsewhere
// is repointed — only ~/.claude/skills/polyforge, and only when a
// release skill exists behind the wanted target; a correct link is left
// untouched, a copied directory is never removed, and no release or pf
// binary is ever installed (that stays tools/install.sh's).
func claudeLayoutCheck(home string, fix bool) doctorCheck {
	c := doctorCheck{Name: docChClaudeLayout}
	dir := filepath.Join(home, ".claude")
	if skip, ok := notSetUp(dir, "Claude Code"); ok {
		c.Status, c.Detail = "skip", skip
		return c
	}
	want := filepath.Join(releaseCurrent(home), "skills", "polyforge")
	skill := filepath.Join(dir, "skills", "polyforge")
	_, relErr := os.Stat(filepath.Join(want, "SKILL.md"))
	image := workstationImage()
	managed := "the release tools/install.sh manages"
	install := "re-run tools/install.sh (it links " + skill + " -> " + want + ")"
	if image {
		managed = "the components volume's current"
		install = "link it to the components volume's current skill (" + want + ") — the first boot installs the volume from the image's seed"
	}
	hint := install
	if relErr == nil {
		hint += ", or run `pf doctor --fix-install-layout`"
	}
	st, err := os.Lstat(skill)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		if fix && relErr == nil {
			return linkClaudeSkill(c, skill, want, "created")
		}
		c.Status, c.Detail = "warn", "the polyforge skill is not installed for Claude Code — "+hint
	case err != nil:
		c.Status, c.Detail = "warn", "cannot tell: "+err.Error()
	case st.Mode()&os.ModeSymlink != 0:
		target, rerr := os.Readlink(skill)
		if rerr != nil {
			c.Status, c.Detail = "warn", "cannot tell: "+rerr.Error()
			return c
		}
		if !filepath.IsAbs(target) {
			target = filepath.Join(filepath.Dir(skill), target)
		}
		if bundle := bundleStationSkill(); bundle != "" && sameDir(target, bundle) {
			// the workstation's Bundle layout: never repointed by --fix-install-layout
			c.Status, c.Detail = "pass", skill+" -> "+target+" (the station skill of the workstation Bundle release this pf runs from, linked by the workstation)"
			return c
		}
		switch {
		case filepath.Clean(target) != filepath.Clean(want) && fix && relErr == nil:
			return linkClaudeSkill(c, skill, want, "repaired (it linked to "+target+")")
		case filepath.Clean(target) != filepath.Clean(want):
			c.Status, c.Detail = "warn", skill+" links to "+target+", not "+managed+" — "+hint
		case relErr != nil:
			c.Status, c.Detail = "warn", skill+" links to "+want+", but no release is checked out there — "+install
		default:
			c.Status, c.Detail = "pass", skill+" -> "+want
		}
	default:
		what := "not a link to the release"
		if image {
			what = "not a link to the components current"
		}
		c.Status, c.Detail = "warn", skill+" is a copied directory (the layout before polyforge#174), "+what+" — "+install
	}
	return c
}

// pfExecutable answers the running pf binary (a test seam).
var pfExecutable = os.Executable

// bundleStationSkill answers the station skill of the workstation Bundle
// release this pf runs from — <release>/station/skills/polyforge when the
// running binary, symlinks resolved, is <release>/bin/pf and that skill
// carries a SKILL.md — else "". A Bundle release is built from one commit:
// its bin/pf and its station skill are the same version by construction,
// so the link needs no version read (the workstation links it at every
// start, a Bundle switch moving it to the new release).
func bundleStationSkill() string {
	exe, err := pfExecutable()
	if err != nil {
		return ""
	}
	if exe, err = filepath.EvalSymlinks(exe); err != nil || filepath.Base(filepath.Dir(exe)) != "bin" {
		return ""
	}
	skill := filepath.Join(filepath.Dir(filepath.Dir(exe)), "station", "skills", "polyforge")
	if st, err := os.Stat(filepath.Join(skill, "SKILL.md")); err != nil || !st.Mode().IsRegular() {
		return ""
	}
	return skill
}

// piBundleSkillLink judges pi's user-level polyforge skill entry,
// <agentDir>/skills/polyforge — the form a v0.3 host's workstation
// installs: at every start it links that entry to the station skill of
// its Bundle release (workstation/service/session-skills.ts) and
// registers no pi package in settings.json. pass is the row's pass
// detail when the entry is a symlink resolving to the station skill of
// the Bundle release this pf runs from (bundleStationSkill); otherwise
// pass is "" and note says why an existing entry is not that form — a
// dangling link (a pruned release), a link elsewhere, an entry that is
// not a link — or is "" when there is no entry.
func piBundleSkillLink(agentDir string) (pass, note string) {
	skill := filepath.Join(agentDir, "skills", "polyforge")
	st, err := os.Lstat(skill)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return "", ""
	case err != nil:
		return "", "cannot read " + skill + ": " + err.Error()
	case st.Mode()&os.ModeSymlink == 0:
		return "", skill + " is not a link to the station skill of a workstation Bundle release"
	}
	target, err := os.Readlink(skill)
	if err != nil {
		return "", "cannot read " + skill + ": " + err.Error()
	}
	if !filepath.IsAbs(target) {
		target = filepath.Join(filepath.Dir(skill), target)
	}
	target = filepath.Clean(target)
	if _, err := os.Stat(filepath.Join(target, "SKILL.md")); err != nil {
		return "", skill + " is a dangling link (" + target + " carries no SKILL.md — a pruned Bundle release?)"
	}
	bundle := bundleStationSkill()
	if bundle == "" {
		return "", skill + " links to " + target + ", but this pf does not run from a workstation Bundle release (<release>/bin/pf)"
	}
	if !sameDir(target, bundle) {
		return "", skill + " links to " + target + ", not " + bundle + " (the station skill of the Bundle release this pf runs from)"
	}
	return skill + " -> " + target + " (the station skill of the workstation Bundle release this pf runs from, linked by the workstation at every start; pi loads it as a user skill, no pi package needed)", ""
}

// piBundleSkillHint is the v0.3 host half of the pi rows' fix: the
// workstation's own link, restored by its next start.
func piBundleSkillHint(agentDir string) string {
	return "v0.3 host: the workstation links " + filepath.Join(agentDir, "skills", "polyforge") + " to its Bundle release's station skill at every start — restart the host's workstation"
}

// sameDir answers whether two paths name one directory, symlinks
// resolved (a path that cannot be resolved is compared as written).
func sameDir(a, b string) bool {
	if ra, err := filepath.EvalSymlinks(a); err == nil {
		a = ra
	}
	if rb, err := filepath.EvalSymlinks(b); err == nil {
		b = rb
	}
	return filepath.Clean(a) == filepath.Clean(b)
}

// linkClaudeSkill points skill at want: a temp link in the same
// directory renamed over skill, so an interrupted run leaves the old
// entry or the new link, never a half-written one (a leftover temp link
// is replaced by the next run).
func linkClaudeSkill(c doctorCheck, skill, want, how string) doctorCheck {
	parent := filepath.Dir(skill)
	tmp := filepath.Join(parent, ".polyforge.fix-install-layout.tmp")
	err := os.MkdirAll(parent, 0o755)
	if err == nil {
		if rerr := os.Remove(tmp); rerr != nil && !errors.Is(rerr, fs.ErrNotExist) {
			err = rerr
		}
	}
	if err == nil {
		err = os.Symlink(want, tmp)
	}
	if err == nil {
		if err = os.Rename(tmp, skill); err != nil {
			os.Remove(tmp)
		}
	}
	if err != nil {
		c.Status, c.Detail = "warn", "cannot link "+skill+" -> "+want+": "+err.Error()+" — re-run tools/install.sh"
		return c
	}
	c.Status, c.Detail = "pass", skill+" -> "+want+" ("+how+" by --fix-install-layout)"
	return c
}

// v1LeftoversCheck finds v1 polyforge artifacts still installed in a
// harness and prints backup-first cleanup commands.
func v1LeftoversCheck(home, agentDir string) doctorCheck {
	c := doctorCheck{Name: docChV1Leftovers}
	var found, cmds, manual []string
	backup := `B="$HOME/polyforge-v1-backup-$(date +%Y%m%d%H%M%S)"; mkdir -p "$B"`
	cmds = append(cmds, backup)

	// pi: settings packages / extensions, the auto-loaded extension dir
	if cfg, exists, err := readPiSettings(agentDir); exists && err == nil {
		settings := filepath.Join(agentDir, "settings.json")
		var piCmds []string
		for _, p := range cfg.Packages {
			if src := pkgSource(p); v1PkgSource(src, agentDir, home) {
				found = append(found, "pi package "+src)
				piCmds = append(piCmds, "pi remove "+shellQuote(src))
			}
		}
		for _, x := range cfg.Extensions {
			if e, ok := x.(string); ok && (v1PkgKnownSource(e) || v1ExtFileRe.MatchString(e)) {
				found = append(found, "pi settings extension "+e)
				manual = append(manual, "delete the extensions entry "+e+" from "+settings)
			}
		}
		if len(piCmds) > 0 || len(manual) > 0 {
			cmds = append(cmds, "cp -a "+shellQuote(settings)+` "$B/pi-settings.json"`)
			cmds = append(cmds, piCmds...)
		}
	}
	for _, name := range []string{"polyforge", "polyforge.ts", "polyforge.js"} {
		p := filepath.Join(agentDir, "extensions", name)
		if _, err := os.Lstat(p); err == nil {
			found = append(found, "pi auto-loaded extension "+p)
			cmds = append(cmds, "mv "+shellQuote(p)+` "$B/pi-extension-`+name+`"`)
		}
	}

	// Claude Code: v1 skills and plugins
	claude := filepath.Join(home, ".claude")
	for _, name := range v1ClaudeSkills {
		p := filepath.Join(claude, "skills", name)
		if _, err := os.Lstat(p); err == nil {
			found = append(found, "claude skill "+p)
			cmds = append(cmds, "mv "+shellQuote(p)+` "$B/claude-skill-`+name+`"`)
		}
	}
	plugins := v1ClaudePlugins(claude)
	if len(plugins) > 0 {
		cmds = append(cmds,
			"{ cp -a "+shellQuote(filepath.Join(claude, "plugins", "installed_plugins.json"))+` "$B/" 2>/dev/null || true; }`,
			"{ cp -a "+shellQuote(filepath.Join(claude, "settings.json"))+` "$B/claude-settings.json" 2>/dev/null || true; }`)
		for _, p := range plugins {
			found = append(found, "claude plugin "+p)
			cmds = append(cmds, "claude plugin uninstall "+shellQuote(p))
		}
	}
	if len(found) == 0 {
		c.Status, c.Detail = "pass", "no v1 polyforge artifacts in the pi or Claude Code setup"
		return c
	}
	c.Status = "warn"
	c.Detail = "v1 polyforge artifacts are still installed (" + strings.Join(found, "; ") +
		") — they hook the same session events as the v2 adapters; remove them (backup first, then restart the harness sessions): " +
		strings.Join(cmds, " && ")
	if len(manual) > 0 {
		c.Detail += " — then, by hand (the settings file is backed up in $B): " + strings.Join(manual, "; ")
	}
	return c
}

// v1ClaudePlugins answers the installed Claude Code plugins that belong
// to v1 polyforge — a plugin named polyforge, from any marketplace.
func v1ClaudePlugins(claudeDir string) []string {
	seen := map[string]bool{}
	match := func(key string) {
		name, _, _ := strings.Cut(key, "@")
		if name == "polyforge" {
			seen[key] = true
		}
	}
	var installed struct {
		Plugins map[string]json.RawMessage `json:"plugins"`
	}
	var settings struct {
		EnabledPlugins map[string]json.RawMessage `json:"enabledPlugins"`
	}
	if _, err := readJSONFile(filepath.Join(claudeDir, "plugins", "installed_plugins.json"), &installed); err != nil {
		installed.Plugins = nil
	}
	if _, err := readJSONFile(filepath.Join(claudeDir, "settings.json"), &settings); err != nil {
		settings.EnabledPlugins = nil
	}
	for _, m := range []map[string]json.RawMessage{installed.Plugins, settings.EnabledPlugins} {
		for k := range m {
			match(k)
		}
	}
	out := make([]string, 0, len(seen))
	for k := range seen {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// shellQuote single-quotes s for a copy-paste command.
func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// ensureFixCommand restarts an unsupervised live daemon under the loop:
// a graceful stop (running jobs are checkpointed), wait until the socket
// is quiet AND the daemon released its data-dir lock (the process is
// really gone — the same test tools/install.sh's daemon_running uses),
// then ensure.
func ensureFixCommand(home string) string {
	lock := shellQuote(filepath.Join(DataDir(home), "daemon.lock"))
	return "pf ops shutdown && while pf ops status >/dev/null 2>&1 || ! flock -n " + lock + " true; do sleep 2; done; pf daemon ensure"
}

// supervisionCheck judges whether a live daemon is supervised.
// daemonEnvNames are the daemon's environment variable names (GET
// /status reports names only) — a daemon the container supervisor
// started carries the supervision marker among them.
func supervisionCheck(daemonUp bool, daemonEnvNames []string) (c doctorCheck) {
	c = doctorCheck{Name: docChSupervision}
	home, _ := os.UserHomeDir()
	fix := ensureFixCommand(home)
	// The data dir's cell layout rides this row (no new row):
	// a pre-Cell dir the daemon refuses, or a pre-migration copy kept after
	// the rollback window closed.
	layoutWarn, layoutNote := cellLayoutNote(DataDir(home))
	if !daemonUp {
		if layoutWarn {
			c.Status, c.Detail = "warn", layoutNote
			return c
		}
		c.Status, c.Detail = "skip", "not run: the daemon does not answer — start it: pf daemon ensure"
		return c
	}
	defer func() {
		if layoutWarn {
			c.Status, c.Detail = "warn", c.Detail+" — "+layoutNote
		}
	}()
	// polyforge#160: a daemon the container supervisor started is
	// supervised — the container's `pf supervise` restarts a crash and
	// forwards the stop. The judgment is the one helper both rows share
	// (r1#2), so a tmux-started daemon inside a container keeps its
	// own, correct pass verdict and detail.
	if containerSupervisedDaemon(daemonUp, daemonEnvNames) {
		c.Status, c.Detail = "pass", "the daemon runs under the container supervisor (`pf supervise`: a crash is restarted, a stop signal is forwarded and the daemon shuts down within the container's grace)"
		return c
	}
	loop, err := supervisor.LoopRunning()
	switch {
	case loop:
		c.Status, c.Detail = "pass", "the daemon runs under the restart loop in tmux session "+supervisor.SessionName+" (a crash is restarted within ~5s; after a reboot the next harness session runs pf daemon ensure)"
	case supervisor.SystemdActive():
		c.Status, c.Detail = "pass", "systemd unit "+supervisor.SystemdUnit+" is active"
	case errors.Is(err, supervisor.ErrNoTmux):
		c.Status, c.Detail = "warn", "the daemon runs without supervision and tmux is not installed: a crash is not restarted — install tmux, then: "+fix
	default:
		c.Status, c.Detail = "warn", "the daemon runs without supervision (no tmux session "+supervisor.SessionName+", no active "+supervisor.SystemdUnit+"): a crash is not restarted — restart it under the loop (graceful; running jobs are checkpointed first): "+fix
	}
	return c
}

// cellLayoutNote reports the data dir's cell-layout warning (warn=false:
// nothing to say): a pre-Cell dir the runtime refuses, or the untouched
// pre-migration copy still kept in the root after a Host served the new
// layout (the rollback window is closed; the copy is stale).
func cellLayoutNote(dataDir string) (bool, string) {
	if _, err := cellcfg.CheckLayout(dataDir); err != nil {
		return true, err.Error()
	}
	old := cellcfg.OldLayoutItems(dataDir)
	if len(old) == 0 {
		return false, ""
	}
	marker := filepath.Join(cellcfg.CellDir(dataDir, cellcfg.DefaultProfile), cellcfg.AcceptedWorkMarker)
	if _, err := os.Stat(marker); err != nil {
		return false, "" // inside the rollback window the copy is the rollback source
	}
	return true, fmt.Sprintf("the pre-migration copy (%s in %s) is stale: the Host served the cell layout, so `pf migrate cell-layout --rollback` is refused — keep a backup of it if you want one, then remove those root items", strings.Join(old, ", "), dataDir)
}

// containerSupervisedDaemon answers the one judgment both the
// supervision row and the prerequisites row make (polyforge#160): a
// live daemon, inside a container, whose environment carries the
// supervision marker, and NO tmux loop or systemd unit answering first
// (GET /status reports environment NAMES only, so a tmux-started daemon
// inside a container keeps its own verdict and is never read as
// container-supervised).
func containerSupervisedDaemon(daemonUp bool, daemonEnvNames []string) bool {
	if !daemonUp || !supervisor.InContainer() || !envNamesCarry(daemonEnvNames) {
		return false
	}
	if loop, _ := supervisor.LoopRunning(); loop {
		return false
	}
	return !supervisor.SystemdActive()
}

// envNamesCarry answers whether the daemon's environment variable names
// (GET /status reports names only) include the supervision marker — the
// one fact both the tmux loop and `pf supervise` stamp on the daemon.
func envNamesCarry(names []string) bool {
	for _, n := range names {
		if n == supervisor.MarkerEnv {
			return true
		}
	}
	return false
}
