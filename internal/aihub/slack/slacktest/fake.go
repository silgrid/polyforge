// Package slacktest is a Slack for tests: the Web API and Socket Mode on this machine.
package slacktest

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

const Wait = 20 * time.Second

type Post struct {
	Method  string
	Token   string
	Channel string            `json:"channel"`
	Thread  string            `json:"thread_ts"`
	TS      string            `json:"ts"`
	Text    string            `json:"text"`
	Blocks  []json.RawMessage `json:"blocks"`
}

type wire struct{}

// Fake answers any token of Teams. A private chat with U1 is DU1.
type Fake struct {
	t   testing.TB
	URL string

	mu     sync.Mutex
	teams  map[string][2]string
	refuse map[string]string
	posts  []Post
	conns  []*websocket.Conn
	wire   *net.TCPConn
	opened int
	serial int
	silent bool
	acks   map[string]chan json.RawMessage
}

func New(t testing.TB) *Fake {
	f := &Fake{t: t, teams: map[string][2]string{}, refuse: map[string]string{}, acks: map[string]chan json.RawMessage{}}
	ts := httptest.NewUnstartedServer(f)
	ts.Config.ConnContext = func(ctx context.Context, c net.Conn) context.Context { return context.WithValue(ctx, wire{}, c) }
	ts.Start()
	f.URL = ts.URL
	t.Cleanup(func() { f.Drop(); ts.Close() })
	return f
}

// Team makes token the token of a workspace's app, whose own user is bot.
func (f *Fake) Team(token, id, bot string) { f.set(func() { f.teams[token] = [2]string{id, bot} }) }

// Refuse makes a method, or a post to a channel, fail with code; "" lets it work again.
func (f *Fake) Refuse(what, code string) { f.set(func() { f.refuse[what] = code }) }

// Silence stops reading the connections made from now on, so nothing is acknowledged and no ping is answered.
func (f *Fake) Silence(on bool) { f.set(func() { f.silent = on }) }

func (f *Fake) set(change func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change()
}

func (f *Fake) Posts() (posts []Post) {
	f.set(func() { posts = append(posts, f.posts...) })
	return posts
}

// Opened counts the connections made since the start.
func (f *Fake) Opened() (n int) {
	f.set(func() { n = f.opened })
	return n
}

// Open counts the connections up now.
func (f *Fake) Open() (n int) {
	f.set(func() { n = len(f.conns) })
	return n
}

func (f *Fake) Until(what string, ok func() bool) {
	f.t.Helper()
	for deadline := time.Now().Add(Wait); !ok(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			f.t.Fatalf("not within %s: %s", Wait, what)
		}
	}
}

// Connected waits for the n-th connection.
func (f *Fake) Connected(n int) {
	f.t.Helper()
	f.Until(fmt.Sprintf("connection %d", n), func() bool { return f.Opened() >= n })
}

func (f *Fake) last() (conn *websocket.Conn) {
	f.set(func() { conn = f.conns[len(f.conns)-1] })
	return conn
}

// Drop breaks every connection.
func (f *Fake) Drop() {
	var conns []*websocket.Conn
	f.set(func() { conns, f.conns = f.conns, nil })
	for _, c := range conns {
		c.CloseNow()
	}
}

// Refresh asks the client to connect anew.
func (f *Fake) Refresh() {
	f.write(map[string]any{"type": "disconnect", "reason": "refresh_requested"})
}

func (f *Fake) write(v any) {
	f.t.Helper()
	raw, _ := json.Marshal(v)
	if err := f.last().Write(context.Background(), websocket.MessageText, raw); err != nil {
		f.t.Fatal(err)
	}
}

// Send delivers one envelope and returns the payload its acknowledgement carried.
func (f *Fake) Send(kind string, payload any) json.RawMessage {
	f.t.Helper()
	ack := make(chan json.RawMessage, 1)
	var id string
	f.set(func() { f.serial++; id = fmt.Sprintf("env-%d", f.serial); f.acks[id] = ack })
	f.write(map[string]any{"type": kind, "envelope_id": id, "payload": payload})
	select {
	case got := <-ack:
		return got
	case <-time.After(Wait):
		f.t.Fatalf("%s was not acknowledged", kind)
		return nil
	}
}

