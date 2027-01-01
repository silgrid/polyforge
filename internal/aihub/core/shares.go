package core

import (
	"database/sql"
	"errors"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/secretpat"
)

const shareTimeFormat = "2006-01-02T15:04:05.000000000Z"

const shareSelect = `SELECT s.kind, s.user_id, u.display_name, s.item, s.name, s.note, s.version, s.hash, s.shared_at`
const shareFrom = ` FROM shared_items s JOIN users u ON u.id = s.user_id`

type SharedManager struct{ db *DB }

func NewSharedManager(db *DB) *SharedManager { return &SharedManager{db: db} }

func validShareKind(kind string) error {
	switch kind {
	case api.ShareKindAgent, api.ShareKindSkill, api.ShareKindWorkflow, api.ShareKindAutomation:
		return nil
	default:
		return Fail(api.ErrCoreBadInput, "", "kind %q is not one of agent, skill, workflow, automation", kind)
	}
}

func validShareItem(item string) error {
	if strings.TrimSpace(item) == "" {
		return Fail(api.ErrCoreBadInput, "", "item is required")
	}
	if utf8.RuneCountInString(item) > api.ShareItemMaxRunes {
		return Fail(api.ErrCoreBadInput, "", "item exceeds %d characters", api.ShareItemMaxRunes)
	}
	if strings.IndexFunc(item, func(r rune) bool {
		return r == '/' || r == '\\' || unicode.IsControl(r)
	}) >= 0 {
		return Fail(api.ErrCoreBadInput, "", "item cannot hold slashes or control characters")
	}
	return nil
}

func validShareField(field, value string, maxBytes int, required bool) error {
	if required && strings.TrimSpace(value) == "" {
		return Fail(api.ErrCoreBadInput, "", "%s is required", field)
	}
	if len(value) > maxBytes {
		return Fail(api.ErrCoreBadInput, "", "%s is %d bytes; the bound is %d", field, len(value), maxBytes)
	}
	if pat, hit := secretpat.Scan(value); hit {
		return FailExtra(api.ErrCoreSecret, "", map[string]string{"pattern": pat},
			"share refused: %s carries secret-shaped content (%s), which is never stored", field, pat)
	}
	return nil
}

func validShareContent(content string) error {
	if content == "" {
		return Fail(api.ErrCoreBadInput, "", "content is required")
	}
	if len(content) > api.ShareContentMaxBytes {
		return Fail(api.ErrCoreTooLarge, "", "content is %d bytes; the bound is %d", len(content), api.ShareContentMaxBytes)
	}
	if pat, hit := secretpat.Scan(content); hit {
		return FailExtra(api.ErrCoreSecret, "", map[string]string{"pattern": pat},
			"share refused: content carries secret-shaped content (%s), which is never stored", pat)
	}
	return nil
}

func scanShare(row interface{ Scan(...any) error }, withContent bool) (api.SharedItem, error) {
	var item api.SharedItem
	dest := []any{&item.Kind, &item.UserID, &item.UserName, &item.Item, &item.Name, &item.Note, &item.Version, &item.Hash, &item.SharedAt}
	if withContent {
		dest = append(dest, &item.Content)
	}
	return item, row.Scan(dest...)
}

func shareRights(item *api.SharedItem, callerID string, isAdmin, scoped bool) {
	item.Mine = item.UserID == callerID
	item.Removable = !scoped && (item.Mine || isAdmin)
}

func (m *SharedManager) List(callerID string, isAdmin, scoped bool, kind string) ([]api.SharedItem, error) {
	if kind != "" {
		if err := validShareKind(kind); err != nil {
			return nil, err
		}
	}
	rows, err := m.db.Query(shareSelect+shareFrom+`
		WHERE (?1 = '' OR s.kind = ?1)
		ORDER BY s.shared_at DESC, s.kind ASC, s.user_id ASC, s.item ASC`, kind)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []api.SharedItem{}
	for rows.Next() {
		row, err := scanShare(rows, false)
		if err != nil {
			return nil, err
		}
		shareRights(&row, callerID, isAdmin, scoped)
		out = append(out, row)
	}
	return out, rows.Err()
}

func (m *SharedManager) readRow(callerID string, isAdmin, scoped, withContent bool, kind, userID, item string) (*api.SharedItem, error) {
	cols := shareSelect
	if withContent {
		cols += `, s.content`
	}
	row, err := scanShare(m.db.QueryRow(cols+shareFrom+` WHERE s.kind=?1 AND s.user_id=?2 AND s.item=?3`, kind, userID, item), withContent)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "shared %s %q", kind, item)
	}
	if err != nil {
		return nil, err
	}
	shareRights(&row, callerID, isAdmin, scoped)
	return &row, nil
}

func (m *SharedManager) Get(callerID string, isAdmin, scoped bool, kind, userID, item string) (*api.SharedItem, error) {
	if err := validShareKind(kind); err != nil {
		return nil, err
	}
	return m.readRow(callerID, isAdmin, scoped, true, kind, userID, item)
}

func (m *SharedManager) Put(callerID, kind, item string, req api.ShareRequest) (*api.SharedItem, error) {
	if err := validShareKind(kind); err != nil {
		return nil, err
	}
	if err := validShareItem(item); err != nil {
		return nil, err
	}
	if err := validShareField("name", req.Name, api.ShareNameMaxBytes, true); err != nil {
		return nil, err
	}
	if err := validShareField("note", req.Note, api.ShareNoteMaxBytes, false); err != nil {
		return nil, err
	}
	if err := validShareField("version", req.Version, api.ShareVersionMaxBytes, true); err != nil {
		return nil, err
	}
	if err := validShareContent(req.Content); err != nil {
		return nil, err
	}

	hash := Sha256Hex(req.Content)
	now := time.Now().UTC().Format(shareTimeFormat)
	_, err := m.db.Exec(`INSERT INTO shared_items(kind, user_id, item, name, note, version, content, hash, shared_at)
		VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
		ON CONFLICT(kind, user_id, item) DO UPDATE SET
			name=excluded.name,
			note=excluded.note,
			version=excluded.version,
			content=excluded.content,
			hash=excluded.hash,
			shared_at=excluded.shared_at`,
		kind, callerID, item, req.Name, req.Note, req.Version, req.Content, hash, now)
	if err != nil {
		return nil, err
	}
	return m.readRow(callerID, false, false, false, kind, callerID, item)
}

func (m *SharedManager) Delete(kind, userID, item string) error {
	if err := validShareKind(kind); err != nil {
		return err
	}
	_, err := m.db.Exec(`DELETE FROM shared_items WHERE kind=?1 AND user_id=?2 AND item=?3`, kind, userID, item)
	return err
}
