package bootloader

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// segfetch downloads one file the way stage 1's launcher/segfetch.mjs does (its
// conformance cases are the launcher's tests; stage 0's are bootloader.test.mjs):
//   - probe `Range: bytes=0-0`; segmented only on a 206 whose total is the expected
//     size, else one plain stream; files under 4 MiB always one stream;
//   - up to 10 segments of ≥ 1 MiB, segment i in <dest>.d/<sha256>/<i>, its length
//     its progress (resumed by a restarted process); plan.json records the plan;
//   - no byte for 30 s fails a request; up to 6 retries per segment
//     (1/2/4/8/16/30 s), each on the next origin; a 4xx other than 408/429 is
//     final; redirects are refused; 407 or a refused tunnel is
//     download-proxy-refused, final;
//   - the parts are joined in order while hashing; size and sha256 checked, the
//     file fsynced and renamed onto dest; a mismatch deletes everything and runs
//     one plain stream once more.

const (
	mib         = 1 << 20
	singleBelow = 4 * mib
	stallAfter  = 30 * time.Second
)

var backoff = []time.Duration{time.Second, 2 * time.Second, 4 * time.Second, 8 * time.Second, 16 * time.Second, 30 * time.Second}

type segError struct {
	code  string
	final bool
}

func (e *segError) Error() string { return e.code }

func segFail(code string) *segError { return &segError{code: code} }

var errRangeLost = errors.New("range lost")
var errStalled = errors.New("download-stalled")

type download struct {
	ctx         context.Context
	client      *http.Client
	urls        []string
	size        int64
	sha256      string
	dest, base  string
	dir         string
	connections int
}

func segfetch(ctx context.Context, urls []string, size int64, sum, dest string) error {
	client, err := newClient()
	if err != nil {
		return segFail("download-proxy-invalid")
	}
	defer client.CloseIdleConnections()
	if size > maxArchive {
		return segFail("download-too-large")
	}
	d := &download{ctx: ctx, client: client, urls: urls, size: size, sha256: sum, dest: dest, base: dest + ".d",
		connections: 10}
	d.dir = filepath.Join(d.base, sum)
	err = d.run()
	if err == nil {
		return nil
	}
	code := "download-network"
	var se *segError
	switch {
	case ctx.Err() != nil:
		code = "download-aborted"
	case errors.As(err, &se):
		code = se.code
	}
	if code == "download-digest-mismatch" || code == "download-size-mismatch" {
		os.RemoveAll(d.base)
	}
	return segFail(code)
}

func (d *download) run() error {
	if d.ctx.Err() != nil {
		return segFail("download-aborted")
	}
	var file, digest string
	var err error
	if segments := d.plan(); segments != nil {
		ok, err := d.probe()
		if err != nil {
			return err
		}
		if ok {
			file, digest, err = d.segmented(segments)
			if errors.Is(err, errRangeLost) {
				os.RemoveAll(d.base)
				err = nil
			} else if err != nil {
				return err
			}
		}
	}
	if file == "" {
		if file, digest, err = d.single(); err != nil {
			return err
		}
	}
	if err := d.commit(file, digest); err != nil {
		var se *segError
		if !errors.As(err, &se) || (se.code != "download-digest-mismatch" && se.code != "download-size-mismatch") {
			return err
		}
		os.RemoveAll(d.base)
		if file, digest, err = d.single(); err != nil {
			return err
		}
		return d.commit(file, digest)
	}
	return nil
}

func (d *download) plan() [][2]int64 {
	if d.connections <= 1 || d.size < singleBelow {
		return nil
	}
	count := min(int64(d.connections), d.size/mib)
	count = max(count, 1)
	base := d.size / count
	var segments [][2]int64
	start := int64(0)
	for i := int64(0); i < count; i++ {
		length := base
		if i == count-1 {
			length = d.size - start
		}
		segments = append(segments, [2]int64{start, start + length - 1})
		start += length
	}
	return segments
}

// response is one request's answer, with the body read under the stall timer.
type response struct {
	*http.Response
	cancel context.CancelCauseFunc
	timer  *time.Timer
}

func (r *response) Read(p []byte) (int, error) {
	n, err := r.Body.Read(p)
	r.timer.Reset(stallAfter)
	return n, err
}

func (r *response) close() {
	r.timer.Stop()
	r.Body.Close()
	r.cancel(nil)
}

