package server

import (
	"net/http"
	"time"
)

const HTTPReadHeaderTimeout = 10 * time.Second

// Between requests only, so it never cuts the 25s inbox long-poll.
const HTTPIdleTimeout = 25 * time.Second

const HTTPMaxHeaderBytes = 64 << 10

func NewHTTPServer(addr string, h http.Handler) *http.Server {
	return newHTTPServer(addr, h, HTTPReadHeaderTimeout, HTTPIdleTimeout, HTTPMaxHeaderBytes)
}

func newHTTPServer(addr string, h http.Handler, readHeader, idle time.Duration, maxHeader int) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           h,
		ReadHeaderTimeout: readHeader,
		IdleTimeout:       idle,
		MaxHeaderBytes:    maxHeader,
		// ReadTimeout and WriteTimeout stay zero: a global deadline would cut a long git transfer and the inbox
		// long-poll.
	}
}
