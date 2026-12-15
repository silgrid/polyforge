// The stdio protocol: one JSON object per line, UTF-8. A request is answered exactly once with the same "type";
// "state" and "proxy" are events without an answer. An unknown request type is answered with an error; a line that
// does not parse is logged to stderr and skipped, so one bad line never ends the conversation.
package main

import (
	"bytes"
	"encoding/json"
	"io"
	"strings"
	"sync"

	"polyforge.dev/android/tsbridge"
)

// request is one line from the Electron main process; the fields a type does not use stay zero.
type request struct {
	Type       string   `json:"type"`
	Dir        string   `json:"dir"`
	Hostname   string   `json:"hostname"`
	ControlURL string   `json:"controlURL"`
	AuthKey    string   `json:"authKey"`
	List       []string `json:"list"`
	Target     string   `json:"target"`
	TimeoutMs  int64    `json:"timeoutMs"`
}

// reply answers a request; error, node and result belong only to the types that carry them.
type reply struct {
	Type   string          `json:"type"`
	OK     bool            `json:"ok"`
	Error  string          `json:"error,omitempty"`
	Node   json.RawMessage `json:"node,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
}

// stateEvent reports one Host.OnState: the backend state, the login URL ("" = none) and the node info object.
type stateEvent struct {
	Type    string          `json:"type"`
	State   string          `json:"state"`
	AuthURL string          `json:"authURL"`
	Info    json.RawMessage `json:"info"`
}

// proxyEvent reports the local proxy once, after the first successful start: 127.0.0.1 only, a random port and a
// per-run random Basic credential, so the host process can point fixed_servers at it and answer its auth requests.
type proxyEvent struct {
	Type string `json:"type"`
	Addr string `json:"addr"`
	User string `json:"user"`
	Pass string `json:"pass"`
}

// proto is the protocol over one writer (stdout in the program, a pipe in tests). The host process reads line by
// line, so writes are whole lines under mu; requests are handled one after another on the reading goroutine.
type proto struct {
	w         io.Writer
	host      *fileHost
	mu        sync.Mutex
	proxySent bool
}

func newProto(w io.Writer) *proto {
	p := &proto{w: w}
	p.host = newFileHost(p)
	return p
}

func (p *proto) write(v any) {
	b, err := json.Marshal(v)
	if err != nil {
		return // every value here is marshalable; nothing to tell the host process if one is not
	}
	p.mu.Lock()
	_, _ = p.w.Write(append(b, '\n'))
	p.mu.Unlock()
}

func (p *proto) ok(typ string)               { p.write(reply{Type: typ, OK: true}) }
func (p *proto) fail(typ string, err string) { p.write(reply{Type: typ, OK: false, Error: err}) }

// handleLine parses one input line and answers it.
func (p *proto) handleLine(line []byte) {
	if len(bytes.TrimSpace(line)) == 0 {
		return
	}
	var r request
	if err := json.Unmarshal(line, &r); err != nil {
		logf("skipping a line that is not JSON: %v", err)
		return
	}
	switch r.Type {
	case "start":
		p.host.setDir(r.Dir) // the store is read inside Start, before it returns
		if err := tsbridge.Start(r.Dir, r.Hostname, r.ControlURL, r.AuthKey, p.host); err != nil {
			p.fail("start", err.Error())
			return
		}
		p.ok("start")
		if !p.proxySent {
			p.proxySent = true
			p.write(proxyEvent{Type: "proxy", Addr: tsbridge.ProxyAddr(), User: tsbridge.ProxyUser(), Pass: tsbridge.ProxyPass()})
		}
	case "login", "logout", "close":
		var err error
		switch r.Type {
		case "login":
			err = tsbridge.Login()
		case "logout":
			err = tsbridge.Logout()
		case "close":
			err = tsbridge.Close()
		}
		if err != nil {
			p.fail(r.Type, err.Error())
		} else {
			p.ok(r.Type)
		}
	case "targets":
		// the host process sends the whole list every time (sorted, deduped)
		tsbridge.SetTargets(strings.Join(r.List, ","))
		p.ok("targets")
	case "node":
		p.write(reply{Type: "node", OK: true, Node: json.RawMessage(tsbridge.NodeJSON())})
	case "probe":
		p.write(reply{Type: "probe", OK: true, Result: json.RawMessage(tsbridge.ProbeTarget(r.Target, r.TimeoutMs))})
	default:
		p.fail(r.Type, "tsnode: unknown type")
	}
}
