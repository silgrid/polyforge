package cli

// record_test.go (polyforge#286 dev.28, PFTS plan-test R2; extended dev.29
// CREC): the unit-level CLI recording. With PF_RECORD_DIR=<dir> set, every
// pf run of this package's tests (runPf) and every request the run made of
// the test's fakes — the fake daemon (newFakeDaemon), the Cell front
// (cellFront) and the tests' own raw unix-socket fakes (each wrapped in
// recordingHandler) — are appended, in order, to <dir>/<TopLevelTest>.jsonl,
// so the dev.29 CLI can be driven through the same argv, in the same
// directory tree, environment and working directory, against a fake engine
// that answers the recorded responses and asserts the recorded requests
// (plan-test §2 R2). Unset, the helpers behave exactly as before: nothing
// is read or written.
//
// One JSON object per line:
//
//	{"kind":"daemon"|"hub", "test", "run", "seq", "socket", "method",
//	 "path", "headers", "body", "status", "response_headers", "response"}
//	{"kind":"run", "test", "run", "seq", "argv", "stdin", "env", "files",
//	 "exit", "stdout", "stderr",
//	 "environ", "cwd", "cwd_os", "tree", "tree_gone", "tree_after",
//	 "tree_after_gone", "tree_clash"}
//
// "run" numbers this test's runPf calls from 1 (0 = a request outside any
// run, e.g. a test driving a client directly); a request line precedes its
// run's line. "socket" is the unix socket the CLI sent the request to: a
// call the Cell front relays to the test's fake daemon is recorded once, at
// the front, where the CLI sent it. "hub" requests are the CLI's
// /aihub/<path> calls as the CLI sent them (before the front strips the
// prefix and swaps the credential).
//
// A run line carries what the run started from, taken just before it ran:
//   - "environ": the variables a run's outcome hangs on (recEnvKeys and the
//     keys runPf's env names) as the process had them — runPf's env map and
//     the test's own t.Setenv alike; "env" keeps runPf's map as passed.
//   - "cwd": the working directory the CLI saw (the osGetwd seam's answer);
//     "cwd_os": the process's, when the seam answers another one.
//   - "tree": the directory trees the test built — every t.TempDir of the
//     test and its parents (<tmp>/<NNN>/...), the /tmp dirs it registered
//     (recDir) and testenv's process home — as path -> entry, an entry being
//     {"t":"d","m":<perm>} (dir), {"t":"f","m":<perm>,"c":<text>} (file;
//     "b64" for bytes that are not UTF-8, only "size" past recFileMax),
//     {"t":"l","to":<target>} (symlink) or {"t":"s"} (unix socket). The first
//     run of a test carries the whole tree; each later one only what the test
//     changed since the previous run ended (entries that differ, "tree_gone"
//     naming the paths it removed) — a replayer folds them up in run order. A
//     file's (and a symlink target's) own text spelling a placeholder
//     (<repo>, <tmp>, ... — see recLiteral) keeps it escaped as <lt>repo>, so
//     a replayer fills the normalized values first, then turns <lt> into <.
//   - "tree_after" / "tree_after_gone": what the run itself changed in those
//     trees (the tree right after the run, as a delta from the one before
//     it) — the run's writes a replayer can check.
//   - "tree_clash": normalized paths two different real paths share (a
//     parent test's <tmp>/<NNN> and a subtest's own, say): the replay cannot
//     tell them apart.
// "files" (kept for older readers) are the config files the run could read
// after it ran (XDG_CONFIG_HOME's and HOME's trees, and every argv operand
// naming a file), by normalized path.
//
// Normalization: the host PATH is <PATH>, the module root <repo>, the
// run's private TMPDIR is <tmp> (a t.TempDir's random
// suffix dropped: <tmp>/<NNN>), a random /tmp/<prefix><digits> dir is
// /tmp/<prefix>-<n>, a loopback port is <port>, a stamp within two days
// of the recording is <now>, a sha256 field's value is <sha256>, disk
// usage and sizes are <usage>/<size>; the X-PF-Signature / X-PF-Timestamp
// values are <volatile>. What stays run-dependent: the order of a run's
// concurrent requests (a replayer matches a request by method, path and
// body, not by position) and a fake's map-ordered list bodies (compare
// JSON semantically, lists as multisets where the fake builds them from
// a map).

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"
)

// recordDir is the recording's output dir ("" = not recording).
var recordDir = os.Getenv("PF_RECORD_DIR")

