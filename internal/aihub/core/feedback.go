package core

// feedback.go: the feedback intake's store side. A report becomes a draft
// work item in the configured project (source human, label feedback,
// attrs.feedback), filed by the built-in user api.FeedbackReporterID; a
// later report with the same signature (error code + pf version) while
// that work item is not canceled becomes a comment on it instead.

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/secretpat"
)

// Feedback bounds. The text bound counts every text field of a report;
// the screenshot has its own.
const (
	MaxFeedbackTextBytes       = 256 << 10
	MaxFeedbackScreenshotBytes = 1 << 20
	maxFeedbackItems           = 32
	maxFeedbackVersions        = 8
	maxFeedbackList            = 200
	feedbackGoalRunes          = 120
)

var (
	feedbackClientID   = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	feedbackVersionKey = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,31}$`)
)

// FeedbackManager files and answers feedback reports.
type FeedbackManager struct {
	db  *DB
	wis *WIManager
	// mu makes the duplicate lookup and the write one step: two reports of
	// one signature arriving together must not both file a work item.
	mu        sync.Mutex
	projectID string
}

// NewFeedbackManager answers a manager with no project: Submit refuses
// until Enable names one.
func NewFeedbackManager(db *DB, wis *WIManager) *FeedbackManager {
	return &FeedbackManager{db: db, wis: wis}
}

// Enable resolves the project reports are filed in (name or id; it must
// exist) and creates the built-in reporter when missing. The reporter is
// a machine user with no key: nobody signs in as it.
func (m *FeedbackManager) Enable(project string) error {
	var id string
	err := m.db.QueryRow(`SELECT id FROM projects WHERE name=?1 OR id=?1`, project).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("feedback project %q does not exist", project)
	}
	if err != nil {
		return err
	}
	if _, err := m.db.Exec(`INSERT OR IGNORE INTO users(id, display_name, email, kind, role, created_at)
		VALUES (?1, 'feedback', NULL, 'machine', 'writer', ?2)`, api.FeedbackReporterID, Now()); err != nil {
		return err
	}
	m.projectID = id
	return nil
}

// FeedbackInput is one verified report: the install that signed it, the
// hash of the address it came from and the decoded screenshot.
type FeedbackInput struct {
	InstallID      string
	PublicKey      string
	IPHash         string
	Report         api.FeedbackSubmit
	Screenshot     []byte
	ScreenshotType string
}

// FeedbackSignature answers a report's signature, "" when it has none
// (no error code or no pf version): such a report is never merged.
func FeedbackSignature(r api.FeedbackSubmit) string {
	code, pf := strings.TrimSpace(r.ErrorCode), strings.TrimSpace(r.Versions["pf"])
	if code == "" || pf == "" {
		return ""
	}
	return code + "@" + pf
}

// CheckFeedback refuses a report the intake does not store: a bad shape
// (CORE-400), over the text bound (CORE-413) or carrying a secret-shaped
// value (CORE-422).
func CheckFeedback(r *api.FeedbackSubmit) error {
	if !feedbackClientID.MatchString(r.ID) {
		return Fail(api.ErrCoreBadInput, "", "id: 1-64 characters of A-Z a-z 0-9 _ -")
	}
	switch r.Kind {
	case "":
		r.Kind = api.FeedbackKindBug
	case api.FeedbackKindBug, api.FeedbackKindSuggestion:
	default:
		return Fail(api.ErrCoreBadInput, "", "kind %q: bug or suggestion", r.Kind)
	}
	if strings.TrimSpace(r.Summary) == "" {
		return Fail(api.ErrCoreBadInput, "", "summary required")
	}
	if len(r.ErrorCode) > 128 || strings.ContainsAny(r.ErrorCode, "\r\n") {
		return Fail(api.ErrCoreBadInput, "", "error_code: one line of at most 128 bytes")
	}
	if len(r.Versions) > maxFeedbackVersions {
		return Fail(api.ErrCoreBadInput, "", "versions: at most %d entries", maxFeedbackVersions)
	}
	for k, v := range r.Versions {
		if !feedbackVersionKey.MatchString(k) || len(v) > 128 || strings.ContainsAny(v, "\r\n") {
			return Fail(api.ErrCoreBadInput, "", "versions[%q]: a lowercase name and one line of at most 128 bytes", k)
		}
	}
	if len(r.Context) > maxFeedbackItems {
		return Fail(api.ErrCoreBadInput, "", "context: at most %d items", maxFeedbackItems)
	}
	size := len(r.Summary) + len(r.Expected) + len(r.ErrorCode)
	for i, it := range r.Context {
		if strings.TrimSpace(it.ID) == "" || len(it.ID) > 64 || len(it.Label) > 200 ||
			strings.ContainsAny(it.ID+it.Label, "\r\n") {
			return Fail(api.ErrCoreBadInput, "", "context[%d]: an id of at most 64 bytes and a label of at most 200, one line each", i)
		}
		size += len(it.ID) + len(it.Label) + len(it.Content)
	}
	for k, v := range r.Versions {
		size += len(k) + len(v)
	}
	if size > MaxFeedbackTextBytes {
		return Fail(api.ErrCoreTooLarge, "", "the report's text is %d bytes, over the %d-byte bound", size, MaxFeedbackTextBytes)
	}
	fields := []struct{ name, text string }{{"summary", r.Summary}, {"expected", r.Expected}, {"error_code", r.ErrorCode}}
	for _, k := range sortedKeys(r.Versions) {
		fields = append(fields, struct{ name, text string }{"versions." + k, r.Versions[k]})
	}
	for _, it := range r.Context {
		fields = append(fields, struct{ name, text string }{"context." + it.ID, it.Label + "\n" + it.Content})
	}
	for _, f := range fields {
		if pat, hit := secretpat.Scan(f.text); hit {
			return Fail(api.ErrCoreSecret, "", "report refused: %s carries secret-shaped content (%s), which is never stored", f.name, pat)
		}
	}
	return nil
}

func sortedKeys(m map[string]string) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// Submit stores one checked report (CheckFeedback ran) and answers its
// acceptance. A resend of an accepted report id answers the first
// acceptance unchanged.
func (m *FeedbackManager) Submit(in FeedbackInput) (*api.FeedbackAccepted, error) {
	if m.projectID == "" {
		return nil, Fail(api.ErrCoreNotFound, "", "the feedback intake is not open on this AIHub")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if done, err := m.accepted(in.InstallID, in.Report.ID); done != nil || err != nil {
		return done, err
	}
	sig := FeedbackSignature(in.Report)
	feedbackID, err := NewID("fb_")
	if err != nil {
		return nil, err
	}
	if sig != "" {
		var wiID string
		err := m.db.QueryRow(`SELECT r.work_item_id FROM feedback_reports r JOIN work_items w ON w.id = r.work_item_id
			WHERE r.sig=?1 AND r.comment_id IS NULL AND w.status <> ?2 AND w.project_id = ?3
			ORDER BY r.created_at, r.id LIMIT 1`, sig, api.StatusCanceled, m.projectID).Scan(&wiID)
		if err == nil {
			return m.merge(in, feedbackID, sig, wiID)
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
	}
	content := feedbackBody(in, feedbackID)
	attrs := map[string]any{api.FeedbackAttrsKey: map[string]any{
		"feedback_id": feedbackID, "install": in.InstallID, "kind": in.Report.Kind,
		"sig": sig, "versions": in.Report.Versions,
	}}
	// The idempotency key is the install's report id: a crash after the
	// create and before the report row leaves a resend finding the same
	// work item instead of filing a second.
	wi, _, err := m.wis.CreateIdempotent(CreateRequest{
		Project: m.projectID, Goal: feedbackGoal(in.Report), Content: &content,
		Labels: []string{api.FeedbackLabel}, Attrs: attrs, Reporter: api.FeedbackReporterID,
		Source: api.SourceHuman, IdempotencyKey: "feedback:" + in.InstallID + ":" + in.Report.ID,
	})
	if err != nil {
		return nil, err
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if err := m.recordTx(tx, in, feedbackID, sig, wi.ID, nil); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &api.FeedbackAccepted{FeedbackID: feedbackID, WorkItemSlug: wi.Slug}, nil
}

func (m *FeedbackManager) merge(in FeedbackInput, feedbackID, sig, wiID string) (*api.FeedbackAccepted, error) {
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	c, err := addCommentTx(tx, wiID, api.FeedbackReporterID, api.AddCommentRequest{Body: feedbackBody(in, feedbackID)})
	if err != nil {
		return nil, err
	}
	if err := m.recordTx(tx, in, feedbackID, sig, wiID, &c.ID); err != nil {
		return nil, err
	}
	var slug string
	if err := tx.QueryRow(`SELECT p.name || '#' || w.seq FROM work_items w JOIN projects p ON p.id = w.project_id WHERE w.id=?1`,
		wiID).Scan(&slug); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &api.FeedbackAccepted{FeedbackID: feedbackID, WorkItemSlug: slug, Merged: true}, nil
}

func (m *FeedbackManager) recordTx(tx *sql.Tx, in FeedbackInput, feedbackID, sig, wiID string, commentID *string) error {
	now := Now()
	if _, err := tx.Exec(`INSERT INTO feedback_installs(install_id, public_key, first_seen, last_seen, last_ip_hash)
		VALUES (?1,?2,?3,?3,?4)
		ON CONFLICT(install_id) DO UPDATE SET last_seen=excluded.last_seen, last_ip_hash=excluded.last_ip_hash`,
		in.InstallID, in.PublicKey, now, in.IPHash); err != nil {
		return err
	}
	var shotType any
	var shot any
	if len(in.Screenshot) > 0 {
		shotType, shot = in.ScreenshotType, in.Screenshot
	}
	var cid any
	if commentID != nil {
		cid = *commentID
	}
	_, err := tx.Exec(`INSERT INTO feedback_reports(id, install_id, client_id, work_item_id, comment_id, sig, screenshot_type, screenshot, created_at)
		VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)`,
		feedbackID, in.InstallID, in.Report.ID, wiID, cid, sig, shotType, shot, now)
	return err
}

// accepted answers the earlier acceptance of (install, report id), nil
// when there is none.
func (m *FeedbackManager) accepted(installID, clientID string) (*api.FeedbackAccepted, error) {
	var a api.FeedbackAccepted
	err := m.db.QueryRow(`SELECT r.id, p.name || '#' || w.seq, r.comment_id IS NOT NULL
		FROM feedback_reports r JOIN work_items w ON w.id = r.work_item_id JOIN projects p ON p.id = w.project_id
		WHERE r.install_id=?1 AND r.client_id=?2`, installID, clientID).Scan(&a.FeedbackID, &a.WorkItemSlug, &a.Merged)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &a, nil
}

// FeedbackState maps a work item's status to what a submitter reads.
func FeedbackState(status string) string {
	switch status {
	case api.StatusRunning, api.StatusPaused, api.StatusParked, api.StatusWrapping:
		return api.FeedbackStateFixing
	case api.StatusDone:
		return api.FeedbackStateFixed
	case api.StatusCanceled:
		return api.FeedbackStateWontfix
	}
	return api.FeedbackStateReceived
}

// List answers the install's reports, newest first: their state, never
// their content.
func (m *FeedbackManager) List(installID string) (*api.FeedbackStatusList, error) {
	rows, err := m.db.Query(`SELECT r.id, r.client_id, r.created_at, w.id, w.status, COALESCE(w.milestone,''),
			COALESCE(json_extract(w.attrs, '$.fixed_in'), '')
		FROM feedback_reports r JOIN work_items w ON w.id = r.work_item_id
		WHERE r.install_id=?1 ORDER BY r.created_at DESC, r.id DESC LIMIT ?2`, installID, maxFeedbackList)
	if err != nil {
		return nil, err
	}
	type row struct {
		st                               api.FeedbackStatus
		wiID, status, milestone, fixedIn string
	}
	var got []row
	for rows.Next() {
		var x row
		var fixed any
		if err := rows.Scan(&x.st.FeedbackID, &x.st.ClientID, &x.st.CreatedAt, &x.wiID, &x.status, &x.milestone, &fixed); err != nil {
			rows.Close()
			return nil, err
		}
		if s, ok := fixed.(string); ok {
			x.fixedIn = s
		}
		got = append(got, x)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	out := &api.FeedbackStatusList{Reports: []api.FeedbackStatus{}}
	for _, x := range got {
		x.st.State = FeedbackState(x.status)
		switch x.st.State {
		case api.FeedbackStateFixed:
			x.st.FixedIn = x.fixedIn
			if x.st.FixedIn == "" {
				x.st.FixedIn = x.milestone
			}
		case api.FeedbackStateWontfix:
			reason, err := m.cancelReason(x.wiID)
			if err != nil {
				return nil, err
			}
			x.st.Reason = reason
		}
		out.Reports = append(out.Reports, x.st)
	}
	return out, nil
}

// cancelReason answers the first line of the work item's latest cancel
// reason, "" when it carried none.
func (m *FeedbackManager) cancelReason(wiID string) (string, error) {
	var payload string
	err := m.db.QueryRow(`SELECT payload FROM wi_events WHERE work_item_id=?1 AND event_type='work_item_canceled'
		ORDER BY id DESC LIMIT 1`, wiID).Scan(&payload)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	var body struct {
		Reason string `json:"reason"`
	}
	_ = json.Unmarshal([]byte(payload), &body)
	line, _, _ := strings.Cut(strings.TrimSpace(body.Reason), "\n")
	return strings.TrimSpace(line), nil
}

// Screenshot answers a report's work item and its image, data nil when
// the report carried none.
func (m *FeedbackManager) Screenshot(feedbackID string) (wiID, mime string, data []byte, err error) {
	var t sql.NullString
	err = m.db.QueryRow(`SELECT work_item_id, screenshot_type, screenshot FROM feedback_reports WHERE id=?1`, feedbackID).
		Scan(&wiID, &t, &data)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", nil, Fail(api.ErrCoreNotFound, "", "feedback %s", feedbackID)
	}
	return wiID, t.String, data, err
}

func feedbackGoal(r api.FeedbackSubmit) string {
	line, _, _ := strings.Cut(strings.TrimSpace(r.Summary), "\n")
	line = strings.TrimSpace(line)
	if utf8.RuneCountInString(line) > feedbackGoalRunes {
		line = string([]rune(line)[:feedbackGoalRunes]) + "…"
	}
	return "feedback: " + line
}

// feedbackBody renders a report as the work item's content or the merge
// comment. Submitted text is fenced with a fence longer than any backtick
// run inside it, so it cannot close the block.
func feedbackBody(in FeedbackInput, feedbackID string) string {
	r := in.Report
	var b strings.Builder
	fmt.Fprintf(&b, "Feedback `%s` (%s) from install `%s`.\n\n", feedbackID, r.Kind, in.InstallID)
	if r.ErrorCode != "" {
		fmt.Fprintf(&b, "- error code: %s\n", inlineText(r.ErrorCode))
	}
	for _, k := range sortedKeys(r.Versions) {
		fmt.Fprintf(&b, "- %s: %s\n", k, inlineText(r.Versions[k]))
	}
	if len(in.Screenshot) > 0 {
		fmt.Fprintf(&b, "- screenshot: GET /api/v1/feedback/%s/screenshot (%s, %d bytes)\n", feedbackID, in.ScreenshotType, len(in.Screenshot))
	}
	b.WriteString("\n### What happened\n\n")
	b.WriteString(fenced(r.Summary))
	if strings.TrimSpace(r.Expected) != "" {
		b.WriteString("\n### Expected\n\n")
		b.WriteString(fenced(r.Expected))
	}
	for _, it := range r.Context {
		fmt.Fprintf(&b, "\n### %s (%s)\n\n", inlineText(it.Label), inlineText(it.ID))
		b.WriteString(fenced(it.Content))
	}
	return b.String()
}

func inlineText(s string) string {
	return strings.NewReplacer("`", "'", "\r", " ", "\n", " ").Replace(s)
}

func fenced(s string) string {
	longest, run := 0, 0
	for _, c := range s {
		if c == '`' {
			run++
			if run > longest {
				longest = run
			}
		} else {
			run = 0
		}
	}
	fence := strings.Repeat("`", max(3, longest+1))
	return fence + "text\n" + strings.TrimRight(s, "\n") + "\n" + fence + "\n"
}
