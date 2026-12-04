// Command b2layoutxval is the Go side of the layout cross-implementation
// test (polyforge#286 dev.29 B2): packages/pf-core's
// test/layout-xval.test.ts builds it, feeds it a JSON request on stdin —
// a list of operations on paths inside the test's temp dir — and compares
// every answer with the TS port's answer to the same operation, in both
// directions (Go writes → TS reads, TS writes → Go reads).
//
// It calls only the exported API of internal/polyforge/workspace,
// internal/polyforge/cellcfg and internal/common/atomicfile. Every string
// in an answer is strconv.Quote'd (lossless for invalid UTF-8; the TS
// side compares goQuote of its own string). It is deleted with the Go
// engine it exercises.
package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"time"

	"github.com/silgrid/polyforge/internal/common/atomicfile"
	"github.com/silgrid/polyforge/internal/polyforge/cellcfg"
	"github.com/silgrid/polyforge/internal/polyforge/workspace"
)

// op is one requested operation; the fields an op does not use stay zero.
type op struct {
	Op        string `json:"op"`
	Path      string `json:"path"`
	Name      string `json:"name"`
	Now       string `json:"now"` // Unix nanoseconds, decimal
	Prune     bool   `json:"prune"`
	MtimeOnly bool   `json:"mtime_only"`
	Data      string `json:"data"` // base64
	Perm      uint32 `json:"perm"`
}

type request struct {
	Ops []op `json:"ops"`
}

type result map[string]any

func q(s string) string { return strconv.Quote(s) }

func qs(list []string) []string {
	out := make([]string, 0, len(list))
	for _, s := range list {
		out = append(out, q(s))
	}
	return out
}

func fail(err error) result { return result{"err": q(err.Error())} }

func nowOf(o op) (time.Time, error) {
	n, err := strconv.ParseInt(o.Now, 10, 64)
	if err != nil {
		return time.Time{}, err
	}
	return time.Unix(0, n), nil
}

func run(o op) result {
	switch o.Op {
	case "init":
		res, err := workspace.Init(o.Path)
		if err != nil {
			return fail(err)
		}
		return result{"workspace": q(res.Workspace), "scratch": q(res.Scratch), "notes_file": q(res.NotesFile), "notes_path": q(res.NotesPath)}
	case "notes":
		name, dup, err := workspace.Notes(o.Path)
		if err != nil {
			return fail(err)
		}
		return result{"name": q(name), "dup": dup}
	case "layoutSection":
		exists, has, err := workspace.LayoutSection(o.Path)
		if err != nil {
			return fail(err)
		}
		return result{"exists": exists, "has": has}
	case "layoutSectionText":
		text, exists, err := workspace.LayoutSectionText(o.Path)
		if err != nil {
			return fail(err)
		}
		return result{"text": q(text), "exists": exists}
	case "layoutBlock":
		return result{"text": q(workspace.LayoutBlock())}
	case "strayEntries":
		strays, err := workspace.StrayEntries(o.Path)
		if err != nil {
			return fail(err)
		}
		out := make([][]string, 0, len(strays))
		for _, s := range strays {
			out = append(out, []string{q(s.Path), q(s.Dest)})
		}
		return result{"strays": out}
	case "isRepoClone":
		return result{"clone": workspace.IsRepoClone(o.Path)}
	case "repoCloneDir":
		return result{"dir": q(workspace.RepoCloneDir(o.Path, o.Name))}
	case "scratch":
		now, err := nowOf(o)
		if err != nil {
			return fail(err)
		}
		if o.MtimeOnly {
			orig := workspace.ChangeTime
			workspace.ChangeTime = func(os.FileInfo) time.Time { return time.Time{} }
			defer func() { workspace.ChangeTime = orig }()
		}
		rep, err := workspace.Scratch(o.Path, now, o.Prune)
		if err != nil {
			return fail(err)
		}
		return result{"stale": qs(rep.Stale), "stray": qs(rep.Stray), "skipped": qs(rep.Skipped)}
	case "taskScratch":
		now, err := nowOf(o)
		if err != nil {
			return fail(err)
		}
		taskDir, rawDir, err := workspace.TaskScratch(o.Path, o.Name, now)
		if err != nil {
			return fail(err)
		}
		return result{"task_dir": q(taskDir), "raw_dir": q(rawDir)}
	case "readLayoutVersion":
		v, err := cellcfg.ReadLayoutVersion(o.Path)
		if err != nil {
			return fail(err)
		}
		return result{"version": q(v)}
	case "oldLayoutItems":
		return result{"items": qs(cellcfg.OldLayoutItems(o.Path))}
	case "checkLayout":
		fresh, err := cellcfg.CheckLayout(o.Path)
		if err != nil {
			return fail(err)
		}
		return result{"fresh": fresh}
	case "initLayout":
		if err := cellcfg.InitLayout(o.Path); err != nil {
			return fail(err)
		}
		return result{}
	case "cellDir":
		return result{"dir": q(cellcfg.CellDir(o.Path, o.Name))}
	case "atomicWrite":
		data, err := base64.StdEncoding.DecodeString(o.Data)
		if err != nil {
			return fail(err)
		}
		if err := atomicfile.Write(o.Path, data, os.FileMode(o.Perm)); err != nil {
			return fail(err)
		}
		return result{}
	case "readMode":
		mode, ok := atomicfile.ReadMode(o.Path)
		return result{"mode": uint32(mode), "ok": ok}
	}
	return fail(fmt.Errorf("unknown op %q", o.Op))
}

func main() {
	var req request
	if err := json.NewDecoder(os.Stdin).Decode(&req); err != nil {
		fmt.Fprintln(os.Stderr, "b2layoutxval:", err)
		os.Exit(2)
	}
	out := struct {
		Results []result `json:"results"`
	}{Results: make([]result, 0, len(req.Ops))}
	for _, o := range req.Ops {
		out.Results = append(out.Results, run(o))
	}
	if err := json.NewEncoder(os.Stdout).Encode(out); err != nil {
		fmt.Fprintln(os.Stderr, "b2layoutxval:", err)
		os.Exit(2)
	}
}
