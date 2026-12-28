package server

// A work-item list is megabytes of JSON, so an /api/v1/ answer is compressed when the
// request accepts gzip. Go's default transport asks for gzip and decompresses by
// itself, so a proxy in between relays plain JSON and nothing is compressed twice.

import (
	"compress/gzip"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"sync"
)

// gzipMinBytes: below it the gzip framing saves nothing worth the work.
const gzipMinBytes = 1024

// gzipExempt: the inbox long-poll holds its request open for up to 25 s.
var gzipExempt = map[string]bool{"/api/v1/machines/inbox": true}

var gzipPool = sync.Pool{New: func() any { return gzip.NewWriter(nil) }}

// acceptsGzip needs gzip listed with a non-zero quality.
func acceptsGzip(r *http.Request) bool {
	for _, field := range r.Header.Values("Accept-Encoding") {
		for _, part := range strings.Split(field, ",") {
			coding, params, _ := strings.Cut(strings.TrimSpace(part), ";")
			if !strings.EqualFold(strings.TrimSpace(coding), "gzip") {
				continue
			}
			for _, p := range strings.Split(params, ";") {
				if k, v, ok := strings.Cut(strings.TrimSpace(p), "="); ok && strings.EqualFold(strings.TrimSpace(k), "q") {
					if q, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil && q == 0 {
						return false
					}
				}
			}
			return true
		}
	}
	return false
}

// compressible: JSON or text, no event stream, no encoding of its own.
func compressible(h http.Header) bool {
	if h.Get("Content-Encoding") != "" {
		return false
	}
	mt, _, err := mime.ParseMediaType(h.Get("Content-Type"))
	if err != nil {
		return false
	}
	return mt == "application/json" || (strings.HasPrefix(mt, "text/") && mt != "text/event-stream")
}

// gzipWriter holds an answer back until it knows whether the body reaches
// gzipMinBytes. A Flush sends what is held as it is.
type gzipWriter struct {
	w      http.ResponseWriter
	status int
	buf    []byte
	gz     *gzip.Writer
	plain  bool // the answer went out uncompressed
}

func (g *gzipWriter) Header() http.Header { return g.w.Header() }

func (g *gzipWriter) WriteHeader(code int) {
	if g.status == 0 && g.gz == nil && !g.plain {
		g.status = code
	}
}

func (g *gzipWriter) Write(p []byte) (int, error) {
	if g.status == 0 {
		g.status = http.StatusOK
	}
	switch {
	case g.gz != nil:
		return g.gz.Write(p)
	case g.plain:
		return g.w.Write(p)
	}
	g.buf = append(g.buf, p...)
	if len(g.buf) >= gzipMinBytes {
		if err := g.send(true); err != nil {
			return 0, err
		}
	}
	return len(p), nil
}

// send compresses when large says the body reached the threshold and the headers
// allow it.
func (g *gzipWriter) send(large bool) error {
	h := g.w.Header()
	data := g.buf
	g.buf = nil
	if large && compressible(h) {
		h.Set("Content-Encoding", "gzip")
		h.Del("Content-Length")
		g.w.WriteHeader(g.status)
		g.gz = gzipPool.Get().(*gzip.Writer)
		g.gz.Reset(g.w)
		_, err := g.gz.Write(data)
		return err
	}
	g.plain = true
	g.w.WriteHeader(g.status)
	_, err := g.w.Write(data)
	return err
}

// Flush: a stream that flushed before the threshold is never compressed.
func (g *gzipWriter) Flush() {
	if g.gz == nil && !g.plain {
		if g.status == 0 {
			g.status = http.StatusOK
		}
		_ = g.send(false)
	}
	if g.gz != nil {
		_ = g.gz.Flush()
	}
	if f, ok := g.w.(http.Flusher); ok {
		f.Flush()
	}
}

// Unwrap lets http.ResponseController reach the connection's writer.
func (g *gzipWriter) Unwrap() http.ResponseWriter { return g.w }

// close: a handler that wrote nothing leaves net/http's own answer.
func (g *gzipWriter) close() {
	switch {
	case g.gz != nil:
		_ = g.gz.Close()
		g.gz.Reset(nil)
		gzipPool.Put(g.gz)
	case g.plain, g.status == 0 && len(g.buf) == 0:
	default:
		_ = g.send(false)
	}
}

// serveCompressed names Accept-Encoding in Vary, compressed or not.
func serveCompressed(w http.ResponseWriter, r *http.Request, next http.Handler) {
	w.Header().Add("Vary", "Accept-Encoding")
	if gzipExempt[r.URL.Path] || !acceptsGzip(r) {
		next.ServeHTTP(w, r)
		return
	}
	g := &gzipWriter{w: w}
	defer g.close()
	next.ServeHTTP(g, r)
}
