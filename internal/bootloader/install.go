package bootloader

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"
)

// downloadCtx is cancelled by SIGTERM: a download in flight stops at once.
var downloadCtx, abortDownloads = context.WithCancel(context.Background())

// getManifest is one GET of target within 10 s, never following a redirect,
// through the proxy the ZIP downloads use.
func getManifest(client *http.Client, target string) (*http.Response, context.CancelFunc, error) {
	ctx, cancel := context.WithTimeout(downloadCtx, 10*time.Second)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		cancel()
		return nil, nil, err
	}
	req.Header.Set("user-agent", "polyforge-bootloader/3")
	res, err := client.Do(req)
	if err != nil {
		cancel()
		return nil, nil, err
	}
	return res, cancel, nil
}

type channelRelease struct {
	envelope json.RawMessage
	payload  *payload
}

// fetchManifest is the channel's Bundle manifest for this architecture, verified
// as V(R) steps 4–5b plus the download fields (附录 B2).
func fetchManifest() (*channelRelease, error) {
	client, err := newClient()
	if err != nil {
		return nil, failure("download-proxy-invalid")
	}
	defer client.CloseIdleConnections()
	code := "download-network"
	for _, origin := range img.origins {
		res, cancel, err := getManifest(client, origin+img.root+"/bundle/"+img.arch+"/manifest.json")
		if err != nil {
			switch {
			case downloadCtx.Err() != nil:
				code = "download-aborted"
			case refusedByProxy(err):
				code = "download-proxy-refused"
			default:
				code = "download-network"
			}
			continue
		}
		if res.StatusCode != 200 {
			switch {
			case res.StatusCode >= 300 && res.StatusCode < 400:
				code = "download-network"
			case res.StatusCode == 407:
				code = "download-proxy-refused"
			default:
				code = "download-http-status"
			}
			res.Body.Close()
			cancel()
			continue
		}
		body, err := io.ReadAll(io.LimitReader(res.Body, 64<<10+1))
		res.Body.Close()
		cancel()
		if err != nil || len(body) > 64<<10 {
			return nil, failure("release-manifest-invalid")
		}
		if !utf8.Valid(body) || !json.Valid(body) {
			return nil, failure("release-manifest-invalid")
		}
		p, err := checkEnvelope(body, "", false)
		if err != nil {
			return nil, err
		}
		var size, expanded int64
		for _, c := range p.components {
			if !c.sizesValid {
				return nil, failure("release-manifest-invalid")
			}
			size += c.size
			expanded += c.expanded
		}
		if size > maxArchive || expanded > maxExpanded {
			return nil, failure("release-manifest-invalid")
		}
		return &channelRelease{body, p}, nil
	}
	return nil, failure(code)
}

var errMember = errors.New("invalid member")

// extractZip extracts one component ZIP under its own root in tree. A member is
// refused unless it is a plain directory or regular file inside the component's
// root (`bin/` holds pf and pf.mjs only), stored or deflated, unencrypted, named
// without `.`, `..`, control characters, `\` or `:`, and not seen before; the
// CRC of every file is checked as it is read.
func extractZip(file, tree, root string, limit int64) error {
	z, err := zip.OpenReader(file)
	if err != nil {
		return err
	}
	defer z.Close()
	if len(z.File) > 20000 {
		return errMember
	}
	var total uint64
	for _, f := range z.File {
		total += f.UncompressedSize64
	}
	if total > uint64(limit) {
		return errMember
	}
	seen := map[string]bool{}
	for _, f := range z.File {
		name := f.Name
		directory := strings.HasSuffix(name, "/")
		parts := strings.Split(strings.TrimSuffix(name, "/"), "/")
		mode := f.ExternalAttrs >> 16
		kind := mode & 0o170000
		wantKind := uint32(0o100000)
		if directory {
			wantKind = 0o040000
		}
		bad := len(name) > 512 || len(parts) > 32 || parts[0] != root || len(parts) == 1 && !directory ||
			kind != 0 && kind != wantKind || f.Flags&1 != 0 || (f.Method != zip.Store && f.Method != zip.Deflate) ||
			directory && f.UncompressedSize64 != 0 || seen[strings.Join(parts, "/")]
		for _, p := range parts {
			bad = bad || p == "" || p == "." || p == ".."
		}
		for i := 0; i < len(name); i++ {
			bad = bad || name[i] < 32 || name[i] == 127 || name[i] == '\\' || name[i] == ':'
		}
		if root == "bin" && len(parts) > 1 {
			rel := strings.Join(parts[1:], "/")
			bad = bad || directory || (rel != "pf" && rel != "pf.mjs")
		}
		if bad {
			return errMember
		}
		seen[strings.Join(parts, "/")] = true
		dest := filepath.Join(append([]string{tree}, parts...)...)
		if directory {
			if err := os.MkdirAll(dest, 0o700); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(dest), 0o700); err != nil {
			return err
		}
		if err := writeMember(f, dest); err != nil {
			return err
		}
		perm := os.FileMode(0o600)
		if name == "bin/pf" || mode&0o111 != 0 {
			perm = 0o700
		}
		if err := os.Chmod(dest, perm); err != nil {
			return err
		}
	}
	return nil
}

func writeMember(f *zip.File, dest string) error {
	in, err := f.Open()
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	defer out.Close()
	n, err := io.Copy(out, io.LimitReader(in, int64(f.UncompressedSize64)+1))
	if err != nil {
		return err
	}
	if uint64(n) != f.UncompressedSize64 {
		return errMember
	}
	return nil
}

