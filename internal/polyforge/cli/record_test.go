package cli

// record_test.go (polyforge#286 dev.28, PFTS plan-test R2): the unit-level
// CLI recording. With PF_RECORD_DIR=<dir> set, every pf run of this
// package's tests (runPf) and every request the run made of the test's
// fakes — the fake daemon (newFakeDaemon) and the fake aihub behind the
// Cell front (cellFront's /aihub/<path>) — are appended, in order, to
// <dir>/<TopLevelTest>.jsonl, so the dev.29 CLI can be driven through the
// same argv against a fake engine that answers the recorded responses in
// order and asserts the recorded requests (plan-test §2 R2). Unset, the
// helpers behave exactly as before: nothing is read or written.
//
// One JSON object per line, "kind" first:
//
//	{"kind":"daemon"|"hub", "test", "run", "seq", "method", "path",
//	 "headers", "body", "status", "response_headers", "response"}
//	{"kind":"run", "test", "run", "argv", "stdin", "env", "files",
//	 "exit", "stdout", "stderr"}
//
// "run" numbers this test's runPf calls from 1 (0 = a request outside any
// run, e.g. a test driving a client directly); a request line precedes its
// run's line. "hub" requests are the CLI's /aihub/<path> calls as the CLI
// sent them (before the front strips the prefix and swaps the credential).
// "files" are the config files the run could read (XDG_CONFIG_HOME's and
// HOME's trees, and every argv operand naming a file), by normalized path.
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
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

// recordDir is the recording's output dir ("" = not recording).
var recordDir = os.Getenv("PF_RECORD_DIR")

// cliRec is the process-wide recording state, per top-level test.
var cliRec = struct {
	sync.Mutex
	run map[string]int // top-level test -> runs so far
	cur map[string]int // top-level test -> the run in progress (0 = none)
	seq map[string]int // top-level test -> lines so far
}{run: map[string]int{}, cur: map[string]int{}, seq: map[string]int{}}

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

// recordingHandler wraps h: each request it serves is recorded, with the
// response h wrote, as the kind kindOf names ("" = not recorded).
func recordingHandler(t *testing.T, kindOf func(*http.Request) string, h http.Handler) http.Handler {
	if recordDir == "" {
		return h
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		kind := kindOf(r)
		if kind == "" {
			h.ServeHTTP(w, r)
			return
		}
		body, _ := io.ReadAll(r.Body)
		r.Body = io.NopCloser(bytes.NewReader(body))
		ev := map[string]any{"kind": kind, "method": r.Method, "path": recNorm(r.URL.RequestURI()),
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

// recRunBegin opens t's next run (0 when not recording).
func recRunBegin(t *testing.T) int {
	if recordDir == "" {
		return 0
	}
	top := recTop(t)
	cliRec.Lock()
	defer cliRec.Unlock()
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
	recEmit(t, map[string]any{"kind": "run", "run": n, "argv": normArgs, "stdin": "", "env": normEnv,
		"files": files, "exit": code, "stdout": recNorm(stdout), "stderr": recNorm(stderr)})
	top := recTop(t)
	cliRec.Lock()
	cliRec.cur[top] = 0
	cliRec.Unlock()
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
