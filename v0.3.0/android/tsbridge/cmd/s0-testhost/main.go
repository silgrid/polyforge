// Command s0-testhost is the S0 spike's test host (plan-android §8 S0): a tsnet node on a private Headscale tailnet
// serving a small page on :80 (http) and :443 (https, a test-CA certificate), or with -direct a plain listener on the
// host network (the "direct http://IP:port" case). The page reports whether the session cookie came back.
// Test tooling only: never used against a real tailnet.
package main

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/hex"
	"flag"
	"fmt"
	"html"
	"log"
	"net/http"
	"os"
	"sync/atomic"

	"tailscale.com/tsnet"
)

var visits atomic.Int64

func page(mode string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := visits.Add(1)
		_, err := r.Cookie("s0sess")
		cookie := "absent"
		if err == nil {
			cookie = "present"
		}
		if err != nil {
			b := make([]byte, 8)
			rand.Read(b)
			http.SetCookie(w, &http.Cookie{Name: "s0sess", Value: hex.EncodeToString(b), Path: "/", HttpOnly: true,
				SameSite: http.SameSiteStrictMode, Secure: r.TLS != nil})
		}
		log.Printf("%s %s %s host=%s cookie=%s from=%s", mode, r.Method, r.URL.Path, r.Host, cookie, r.RemoteAddr)
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		title := fmt.Sprintf("S0 %s visits=%d cookie=%s", mode, n, cookie)
		fmt.Fprintf(w, `<!doctype html><meta name=viewport content="width=device-width"><title>%s</title>
<body style="font:20px sans-serif;padding:16px"><h2>%s</h2><p>host %s</p><p id=sec></p>
<script>document.getElementById('sec').textContent='protocol='+location.protocol+' secureContext='+isSecureContext</script>`,
			html.EscapeString(title), html.EscapeString(title), html.EscapeString(r.Host))
	})
}

func main() {
	direct := flag.String("direct", "", "plain listen address (no tsnet), e.g. :8080")
	dir := flag.String("dir", "/tmp/s0-testhost", "tsnet state dir")
	hostname := flag.String("hostname", "tshost", "tailnet hostname")
	control := flag.String("control", "", "control URL (Headscale)")
	cert := flag.String("cert", "", "TLS certificate PEM for :443")
	key := flag.String("key", "", "TLS key PEM for :443")
	flag.Parse()
	if *direct != "" {
		log.Fatal(http.ListenAndServe(*direct, page("direct-http")))
	}
	s := &tsnet.Server{Dir: *dir, Hostname: *hostname, ControlURL: *control, AuthKey: os.Getenv("TS_AUTHKEY"), Logf: func(string, ...any) {}}
	defer s.Close()
	ln80, err := s.Listen("tcp", ":80")
	if err != nil {
		log.Fatal(err)
	}
	go func() { log.Fatal(http.Serve(ln80, page("tailnet-http"))) }()
	if *cert != "" {
		pair, err := tls.LoadX509KeyPair(*cert, *key)
		if err != nil {
			log.Fatal(err)
		}
		ln443, err := s.Listen("tcp", ":443")
		if err != nil {
			log.Fatal(err)
		}
		go func() {
			log.Fatal(http.Serve(tls.NewListener(ln443, &tls.Config{Certificates: []tls.Certificate{pair}}), page("tailnet-https")))
		}()
	}
	ip4, _ := s.TailscaleIPs()
	log.Printf("up: %s %v", *hostname, ip4)
	if st, err := s.Up(context.Background()); err == nil {
		log.Printf("running: %s %v", st.Self.DNSName, st.TailscaleIPs)
	}
	select {}
}
