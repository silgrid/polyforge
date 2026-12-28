package git

// The git-http-backend smart-protocol proxy: aihub mounts /git/{wi}.git/… and
// runs the real `git http-backend` CGI.

import (
	"bufio"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/silgrid/polyforge/internal/common/api"
)

// wiRepoSegment is the repo segment, <wi_id>.git: exactly one ".git" suffix, and
// no dot inside the id, so the TrimSuffix below is exact.
var wiRepoSegment = regexp.MustCompile(`^wi_[A-Za-z0-9_-]+\.git$`)

func (m *Manager) HandleGit(w http.ResponseWriter, r *http.Request) {
	// Shape first (404): a malformed path names no repo to authenticate
	// against.
	rest := strings.TrimPrefix(r.URL.Path, "/git/")
	rest = strings.TrimPrefix(rest, "/")
	segment := rest
	if i := strings.IndexByte(rest, '/'); i >= 0 {
		segment = rest[:i]
	}
	if !wiRepoSegment.MatchString(segment) {
		writeGitErr(w, api.ErrGitNotFound, "unknown git path %q", r.URL.Path)
		return
	}
	wiID := strings.TrimSuffix(segment, ".git")
	// Traversal never reaches the CGI. Encoded forms (%2e%2e) are already
	// decoded in r.URL.Path, so they are refused here too.
	for _, comp := range strings.Split(rest, "/") {
		if comp == "." || strings.Contains(comp, "..") {
			writeGitErr(w, api.ErrGitNotFound, "path traversal rejected: %q", r.URL.Path)
			return
		}
	}
	// Smart HTTP has exactly these three targets, each with one method.
	endpoint := ""
	if i := strings.IndexByte(rest, '/'); i >= 0 {
		endpoint = rest[i+1:]
	}
	switch {
	case endpoint == "info/refs" && r.Method == http.MethodGet,
		endpoint == "git-upload-pack" && r.Method == http.MethodPost,
		endpoint == "git-receive-pack" && r.Method == http.MethodPost:
	default:
		writeGitErr(w, api.ErrGitBadRequest, "method %s is not valid for %q", r.Method, r.URL.Path)
		return
	}

	user, secret, ok := r.BasicAuth()
	if !ok {
		w.Header().Set("WWW-Authenticate", `Basic realm="polyforge"`)
		writeGitErr(w, api.ErrGitUnauthorized, "git access requires a session-scoped credential")
		return
	}
	if err := m.checker.CheckSessionCredential(wiID, user, secret); err != nil {
		w.Header().Set("WWW-Authenticate", `Basic realm="polyforge"`)
		// The git client only understands the 401; the typed code rides in the
		// response headers for diagnostics.
		ge, isTyped := err.(*api.Error)
		code := api.ErrGitUnauthorized
		detail := err.Error()
		if isTyped {
			code, detail = ge.Code, ge.Detail
		}
		w.Header().Set("X-PF-Git-Error", code)
		writeGitErr(w, code, "%s", detail)
		return
	}

	// A declared over-limit body is refused before any CGI is spawned, so no
	// partial objects can appear.
	if r.ContentLength > m.MaxGitRequestBodyBytes {
		writeGitErr(w, api.ErrGitBadRequest,
			"git request body %d bytes exceeds the %d-byte limit", r.ContentLength, m.MaxGitRequestBodyBytes)
		return
	}
	// The repo is created at claim time. A clone that races the claim gets a
	// clean 404 rather than an empty CGI 500.
	repoDir := m.RepoDir(wiID)
	if _, err := os.Stat(filepath.Join(repoDir, "HEAD")); err != nil {
		writeGitErr(w, api.ErrGitNotFound, "no repository for %s", wiID)
		return
	}
	// A repo this process has not ensured yet gets this build's configuration
	// and hook before its first push.
	if err := m.EnsureBare(wiID); err != nil {
		writeGitErr(w, api.ErrGitInternal, "prepare repository for %s: %v", wiID, err)
		return
	}

	// PATH must be inherited: http-backend runs git-receive-pack and
	// git-upload-pack from it. The pre-receive hook inherits this environment
	// too.
	env := os.Environ()
	env = append(env,
		"GIT_PROJECT_ROOT="+m.Root,
		"GIT_HTTP_EXPORT_ALL=1",
		"PATH_INFO=/"+rest,
		"PATH_TRANSLATED="+filepath.Join(m.Root, rest),
		"REQUEST_METHOD="+r.Method,
		"QUERY_STRING="+r.URL.RawQuery,
		"REMOTE_USER="+wiID,
		"REMOTE_ADDR="+remoteAddr(r),
		"CONTENT_TYPE="+r.Header.Get("Content-Type"),
		"GIT_PF_MAX_BLOB="+strconv.FormatInt(m.MaxBlobBytes, 10),
		"GIT_PF_MAX_TASK_BLOB="+strconv.FormatInt(m.MaxTaskBlobBytes, 10),
	)
	if n := r.Header.Get("Content-Length"); n != "" {
		env = append(env, "CONTENT_LENGTH="+n)
	}
	if gp := r.Header.Get("Git-Protocol"); gp != "" {
		env = append(env, "GIT_PROTOCOL="+gp)
	}
	env = append(env, cgiHeaderEnv(r.Header)...)

	cmd := exec.Command("git", "http-backend")
	cmd.Env = env
	cmd.Dir = m.Root
	stdin, err := cmd.StdinPipe()
	if err != nil {
		writeGitErr(w, api.ErrGitInternal, "%v", err)
		return
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		writeGitErr(w, api.ErrGitInternal, "%v", err)
		return
	}
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		writeGitErr(w, api.ErrGitInternal, "start http-backend: %v", err)
		return
	}
	// An undeclared over-limit body is truncated at the cap; the CGI rejects the
	// short pack and cleans its own quarantine, with no process kill. The
	// verdict is awaited before any status line is written: git http-backend
	// writes its response headers BEFORE it reads stdin, so their arrival says
	// nothing about the body.
	capped := &overCapReader{rc: r.Body, limit: m.MaxGitRequestBodyBytes}
	verdict := make(chan bool, 1)
	go func() {
		_, _ = io.Copy(stdin, capped)
		stdin.Close()
		verdict <- capped.over
	}()

	// This cannot deadlock: before it has read all of stdin, http-backend writes
	// only its small header block, far under any pipe buffer. The copy ends on
	// the body's EOF or a broken CGI stdin, so the verdict always arrives.
	if over := <-verdict; over {
		// Drain what is left of the body, bounded: closing with unread request
		// bytes would reset the connection and could destroy the refusal the
		// client is about to read.
		_, _ = io.CopyN(io.Discard, r.Body, 1<<20)
		// Discard the CGI's answer to the truncated pack.
		_, _ = io.Copy(io.Discard, stdout)
		_ = cmd.Wait()
		writeGitErr(w, api.ErrGitBadRequest,
			"git request body exceeds the %d-byte limit", m.MaxGitRequestBodyBytes)
		return
	}

	br := bufio.NewReader(stdout)
	status := http.StatusOK
	hdr := http.Header{}
	for {
		line, rerr := br.ReadString('\n')
		if rerr != nil {
			writeGitErr(w, api.ErrGitInternal, "http-backend died before headers")
			_, _ = cmd.Process.Wait()
			return
		}
		line = strings.TrimRight(line, "\r\n")
		if line == "" {
			break
		}
		i := strings.IndexByte(line, ':')
		if i < 0 {
			continue
		}
		name, value := strings.TrimSpace(line[:i]), strings.TrimSpace(line[i+1:])
		switch strings.ToLower(name) {
		case "status":
			if fields := strings.Fields(value); len(fields) > 0 {
				if code, cerr := strconv.Atoi(fields[0]); cerr == nil {
					status = code
				}
			}
		default:
			hdr.Add(name, value)
		}
	}
	for k, vs := range hdr {
		for _, v := range vs {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(status)
	_, _ = io.Copy(w, br)
	_ = cmd.Wait()
}

// overCapReader passes at most limit bytes of the body and then EOF; one probe
// read past the limit sets over when the body carries more.
type overCapReader struct {
	rc    io.ReadCloser
	limit int64
	over  bool
}

func (r *overCapReader) Read(p []byte) (int, error) {
	if r.limit <= 0 {
		var b [1]byte
		n, err := r.rc.Read(b[:])
		if n > 0 {
			r.over = true
			return 0, io.EOF
		}
		return 0, err // an honest EOF at exactly the limit
	}
	if int64(len(p)) > r.limit {
		p = p[:r.limit]
	}
	n, err := r.rc.Read(p)
	r.limit -= int64(n)
	return n, err
}

func remoteAddr(r *http.Request) string {
	if i := strings.LastIndexByte(r.RemoteAddr, ':'); i > 0 {
		return r.RemoteAddr[:i]
	}
	return r.RemoteAddr
}

// writeGitErr answers a failure that never reaches the CGI. The git client
// reacts to the HTTP status only.
func writeGitErr(w http.ResponseWriter, code, format string, args ...any) {
	e := &api.Error{Code: code, Detail: fmt.Sprintf(format, args...)}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(e.HTTPStatus())
	_, _ = fmt.Fprintf(w, `{"code":%q,"detail":%q}`, e.Code, e.Detail)
}

// cgiHeaderEnv maps request headers to CGI HTTP_* variables. Credential headers
// are dropped: http-backend, receive-pack and the pre-receive hook all inherit
// this environment, and the session secret stays out of it.
func cgiHeaderEnv(h http.Header) []string {
	var env []string
	for k, v := range h {
		switch k {
		case "Content-Type", "Content-Length", "Authorization", "Proxy-Authorization", "Cookie":
			continue
		}
		if strings.HasPrefix(k, "Git-") {
			continue
		}
		name := "HTTP_" + strings.ToUpper(strings.ReplaceAll(k, "-", "_"))
		for _, hv := range v {
			env = append(env, name+"="+hv)
		}
	}
	return env
}
