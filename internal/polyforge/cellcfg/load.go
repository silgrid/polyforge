package cellcfg

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
)

// CellFile is one named Cell's configuration file found next to the Host
// file. NameErr is set when the file's profile is not a valid named
// profile (cli-default.toml, a bad name): that Cell is invalid, visibly.
type CellFile struct {
	Profile string
	Path    string
	NameErr error
}

// Discover lists the named Cell files in the Host file's directory, sorted
// by profile. A retired instances/ directory there is refused by name: it
// is not a configuration form.
func Discover(dir string) ([]CellFile, error) {
	if fi, err := os.Stat(filepath.Join(dir, InstancesDirName)); err == nil && fi.IsDir() {
		return nil, fmt.Errorf("%s: the %s/ directory is not a configuration form — move each instance into %s as cli-<profile>.toml and remove the directory",
			filepath.Join(dir, InstancesDirName), InstancesDirName, dir)
	}
	ents, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var out []CellFile
	for _, e := range ents {
		if e.IsDir() || e.Name() == HostFileName {
			continue
		}
		p, ok := ProfileOfFile(e.Name())
		if !ok {
			continue
		}
		out = append(out, CellFile{Profile: p, Path: filepath.Join(dir, e.Name()), NameErr: ValidNamedProfile(p)})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Profile < out[j].Profile })
	return out, nil
}

// IndexEntry is one row of the effective workspace index: a mapped
// workspace, the projects its Cell maps there, and the Cell.
type IndexEntry struct {
	Profile   string   `json:"profile"`
	Workspace string   `json:"workspace"`
	Projects  []string `json:"projects"`
}

// CwdCandidate is one Cell whose mapped workspace is a cwd or one of its
// ancestors: the deepest such workspace of the Cell and the projects the
// Cell maps in every one of them.
type CwdCandidate struct {
	Profile   string   `json:"profile"`
	Workspace string   `json:"workspace"`
	Projects  []string `json:"projects"`
}

// AmbiguousCwdError is the resolver's refusal when a cwd is a workspace of
// several Cells (one directory mapped by more than one Cell, polyforge#291)
// and the invocation's project hint picks none of them: the Cell is
// unknown, so nothing may be sent.
type AmbiguousCwdError struct {
	Cwd string
	// Project is the invocation's project hint ("" = none).
	Project    string
	Candidates []CwdCandidate
}

func (e *AmbiguousCwdError) Error() string {
	var cells []string
	for _, c := range e.Candidates {
		cells = append(cells, fmt.Sprintf("Cell %s maps %s in %s", c.Profile, projectList(c.Projects), c.Workspace))
	}
	why := "this command names no project"
	if e.Project != "" {
		why = fmt.Sprintf("project %q picks none of them", e.Project)
	}
	return fmt.Sprintf("the working directory %s is a workspace of %d Cells (%s) and %s, so the command's Cell is ambiguous and nothing was sent — name the project with --project <project> or the work item as <project>#<seq>, or name the Cell with --profile <name>",
		e.Cwd, len(e.Candidates), strings.Join(cells, "; "), why)
}

func projectList(ps []string) string {
	if len(ps) == 0 {
		return "no project"
	}
	return "project(s) " + strings.Join(ps, ", ")
}

// Candidates answers every Cell whose mapped workspace is cwd or one of
// its ancestors (both sides symlink-resolved), sorted by profile.
func Candidates(index []IndexEntry, cwd string) []CwdCandidate {
	if cwd == "" {
		return nil
	}
	c := ResolvePath(cwd)
	byProfile := map[string]*CwdCandidate{}
	depth := map[string]int{}
	var order []string
	for _, e := range index {
		w := ResolvePath(e.Workspace)
		if c != w && !isUnder(c, w) {
			continue
		}
		cand := byProfile[e.Profile]
		if cand == nil {
			cand = &CwdCandidate{Profile: e.Profile, Projects: []string{}}
			byProfile[e.Profile] = cand
			depth[e.Profile] = -1
			order = append(order, e.Profile)
		}
		if len(w) > depth[e.Profile] {
			cand.Workspace, depth[e.Profile] = e.Workspace, len(w)
		}
		for _, p := range e.Projects {
			if !slices.Contains(cand.Projects, p) {
				cand.Projects = append(cand.Projects, p)
			}
		}
	}
	sort.Strings(order)
	out := make([]CwdCandidate, 0, len(order))
	for _, p := range order {
		out = append(out, *byProfile[p])
	}
	return out
}

// MatchCwd answers the one Cell an invocation run in cwd resolves to
// (polyforge#291: a directory and a project name one Cell). The Cells
// whose mapped workspace is cwd or one of its ancestors are the
// candidates: none answers ok=false (the resolver falls through to
// default); one answers it; several (one directory mapped by more than
// one Cell) are told apart by the project hint — the candidate that maps
// project in that directory, else the one candidate that maps project in
// any of its workspaces. No hint, or a hint that picks no single
// candidate, is the *AmbiguousCwdError: never a guess, never default.
func MatchCwd(index []IndexEntry, cwd, project string) (string, bool, error) {
	cands := Candidates(index, cwd)
	switch len(cands) {
	case 0:
		return "", false, nil
	case 1:
		return cands[0].Profile, true, nil
	}
	if project != "" {
		var here, anywhere []string
		for _, c := range cands {
			if slices.Contains(c.Projects, project) {
				here = append(here, c.Profile)
			}
			for _, e := range index {
				if e.Profile == c.Profile && slices.Contains(e.Projects, project) {
					anywhere = append(anywhere, c.Profile)
					break
				}
			}
		}
		if len(here) == 1 {
			return here[0], true, nil
		}
		if len(here) == 0 && len(anywhere) == 1 {
			return anywhere[0], true, nil
		}
	}
	return "", false, &AmbiguousCwdError{Cwd: cwd, Project: project, Candidates: cands}
}

func isUnder(p, root string) bool {
	rel, err := filepath.Rel(root, p)
	if err != nil {
		return false
	}
	return rel != "." && rel != ".." && !filepath.IsAbs(rel) && !startsDotDot(rel)
}

func startsDotDot(rel string) bool {
	return len(rel) >= 3 && rel[:3] == ".."+string(os.PathSeparator)
}
