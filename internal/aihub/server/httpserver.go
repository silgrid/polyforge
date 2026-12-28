package server

// The production HTTP server's pressure bounds, against an unauthenticated remote
// holding connections open or feeding huge headers. They are deliberately constants:
// no flag, config key or environment variable changes them.

import (
	"net/http"
	"time"
)

// HTTPReadHeaderTimeout bounds the time to send the request headers (slowloris).
const HTTPReadHeaderTimeout = 10 * time.Second

// HTTPIdleTimeout bounds a keep-alive connection between requests only, so it never
// cuts the inbox long-poll of the same 25s.
const HTTPIdleTimeout = 25 * time.Second

const HTTPMaxHeaderBytes = 64 << 10

func NewHTTPServer(addr string, h http.Handler) *http.Server {
	return newHTTPServer(addr, h, HTTPReadHeaderTimeout, HTTPIdleTimeout, HTTPMaxHeaderBytes)
}

// newHTTPServer is the test seam for millisecond-scale bounds.
func newHTTPServer(addr string, h http.Handler, readHeader, idle time.Duration, maxHeader int) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           h,
		ReadHeaderTimeout: readHeader,
		IdleTimeout:       idle,
		MaxHeaderBytes:    maxHeader,
		// ReadTimeout and WriteTimeout stay zero: a global deadline would cut a
		// long git transfer and the 25s inbox long-poll.
	}
}
