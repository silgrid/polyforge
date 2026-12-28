package slack

import (
	"context"
	"encoding/json"
	"slices"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// Message is a line a person typed in their private chat with the app. Thread is the message it answers, "" for none.
type Message struct {
	User, Channel, TS, Thread, Text string
	Files                           bool
}

// Click is a button a person pressed: the message it sits on and the value it carries.
type Click struct{ User, Channel, TS, Value string }

// Handler takes what comes in, one at a time and after Slack's acknowledgement; only Command answers inside it, so it
// must be quick.
type Handler interface {
	Command(user, text string) string
	Message(context.Context, Message)
	Click(context.Context, Click)
	// State reports each change of the connection: up, down, or failed to come up with err.
	State(online bool, err error)
}

type Socket struct {
	Client  *Client
	Handler Handler

	Ping, Pong, Redial, Retry time.Duration

	seen []string
}

func NewSocket(c *Client, h Handler) *Socket {
	return &Socket{Client: c, Handler: h, Ping: 30 * time.Second, Pong: 10 * time.Second, Redial: 5 * time.Second, Retry: 30 * time.Second}
}

const seenMax = 500

func (s *Socket) Run(ctx context.Context) {
	work := make(chan func(), 256)
	var worker sync.WaitGroup
	defer worker.Wait()
	worker.Go(func() {
		for {
			select {
			case <-ctx.Done():
				return
			case handle := <-work:
				handle()
			}
		}
	})
	for ctx.Err() == nil {
		conn, err := s.dial(ctx)
		if err != nil {
			s.Handler.State(false, err)
			wait(ctx, s.Retry)
			continue
		}
		replaced := s.read(ctx, conn, work)
		s.Handler.State(false, nil)
		if !replaced {
			wait(ctx, s.Redial)
		}
	}
}

func wait(ctx context.Context, d time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(d):
	}
}

func (s *Socket) dial(ctx context.Context) (*websocket.Conn, error) {
	url, err := s.Client.socketURL(ctx)
	if err != nil {
		return nil, err
	}
	conn, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPClient: httpClient})
	if err != nil {
		return nil, withoutURL(err)
	}
	conn.SetReadLimit(-1)
	return conn, nil
}

// read reports whether Slack asked for a new connection; otherwise this one broke.
func (s *Socket) read(ctx context.Context, conn *websocket.Conn, work chan<- func()) bool {
	defer conn.CloseNow()
	alive, stop := context.WithCancel(ctx)
	defer stop()
	go s.ping(alive, conn)
	for {
		_, raw, err := conn.Read(ctx)
		if err != nil {
			return false
		}
		var e struct {
			ID      string          `json:"envelope_id"`
			Type    string          `json:"type"`
			Payload json.RawMessage `json:"payload"`
		}
		_ = json.Unmarshal(raw, &e)
		ack := map[string]any{"envelope_id": e.ID}
		var handle func()
		switch e.Type {
		case "hello":
			s.Handler.State(true, nil)
		case "disconnect":
			return true
		case "slash_commands":
			var p struct {
				User string `json:"user_id"`
				Text string `json:"text"`
			}
			_ = json.Unmarshal(e.Payload, &p)
			ack["payload"] = map[string]string{"response_type": "ephemeral", "text": s.Handler.Command(p.User, p.Text)}
		case "events_api":
			if m, ok := typed(e.Payload); ok && !s.repeated(m.Channel+" "+m.TS) {
				handle = func() { s.Handler.Message(ctx, m) }
			}
		case "interactive":
			if c, ok := clicked(e.Payload); ok {
				handle = func() { s.Handler.Click(ctx, c) }
			}
		}
		if e.ID == "" {
			continue
		}
		raw, _ = json.Marshal(ack)
		err = conn.Write(ctx, websocket.MessageText, raw)
		// Handled even when unacknowledged: what Slack then sends again is dropped as repeated.
		if handle != nil {
			work <- handle
		}
		if err != nil {
			return false
		}
	}
}

func (s *Socket) ping(ctx context.Context, conn *websocket.Conn) {
	tick := time.NewTicker(s.Ping)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		answered, cancel := context.WithTimeout(ctx, s.Pong)
		err := conn.Ping(answered)
		cancel()
		if err != nil {
			conn.CloseNow()
			return
		}
	}
}

func (s *Socket) repeated(key string) bool {
	if slices.Contains(s.seen, key) {
		return true
	}
	s.seen = append(s.seen, key)
	if len(s.seen) > seenMax {
		s.seen = s.seen[1:]
	}
	return false
}

// typed leaves out what the app itself wrote and every edit or deletion: both come back as messages.
func typed(payload json.RawMessage) (Message, bool) {
	var p struct {
		Event struct {
			Type        string            `json:"type"`
			Subtype     string            `json:"subtype"`
			ChannelType string            `json:"channel_type"`
			BotID       string            `json:"bot_id"`
			User        string            `json:"user"`
			Channel     string            `json:"channel"`
			TS          string            `json:"ts"`
			Thread      string            `json:"thread_ts"`
			Text        string            `json:"text"`
			Blocks      json.RawMessage   `json:"blocks"`
			Files       []json.RawMessage `json:"files"`
		} `json:"event"`
	}
	_ = json.Unmarshal(payload, &p)
	e := p.Event
	if e.Type != "message" || e.ChannelType != "im" || e.BotID != "" || !slices.Contains([]string{"", "thread_broadcast", "file_share"}, e.Subtype) {
		return Message{}, false
	}
	return Message{User: e.User, Channel: e.Channel, TS: e.TS, Thread: e.Thread, Text: typedText(e.Blocks, e.Text), Files: len(e.Files) > 0}, true
}

func clicked(payload json.RawMessage) (Click, bool) {
	var p struct {
		User    struct{ ID string }      `json:"user"`
		Channel struct{ ID string }      `json:"channel"`
		Message struct{ TS string }      `json:"message"`
		Actions []struct{ Value string } `json:"actions"`
	}
	_ = json.Unmarshal(payload, &p)
	if len(p.Actions) == 0 {
		return Click{}, false
	}
	return Click{User: p.User.ID, Channel: p.Channel.ID, TS: p.Message.TS, Value: p.Actions[0].Value}, true
}
