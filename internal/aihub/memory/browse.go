package memory

// The tie-break is the rowid: julianday() keeps only milliseconds, so creates of one millisecond tie.

import (
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"strconv"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

const browseSortKeys = `"updated" or "created"`

const browseCursorVersion = "2"

const defaultBrowseLimit = 20

func (s *Store) Browse(projects []string, sort, after, memType, writerKind string, tags []string, limit int, allowed func(*Entry) bool) ([]Entry, string, error) {
	if sort == "" {
		sort = "updated"
	}
	if sort != "updated" && sort != "created" {
		return nil, "", errf(api.ErrMemBadInput, "", "sort must be %s", browseSortKeys)
	}
	if writerKind != "" && !writerKinds[writerKind] {
		return nil, "", errf(api.ErrMemBadInput, "", "writer_kind must be session or step")
	}
	if memType == "*" {
		memType = ""
	}
	if limit <= 0 {
		limit = defaultBrowseLimit
	}
	cursorSort, key, afterRow := sort, "", int64(0)
	if after != "" {
		var err error
		cursorSort, key, afterRow, err = decodeBrowseCursor(after)
		if err != nil {
			return nil, "", err
		}
		if cursorSort != sort {
			return nil, "", errf(api.ErrMemBadInput, "",
				"invalid cursor: issued for sort %q, requested %q", cursorSort, sort)
		}
	}
	if projects != nil && len(projects) == 0 {
		return []Entry{}, "", nil
	}
	column := "updated_at"
	if sort == "created" {
		column = "created_at"
	}
	// allowed must do no I/O: the statement is still open.
	where, args := browseFilter(projects, memType, writerKind, tags)
	if after != "" {
		n := len(args)
		where += " AND (julianday(m." + column + ") < julianday(?" + strconv.Itoa(n+1) + ")" +
			" OR (julianday(m." + column + ") = julianday(?" + strconv.Itoa(n+1) + ")" +
			" AND m.rowid < ?" + strconv.Itoa(n+2) + "))"
		args = append(args, key, afterRow)
	}
	rows, err := s.db.Query(browseSelect+where+" ORDER BY julianday(m."+column+") DESC, m.rowid DESC", args...)
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()
	out := []Entry{}
	rowids := []int64{}
	for rows.Next() {
		e, rowid, err := scanBrowseRow(rows)
		if err != nil {
			return nil, "", err
		}
		if allowed != nil && !allowed(e) {
			continue
		}
		out = append(out, *e)
		rowids = append(rowids, rowid)
		if len(out) > limit {
			break
		}
	}
	if err := rows.Err(); err != nil {
		return nil, "", err
	}
	next := ""
	if len(out) > limit {
		last := out[limit-1]
		key := last.UpdatedAt
		if sort == "created" {
			key = last.CreatedAt
		}
		next = encodeBrowseCursor(sort, key, rowids[limit-1])
		out = out[:limit]
	}
	return out, next, nil
}

// The columns are in scanBrowseRow's order.
const browseSelect = `SELECT m.rowid, m.id, m.project_id, m.owner_user_id, u.display_name, m.work_item_id, m.type,
		m.title, m.visibility, m.content_sha, m.content_len, m.tags, m.related, m.status, m.created_at, m.updated_at,
		m.writer_kind, m.writer_details
		FROM memories m JOIN users u ON u.id = m.owner_user_id JOIN projects p ON p.id = m.project_id`

func browseFilter(projects []string, memType, writerKind string, tags []string) (string, []any) {
	where := " WHERE m.status='active' AND m.content IS NOT NULL AND p.deleted_at IS NULL"
	args := []any{}
	if len(projects) > 0 {
		ph := make([]string, len(projects))
		for i, p := range projects {
			ph[i] = "?" + strconv.Itoa(len(args)+i+1)
			args = append(args, p)
		}
		where += " AND m.project_id IN (" + strings.Join(ph, ",") + ")"
	}
	if memType != "" {
		if prefix, ok := strings.CutSuffix(memType, ".*"); ok {
			n := len(args)
			where += " AND substr(m.type,1,?" + strconv.Itoa(n+1) + ")=?" + strconv.Itoa(n+2)
			args = append(args, len(prefix)+1, prefix+".")
		} else {
			where += " AND m.type=?" + strconv.Itoa(len(args)+1)
			args = append(args, memType)
		}
	}
	if writerKind != "" {
		where += " AND m.writer_kind=?" + strconv.Itoa(len(args)+1)
		args = append(args, writerKind)
	}
	for _, tag := range tags {
		where += " AND EXISTS (SELECT 1 FROM json_each(m.tags) je WHERE je.value=?" +
			strconv.Itoa(len(args)+1) + ")"
		args = append(args, tag)
	}
	return where, args
}

// An entry the caller cannot read is not counted: a count must not leak it.
func (s *Store) BrowseTotal(projects []string, memType, writerKind string, tags []string, allowed func(*Entry) bool) (int, error) {
	if memType == "*" {
		memType = ""
	}
	if writerKind != "" && !writerKinds[writerKind] {
		return 0, errf(api.ErrMemBadInput, "", "writer_kind must be session or step")
	}
	if projects != nil && len(projects) == 0 {
		return 0, nil
	}
	where, args := browseFilter(projects, memType, writerKind, tags)
	rows, err := s.db.Query(browseSelect+where, args...)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	total := 0
	for rows.Next() {
		e, _, err := scanBrowseRow(rows)
		if err != nil {
			return 0, err
		}
		if allowed == nil || allowed(e) {
			total++
		}
	}
	return total, rows.Err()
}

type browseScanner interface{ Scan(dest ...any) error }

func scanBrowseRow(scan browseScanner) (*Entry, int64, error) {
	var e Entry
	var rowid int64
	var wi, title, writerKind, writerDetails sql.NullString
	var tags, related string
	if err := scan.Scan(&rowid, &e.ID, &e.ProjectID, &e.OwnerUserID, &e.OwnerDisplayName, &wi, &e.Type, &title, &e.Visibility,
		&e.ContentSHA, &e.ContentLen, &tags, &related, &e.Status, &e.CreatedAt, &e.UpdatedAt,
		&writerKind, &writerDetails); err != nil {
		return nil, 0, err
	}
	if wi.Valid {
		e.WorkItemID = &wi.String
	}
	if title.Valid {
		e.Title = &title.String
	}
	if writerKind.Valid {
		e.WriterKind = &writerKind.String
	}
	if writerDetails.Valid {
		e.WriterDetails = json.RawMessage(writerDetails.String)
	}
	_ = jsonUnmarshalStrings(tags, &e.Tags)
	_ = jsonUnmarshalStrings(related, &e.Related)
	return &e, rowid, nil
}

func jsonUnmarshalStrings(raw string, out *[]string) error {
	if raw != "" {
		if err := json.Unmarshal([]byte(raw), out); err != nil {
			return err
		}
	}
	if *out == nil {
		*out = []string{}
	}
	return nil
}

func encodeBrowseCursor(sort, key string, rowid int64) string {
	return base64.RawURLEncoding.EncodeToString(
		[]byte(browseCursorVersion + "|" + sort + "|" + key + "|" + strconv.FormatInt(rowid, 10)))
}

func decodeBrowseCursor(cursor string) (sort, key string, rowid int64, err error) {
	raw, derr := base64.RawURLEncoding.DecodeString(cursor)
	if derr != nil {
		return "", "", 0, errf(api.ErrMemBadInput, "", "invalid cursor")
	}
	parts := strings.Split(string(raw), "|")
	if len(parts) != 4 || parts[0] != browseCursorVersion {
		return "", "", 0, errf(api.ErrMemBadInput, "", "invalid cursor")
	}
	sort, key = parts[1], parts[2]
	rowid, perr := strconv.ParseInt(parts[3], 10, 64)
	if perr != nil {
		return "", "", 0, errf(api.ErrMemBadInput, "", "invalid cursor")
	}
	if _, perr := time.Parse(time.RFC3339Nano, key); perr != nil {
		return "", "", 0, errf(api.ErrMemBadInput, "", "invalid cursor")
	}
	return sort, key, rowid, nil
}
