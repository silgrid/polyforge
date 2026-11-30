package cellcfg

import (
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// NormalizeServer answers the one comparable spelling of an AIHub base URL:
// scheme://host:port, lowercase, the default port made explicit, no path
// and no trailing slash. Two Cells whose normalized servers are equal share
// an identity domain, which is refused.
func NormalizeServer(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", fmt.Errorf("server is empty")
	}
	u, err := url.Parse(s)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", fmt.Errorf("server %q is not an absolute http(s) URL", raw)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", fmt.Errorf("server %q is not an http(s) URL", raw)
	}
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	if port == "" {
		port = "80"
		if scheme == "https" {
			port = "443"
		}
	}
	return scheme + "://" + host + ":" + port, nil
}

// Party is one Cell's identity-domain facts the conflict rules compare.
type Party struct {
	Profile    string
	Server     string              // raw server (normalized here)
	Workspaces []WorkspaceProjects // mapped workspaces and their projects
}

// WorkspaceProjects is one mapped workspace path and the projects the Cell
// maps there.
type WorkspaceProjects struct {
	Path     string
	Projects []string
}

// ResolvePath answers a workspace path's physical absolute spelling
// (symlinks resolved when the path exists, cleaned otherwise), so two
// spellings of one directory compare equal.
func ResolvePath(p string) string {
	abs, err := filepath.Abs(p)
	if err != nil {
		abs = filepath.Clean(p)
	}
	if real, err := filepath.EvalSymlinks(abs); err == nil {
		return real
	}
	return abs
}

// Nested reports whether one of a and b (physical paths) is the other's
// strict ancestor. Equal paths are not nested: one directory may be a
// workspace of several Cells (polyforge#291), each mapping its own
// projects there.
func Nested(a, b string) bool {
	if a == b {
		return false
	}
	sep := string(os.PathSeparator)
	return strings.HasPrefix(a, strings.TrimSuffix(b, sep)+sep) || strings.HasPrefix(b, strings.TrimSuffix(a, sep)+sep)
}

// Conflicts applies the conflict rules to the default Cell (the baseline)
// and the named Cells. It answers profile → reason for every invalid named
// Cell; the default Cell is never invalidated here (it is the baseline).
// The answer does not depend on the order of named: every party of a
// conflict between named Cells is invalid, and a named Cell conflicting
// with the default is invalid.
//
// Two Cells conflict when they share an AIHub server, when a workspace of
// one is a strict ancestor of a workspace of the other, or when one
// directory (symlinks resolved) is a workspace of both and both map one
// project there: a capsule is named by its project alone, so (directory,
// project) must name exactly one Cell. One directory mapped by several
// Cells with disjoint projects is valid.
func Conflicts(def *Party, named []Party) map[string]string {
	out := map[string]string{}
	type norm struct {
		server string
		ws     []WorkspaceProjects
	}
	n := func(p Party) norm {
		s, err := NormalizeServer(p.Server)
		if err != nil {
			s = ""
		}
		return norm{s, resolveWorkspaces(p.Workspaces)}
	}
	add := func(profile, reason string) {
		if prev, ok := out[profile]; ok {
			if strings.Contains(prev, reason) {
				return
			}
			out[profile] = prev + "; " + reason
			return
		}
		out[profile] = reason
	}
	conflict := func(a, b norm) string {
		if a.server != "" && a.server == b.server {
			return "same AIHub server " + a.server
		}
		if why := ClashReasons(clashes(a.ws, b.ws)); len(why) > 0 {
			return why[0]
		}
		return ""
	}
	sorted := append([]Party(nil), named...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].Profile < sorted[j].Profile })
	norms := make([]norm, len(sorted))
	for i, p := range sorted {
		norms[i] = n(p)
	}
	if def != nil {
		dn := n(*def)
		for i, p := range sorted {
			if why := conflict(norms[i], dn); why != "" {
				add(p.Profile, "conflicts with the default Cell: "+why)
			}
		}
	}
	for i := range sorted {
		for j := i + 1; j < len(sorted); j++ {
			if why := conflict(norms[i], norms[j]); why != "" {
				add(sorted[i].Profile, fmt.Sprintf("conflicts with Cell %s: %s", sorted[j].Profile, why))
				add(sorted[j].Profile, fmt.Sprintf("conflicts with Cell %s: %s", sorted[i].Profile, why))
			}
		}
	}
	return out
}

// Clash is one workspace conflict between two Cells' mappings (physical
// paths): Path is a workspace of the one Cell and Other a workspace of the
// other. Equal paths clash on Project, a project both Cells map in that
// directory (one Clash per shared project); unequal paths clash because
// one is the other's strict ancestor (Project "").
type Clash struct {
	Path, Other, Project string
}

// WorkspaceClashes answers every workspace conflict between two Cells'
// mappings — the workspace rules Conflicts applies, symlinks resolved — in
// a's then b's declaration order. A Cell writing its mapping compares the
// clashes its new mapping has with every other Cell against the ones its
// old mapping had: only a clash the write adds is the write's refusal.
func WorkspaceClashes(a, b []WorkspaceProjects) []Clash {
	return clashes(resolveWorkspaces(a), resolveWorkspaces(b))
}

// ClashReasons renders clashes as conflict reasons: one per pair of
// workspaces, a shared directory's projects joined, in first-seen order.
func ClashReasons(cs []Clash) []string {
	var out []string
	at := map[[2]string]int{}
	var projects [][]string
	for _, c := range cs {
		k := [2]string{c.Path, c.Other}
		i, ok := at[k]
		if !ok {
			i = len(out)
			at[k] = i
			out = append(out, "")
			projects = append(projects, nil)
		}
		if c.Project != "" {
			projects[i] = append(projects[i], c.Project)
		}
		if c.Path == c.Other {
			out[i] = fmt.Sprintf("workspace %s maps project(s) %s in both Cells (a directory's project names one Cell)", c.Path, strings.Join(projects[i], ", "))
		} else {
			out[i] = fmt.Sprintf("workspace %s overlaps %s", c.Path, c.Other)
		}
	}
	return out
}

// resolveWorkspaces answers the workspaces with their physical paths.
func resolveWorkspaces(in []WorkspaceProjects) []WorkspaceProjects {
	out := make([]WorkspaceProjects, 0, len(in))
	for _, w := range in {
		out = append(out, WorkspaceProjects{Path: ResolvePath(w.Path), Projects: w.Projects})
	}
	return out
}

// clashes is WorkspaceClashes over physical paths: one directory both map
// clashes on every shared project, a strict ancestor across Cells clashes
// whatever its projects.
func clashes(a, b []WorkspaceProjects) []Clash {
	var out []Clash
	for _, x := range a {
		for _, y := range b {
			if x.Path == y.Path {
				for _, p := range sharedProjects(x.Projects, y.Projects) {
					out = append(out, Clash{Path: x.Path, Other: y.Path, Project: p})
				}
				continue
			}
			if Nested(x.Path, y.Path) {
				out = append(out, Clash{Path: x.Path, Other: y.Path})
			}
		}
	}
	return out
}

// sharedProjects answers the projects both lists carry, in a's order.
func sharedProjects(a, b []string) []string {
	var out []string
	for _, p := range a {
		for _, q := range b {
			if p == q {
				out = append(out, p)
				break
			}
		}
	}
	return out
}