// Command types /polyforge text as user and returns what they see.
func (f *Fake) Command(user, text string) string {
	f.t.Helper()
	raw := f.Send("slash_commands", map[string]any{"command": "/polyforge", "user_id": user, "text": text})
	var said struct{ Text string }
	_ = json.Unmarshal(raw, &said)
	return said.Text
}

// Type sends a line user typed in the private chat; fields add to the event or change it.
func (f *Fake) Type(user, text string, fields map[string]any) {
	f.t.Helper()
	f.Send("events_api", f.typed(user, text, fields))
}

// TypeAndReset sends the line and resets the connection before it can be acknowledged.
func (f *Fake) TypeAndReset(user, text string, fields map[string]any) {
	f.t.Helper()
	f.write(map[string]any{"type": "events_api", "envelope_id": "reset", "payload": f.typed(user, text, fields)})
	_ = f.wire.SetLinger(0)
	_ = f.wire.Close()
}

func (f *Fake) typed(user, text string, fields map[string]any) map[string]any {
	event := map[string]any{"type": "message", "channel_type": "im", "channel": "D" + user, "user": user, "text": text}
	f.set(func() { f.serial++; event["ts"] = fmt.Sprintf("1700000000.%06d", f.serial) })
	for k, v := range fields {
		event[k] = v
	}
	return map[string]any{"type": "event_callback", "event": event}
}

// Click presses a button that carries value on the message ts.
func (f *Fake) Click(user, ts, value string) {
	f.t.Helper()
	f.Send("interactive", map[string]any{"type": "block_actions", "user": map[string]string{"id": user}, "channel": map[string]string{"id": "D" + user},
		"message": map[string]string{"ts": ts}, "actions": []map[string]string{{"action_id": "a", "value": value}}})
}

func (f *Fake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	method := strings.TrimPrefix(r.URL.Path, "/")
	if method == "link" {
		f.socket(w, r)
		return
	}
	p := Post{Method: method, Token: strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")}
	_ = json.NewDecoder(r.Body).Decode(&p)
	answer := map[string]any{"ok": true}
	f.set(func() {
		code := f.refuse[method]
		if code == "" && p.Channel != "" {
			code = f.refuse[p.Channel]
		}
		team, known := f.teams[p.Token]
		if code == "" && method != "apps.connections.open" && !known {
			code = "invalid_auth"
		}
		if code != "" {
			answer = map[string]any{"ok": false, "error": code}
			return
		}
		switch method {
		case "auth.test":
			answer["team_id"], answer["team"], answer["user_id"] = team[0], "Team "+team[0], team[1]
		case "apps.connections.open":
			answer["url"] = "ws" + strings.TrimPrefix(f.URL, "http") + "/link?ticket=one-time-ticket"
		case "chat.postMessage", "chat.update":
			if strings.HasPrefix(p.Channel, "U") {
				p.Channel = "D" + p.Channel
			}
			if method == "chat.postMessage" {
				f.serial++
				p.TS = fmt.Sprintf("1700000000.%06d", f.serial)
			}
			f.posts = append(f.posts, p)
			answer["channel"], answer["ts"] = p.Channel, p.TS
		}
	})
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(answer)
}

func (f *Fake) socket(w http.ResponseWriter, r *http.Request) {
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer conn.CloseNow()
	_ = conn.Write(r.Context(), websocket.MessageText, []byte(`{"type":"hello"}`))
	var silent bool
	f.set(func() {
		f.conns = append(f.conns, conn)
		f.wire = r.Context().Value(wire{}).(*net.TCPConn)
		f.opened++
		silent = f.silent
	})
	defer f.set(func() { f.conns = slices.DeleteFunc(f.conns, func(c *websocket.Conn) bool { return c == conn }) })
	if silent {
		<-r.Context().Done()
		return
	}
	for {
		_, raw, err := conn.Read(r.Context())
		if err != nil {
			return
		}
		var ack struct {
			ID      string          `json:"envelope_id"`
			Payload json.RawMessage `json:"payload"`
		}
		_ = json.Unmarshal(raw, &ack)
		var waiting chan json.RawMessage
		f.set(func() { waiting = f.acks[ack.ID] })
		if waiting != nil {
			waiting <- ack.Payload
		}
	}
}