// cliRec is the process-wide recording state, per top-level test.
var cliRec = struct {
	sync.Mutex
	run  map[string]int               // top-level test -> runs so far
	cur  map[string]int               // top-level test -> the run in progress (0 = none)
	seq  map[string]int               // top-level test -> lines so far
	tree map[string]map[string]string // top-level test -> the last run's tree (path -> entry JSON)
	pre  map[string]map[string]any    // top-level test -> the run in progress' starting facts
	dirs map[string][]string          // top-level test -> the /tmp dirs it registered (recDir)
}{run: map[string]int{}, cur: map[string]int{}, seq: map[string]int{},
	tree: map[string]map[string]string{}, pre: map[string]map[string]any{}, dirs: map[string][]string{}}

// recTop answers t's top-level test name.
func recTop(t *testing.T) string {
	name := t.Name()
	if i := strings.IndexByte(name, '/'); i >= 0 {
		name = name[:i]
	}
	return name
}

var (
	recTmpSuffix = regexp.MustCompile(`<tmp>/[^/\s"'\\]+/(\d{3})`)
	recPort      = regexp.MustCompile(`127\.0\.0\.1:\d+`)
	recTmpRand   = regexp.MustCompile(`/tmp/([A-Za-z][A-Za-z_-]*?)-?\d{4,}`)
	recDisk      = regexp.MustCompile(`\d+% used \([\d.]+ [KMGTP]?i?B of [\d.]+ [KMGTP]?i?B\)`)
	recSize      = regexp.MustCompile(`(capsules/|reclaimable \d+ \() ?[\d.]+ [KMGTP]?i?B`)
	recSHA       = regexp.MustCompile(`(sha256\\?"\s*:\s*\\?")[0-9a-f]{64}`)
	recStamp     = regexp.MustCompile(`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})`)
)

// recRepo is the module root (the package runs in <repo>/internal/polyforge/cli).
var recRepo, _ = filepath.Abs(filepath.Join("..", "..", ".."))

// recPath is the host PATH the test process inherited.
var recPath = os.Getenv("PATH")

// recNorm normalizes one recorded string (see the file comment).
func recNorm(s string) string {
	if recPath != "" {
		s = strings.ReplaceAll(s, recPath, "<PATH>")
	}
	if recRepo != "" && recRepo != "/" {
		s = strings.ReplaceAll(s, recRepo, "<repo>")
	}
	if tmp := os.TempDir(); tmp != "" && tmp != "/" {
		s = strings.ReplaceAll(s, filepath.Clean(tmp), "<tmp>")
	}
	s = recTmpSuffix.ReplaceAllString(s, "<tmp>/$1")
	s = recTmpRand.ReplaceAllString(s, "/tmp/$1-<n>")
	s = recPort.ReplaceAllString(s, "127.0.0.1:<port>")
	s = recDisk.ReplaceAllString(s, "<usage>")
	s = recSize.ReplaceAllString(s, "$1<size>")
	s = recSHA.ReplaceAllString(s, "$1<sha256>")
	// a stamp the run itself made (within two days of now) is <now>; a
	// fixture's fixed stamp stays
	now := time.Now()
	return recStamp.ReplaceAllStringFunc(s, func(m string) string {
		if at, err := time.Parse(time.RFC3339Nano, m); err == nil && at.Sub(now).Abs() < 48*time.Hour {
			return "<now>"
		}
		return m
	})
}

