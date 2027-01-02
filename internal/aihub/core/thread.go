package core

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strings"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/secretpat"
)

const threadExcerptRunes = 500

// ThreadTarget is the work item or memory a thread of comments belongs to.
type ThreadTarget struct{ column, id string }

func WorkItemThread(id string) ThreadTarget { return ThreadTarget{"work_item_id", id} }
func MemoryThread(id string) ThreadTarget   { return ThreadTarget{"memory_id", id} }

type ThreadPerson struct {
	ID, Kind, Role string
	RepliedTo      bool
}

const threadSQL = `SELECT c.id, c.author, u.display_name, c.ai_drafted, c.body, COALESCE(c.reply_to,''), c.created_at
	FROM thread_comments c JOIN users u ON u.id=c.author WHERE `

func scanThreadComment(scan func(...any) error) (c api.ThreadComment, err error) {
	err = scan(&c.ID, &c.Author, &c.AuthorName, &c.AIDrafted, &c.Body, &c.ReplyTo, &c.CreatedAt)
	return c, err
}

func (db *DB) Thread(on ThreadTarget) ([]api.ThreadComment, error) {
	rows, err := db.Query(threadSQL+`c.`+on.column+`=?1 ORDER BY c.seq`, on.id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []api.ThreadComment{}
	for rows.Next() {
		c, err := scanThreadComment(rows.Scan)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// ThreadPeople is whom a comment on this target concerns: its owner and, for a reply, the author of what it answers.
func (db *DB) ThreadPeople(on ThreadTarget, replyTo string) ([]ThreadPerson, error) {
	owner, err := db.threadOwner(on)
	if err != nil {
		return nil, err
	}
	var replied string
	if replyTo != "" {
		err := db.QueryRow(`SELECT author FROM thread_comments WHERE id=?1 AND `+on.column+`=?2`, replyTo, on.id).Scan(&replied)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, Fail(api.ErrCoreNotFound, "", "reply_to comment %s is not on %s", replyTo, on.id)
		}
		if err != nil {
			return nil, err
		}
	}
	rows, err := db.Query(`SELECT id, kind, role FROM users WHERE id IN (?1,?2)`, owner, replied)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ThreadPerson
	for rows.Next() {
		var p ThreadPerson
		if err := rows.Scan(&p.ID, &p.Kind, &p.Role); err != nil {
			return nil, err
		}
		p.RepliedTo = p.ID == replied
		out = append(out, p)
	}
	return out, rows.Err()
}

func (db *DB) threadOwner(on ThreadTarget) (owner string, err error) {
	if on.column == "memory_id" {
		err = db.QueryRow(`SELECT owner_user_id FROM memories WHERE id=?1`, on.id).Scan(&owner)
		return owner, err
	}
	var reporter, assignee, attrsText string
	if err := db.QueryRow(`SELECT reporter, COALESCE(assignee,''), attrs FROM work_items WHERE id=?1`, on.id).
		Scan(&reporter, &assignee, &attrsText); err != nil {
		return "", err
	}
	attrs := map[string]any{}
	_ = json.Unmarshal([]byte(attrsText), &attrs)
	return executorOf(reporter, &assignee, attrs), nil
}

// AddThreadComment stores the comment together with a direct message to everyone in tell.
func (db *DB) AddThreadComment(on ThreadTarget, author string, req api.ThreadCommentRequest, tell []ThreadPerson) (*api.ThreadComment, error) {
	if strings.TrimSpace(req.Body) == "" {
		return nil, Fail(api.ErrCoreBadInput, "", "comment body required")
	}
	if name, hit := secretpat.Scan(req.Body); hit {
		return nil, Fail(api.ErrCoreSecret, "", "comment refused: secret-shaped content (%s) is never stored or sent", name)
	}
	id, err := NewID("cmt_")
	if err != nil {
		return nil, err
	}
	tx, err := db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if err := threadProjectLiveTx(tx, on); err != nil {
		return nil, err
	}
	now := Now()
	if _, err := tx.Exec(`INSERT INTO thread_comments(id, `+on.column+`, author, ai_drafted, body, reply_to, created_at)
		VALUES (?1,?2,?3,?4,?5,NULLIF(?6,''),?7)`, id, on.id, author, req.AIDrafted, req.Body, req.ReplyTo, now); err != nil {
		return nil, err
	}
	c, err := scanThreadComment(tx.QueryRow(threadSQL+`c.id=?1`, id).Scan)
	if err != nil {
		return nil, err
	}
	if len(tell) > 0 {
		if err := tellThreadTx(tx, on, c, tell); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &c, nil
}

func threadProjectLiveTx(tx *sql.Tx, on ThreadTarget) error {
	q := `SELECT p.name, p.deleted_at FROM work_items w JOIN projects p ON p.id=w.project_id WHERE w.id=?1`
	if on.column == "memory_id" {
		q = `SELECT p.name, p.deleted_at FROM memories m JOIN projects p ON p.id=m.project_id WHERE m.id=?1`
	}
	var pName string
	var deletedAt sql.NullString
	err := tx.QueryRow(q, on.id).Scan(&pName, &deletedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Fail(api.ErrCoreNotFound, "", "%s not found", on.id)
	}
	if err != nil {
		return err
	}
	if deletedAt.Valid {
		return Fail(api.ErrCoreGone, "PROJECT_DELETED", "project %s has been deleted", pName)
	}
	return nil
}

func tellThreadTx(tx *sql.Tx, on ThreadTarget, c api.ThreadComment, tell []ThreadPerson) error {
	var slug, title string
	var err error
	if on.column == "memory_id" {
		err = tx.QueryRow(`SELECT COALESCE(title,id) FROM memories WHERE id=?1`, on.id).Scan(&title)
	} else {
		err = tx.QueryRow(`SELECT p.name || '#' || w.seq, w.goal FROM work_items w JOIN projects p ON p.id=w.project_id
			WHERE w.id=?1`, on.id).Scan(&slug, &title)
	}
	if err != nil {
		return err
	}
	where := "记忆「" + title + "」"
	if slug != "" {
		where = " " + slug + "「" + title + "」"
	}
	excerpt := c.Body
	if r := []rune(excerpt); len(r) > threadExcerptRunes {
		excerpt = string(r[:threadExcerptRunes]) + "…"
	}
	for _, p := range tell {
		text := "评论了" + where + "：\n" + excerpt
		if p.RepliedTo {
			text = "回复了你在" + where + "的评论：\n" + excerpt
		}
		conv, err := findOrCreateDirectTx(tx, c.Author, p.ID)
		if err != nil {
			return err
		}
		id, err := NewID("msg_")
		if err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO messages(id, conversation_id, sender_id, text, about_wi, created_at, ai_drafted)
			VALUES (?1,?2,?3,?4,NULLIF(?5,''),?6,?7)`, id, conv, c.Author, text, slug, c.CreatedAt, c.AIDrafted); err != nil {
			return err
		}
	}
	return nil
}
