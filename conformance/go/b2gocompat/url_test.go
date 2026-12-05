package b2gocompat

import (
	"net/url"
	"testing"
)

// The net/url section (packages/pf-core/src/config/go/url.ts): url.Parse
// (ok = err == nil) and, when ok, u.Scheme, u.Host, u.Hostname(), u.Port()
// — what cellcfg.NormalizeServer reads — and u.Path, what the driver's
// originKey (resources.go) reads.

func init() {
	register("url", func(*testing.T) any { return urlVectors() })
}

type urlVec struct {
	In       gostr `json:"in"`
	OK       bool  `json:"ok"`
	Scheme   gostr `json:"scheme"`
	Host     gostr `json:"host"`
	Hostname gostr `json:"hostname"`
	Port     gostr `json:"port"`
	Path     gostr `json:"path"`
}

var urlInputs = []string{
	"", "*", "http://example.com", "https://example.com:8420", "http://example.com:8420/", "HTTP://EXAMPLE.COM:80/x",
	"http://user@host", "http://user:pass@host:1/p", "http://us%20er:p%40ss@host", "http://user:p@ss@host", "http://a@b@c",
	"http://us er@host", "http://user%zz@host", "http://user:%zz@host", "http://[::1]", "http://[::1]:8420", "http://[::1]:",
	"http://[::1]:x", "http://[::1]x", "http://[::1", "http://::1]", "http://x[::1]", "http://[fe80::1%25en0]:8080/",
	"http://[fe80::1%en0]", "http://[fe80::1%25]", "http://[fe80::1%25%65n0]", "http://[fe80::1%25en%200]",
	"http://[fe80::1%25en%0a0]", "http://[1.2.3.4]", "http://[::ffff:1.2.3.4]", "http://[::ffff:1.2.3.256]",
	"http://[::1.2.3.4]", "http://[1::2::3]", "http://[1:2:3:4:5:6:7:8]", "http://[1:2:3:4:5:6:7:8:9]", "http://[12345::]",
	"http://[::]", "http://[]", "http://[%31::1]", "http://[::1]:80:80", "http://[v1.fe]", "http://[::1]%20",
	"http://localhost:8420", "localhost:8420", "localhost", "//localhost:8420", "///x", "//", "/", "/x", "x",
	"mailto:x@example.com", "mailto:x", "a:b", "a:", "a:/", "a://", "a:///", "a:////x", ":", ":x", "://x", "1http://x",
	"http:", "http:/", "http://", "http:///", "http:///x", "http://:80", "http://:", "http://:x", "http://h:", "http://h:0",
	"http://h:65536", "http://h:99999999999999999999", "http://h:-1", "http://h:+1", "http://h: 1", "http://h:1 ",
	"http://h:1:2", "http://h::1", "postgres://h1:1,h2:2/db", "mongodb://a:1,b:2", "redis://a:b:c", "foo://a:b:c",
	"http://a:b:c", "https://a:b:c", "http://h%41", "http://h%2541", "http://h%25", "http://h%c3%a9", "http://h%C3%A9:1",
	"http://h%ff", "http://h%7f", "http://h%20", "http://h%0a", "http://h%", "http://h%4", "http://h%zz", "http://hé",
	"http://h\xff", "http://h\xc3", "http://h o", "http://h\to", "http://h\x00", "http://h\x7f", "http://h<o>", "http://h\"",
	"http://h{o}", "http://h|o", "http://h^o", "http://h`o", "http://h\\o", "http://h!$&'()*+,;=", "http://h~o", "http://h_o",
	"http://h-o.example", "http://h/p?q#f", "http://h?q", "http://h#f", "http://h#f%zz", "http://h#f%41", "http://h/%zz",
	"http://h/%41", "http://h/a b", "http://h?%zz", "http://h?", "http://h??", "http://h/?", "http://h#", "#", "#f", "?", "?q",
	" http://h", "http://h ", "\thttp://h", "http://h\n", "http://h\r\n", "ht tp://h", "ht\ttp://h", "h\x00ttp://h",
	"HtTp://H", "h+t-t.p://h", "h_ttp://h", "h%74tp://h", "-http://h", "+http://h", ".http://h", "http//h", "http:h",
	"http:h:1", "http:/h", "cache_object:foo/bar", "cache_object:foo", "x/y:z", "x:y/z", "./x:y", "1:2", "a1:b",
	"http://[::1]/p", "http://[::1]:8420?x", "http://user@[::1]:1", "http://[::1]@h", "http://h@[::1]",
	"http://[0:0:0:0:0:0:0:1]", "http://[0000:0000::1]", "http://[00000::1]", "http://[::ffff:01.2.3.4]",
	"http://[::1%25lo]", "http://[::1%25%2525]", "http://[::1%25%41]", "http://[::1%25%7e]", "http://[::1%25%5b]",
	"http://[::1%25a%20b]", "http://[::1%25%c3%a9]", "http://[::1%25é]", "http://[1.2.3.4%25z]", "http://[%3a%3a1]",
	"http://[::1]:%38%30", "http://[::1]:8%30", "http://1.2.3.4", "http://1.2.3.4:5", "http://256.1.1.1", "http://01.1.1.1",
	"http://example.com.", "http://.", "http://..", "http://a..b", "http://xn--nxasmq6b.com", "http://例え.テスト",
	"http://%e4%be%8b", "file:///etc/passwd", "file://host/x", "file:/x", "file:x", "data:text/plain,hi", "urn:isbn:1",
	"tel:+1-234", "javascript:alert(1)", "http://h:1/p:q", "http://h/p@q", "http://h@", "http://@h", "http://@", "http://:@h",
	"http://u:@h", "http://:p@h", "http://u:p:q@h", "http://u%3ap@h", "http://u;p@h", "http://u=p@h", "http://u!p@h",
	"http://u~p@h", "http://u/p@h", "http://u?p@h", "http://u#p@h", "http://u[p@h", "http://u\"p@h", "http://uép@h",
	"http://u\xffp@h", "http://u p@h", "HTTPS://[FE80::1]:443", "Http://LocalHost:8420/", "unix:///tmp/sock", "unix:/tmp/s",
}

