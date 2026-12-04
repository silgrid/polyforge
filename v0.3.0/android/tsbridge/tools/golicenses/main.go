// Command golicenses lists the Go modules linked into the tsbridge AAR with their license texts (plan-android §2.7.5,
// S8: the app's 开源许可 page). It asks `go list -deps` for the packages built for the target (GOOS/GOARCH, build tags)
// and adds the Go standard library and golang.org/x/mobile (gomobile's bind runtime is linked in but not imported).
// A module without a license file, or with a license it cannot name, fails the run: the list must be complete.
//
//	go run ./tools/golicenses -goos android -goarch arm64 -tags ts_omit_logtail . > licenses-go.json
package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
)

type module struct {
	Path    string
	Version string
	Dir     string
	Main    bool
	Replace *module
}

type pkg struct {
	ImportPath string
	Standard   bool
	Module     *module
}

// Entry is one line of the license page.
type Entry struct {
	Name    string `json:"name"`
	Version string `json:"version"`
	License string `json:"license"` // SPDX id
	URL     string `json:"url,omitempty"`
	Files   []File `json:"files"`
}

// File is one license-related file of a module, verbatim.
type File struct {
	Name string `json:"name"`
	Text string `json:"text"`
}

var licenseFile = regexp.MustCompile(`(?i)^(licen[cs]e|copying|notice|patents)(\.(md|txt))?$`)

func main() {
	goos := flag.String("goos", "android", "target GOOS")
	goarch := flag.String("goarch", "arm64", "target GOARCH")
	tags := flag.String("tags", "", "build tags")
	flag.Parse()
	pkgs := flag.Args()
	if len(pkgs) == 0 {
		pkgs = []string{"."}
	}
	env := append(os.Environ(), "GOOS="+*goos, "GOARCH="+*goarch, "CGO_ENABLED=1")
	args := append([]string{"list", "-deps", "-json", "-tags", *tags}, pkgs...)
	cmd := exec.Command("go", args...)
	cmd.Env = env
	cmd.Stderr = os.Stderr
	out, err := cmd.Output()
	if err != nil {
		fail("go list: %v", err)
	}
	mods := map[string]*module{}
	dec := json.NewDecoder(bytes.NewReader(out))
	for {
		var p pkg
		if err := dec.Decode(&p); err == io.EOF {
			break
		} else if err != nil {
			fail("decode: %v", err)
		}
		if p.Standard || p.Module == nil || p.Module.Main {
			continue
		}
		m := p.Module
		if m.Replace != nil {
			m = m.Replace
		}
		mods[m.Path] = m
	}
	// gomobile's runtime (golang.org/x/mobile/bind/seq) is in every AAR.
	if m := listModule(env, "golang.org/x/mobile"); m != nil {
		mods[m.Path] = m
	}
	var entries []Entry
	goroot := strings.TrimSpace(run(env, "go", "env", "GOROOT"))
	entries = append(entries, entry("Go (standard library and runtime)", strings.TrimPrefix(runtime.Version(), "go"), goroot, "https://go.dev/LICENSE"))
	names := make([]string, 0, len(mods))
	for k := range mods {
		names = append(names, k)
	}
	sort.Strings(names)
	for _, n := range names {
		m := mods[n]
		entries = append(entries, entry(m.Path, m.Version, m.Dir, "https://pkg.go.dev/"+m.Path+"@"+m.Version+"?tab=licenses"))
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", " ")
	if err := enc.Encode(map[string]any{"source": "go", "target": *goos + "/" + *goarch, "tags": *tags, "modules": entries}); err != nil {
		fail("encode: %v", err)
	}
}

func listModule(env []string, path string) *module {
	cmd := exec.Command("go", "list", "-m", "-json", path)
	cmd.Env = env
	out, err := cmd.Output()
	if err != nil {
		fail("go list -m %s: %v", path, err)
	}
	var m module
	if err := json.Unmarshal(out, &m); err != nil {
		fail("go list -m %s: %v", path, err)
	}
	if m.Replace != nil {
		return m.Replace
	}
	return &m
}

func entry(name, version, dir, url string) Entry {
	if dir == "" {
		fail("%s: module not in the module cache (go mod download)", name)
	}
	des, err := os.ReadDir(dir)
	if err != nil {
		fail("%s: %v", name, err)
	}
	e := Entry{Name: name, Version: version, URL: url}
	for _, d := range des {
		if d.IsDir() || !licenseFile.MatchString(d.Name()) {
			continue
		}
		b, err := os.ReadFile(filepath.Join(dir, d.Name()))
		if err != nil {
			fail("%s: %v", name, err)
		}
		e.Files = append(e.Files, File{Name: d.Name(), Text: string(b)})
	}
	sort.Slice(e.Files, func(i, j int) bool { return e.Files[i].Name < e.Files[j].Name })
	for _, f := range e.Files {
		if id := spdx(f.Text); id != "" && !strings.EqualFold(f.Name, "patents") {
			e.License = id
			break
		}
	}
	if e.License == "" {
		fail("%s %s: no recognizable license file in %s", name, version, dir)
	}
	return e
}

// spdx names the license of a text by its well-known wording ("" = not a license this tool knows).
func spdx(t string) string {
	n := strings.Join(strings.Fields(t), " ")
	switch {
	case strings.Contains(n, "Apache License") && strings.Contains(n, "Version 2.0"):
		return "Apache-2.0"
	case strings.Contains(n, "Mozilla Public License Version 2.0") || strings.Contains(n, "Mozilla Public License, version 2.0"):
		return "MPL-2.0"
	case strings.Contains(n, "Permission is hereby granted, free of charge"):
		return "MIT"
	case strings.Contains(n, "Permission to use, copy, modify, and/or distribute this software") ||
		strings.Contains(n, "Permission to use, copy, modify, and distribute this software for any purpose with or without fee"):
		return "ISC"
	case strings.Contains(n, "Redistribution and use in source and binary forms"):
		if strings.Contains(n, "Neither the name") || strings.Contains(n, "names of its contributors may be used") ||
			strings.Contains(n, "name of the copyright holder nor") {
			return "BSD-3-Clause"
		}
		return "BSD-2-Clause"
	}
	return ""
}

func run(env []string, name string, args ...string) string {
	cmd := exec.Command(name, args...)
	cmd.Env = env
	out, err := cmd.Output()
	if err != nil {
		fail("%s %v: %v", name, args, err)
	}
	return string(out)
}

func fail(format string, a ...any) {
	fmt.Fprintf(os.Stderr, "golicenses: "+format+"\n", a...)
	os.Exit(1)
}