func (d *download) request(ctx context.Context, target string, headers map[string]string) (*response, error) {
	rctx, cancel := context.WithCancelCause(ctx)
	timer := time.AfterFunc(stallAfter, func() { cancel(errStalled) })
	req, err := http.NewRequestWithContext(rctx, http.MethodGet, target, nil)
	if err != nil {
		timer.Stop()
		cancel(nil)
		return nil, segFail("download-input-invalid")
	}
	req.Header.Set("accept-encoding", "identity")
	req.Header.Set("user-agent", "polyforge-segfetch/1")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	res, err := d.client.Do(req)
	if err != nil {
		timer.Stop()
		cause := context.Cause(rctx)
		cancel(nil)
		return nil, d.classify(err, cause)
	}
	code := res.StatusCode
	r := &response{res, cancel, timer}
	switch {
	case code >= 300 && code < 400:
		r.close()
		return nil, segFail("download-redirect")
	case code == 407:
		r.close()
		return nil, &segError{"download-proxy-refused", true}
	case code < 200 || code >= 300:
		r.close()
		return nil, &segError{"download-http-status", finalStatus(code)}
	}
	return r, nil
}

func (d *download) classify(err, cause error) error {
	var se *segError
	switch {
	case d.ctx.Err() != nil:
		return segFail("download-aborted")
	case errors.As(err, &se) || errors.Is(err, errRangeLost):
		return err
	case errors.Is(cause, errStalled):
		return segFail("download-stalled")
	case refusedByProxy(err):
		return &segError{"download-proxy-refused", true}
	}
	return segFail("download-network")
}

func retryable(err error) bool {
	var se *segError
	return errors.As(err, &se) && !se.final &&
		(se.code == "download-http-status" || se.code == "download-stalled" || se.code == "download-network")
}

// retrying runs task on the origins in turn, with the backoff between failures.
func (d *download) retrying(ctx context.Context, task func(string) error) error {
	for failures, origin := 0, 0; ; origin++ {
		err := task(d.urls[origin%len(d.urls)])
		if err == nil {
			return nil
		}
		if d.ctx.Err() != nil {
			return segFail("download-aborted")
		}
		if !retryable(err) || ctx.Err() != nil || failures >= len(backoff) {
			return err
		}
		select {
		case <-time.After(backoff[failures]):
		case <-ctx.Done():
			if d.ctx.Err() != nil {
				return segFail("download-aborted")
			}
			return err
		}
		failures++
	}
}

var contentRange = regexp.MustCompile(`^bytes (\d+)-(\d+)/(\d+)$`)

func (d *download) probe() (bool, error) {
	var ok bool
	err := d.retrying(d.ctx, func(target string) error {
		r, err := d.request(d.ctx, target, map[string]string{"range": "bytes=0-0"})
		if err != nil {
			return err
		}
		r.close()
		m := contentRange.FindStringSubmatch(r.Header.Get("content-range"))
		ok = r.StatusCode == 206 && m != nil && m[1] == "0" && m[2] == "0" && m[3] == strconv.FormatInt(d.size, 10)
		return nil
	})
	return ok, err
}

func fileLength(path string) int64 {
	info, err := os.Stat(path)
	if err != nil {
		return 0
	}
	return info.Size()
}

func (d *download) prepare(segments [][2]int64) error {
	if err := os.MkdirAll(d.base, 0o700); err != nil {
		return segFail("download-io")
	}
	entries, _ := os.ReadDir(d.base)
	for _, e := range entries {
		if e.Name() != d.sha256 {
			os.RemoveAll(filepath.Join(d.base, e.Name()))
		}
	}
	if err := os.MkdirAll(d.dir, 0o700); err != nil {
		return segFail("download-io")
	}
	parts := make([]string, len(segments))
	for i, s := range segments {
		parts[i] = fmt.Sprintf("[%d,%d]", s[0], s[1])
	}
	wanted := fmt.Sprintf(`{"version":1,"size":%d,"sha256":"%s","segments":[%s]}`, d.size, d.sha256, strings.Join(parts, ","))
	saved, _ := os.ReadFile(filepath.Join(d.dir, "plan.json"))
	if strings.TrimSpace(string(saved)) != wanted {
		entries, _ := os.ReadDir(d.dir)
		for _, e := range entries {
			os.RemoveAll(filepath.Join(d.dir, e.Name()))
		}
		if os.WriteFile(filepath.Join(d.dir, "plan.json"), []byte(wanted+"\n"), 0o600) != nil {
			return segFail("download-io")
		}
	}
	return nil
}

