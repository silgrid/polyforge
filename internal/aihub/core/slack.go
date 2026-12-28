package core

import "errors"

// ErrSlackTaken refuses a Slack account another user has bound.
var ErrSlackTaken = errors.New("this Slack account is bound to another user")

// SlackPerson is a user who bound a Slack account. DM is their private chat with the app, "" before its first message.
type SlackPerson struct{ UserID, SlackID, DM string }

type SlackManager struct{ db *DB }

func NewSlackManager(db *DB) *SlackManager { return &SlackManager{db: db} }

func (m *SlackManager) People() ([]SlackPerson, error) { return m.people(`ORDER BY user_id`) }

// Person is who bound the Slack account slackID, nil for nobody.
func (m *SlackManager) Person(slackID string) (*SlackPerson, error) {
	return first(m.people(`WHERE slack_id=?1`, slackID))
}

// User is the account userID bound, nil for none.
func (m *SlackManager) User(userID string) (*SlackPerson, error) {
	return first(m.people(`WHERE user_id=?1`, userID))
}

func first[T any](list []T, err error) (*T, error) {
	if err != nil || len(list) == 0 {
		return nil, err
	}
	return &list[0], nil
}

func (m *SlackManager) people(where string, args ...any) ([]SlackPerson, error) {
	rows, err := m.db.Query(`SELECT user_id, slack_id, dm FROM slack_users `+where, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []SlackPerson
	for rows.Next() {
		var p SlackPerson
		if err := rows.Scan(&p.UserID, &p.SlackID, &p.DM); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// Bind gives userID the Slack account slackID and returns the user's name. What happened before is never sent.
func (m *SlackManager) Bind(userID, slackID string) (string, error) {
	tx, err := m.db.Begin()
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var name, owner string
	if err := tx.QueryRow(`SELECT display_name, COALESCE((SELECT user_id FROM slack_users WHERE slack_id=?2), '')
		FROM users WHERE id=?1`, userID, slackID).Scan(&name, &owner); err != nil {
		return "", err
	}
	if owner != "" && owner != userID {
		return "", ErrSlackTaken
	}
	for _, q := range []struct {
		sql  string
		args []any
	}{
		{`DELETE FROM slack_users WHERE user_id=?1`, []any{userID}},
		{`INSERT INTO slack_users(user_id, slack_id, event_id) SELECT ?1, ?2, COALESCE(MAX(id),0) FROM wi_events`, []any{userID, slackID}},
		{`UPDATE conversation_members SET slack_seq=(SELECT COALESCE(MAX(seq),0) FROM messages) WHERE user_id=?1`, []any{userID}},
	} {
		if _, err := tx.Exec(q.sql, q.args...); err != nil {
			return "", err
		}
	}
	return name, tx.Commit()
}

func (m *SlackManager) SetDM(p SlackPerson, dm string) error {
	_, err := m.db.Exec(`UPDATE slack_users SET dm=?3 WHERE user_id=?1 AND slack_id=?2`, p.UserID, p.SlackID, dm)
	return err
}

// ForgetDMs drops every private chat, which belongs to one app; the next round greets everybody in a new one and asks
// there what still waits.
func (m *SlackManager) ForgetDMs() error {
	_, err := m.db.Exec(`UPDATE slack_questions SET ts=''; UPDATE slack_users SET dm=''`)
	return err
}

func (m *SlackManager) Unbind(userID string) error {
	_, err := m.db.Exec(`DELETE FROM slack_users WHERE user_id=?1`, userID)
	return err
}

// Clear unbinds everybody.
func (m *SlackManager) Clear() error {
	_, err := m.db.Exec(`DELETE FROM slack_users`)
	return err
}