// recEmit appends one line to t's top-level test file.
func recEmit(t *testing.T, ev map[string]any) {
	top := recTop(t)
	cliRec.Lock()
	defer cliRec.Unlock()
	cliRec.seq[top]++
	ev["seq"] = cliRec.seq[top]
	if _, ok := ev["run"]; !ok {
		ev["run"] = cliRec.cur[top]
	}
	ev["test"] = t.Name()
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(ev); err != nil {
		return
	}
	if err := os.MkdirAll(recordDir, 0o755); err != nil {
		return
	}
	f, err := os.OpenFile(filepath.Join(recordDir, top+".jsonl"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = f.Write(buf.Bytes())
}

// recHeaders answers a header set worth replaying: transport noise
// dropped, volatile values masked, every value normalized.
func recHeaders(h http.Header) map[string]string {
	out := map[string]string{}
	for k, vs := range h {
		switch http.CanonicalHeaderKey(k) {
		case "Accept-Encoding", "User-Agent", "Content-Length", "Connection", "Date":
			continue
		case "X-Pf-Signature", "X-Pf-Timestamp":
			out[k] = "<volatile>"
			continue
		}
		out[k] = recNorm(strings.Join(vs, ", "))
	}
	return out
}

// recTee passes a response through unchanged (flushes included, so a
// streamed answer still streams) while keeping a copy of it.
type recTee struct {
	w    http.ResponseWriter
	code int
	buf  bytes.Buffer
}

func (r *recTee) Header() http.Header { return r.w.Header() }

func (r *recTee) WriteHeader(code int) {
	if r.code == 0 {
		r.code = code
	}
	r.w.WriteHeader(code)
}

func (r *recTee) Write(b []byte) (int, error) {
	if r.code == 0 {
		r.code = http.StatusOK
	}
	r.buf.Write(b)
	return r.w.Write(b)
}

func (r *recTee) Flush() {
	if f, ok := r.w.(http.Flusher); ok {
		f.Flush()
	}
}

// recRelayed marks a request the Cell front relays to the test's fake
// daemon: the front recorded it where the CLI sent it, the fake daemon
// does not record it again (and drops the mark before serving it).
const recRelayed = "X-Pf-Rec-Relayed"

// recordingHandler wraps h, served on the unix socket sock: each request it
// serves is recorded, with the response h wrote, as the kind kindOf names
// ("" = not recorded).
func recordingHandler(t *testing.T, sock string, kindOf func(*http.Request) string, h http.Handler) http.Handler {
	if recordDir == "" {
		return h
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(recRelayed) != "" {
			r.Header.Del(recRelayed)
			h.ServeHTTP(w, r)
			return
		}
		kind := kindOf(r)
		if kind == "" {
			h.ServeHTTP(w, r)
			return
		}
		body, _ := io.ReadAll(r.Body)
		r.Body = io.NopCloser(bytes.NewReader(body))
		ev := map[string]any{"kind": kind, "socket": recNorm(sock), "method": r.Method, "path": recNorm(r.URL.RequestURI()),
			"headers": recHeaders(r.Header), "body": recNorm(string(body))}
		tee := &recTee{w: w}
		h.ServeHTTP(tee, r)
		if tee.code == 0 {
			tee.code = http.StatusOK
		}
		ev["status"] = tee.code
		ev["response_headers"] = recHeaders(w.Header())
		ev["response"] = recNorm(tee.buf.String())
		recEmit(t, ev)
	})
}

// asDaemon records every request as a daemon call.
func asDaemon(*http.Request) string { return "daemon" }

// asFront records a Host-shaped fake's requests: the CLI's /aihub/<path>
// calls as hub calls, the rest as daemon calls.
func asFront(r *http.Request) string {
	if strings.HasPrefix(r.URL.Path, "/aihub/") {
		return "hub"
	}
	return "daemon"
}

// recDir registers a dir outside t.TempDir (a short /tmp dir holding a
// fake's socket, say) whose tree a run's recording carries.
func recDir(t *testing.T, dir string) {
	if recordDir == "" {
		return
	}
	top := recTop(t)
	cliRec.Lock()
	defer cliRec.Unlock()
	cliRec.dirs[top] = append(cliRec.dirs[top], dir)
}

// recRunBegin opens t's next run (0 when not recording), taking what the
// run starts from: its environment (recEnvKeys and env's keys), working
// directory and directory trees (recPre; the tree as what the test changed
// since the previous run's recRunEnd took the tree after it).
func recRunBegin(t *testing.T, env map[string]string) int {
	if recordDir == "" {
		return 0
	}
	top := recTop(t)
	cliRec.Lock()
	prev, dirs := cliRec.tree[top], append([]string(nil), cliRec.dirs[top]...)
	cliRec.Unlock()
	pre, tree := recPre(env, dirs, prev)
	cliRec.Lock()
	defer cliRec.Unlock()
	cliRec.tree[top] = tree
	cliRec.pre[top] = pre
	cliRec.run[top]++
	cliRec.cur[top] = cliRec.run[top]
	return cliRec.run[top]
}

// recRunEnd records run n of t and closes it.
func recRunEnd(t *testing.T, n int, args []string, env map[string]string, code int, stdout, stderr string) {
	if recordDir == "" {
		return
	}
	normArgs := make([]string, len(args))
	for i, a := range args {
		normArgs[i] = recNorm(a)
	}
	normEnv := map[string]string{}
	for k, v := range env {
		normEnv[k] = recNorm(v)
	}
	files := map[string]string{}
	for _, root := range []string{os.Getenv("XDG_CONFIG_HOME"), os.Getenv("HOME")} {
		recFiles(root, files)
	}
	for _, a := range args {
		if fi, err := os.Stat(a); err == nil && fi.Mode().IsRegular() && fi.Size() <= 64<<10 {
			if raw, err := os.ReadFile(a); err == nil {
				files[recNorm(a)] = recNorm(string(raw))
			}
		}
	}
	top := recTop(t)
	cliRec.Lock()
	pre, before, dirs := cliRec.pre[top], cliRec.tree[top], append([]string(nil), cliRec.dirs[top]...)
	delete(cliRec.pre, top)
	cliRec.Unlock()
	after, clash := recSnapshot(dirs)
	set, gone := recDelta(before, after)
	pre["tree_after"] = set
	if len(gone) > 0 {
		pre["tree_after_gone"] = gone
	}
	if len(clash) > 0 {
		pre["tree_clash"] = recUnion(pre["tree_clash"], clash)
	}
	cliRec.Lock()
	cliRec.tree[top] = after
	cliRec.Unlock()
	ev := map[string]any{"kind": "run", "run": n, "argv": normArgs, "stdin": "", "env": normEnv,
		"files": files, "exit": code, "stdout": recNorm(stdout), "stderr": recNorm(stderr)}
	for k, v := range pre {
		ev[k] = v
	}
	recEmit(t, ev)
	cliRec.Lock()
	cliRec.cur[top] = 0
	cliRec.Unlock()
}

// recEnvKeys are the variables a run's outcome hangs on, beyond the keys
// runPf's env names: testenv's roots, the ones clearEnv blanks and the
// ones the tests set with t.Setenv themselves.
var recEnvKeys = []string{"HOME", "PATH", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
	"XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "POLYFORGE_DATA_DIR", "TMUX_TMPDIR", "PI_CODING_AGENT_DIR",
	"PF_SERVER", "PF_API_KEY", "PF_DAEMON_SOCKET", "PF_USER_ID", "PF_CHAT_ID", "PF_WI_ID", "PF_PROFILE",
	"PF_DAEMON_ID", "PF_TASK_ID", "PF_CAPSULE"}

// recPre answers the facts a run starts from (environ, cwd, the tree as a
// delta from prev, the clashes) and the whole tree.
func recPre(env map[string]string, dirs []string, prev map[string]string) (map[string]any, map[string]string) {
	pre := map[string]any{}
	environ := map[string]string{}
	keys := append([]string(nil), recEnvKeys...)
	for k := range env {
		keys = append(keys, k)
	}
	for _, k := range keys {
		if v, ok := os.LookupEnv(k); ok {
			environ[k] = recNorm(v)
		}
	}
	pre["environ"] = environ
	real, _ := os.Getwd()
	cwd, err := osGetwd()
	if err != nil {
		cwd = real
	}
	pre["cwd"] = recNorm(cwd)
	if real != cwd {
		pre["cwd_os"] = recNorm(real)
	}
	tree, clash := recSnapshot(dirs)
	set, gone := recDelta(prev, tree)
	pre["tree"] = set
	if len(gone) > 0 {
		pre["tree_gone"] = gone
	}
	if len(clash) > 0 {
		pre["tree_clash"] = clash
	}
	return pre, tree
}

// recDelta answers how tree to differs from tree from: the entries it
// has that differ, and the paths it no longer has.
func recDelta(from, to map[string]string) (map[string]json.RawMessage, []string) {
	set := map[string]json.RawMessage{}
	for p, e := range to {
		if from[p] != e {
			set[p] = json.RawMessage(e)
		}
	}
	gone := []string{}
	for p := range from {
		if _, ok := to[p]; !ok {
			gone = append(gone, p)
		}
	}
	sort.Strings(gone)
	return set, gone
}

// recUnion answers the sorted union of a recorded clash list and more.
func recUnion(had any, more []string) []string {
	seen := map[string]bool{}
	list, _ := had.([]string)
	for _, p := range append(list, more...) {
		seen[p] = true
	}
	out := make([]string, 0, len(seen))
	for p := range seen {
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}

// recFileMax bounds a file whose content a tree carries (past it: its size).
const recFileMax = 64 << 10

// recTreeNNN is a t.TempDir's own dir under the private TMPDIR.
var recTreeNNN = regexp.MustCompile(`^\d{3}$`)

// recSnapshot answers the trees a run can see — every t.TempDir alive
// under the private TMPDIR (only this test and its parents run: the
// package has no parallel tests), the registered dirs and testenv's
// process home (GIT_CONFIG_GLOBAL's dir, the tool caches other tests leave
// there skipped) — as normalized path -> entry JSON, with the normalized
// paths two real paths share with different content.
func recSnapshot(dirs []string) (map[string]string, []string) {
	w := &recWalker{tree: map[string]string{}, clash: map[string]bool{}}
	tmp := filepath.Clean(os.TempDir())
	if tests, err := os.ReadDir(tmp); err == nil && tmp != "/" {
		for _, td := range tests {
			if !td.IsDir() {
				continue
			}
			nnns, err := os.ReadDir(filepath.Join(tmp, td.Name()))
			if err != nil {
				continue
			}
			for _, n := range nnns {
				if n.IsDir() && recTreeNNN.MatchString(n.Name()) {
					w.walk(filepath.Join(tmp, td.Name(), n.Name()), nil)
				}
			}
		}
	}
	for _, d := range dirs {
		w.walk(d, nil)
	}
	if g := os.Getenv("GIT_CONFIG_GLOBAL"); g != "" {
		home := filepath.Dir(g)
		w.walk(home, []string{filepath.Join(home, ".cache"), filepath.Join(home, ".config", "go")})
	}
	var clash []string
	for p := range w.clash {
		clash = append(clash, p)
	}
	sort.Strings(clash)
	return w.tree, clash
}

// recWalker collects tree entries.
type recWalker struct {
	tree  map[string]string // normalized path -> entry JSON
	clash map[string]bool
}

// walk adds root's tree, skipping the subtrees skip names. Two real paths
// sharing a normalized path (a parent test's <tmp>/<NNN> and a subtest's,
// two /tmp/pfp dirs) merge: dirs and sockets alike are one, other entries
// that differ are a clash.
func (w *recWalker) walk(root string, skip []string) {
	if _, err := os.Lstat(root); err != nil {
		return
	}
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		for _, s := range skip {
			if p == s {
				return filepath.SkipDir
			}
		}
		e, ok := recEntryOf(p, d)
		if !ok {
			return nil
		}
		np := recNorm(p)
		if was, seen := w.tree[np]; seen {
			if was != e && !(d.IsDir() && strings.Contains(was, `"t":"d"`)) && !(was == `{"t":"s"}` && e == was) {
				w.clash[np] = true
			}
			return nil
		}
		w.tree[np] = e
		return nil
	})
}