// copyBody appends at most limit bytes of r to file; more is over().
func copyBody(r io.Reader, path string, flags int, limit int64, over func() error, tap io.Writer) error {
	f, err := os.OpenFile(path, flags, 0o600)
	if err != nil {
		return segFail("download-io")
	}
	defer f.Close()
	buf := make([]byte, 64<<10)
	var seen int64
	for {
		n, err := r.Read(buf)
		if n > 0 {
			seen += int64(n)
			if seen > limit {
				return over()
			}
			if tap != nil {
				tap.Write(buf[:n])
			}
			if _, werr := f.Write(buf[:n]); werr != nil {
				return segFail("download-io")
			}
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

func (d *download) segment(ctx context.Context, index int, s [2]int64) error {
	file := filepath.Join(d.dir, strconv.Itoa(index))
	total := s[1] - s[0] + 1
	if fileLength(file) > total {
		os.Truncate(file, 0)
	}
	return d.retrying(ctx, func(target string) error {
		done := fileLength(file)
		if done >= total {
			return nil
		}
		from := s[0] + done
		r, err := d.request(ctx, target, map[string]string{"range": fmt.Sprintf("bytes=%d-%d", from, s[1])})
		if err != nil {
			return err
		}
		defer r.close()
		m := contentRange.FindStringSubmatch(r.Header.Get("content-range"))
		want := s[1] - from + 1
		if r.StatusCode != 206 || m == nil || m[1] != strconv.FormatInt(from, 10) || m[2] != strconv.FormatInt(s[1], 10) ||
			m[3] != strconv.FormatInt(d.size, 10) || (r.ContentLength >= 0 && r.ContentLength != want) {
			return errRangeLost
		}
		err = copyBody(r, file, os.O_WRONLY|os.O_CREATE|os.O_APPEND, want, func() error { return errRangeLost }, nil)
		if err != nil {
			return d.bodyError(err, r)
		}
		if fileLength(file) != total {
			return segFail("download-network")
		}
		return nil
	})
}

// bodyError classifies a failure while reading a body.
func (d *download) bodyError(err error, r *response) error {
	var se *segError
	if errors.As(err, &se) || errors.Is(err, errRangeLost) {
		return err
	}
	return d.classify(err, context.Cause(r.Request.Context()))
}

func (d *download) segmented(segments [][2]int64) (string, string, error) {
	if err := d.prepare(segments); err != nil {
		return "", "", err
	}
	ctx, cancel := context.WithCancel(d.ctx)
	defer cancel()
	var wg sync.WaitGroup
	var once sync.Once
	var first error
	for i, s := range segments {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := d.segment(ctx, i, s); err != nil {
				once.Do(func() { first = err; cancel() })
			}
		}()
	}
	wg.Wait()
	if d.ctx.Err() != nil {
		return "", "", segFail("download-aborted")
	}
	if first != nil {
		return "", "", first
	}
	out := filepath.Join(d.dir, "out")
	h := sha256.New()
	f, err := os.OpenFile(out, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return "", "", segFail("download-io")
	}
	defer f.Close()
	for i := range segments {
		in, err := os.Open(filepath.Join(d.dir, strconv.Itoa(i)))
		if err != nil {
			return "", "", segFail("download-io")
		}
		_, err = io.Copy(io.MultiWriter(f, h), in)
		in.Close()
		if err != nil {
			return "", "", segFail("download-io")
		}
	}
	return out, hex.EncodeToString(h.Sum(nil)), nil
}

func (d *download) single() (string, string, error) {
	if err := os.MkdirAll(d.dir, 0o700); err != nil {
		return "", "", segFail("download-io")
	}
	file := filepath.Join(d.dir, "stream")
	var digest string
	err := d.retrying(d.ctx, func(target string) error {
		r, err := d.request(d.ctx, target, nil)
		if err != nil {
			return err
		}
		defer r.close()
		if r.StatusCode != 200 {
			return &segError{"download-http-status", finalStatus(r.StatusCode)}
		}
		if r.ContentLength >= 0 && r.ContentLength != d.size {
			return segFail("download-size-mismatch")
		}
		h := sha256.New()
		err = copyBody(r, file, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, d.size, func() error { return segFail("download-size-mismatch") }, h)
		if err != nil {
			return d.bodyError(err, r)
		}
		if fileLength(file) != d.size {
			if r.ContentLength < 0 {
				return segFail("download-size-mismatch")
			}
			return segFail("download-network")
		}
		digest = hex.EncodeToString(h.Sum(nil))
		return nil
	})
	return file, digest, err
}

func (d *download) commit(file, digest string) error {
	if fileLength(file) != d.size {
		return segFail("download-size-mismatch")
	}
	if digest != d.sha256 {
		return segFail("download-digest-mismatch")
	}
	f, err := os.Open(file)
	if err == nil {
		err = f.Sync()
		f.Close()
	}
	if err == nil {
		err = os.Rename(file, d.dest)
	}
	if err == nil {
		err = fsyncPath(filepath.Dir(d.dest))
	}
	if err != nil {
		return segFail("download-io")
	}
	os.RemoveAll(d.base)
	return nil
}