func sha256File(file string) string {
	f, err := os.Open(file)
	if err != nil {
		return ""
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return ""
	}
	return hex.EncodeToString(h.Sum(nil))
}

func syncTree(path string) error {
	entries, err := os.ReadDir(path)
	if err != nil {
		return err
	}
	for _, e := range entries {
		item := filepath.Join(path, e.Name())
		if e.IsDir() {
			err = syncTree(item)
		} else {
			err = fsyncPath(item)
		}
		if err != nil {
			return err
		}
	}
	return fsyncPath(path)
}

// normalize gives directories 0700 and files 0700 or 0600 by their exec bit (§I2.4).
func normalize(path string) error {
	if err := os.Chmod(path, 0o700); err != nil {
		return err
	}
	entries, err := os.ReadDir(path)
	if err != nil {
		return err
	}
	for _, e := range entries {
		item := filepath.Join(path, e.Name())
		if e.IsDir() {
			if err := normalize(item); err != nil {
				return err
			}
			continue
		}
		info, err := os.Lstat(item)
		if err != nil {
			return err
		}
		perm := os.FileMode(0o600)
		if info.Mode().Perm()&0o111 != 0 {
			perm = 0o700
		}
		if err := os.Chmod(item, perm); err != nil {
			return err
		}
	}
	return nil
}

// installRelease is §I2.4 for a download: the component ZIPs (segfetch, resumed
// across restarts in <c>/boot-downloads/) are extracted into a .stage- tree, the
// envelope becomes .release.json, V(R) runs in full, then fsync and rename.
func installRelease(release *channelRelease) (*Ref, error) {
	dl := at("boot-downloads")
	if err := os.MkdirAll(dl, 0o700); err != nil {
		return nil, failure("download-io")
	}
	entries, _ := os.ReadDir(dl)
	for _, e := range entries {
		keep := false
		for _, c := range release.payload.components {
			keep = keep || strings.HasPrefix(e.Name(), c.sha256)
		}
		if !keep {
			os.RemoveAll(filepath.Join(dl, e.Name()))
		}
	}
	files := map[string]string{}
	for _, c := range release.payload.components {
		dest := filepath.Join(dl, c.sha256+".zip")
		if fileLength(dest) != c.size || sha256File(dest) != c.sha256 {
			urls := []string{}
			for _, o := range img.origins {
				urls = append(urls, o+img.root+"/blobs/sha256/"+c.sha256)
			}
			if err := segfetch(downloadCtx, urls, c.size, c.sha256, dest); err != nil {
				return nil, failure(err.Error())
			}
		}
		files[c.name] = dest
	}
	work, err := os.MkdirTemp(C, ".stage-")
	if err != nil {
		return nil, failure("download-io")
	}
	defer os.RemoveAll(work)
	tree := filepath.Join(work, "tree")
	if err := os.Mkdir(tree, 0o700); err != nil {
		return nil, failure("download-io")
	}
	for _, c := range components {
		if err := extractZip(files[c.name], tree, c.root, maxExpanded); err != nil {
			os.RemoveAll(dl)
			return nil, failure("archive-layout-invalid")
		}
	}
	doc := marshal(struct {
		Schema   int             `json:"schema"`
		Envelope json.RawMessage `json:"envelope"`
	}{1, release.envelope})
	if err := os.WriteFile(filepath.Join(tree, ".release.json"), append(doc, '\n'), 0o600); err != nil {
		return nil, failure("download-io")
	}
	if err := normalize(tree); err != nil {
		return nil, failure("archive-layout-invalid")
	}
	if _, _, err := verifyRelease(tree, release.payload.version, true); err != nil {
		if err.(*Failure).Code != "base-too-old" {
			os.RemoveAll(dl)
		}
		return nil, err
	}
	id := randomUUID()
	if syncTree(tree) != nil || os.Rename(tree, filepath.Join(releases, id)) != nil || fsyncPath(releases) != nil {
		return nil, failure("download-io")
	}
	step("after install")
	logEvent("release-install", "id", id, "version", release.payload.version)
	os.RemoveAll(dl)
	return &Ref{release.payload.version, id}, nil
}

// attemptFailed logs failed attempt n, shows it in status, then waits the backoff.
func attemptFailed(err error, n int) {
	f, ok := err.(*Failure)
	if !ok {
		panic(err)
	}
	if stopping.Load() {
		return
	}
	end := mono() + math.Min(math.Pow(2, float64(n-1))*1000*scale, T.backoffMax)
	saveState(func(s *bootState) {
		s.State, s.Running = "backoff", nil
		s.Install = &installRecord{Reason: strPtr(f.Code), Attempts: n, At: iso()}
	})
	logEvent("install-failed", "code", f.Code, "n", n)
	sleepUntil(end)
}

// firstInstall gets the channel's Bundle onto an empty volume, retrying until the
// channel answers; nil when stopping.
func firstInstall() *Ref {
	for n := 1; !stopping.Load(); n++ {
		saveState(func(s *bootState) {
			s.State, s.Running = "installing", nil
			if s.Install == nil {
				s.Install = &installRecord{}
			}
			s.Install.Attempts = n
		})
		release, err := fetchManifest()
		if err == nil {
			var r *Ref
			if r, err = installRelease(release); err == nil {
				return r
			}
		}
		attemptFailed(err, n)
	}
	return nil
}
