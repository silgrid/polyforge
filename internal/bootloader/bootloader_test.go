package bootloader

import (
	"encoding/base64"
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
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

// TestZipVectors runs the ZIP cases stage 1's extractor (launcher/zip.mjs) also
// passes: each is accepted with exactly its files and modes, or refused.
func TestZipVectors(t *testing.T) {
	var v struct {
		Limit int64
		Cases []struct {
			Name, Root, Zip string
			Ok              bool
			Limit           int64
			Files           []struct {
				Path, Text string
				Mode       os.FileMode
			}
		}
	}
	if err := json.Unmarshal(repoFile(t, "apps/workstation/boot/test/vectors/zip-vectors.json"), &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Cases) == 0 {
		t.Fatal("no ZIP vectors")
	}
	for _, c := range v.Cases {
		raw, err := base64.StdEncoding.DecodeString(c.Zip)
		if err != nil {
			t.Fatal(c.Name, err)
		}
		path := filepath.Join(t.TempDir(), "c.zip")
		os.WriteFile(path, raw, 0o600)
		limit := v.Limit
		if c.Limit != 0 {
			limit = c.Limit
		}
		tree := t.TempDir()
		err = extractZip(path, tree, c.Root, limit)
		if !c.Ok {
			if err == nil {
				t.Errorf("%s: extracted", c.Name)
			}
			continue
		}
		if err != nil {
			t.Errorf("%s: %v", c.Name, err)
			continue
		}
		files := 0
		filepath.WalkDir(tree, func(_ string, d os.DirEntry, _ error) error {
			if d != nil && d.Type().IsRegular() {
				files++
			}
			return nil
		})
		if files != len(c.Files) {
			t.Errorf("%s: %d files, want %d", c.Name, files, len(c.Files))
		}
		for _, f := range c.Files {
			got, err := os.ReadFile(filepath.Join(tree, f.Path))
			info, _ := os.Stat(filepath.Join(tree, f.Path))
			if err != nil || string(got) != f.Text || info.Mode().Perm() != f.Mode {
				t.Errorf("%s: %s = %q (%v), want %q (%v)", c.Name, f.Path, got, info.Mode(), f.Text, f.Mode)
			}
		}
	}
}
