package core

import (
	"database/sql"
	"errors"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/secretpat"
)

const (
	sendWindow      = 60 * time.Second
	sendCap         = 60
	defaultPageSize = 50
	maxPageSize     = 200
	aboutWIMaxBytes = 200
)

type MessageManager struct {
	db *DB

	floodMu sync.Mutex
	flood   map[string][]time.Time

	DataDir string
}

func NewMessageManager(db *DB) *MessageManager {
	return &MessageManager{db: db, flood: map[string][]time.Time{}}
}

// The images' files are written before the transaction that names them.
func (m *MessageManager) Send(senderID string, req api.SendMessage) (*api.Message, error) {
	if strings.TrimSpace(senderID) == "" {
		return nil, Fail(api.ErrAuthUnauthorized, "", "sender required")
	}
	byID := strings.TrimSpace(req.ConversationID) != ""
	if byID && strings.TrimSpace(req.To) != "" {
		return nil, Fail(api.ErrCoreBadInput, "", "to and conversation_id are exclusive: name one address")
	}
	if !byID && strings.TrimSpace(req.To) == "" {
		return nil, Fail(api.ErrCoreBadInput, "", "to (a human user id) or conversation_id is required")
	}
	if len([]byte(req.Text)) > api.MessageTextMaxBytes {
		return nil, Fail(api.ErrCoreTooLarge, "", "message text is %d bytes; the bound is %d", len([]byte(req.Text)), api.MessageTextMaxBytes)
	}
	if strings.TrimSpace(req.Text) == "" {
		return nil, Fail(api.ErrCoreBadInput, "", "text is required")
	}
	if len([]byte(req.AboutWI)) > aboutWIMaxBytes {
		return nil, Fail(api.ErrCoreTooLarge, "", "about_wi is %d bytes; the anchor bound is %d", len([]byte(req.AboutWI)), aboutWIMaxBytes)
	}
	if name, hit := secretpat.Scan(req.Text); hit {
		return nil, Fail(api.ErrCoreSecret, "", "message refused: secret-shaped content (%s) is never stored or sent", name)
	}
	if name, hit := secretpat.Scan(req.AboutWI); hit {
		return nil, Fail(api.ErrCoreSecret, "", "message refused: secret-shaped content (%s) is never stored or sent", name)
	}
	if err := checkImages(req.Images); err != nil {
		return nil, err
	}
	if !byID {
		if err := requireHumans(m.db, []string{req.To}, "to"); err != nil {
			return nil, err
		}
		if req.To == senderID {
			return nil, Fail(api.ErrCoreBadInput, "", "a direct message needs a different recipient")
		}
	}
	images, err := m.storeImages(req.Images)
	if err != nil {
		return nil, err
	}
	stored := false
	defer func() {
		if !stored {
			m.dropImages(imageIDs(images))
		}
	}()
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var convID string
	if byID {
		convID = req.ConversationID
		if err := memberTx(tx, convID, senderID, "sends to"); err != nil {
			return nil, err
		}
	} else if convID, err = findOrCreateDirectTx(tx, senderID, req.To); err != nil {
		return nil, err
	}
	if !m.allowSend(senderID, time.Now()) {
		return nil, Fail(api.ErrCoreTooMany, "", "message refused: %d messages per sender per %s", sendCap, sendWindow)
	}
	if req.ReplyTo != "" {
		var n int
		if err := tx.QueryRow(`SELECT COUNT(*) FROM messages WHERE id=?1 AND conversation_id=?2`,
			req.ReplyTo, convID).Scan(&n); err != nil {
			return nil, err
		}
		if n == 0 {
			return nil, Fail(api.ErrCoreNotFound, "", "reply_to message %s is not in this conversation", req.ReplyTo)
		}
	}
	id, err := NewID("msg_")
	if err != nil {
		return nil, err
	}
	now := Now()
	var about, reply any
	if req.AboutWI != "" {
		about = req.AboutWI
	}
	if req.ReplyTo != "" {
		reply = req.ReplyTo
	}
	res, err := tx.Exec(`INSERT INTO messages(id, conversation_id, sender_id, text, about_wi, reply_to, created_at, ai_drafted)
		VALUES (?1,?2,?3,?4,?5,?6,?7,?8)`, id, convID, senderID, req.Text, about, reply, now, req.AIDrafted)
	if err != nil {
		return nil, err
	}
	seq, err := res.LastInsertId()
	if err != nil {
		return nil, err
	}
	if err := insertImagesTx(tx, id, images); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	stored = true
	return &api.Message{ID: id, Seq: seq, ConversationID: convID, SenderID: senderID, Text: req.Text,
		AboutWI: req.AboutWI, ReplyTo: req.ReplyTo, CreatedAt: now, AIDrafted: req.AIDrafted, Images: images}, nil
}

func (m *MessageManager) allowSend(senderID string, now time.Time) bool {
	m.floodMu.Lock()
	defer m.floodMu.Unlock()
	if m.flood == nil {
		m.flood = map[string][]time.Time{}
	}
	cutoff := now.Add(-sendWindow)
	list := m.flood[senderID]
	kept := list[:0]
	for _, at := range list {
		if at.After(cutoff) {
			kept = append(kept, at)
		}
	}
	if len(kept) >= sendCap {
		m.flood[senderID] = kept
		return false
	}
	m.flood[senderID] = append(kept, now)
	return true
}

func findOrCreateDirectTx(tx *sql.Tx, a, b string) (string, error) {
	pair := []string{a, b}
	sort.Strings(pair)
	key := pair[0] + "\x00" + pair[1]
	var id string
	err := tx.QueryRow(`SELECT id FROM conversations WHERE direct_key=?1`, key).Scan(&id)
	if err == nil {
		return id, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	id, err = NewID("conv_")
	if err != nil {
		return "", err
	}
	now := Now()
	if _, err := tx.Exec(`INSERT INTO conversations(id, kind, direct_key, created_at)
		VALUES (?1,'direct',?2,?3)`, id, key, now); err != nil {
		return "", err
	}
	for _, u := range pair {
		if _, err := tx.Exec(`INSERT INTO conversation_members(conversation_id,user_id,delivered_seq,read_seq,joined_at)
			VALUES (?1,?2,0,0,?3)`, id, u, now); err != nil {
			return "", err
		}
	}
	return id, nil
}

// A second statement outside the transaction would never return: the store has one connection.
type rowQuerier interface {
	QueryRow(query string, args ...any) *sql.Row
}

func requireHumans(q rowQuerier, ids []string, field string) error {
	for _, id := range ids {
		var kind string
		err := q.QueryRow(`SELECT kind FROM users WHERE id=?1`, id).Scan(&kind)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && kind != "human") {
			return Fail(api.ErrCoreNotFound, "", "%s must name an existing human user (got %q)", field, id)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func memberTx(tx *sql.Tx, convID, callerID, action string) error {
	var n int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM conversations WHERE id=?1`, convID).Scan(&n); err != nil {
		return err
	}
	if n == 0 {
		return Fail(api.ErrCoreNotFound, "", "conversation %q", convID)
	}
	if err := tx.QueryRow(`SELECT COUNT(*) FROM conversation_members WHERE conversation_id=?1 AND user_id=?2`,
		convID, callerID).Scan(&n); err != nil {
		return err
	}
	if n == 0 {
		return Fail(api.ErrAuthForbidden, "", "only a member of conversation %s %s it", convID, action)
	}
	return nil
}