func urlVectors() []urlVec {
	in := append([]string{}, urlInputs...)
	r := newRand(6)
	for range 400 {
		in = append(in, randString(r, "htps:/[]@%:0189aAfF.-_~?# !\"<>e\xff\xc3", 1+r.IntN(16)))
	}
	hosts := []string{"h", "H.ex", "[::1]", "[fe80::1%25en0]", "1.2.3.4", "h%41", "h%c3%a9", "", "[::ffff:1.2.3.4]", "[1.2.3.4]", "a:b", "é"}
	ports := []string{"", ":", ":1", ":8420", ":x", ":1:2", ":65536", ": "}
	users := []string{"", "u@", "u:p@", "u%20@", "u:p@q@", ":@", "u p@", "u%zz@"}
	schemes := []string{"http", "https", "HTTP", "postgres", "x", "", "1a"}
	for range 400 {
		s := schemes[r.IntN(len(schemes))]
		pre := "//"
		if s != "" {
			pre = s + "://"
		}
		if r.IntN(8) == 0 {
			pre = s + ":"
		}
		u := pre + users[r.IntN(len(users))] + hosts[r.IntN(len(hosts))] + ports[r.IntN(len(ports))]
		if r.IntN(3) == 0 {
			u += randString(r, "/?#%az1", r.IntN(6))
		}
		in = append(in, u)
	}
	var out []urlVec
	for _, s := range dedup(in) {
		u, err := url.Parse(s)
		v := urlVec{In: gostr(s), OK: err == nil}
		if err == nil {
			v.Scheme, v.Host, v.Hostname, v.Port, v.Path = gostr(u.Scheme), gostr(u.Host), gostr(u.Hostname()), gostr(u.Port()), gostr(u.Path)
		}
		out = append(out, v)
	}
	return out
}