// recLiteral matches a placeholder's spelling in a file's own text (an
// AGENTS.md template naming `.repo/<repo>/`, say): recTreeText escapes its
// "<" as "<lt>" — <lt> itself included — before normalizing, so a
// replayer's fill cannot mistake it for a normalized value.
var recLiteral = regexp.MustCompile(`<(tmp|repo|PATH|port|now|sha256|n|lt)>`)

// recTreeText normalizes a tree's text (a file's content, a symlink's
// target) with its own placeholder spellings escaped (recLiteral).
func recTreeText(s string) string {
	return recNorm(recLiteral.ReplaceAllString(s, "<lt>$1>"))
}

// recEntryOf answers p's tree entry (false = not a kind a tree carries).
func recEntryOf(p string, d fs.DirEntry) (string, bool) {
	fi, err := os.Lstat(p)
	if err != nil {
		return "", false
	}
	perm := uint32(fi.Mode().Perm())
	ev := map[string]any{}
	switch {
	case d.IsDir():
		ev["t"], ev["m"] = "d", perm
	case fi.Mode()&fs.ModeSymlink != 0:
		to, err := os.Readlink(p)
		if err != nil {
			return "", false
		}
		ev["t"], ev["to"] = "l", recTreeText(to)
	case fi.Mode()&fs.ModeSocket != 0:
		ev["t"] = "s"
	case fi.Mode().IsRegular():
		ev["t"], ev["m"] = "f", perm
		if fi.Size() > recFileMax {
			ev["size"] = fi.Size()
			break
		}
		raw, err := os.ReadFile(p)
		switch {
		case err != nil:
			ev["size"] = fi.Size()
		case utf8.Valid(raw):
			ev["c"] = recTreeText(string(raw))
		default:
			ev["b64"] = base64.StdEncoding.EncodeToString(raw)
		}
	default:
		return "", false
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(ev); err != nil {
		return "", false
	}
	return strings.TrimSuffix(buf.String(), "\n"), true
}

// recFiles adds the small regular files under root (at most 200).
func recFiles(root string, into map[string]string) {
	if root == "" {
		return
	}
	var paths []string
	_ = filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.Type().IsRegular() && len(paths) < 200 {
			paths = append(paths, p)
		}
		return nil
	})
	sort.Strings(paths)
	for _, p := range paths {
		fi, err := os.Stat(p)
		if err != nil || fi.Size() > 64<<10 {
			continue
		}
		if raw, err := os.ReadFile(p); err == nil {
			into[recNorm(p)] = recNorm(string(raw))
		}
	}
}

