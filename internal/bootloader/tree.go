package bootloader

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"unicode/utf8"
)

var errLayout = failure("release-layout-invalid")

func checkName(name string) error {
	if !utf8.ValidString(name) || name == "." || name == ".." {
		return errLayout
	}
	for i := 0; i < len(name); i++ {
		if name[i] < 0x20 || name[i] == 0x7f {
			return errLayout
		}
	}
	return nil
}

// treeManifest is the pf-tree-v1 manifest of dir/root (§I2.3): one line per
// regular file, sorted by the path's bytes.
func treeManifest(dir, root string) ([]byte, error) {
	type file struct {
		path, abs string
		exec      bool
	}
	var files []file
	var walk func(abs, rel string) error
	walk = func(abs, rel string) error {
		entries, err := os.ReadDir(abs)
		if err != nil {
			return errLayout
		}
		for _, entry := range entries {
			name := entry.Name()
			if err := checkName(name); err != nil {
				return err
			}
			child := filepath.Join(abs, name)
			info, err := os.Lstat(child)
			if err != nil {
				return errLayout
			}
			switch {
			case info.IsDir():
				if err := walk(child, rel+"/"+name); err != nil {
					return err
				}
			case info.Mode().IsRegular():
				files = append(files, file{rel + "/" + name, child, info.Mode().Perm()&0o111 != 0})
			default:
				return errLayout
			}
		}
		return nil
	}
	top, err := os.Lstat(filepath.Join(dir, root))
	if err != nil || !top.IsDir() {
		return nil, errLayout
	}
	if err := walk(filepath.Join(dir, root), root); err != nil {
		return nil, err
	}
	sort.Slice(files, func(i, j int) bool { return files[i].path < files[j].path })
	var out bytes.Buffer
	for _, f := range files {
		h := sha256.New()
		in, err := os.Open(f.abs)
		if err != nil {
			return nil, errLayout
		}
		n, err := io.Copy(h, in)
		in.Close()
		if err != nil {
			return nil, errLayout
		}
		mark := "-"
		if f.exec {
			mark = "x"
		}
		fmt.Fprintf(&out, "%s %s %d %s\n", hex.EncodeToString(h.Sum(nil)), mark, n, f.path)
	}
	return out.Bytes(), nil
}

func treeDigest(dir, root string) (string, error) {
	m, err := treeManifest(dir, root)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(m)
	return hex.EncodeToString(sum[:]), nil
}

// releaseTrees checks the layout of §I2.1 (.release.json optional) and answers the
// component trees.
func releaseTrees(dir string) (map[string]string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, errLayout
	}
	allowed := map[string]bool{".release.json": true}
	for _, c := range components {
		allowed[c.root] = true
	}
	for _, e := range entries {
		if !allowed[e.Name()] {
			return nil, errLayout
		}
		if e.Name() == ".release.json" {
			if info, err := os.Lstat(filepath.Join(dir, e.Name())); err != nil || !info.Mode().IsRegular() {
				return nil, errLayout
			}
		}
	}
	trees := map[string]string{}
	for _, c := range components {
		if trees[c.name], err = treeDigest(dir, c.root); err != nil {
			return nil, err
		}
	}
	bin, err := os.ReadDir(filepath.Join(dir, "bin"))
	if err != nil || len(bin) != 2 || bin[0].Name() != "pf" || bin[1].Name() != "pf.mjs" || !bin[0].Type().IsRegular() ||
		!bin[1].Type().IsRegular() {
		return nil, errLayout
	}
	return trees, nil
}
