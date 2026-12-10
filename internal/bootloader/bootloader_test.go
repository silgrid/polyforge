package bootloader

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
)

// The node:test suites in apps/workstation/boot drive the built binary; these
// cover the parts every implementation shares with the others by data: the
// tree-digest vectors (CONTRACT §I2.5), the release order's shared table, the
// proxy rules and the ZIP member rules.

func repoFile(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", path))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

type vectorEntry struct {
	Type    string `json:"type"`
	Path    string `json:"path"`
	PathB64 string `json:"pathB64"`
	Text    *string
	B64     *string
	Mode    string `json:"mode"`
	Target  string `json:"target"`
}

func materialize(t *testing.T, entries []vectorEntry) string {
	t.Helper()
	base := t.TempDir()
	for _, e := range entries {
		path := filepath.Join(base, e.Path)
		if e.PathB64 != "" {
			raw, _ := base64.StdEncoding.DecodeString(e.PathB64)
			path = base + "/" + string(raw)
		} else {
			os.MkdirAll(filepath.Dir(path), 0o700)
		}
		switch e.Type {
		case "dir":
			os.MkdirAll(path, 0o700)
		case "file":
			content := []byte{}
			if e.B64 != nil {
				content, _ = base64.StdEncoding.DecodeString(*e.B64)
			} else if e.Text != nil {
				content = []byte(*e.Text)
			}
			mode, _ := strconv.ParseUint(e.Mode, 8, 32)
			if err := os.WriteFile(path, content, 0o600); err != nil {
				t.Fatal(err)
			}
			os.Chmod(path, os.FileMode(mode))
		case "symlink":
			os.Symlink(e.Target, path)
		case "fifo":
			syscall.Mkfifo(path, 0o600)
		}
	}
	return base
}

type vectors struct {
	Tree []struct {
		Name, Root, Manifest, Tree string
		Entries                    []vectorEntry
	}
	TreeErrors []struct {
		Name, Root, Error string
		Entries           []vectorEntry
	}
	Release struct {
		Entries      []vectorEntry
		Trees        map[string]string
		KeyID        string `json:"keyId"`
		PublicKeyPem string `json:"publicKeyPem"`
		ReleaseJSON  string `json:"releaseJson"`
	}
	ReleaseErrors []struct {
		Name, Error string
		Entries     []vectorEntry
	}
}

func loadVectors(t *testing.T) vectors {
	var v vectors
	if err := json.Unmarshal(repoFile(t, "apps/workstation/boot/test/vectors/vectors.json"), &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestTreeVectors(t *testing.T) {
	v := loadVectors(t)
	for _, c := range v.Tree {
		dir := materialize(t, c.Entries)
		manifest, err := treeManifest(dir, c.Root)
		if err != nil || string(manifest) != c.Manifest {
			t.Errorf("%s: manifest %q, %v", c.Name, manifest, err)
		}
		if tree, _ := treeDigest(dir, c.Root); tree != c.Tree {
			t.Errorf("%s: tree %s, want %s", c.Name, tree, c.Tree)
		}
	}
	for _, c := range v.TreeErrors {
		dir := materialize(t, c.Entries)
		if _, err := treeDigest(dir, c.Root); err == nil || err.Error() != c.Error {
			t.Errorf("%s: %v, want %s", c.Name, err, c.Error)
		}
	}
	for _, c := range v.ReleaseErrors {
		dir := materialize(t, c.Entries)
		if _, err := releaseTrees(dir); err == nil || err.Error() != c.Error {
			t.Errorf("%s: %v, want %s", c.Name, err, c.Error)
		}
	}
}

func TestReleaseVectorVerifies(t *testing.T) {
	v := loadVectors(t)
	dir := materialize(t, v.Release.Entries)
	trees, err := releaseTrees(dir)
	if err != nil {
		t.Fatal(err)
	}
	for name, tree := range v.Release.Trees {
		if trees[name] != tree {
			t.Errorf("%s: %s, want %s", name, trees[name], tree)
		}
	}
	key, ok := parsePublicKey(v.Release.PublicKeyPem)
	if !ok || keyIDFor(key, "test") != v.Release.KeyID {
		t.Fatalf("key id %s", v.Release.KeyID)
	}
	img = &image{channel: "test", keyID: v.Release.KeyID, key: key, level: Level, platform: "linux/amd64"}
	os.WriteFile(filepath.Join(dir, ".release.json"), []byte(v.Release.ReleaseJSON), 0o600)
	p, signed, err := verifyRelease(dir, "0.3.0-test.1", true)
	if err != nil || p.version != "0.3.0-test.1" || signed["runtime"] != trees["runtime"] {
		t.Fatalf("verifyRelease: %v", err)
	}
	img.level = Level - 1
	if _, _, err := verifyRelease(dir, "0.3.0-test.1", true); err == nil || err.Error() != "base-too-old" {
		t.Fatalf("a level below requires.base: %v", err)
	}
}

func TestReleaseOrderFollowsTheSharedTable(t *testing.T) {
	var table struct {
		Ordered         [][2]string
		InvalidPayloads []any
	}
	if err := json.Unmarshal(repoFile(t, "conformance/tables/release-versions.json"), &table); err != nil {
		t.Fatal(err)
	}
	for i, a := range table.Ordered {
		for j, b := range table.Ordered {
			ka, kb := parseReleaseVersion(a[0]), parseReleaseVersion(b[0])
			if ka == nil || kb == nil {
				t.Fatalf("%s or %s does not parse", a[0], b[0])
			}
			got := compareReleaseKeys(ka, kb)
			want := map[bool]int{true: -1, false: 1}[i < j]
			if i == j {
				want = 0
			}
			if got != want {
				t.Errorf("compare(%s, %s) = %d, want %d", a[0], b[0], got, want)
			}
		}
	}
	for _, v := range table.InvalidPayloads {
		if s, ok := v.(string); ok && parseReleaseVersion(s) != nil {
			t.Errorf("%q parses", s)
		}
	}
	if !newer("0.3.0-rc.4", "0.3.0-rc.4.dev.2") || newer("0.3.0-rc.4.dev.2", "0.3.0-rc.4") || !newer("1.0.0", "1.0.0-x.1") {
		t.Error("newer")
	}
}

func TestProxyRulesAreNodes(t *testing.T) {
	t.Setenv("HTTP_PROXY", "http://user:pass@127.0.0.1:3128")
	t.Setenv("http_proxy", "")
	t.Setenv("NO_PROXY", "example.com, .internal.test,*.wild.test,10.0.0.1-10.0.0.9,host:8080")
	cfg, err := proxyFor("http")
	if err != nil || cfg == nil {
		t.Fatal(err)
	}
	for target, direct := range map[string]bool{
		"http://example.com/": true, "http://a.example.com/": false, "http://internal.test/": true,
		"http://x.internal.test/": true, "http://xinternal.test/": false, "http://a.wild.test/": true,
		"http://10.0.0.5/": true, "http://10.0.0.10/": false, "http://host:8080/": true, "http://host/": false,
		"http://127.0.0.1:9/": false,
	} {
		u, _ := url.Parse(target)
		if cfg.direct(u) != direct {
			t.Errorf("%s: direct %v", target, !direct)
		}
	}
	t.Setenv("HTTP_PROXY", "socks5://127.0.0.1:1080")
	if cfg, err := proxyFor("http"); cfg != nil || err != nil {
		t.Error("a socks proxy is ignored")
	}
	t.Setenv("HTTP_PROXY", "http://bad host:1")
	if _, err := proxyFor("http"); err != errProxyInvalid {
		t.Error("an unparseable proxy is download-proxy-invalid")
	}
}

type member struct {
	name   string
	mode   uint32
	body   string
	method uint16
}

func zipOf(t *testing.T, members []member) string {
	t.Helper()
	var b bytes.Buffer
	w := zip.NewWriter(&b)
	for _, m := range members {
		h := &zip.FileHeader{Name: m.name, Method: m.method}
		h.ExternalAttrs = m.mode << 16
		f, err := w.CreateHeader(h)
		if err != nil {
			t.Fatal(err)
		}
		f.Write([]byte(m.body))
	}
	w.Close()
	path := filepath.Join(t.TempDir(), "c.zip")
	os.WriteFile(path, b.Bytes(), 0o600)
	return path
}

func TestZipMembers(t *testing.T) {
	ok := []member{{"station/", 0o40700, "", zip.Store}, {"station/a.mjs", 0o100644, "x", zip.Deflate},
		{"station/run", 0o100755, "y", zip.Deflate}}
	tree := t.TempDir()
	if err := extractZip(zipOf(t, ok), tree, "station", maxExpanded); err != nil {
		t.Fatal(err)
	}
	if info, _ := os.Stat(filepath.Join(tree, "station/run")); info.Mode().Perm() != 0o700 {
		t.Errorf("run mode %v", info.Mode())
	}
	if info, _ := os.Stat(filepath.Join(tree, "station/a.mjs")); info.Mode().Perm() != 0o600 {
		t.Errorf("a.mjs mode %v", info.Mode())
	}
	bin := []member{{"bin/pf", 0o100755, "#!/bin/sh\n", zip.Deflate}, {"bin/pf.mjs", 0o100644, "//\n", zip.Deflate}}
	if err := extractZip(zipOf(t, bin), t.TempDir(), "bin", maxExpanded); err != nil {
		t.Fatal(err)
	}
	for name, members := range map[string][]member{
		"other root":     {{"web/x", 0o100644, "x", zip.Deflate}},
		"dot-dot":        {{"station/../x", 0o100644, "x", zip.Deflate}},
		"backslash":      {{"station/a\\b", 0o100644, "x", zip.Deflate}},
		"colon":          {{"station/a:b", 0o100644, "x", zip.Deflate}},
		"symlink":        {{"station/l", 0o120777, "target", zip.Deflate}},
		"bare root file": {{"station", 0o100644, "x", zip.Deflate}},
		"bin other":      {{"bin/pf2", 0o100755, "x", zip.Deflate}},
		"bin directory":  {{"bin/pf/", 0o40700, "", zip.Store}},
		"duplicate":      {{"station/a", 0o100644, "x", zip.Deflate}, {"station/a", 0o100644, "y", zip.Deflate}},
		"control byte":   {{"station/a\x01", 0o100644, "x", zip.Deflate}},
		"empty part":     {{"station//a", 0o100644, "x", zip.Deflate}},
		"over the limit": {{"station/big", 0o100644, strings.Repeat("z", 100), zip.Deflate}},
	} {
		root := strings.SplitN(members[0].name, "/", 2)[0]
		if name == "other root" {
			root = "station"
		}
		limit := int64(maxExpanded)
		if name == "over the limit" {
			limit = 10
		}
		if err := extractZip(zipOf(t, members), t.TempDir(), root, limit); err == nil {
			t.Errorf("%s: extracted", name)
		}
	}
}

func TestZipCRCIsChecked(t *testing.T) {
	path := zipOf(t, []member{{"station/a", 0o100644, "hello world", zip.Store}})
	b, _ := os.ReadFile(path)
	b = bytes.Replace(b, []byte("hello world"), []byte("hello WORLD"), 1)
	os.WriteFile(path, b, 0o600)
	if err := extractZip(path, t.TempDir(), "station", maxExpanded); err == nil {
		t.Error("a member whose CRC does not match was extracted")
	}
}