// TestRecPreCarriesTreeCwdAndEnviron pins what a recorded run starts from
// (recPre): the trees a test built — files with their mode and text, bytes
// as base64, a file past recFileMax by its size, symlinks, a registered
// /tmp dir — then, for the next run, only what changed and what is gone;
// the working directory; the variables the test set itself.
func TestRecPreCarriesTreeCwdAndEnviron(t *testing.T) {
	root := t.TempDir()
	write := func(rel, body string, mode os.FileMode) {
		t.Helper()
		p := filepath.Join(root, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), mode); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(p, mode); err != nil {
			t.Fatal(err)
		}
	}
	write("lanes/a/workflow.yaml", "steps: []\n", 0o644)
	write("AGENTS.md", "- `.repo/<repo>/` <lt> in "+root+"\n", 0o644)
	write("bin/tool", "\xff\x00\x01", 0o755)
	write("big", strings.Repeat("x", recFileMax+1), 0o600)
	if err := os.Symlink("lanes/a", filepath.Join(root, "cur")); err != nil {
		t.Fatal(err)
	}
	short, err := os.MkdirTemp("/tmp", "pfp")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(short) })
	if err := os.WriteFile(filepath.Join(short, "x.toml"), []byte("x = 1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PF_PROFILE", "alpha")
	t.Setenv("PF_EXTRA_FOR_TEST", root)
	t.Chdir(filepath.Join(root, "lanes"))

	pre, tree := recPre(map[string]string{"PF_EXTRA_FOR_TEST": root}, []string{short}, nil)
	want := map[string]string{
		"<tmp>/001":                       `{"m":493,"t":"d"}`,
		"<tmp>/001/lanes/a/workflow.yaml": `{"c":"steps: []\n","m":420,"t":"f"}`,
		"<tmp>/001/bin/tool":              `{"b64":"/wAB","m":493,"t":"f"}`,
		"<tmp>/001/big":                   `{"m":384,"size":65537,"t":"f"}`,
		"<tmp>/001/cur":                   `{"t":"l","to":"lanes/a"}`,
		"<tmp>/001/AGENTS.md":             `{"c":"- ` + "`.repo/<lt>repo>/`" + ` <lt>lt> in <tmp>/001\n","m":420,"t":"f"}`,
		"/tmp/pfp-<n>/x.toml":             `{"c":"x = 1\n","m":384,"t":"f"}`,
	}
	for p, e := range want {
		if tree[p] != e {
			t.Errorf("tree[%s] = %s, want %s", p, tree[p], e)
		}
	}
	if set := pre["tree"].(map[string]json.RawMessage); len(set) != len(tree) {
		t.Errorf("the first run carries the whole tree: %d of %d entries", len(set), len(tree))
	}
	environ := pre["environ"].(map[string]string)
	if environ["PF_PROFILE"] != "alpha" || environ["PF_EXTRA_FOR_TEST"] != "<tmp>/001" || environ["PATH"] != "<PATH>" {
		t.Errorf("environ = %v", environ)
	}
	if pre["cwd"] != "<tmp>/001/lanes" {
		t.Errorf("cwd = %v, want <tmp>/001/lanes", pre["cwd"])
	}

	write("lanes/a/workflow.yaml", "steps: [x]\n", 0o644)
	if err := os.Remove(filepath.Join(root, "big")); err != nil {
		t.Fatal(err)
	}
	pre2, _ := recPre(nil, []string{short}, tree)
	set := pre2["tree"].(map[string]json.RawMessage)
	if len(set) != 1 || string(set["<tmp>/001/lanes/a/workflow.yaml"]) != `{"c":"steps: [x]\n","m":420,"t":"f"}` {
		t.Errorf("the next run carries only what changed: %v", set)
	}
	if gone, _ := pre2["tree_gone"].([]string); strings.Join(gone, ",") != "<tmp>/001/big" {
		t.Errorf("tree_gone = %v, want [<tmp>/001/big]", pre2["tree_gone"])
	}
}
