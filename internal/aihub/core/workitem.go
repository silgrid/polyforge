package core

// Work items: CRUD, status changes, dependencies and events. Every door that
// changes a status follows wistatus.go's table; terminal states are read-only.

import (
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/silgrid/polyforge/internal/common/api"
)

type WIManager struct {
	db *DB
	// leases judges a write's optional lease_fence; nil refuses a fenced
	// write rather than letting it through unchecked.
	leases *LeaseManager
}

func NewWIManager(db *DB) *WIManager { return &WIManager{db: db} }

// SetLeases binds the lease store a fenced write is judged against.
func (m *WIManager) SetLeases(l *LeaseManager) { m.leases = l }

type CreateRequest struct {
	Project   string         `json:"project"` // project name or id
	Goal      string         `json:"goal"`
	Content   *string        `json:"content"`
	ParentID  *string        `json:"parent_id"`
	Priority  string         `json:"priority"`
	Milestone *string        `json:"milestone"`
	Labels    []string       `json:"labels"`
	Attrs     map[string]any `json:"attrs"`
	Reporter  string         `json:"reporter"` // user id (from auth)
	// BundleName empty leaves a registration ticket, which cannot be claimed.
	// PATCH may change it until the first claim, never after.
	BundleName *string `json:"bundle_name"`
	// RepoInventory is frozen at create (inventory.go).
	RepoInventory RepoInventoryInput `json:"repo_inventory"`
	// After names the work items (id or slug) this one runs after: one
	// `blocks` edge per entry, written INSIDE the create transaction. Any bad
	// entry refuses the whole create.
	After []string `json:"after"`
	// Exclusive refuses the create while another work item of the project on
	// the same bundle is unfinished, judged inside the create transaction. It
	// is a lane's `exclusive: true`; the caller states it because only the
	// work machine's daemon knows the lanes.
	Exclusive bool         `json:"exclusive"`
	LanePin   *api.LanePin `json:"lane_pin"`
	// Status is "" or draft, or ready — only for the butler's create (Source
	// butler) with a bundle_name.
	Status string `json:"status"`
	// Source is set by the server: from a machine-signed create's body, else
	// human whatever the body said.
	Source string `json:"source"`
	// Relations names the work items this one relates to; the new work item is
	// on each edge's blocked_wi_id side. AddDependency's rules hold, and any
	// bad entry refuses the whole create.
	Relations []Relation `json:"relations"`
	// ClaimsFollowups are claimed in the create transaction: one that is not
	// unclaimed refuses the whole create, so a work item filed for them never
	// exists without its claims.
	ClaimsFollowups []string `json:"claims_followups"`
	// IdempotencyKey: a later create of the project with the same key answers
	// the first one's work item and writes nothing (the butler on several
	// hosts, a retry after a crash).
	IdempotencyKey string `json:"idempotency_key"`
	// OpenMax refuses the butler's create while the project holds this many
	// unfinished work items of its source. The count runs after the replay
	// check, so a rerun always finds its work item, and in the create's
	// transaction, so two hosts never file past the bound.
	OpenMax int `json:"open_max,omitempty"`
}

// Relation is one create-time edge; From is the other work item's id or slug.
type Relation struct {
	Kind string `json:"kind"`
	From string `json:"from"`
}

const MaxIdempotencyKeyBytes = 256

func checkExclusiveTx(tx *sql.Tx, projectID, bundle string) error {
	var id, name, status string
	var seq sql.NullInt64
	err := tx.QueryRow(`SELECT w.id, p.name, w.seq, w.status FROM work_items w JOIN projects p ON p.id = w.project_id
		WHERE w.project_id=?1 AND w.bundle_name=?2 AND w.status NOT IN (?3, ?4, ?5)
		ORDER BY w.seq LIMIT 1`, projectID, bundle, api.StatusDone, api.StatusFailed, api.StatusCanceled).
		Scan(&id, &name, &seq, &status)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	slug := ""
	if seq.Valid {
		slug = name + "#" + strconv.FormatInt(seq.Int64, 10)
	}
	return Fail(api.ErrCoreConflict, "OPEN_ON_BUNDLE", "%s (%s) of project %s is still open on bundle %s: one at a time",
		api.DisplayName(slug, id), status, name, bundle)
}

const maxAfter = 20

func isPrepStatus(status string) bool {
	return status == api.StatusDraft || status == api.StatusNeedsOwner || status == api.StatusReady
}

func validPriority(p string) bool {
	switch p {
	case api.PriorityLow, api.PriorityNormal, api.PriorityHigh, api.PriorityUrgent:
		return true
	}
	return false
}

// reservedAttrs are the top-level attrs keys no create, PATCH or session end
// may set: the hub writes parked_seal, the holding daemon current_step, a step
// whose lane declares it claim_for (the last two through WriteAttr, which
// checks them).
var reservedAttrs = []string{parkedSealKey, api.CurrentStepKey, api.ClaimForKey}

func checkAttrs(attrs map[string]any) error {
	if err := checkAnalysisFacts(attrs); err != nil {
		return err
	}
	for _, k := range reservedAttrs {
		if _, ok := attrs[k]; ok {
			return Fail(api.ErrCoreBadInput, "EXECUTION_STATE_REJECTED",
				"attrs key %s is reserved: written by Core or the holding daemon only", k)
		}
	}
	return nil
}

// checkCreateAttrs is checkAttrs for the create path. It also refuses
// step_params: the daemon's machine-signed attrs route validates them against a
// lane, and a filer planting them here would hand a lane values no lane judged.
//
// It refuses a top-level key that carries a dot too: every reader walks dot
// paths, so no query would ever reach the value.
func checkCreateAttrs(attrs map[string]any) error {
	if err := checkAttrs(attrs); err != nil {
		return err
	}
	if err := checkKnownRedWaiver(attrs, nil); err != nil {
		return err
	}
	if _, ok := attrs[api.StepParamsKey]; ok {
		return Fail(api.ErrCoreBadInput, "EXECUTION_STATE_REJECTED",
			"attrs key %s carries a queued work item's step params and is written by the daemon's machine key only; a create cannot set it", api.StepParamsKey)
	}
	dotted := make([]string, 0, len(attrs))
	for k := range attrs {
		if strings.Contains(k, ".") {
			dotted = append(dotted, k)
		}
	}
	if len(dotted) > 0 {
		sort.Strings(dotted)
		k := dotted[0]
		segs := strings.Split(k, ".")
		nested := `{"` + strings.Join(segs, `":{"`) + `":<value>` + strings.Repeat("}", len(segs))
		return Fail(api.ErrCoreBadInput, "",
			"attrs key %q carries a dot — write it as the nested path it names: %s (the list filter and the attrs `if` walk dot paths; a flat dotted key is a value no query reaches)", k, nested)
	}
	return nil
}

func (m *WIManager) Create(req CreateRequest) (*WIView, error) {
	wi, _, err := m.CreateIdempotent(req)
	return wi, err
}

// CreateIdempotent also answers whether the work item was filed now; false: the
// idempotency key named an earlier one, answered unchanged.
func (m *WIManager) CreateIdempotent(req CreateRequest) (*WIView, bool, error) {
	req.Goal = strings.TrimSpace(req.Goal)
	if req.Goal == "" {
		return nil, false, Fail(api.ErrCoreBadInput, "", "goal required")
	}
	if utf8.RuneCountInString(req.Goal) > api.MaxGoalRunes {
		return nil, false, Fail(api.ErrCoreBadInput, "", "goal exceeds %d characters", api.MaxGoalRunes)
	}
	if req.Priority == "" {
		req.Priority = api.PriorityNormal
	}
	if !validPriority(req.Priority) {
		return nil, false, Fail(api.ErrCoreBadInput, "", "bad priority %q", req.Priority)
	}
	if req.Attrs == nil {
		req.Attrs = map[string]any{}
	}
	if err := checkCreateAttrs(req.Attrs); err != nil {
		return nil, false, err
	}
	if req.Labels == nil {
		req.Labels = []string{}
	}
	if len(req.Labels) > 20 {
		return nil, false, Fail(api.ErrCoreBadInput, "", "too many labels (max 20)")
	}
	if req.Source == "" {
		req.Source = api.SourceHuman
	}
	if !api.ValidSource(req.Source) {
		return nil, false, Fail(api.ErrCoreBadInput, "", "bad source %q: human, ai or butler", req.Source)
	}
	if req.Status == "" {
		req.Status = api.StatusDraft
	}
	if err := legalTransition(doorCreate, "", req.Status); err != nil {
		return nil, false, err
	}
	if req.Status == api.StatusReady {
		if req.Source != api.SourceButler {
			return nil, false, Fail(api.ErrCoreBadInput, "READY_NEEDS_BUTLER",
				"only the butler files a work item ready (source %s): file it draft", req.Source)
		}
		if bundleRef(req.BundleName) == nil {
			return nil, false, Fail(api.ErrCoreBadInput, "READY_NEEDS_BUNDLE", "a work item filed ready needs a bundle_name")
		}
	}
	var after []string
	after = append(after, req.After...)
	type relEdge struct{ kind, ref string }
	var relations []relEdge
	for _, r := range req.Relations {
		switch r.Kind {
		case api.KindBlocks, "":
			after = append(after, r.From)
		case api.KindSupersedes, api.KindRelated, api.KindFixes, api.KindFollowsUp:
			relations = append(relations, relEdge{r.Kind, r.From})
		default:
			return nil, false, Fail(api.ErrCoreBadInput, "", "bad relation kind %q", r.Kind)
		}
	}
	req.After = after
	if len(relations) > maxAfter {
		return nil, false, Fail(api.ErrCoreBadInput, "", "too many relations (max %d)", maxAfter)
	}

	tx, err := m.db.Begin()
	if err != nil {
		return nil, false, err
	}
	defer tx.Rollback()

	var projectID, projectStatus string
	err = tx.QueryRow(`SELECT id, status FROM projects WHERE name=?1 OR id=?1`, req.Project).Scan(&projectID, &projectStatus)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, false, Fail(api.ErrCoreNotFound, "", "project %q", req.Project)
	}
	if err != nil {
		return nil, false, err
	}
	// Judged INSIDE the create transaction: a deactivation committing after
	// the server handler's check would otherwise leave a work item the
	// project can neither claim nor cancel.
	if projectStatus == api.ProjectStatusDeactivated {
		return nil, false, Fail(api.ErrCoreForbidden, "PROJECT_DEACTIVATED",
			"project %s is deactivated: it is read-only until an admin or project maintainer restores it", req.Project)
	}
	if req.Reporter == "" {
		return nil, false, Fail(api.ErrCoreBadInput, "", "reporter required")
	}
	if req.IdempotencyKey != "" {
		if len(req.IdempotencyKey) > MaxIdempotencyKeyBytes || strings.ContainsAny(req.IdempotencyKey, "\x00\n\r") {
			return nil, false, Fail(api.ErrCoreBadInput, "", "idempotency_key: one line of at most %d bytes", MaxIdempotencyKeyBytes)
		}
		var earlier string
		err := tx.QueryRow(`SELECT work_item_id FROM wi_idempotency WHERE project_id=?1 AND key=?2`, projectID, req.IdempotencyKey).Scan(&earlier)
		if err == nil {
			tx.Rollback()
			wi, err := m.Get(earlier, GetOptions{})
			return wi, false, err
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return nil, false, err
		}
	}
	if req.OpenMax > 0 {
		if req.Source != api.SourceButler {
			return nil, false, Fail(api.ErrCoreBadInput, "", "open_max goes with the butler's create (source %s)", req.Source)
		}
		var open int
		if err := tx.QueryRow(`SELECT COUNT(*) FROM work_items WHERE project_id=?1 AND source=?2 AND status NOT IN (?3,?4,?5)`,
			projectID, req.Source, api.StatusDone, api.StatusFailed, api.StatusCanceled).Scan(&open); err != nil {
			return nil, false, err
		}
		if open >= req.OpenMax {
			return nil, false, FailExtra(api.ErrCoreConflict, "OPEN_LIMIT", map[string]string{"open": strconv.Itoa(open), "max": strconv.Itoa(req.OpenMax)},
				"%d work item(s) of %s are still open: its bound is %d", open, req.Source, req.OpenMax)
		}
	}
	var one int
	if err := tx.QueryRow(`SELECT 1 FROM users WHERE id=?1`, req.Reporter).Scan(&one); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, false, Fail(api.ErrCoreBadInput, "", "reporter %q is not a user", req.Reporter)
		}
		return nil, false, err
	}
	parentID := ""
	if req.ParentID != nil && *req.ParentID != "" {
		var parentProject, grandParent sql.NullString
		err = tx.QueryRow(`SELECT project_id, parent_id FROM work_items WHERE id=?1`, *req.ParentID).
			Scan(&parentProject, &grandParent)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, false, Fail(api.ErrCoreBadInput, "PARENT_NOT_FOUND", "parent %q", *req.ParentID)
		}
		if err != nil {
			return nil, false, err
		}
		if parentProject.String != projectID {
			return nil, false, Fail(api.ErrCoreBadInput, "PARENT_PROJECT_MISMATCH", "parent belongs to another project")
		}
		// Depth is one level. PATCH only clears parent_id, so this check is the
		// whole rule.
		if grandParent.Valid && grandParent.String != "" {
			return nil, false, Fail(api.ErrCoreBadInput, "PARENT_DEPTH", "parent %q is itself a child; work items nest one level only", *req.ParentID)
		}
		parentID = *req.ParentID
	} else {
		req.ParentID = nil
	}

	if len(req.After) > maxAfter {
		return nil, false, Fail(api.ErrCoreBadInput, "", "too many after entries (max %d)", maxAfter)
	}
	var blockers []string
	seenBlocker := map[string]bool{}
	for _, ref := range req.After {
		bid, err := resolveWith(tx, strings.TrimSpace(ref))
		if err != nil {
			return nil, false, err
		}
		if err := checkBlockerTx(tx, bid, ref, projectID); err != nil {
			return nil, false, err
		}
		// The new work item gains an outgoing wait toward a bundle-bound parent
		// (waitEdgesSQL), so a blocker its parent reaches — or the parent itself
		// — would close a cycle.
		if parentID != "" {
			reaches, err := reachesTx(tx, parentID, bid, "blocks")
			if err != nil {
				return nil, false, err
			}
			if reaches {
				return nil, false, Fail(api.ErrCoreConflict, "DEPENDENCY_CYCLE",
					"after %s would close a dependency cycle: the parent waits for this child", ref)
			}
		}
		if !seenBlocker[bid] {
			seenBlocker[bid] = true
			blockers = append(blockers, bid)
		}
	}

	type relTarget struct{ kind, id string }
	var relTargets []relTarget
	seenRel := map[relTarget]bool{}
	for _, r := range relations {
		oid, err := resolveWith(tx, strings.TrimSpace(r.ref))
		if err != nil {
			return nil, false, err
		}
		var proj string
		if err := tx.QueryRow(`SELECT project_id FROM work_items WHERE id=?1`, oid).Scan(&proj); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return nil, false, Fail(api.ErrCoreNotFound, "", "work item %s", r.ref)
			}
			return nil, false, err
		}
		if proj != projectID {
			return nil, false, Fail(api.ErrCoreBadInput, "", "dependency edges cannot cross projects")
		}
		if rt := (relTarget{r.kind, oid}); !seenRel[rt] {
			seenRel[rt] = true
			relTargets = append(relTargets, rt)
		}
	}

	projectRepos, err := projectReposTx(tx, projectID)
	if err != nil {
		return nil, false, err
	}
	inv, err := resolveRepoInventory(req.RepoInventory, projectRepos)
	if err != nil {
		return nil, false, err
	}
	invJSON, err := repoInventoryJSON(inv)
	if err != nil {
		return nil, false, err
	}

	// seq is numbered per project: slugs resolve by (project, seq).
	var maxSeq sql.NullInt64
	if err := tx.QueryRow(`SELECT MAX(seq) FROM work_items WHERE project_id=?1`, projectID).Scan(&maxSeq); err != nil {
		return nil, false, err
	}
	seq := maxSeq.Int64 + 1

	bundleName := bundleRef(req.BundleName)
	if req.Exclusive {
		if bundleName == nil {
			return nil, false, Fail(api.ErrCoreBadInput, "", "exclusive needs a bundle_name")
		}
		if err := checkExclusiveTx(tx, projectID, *req.BundleName); err != nil {
			return nil, false, err
		}
	}

	pin := req.LanePin
	if pin != nil {
		if err := checkLanePinTx(tx, bundleName, pin); err != nil {
			return nil, false, err
		}
	}

	id, err := NewID("wi_")
	if err != nil {
		return nil, false, err
	}
	now := Now()
	labels, _ := json.Marshal(req.Labels)
	attrs, _ := json.Marshal(req.Attrs)
	if _, err := tx.Exec(`INSERT INTO work_items(id, seq, project_id, goal, content, parent_id,
		status, priority, milestone, labels, attrs, reporter, bundle_name, repo_inventory, created_at, updated_at, source)
		VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?15,?16)`,
		id, seq, projectID, req.Goal, nullableString(req.Content), nullableString(req.ParentID),
		req.Status, req.Priority, nullableString(req.Milestone), string(labels), string(attrs), req.Reporter,
		bundleName, invJSON, now, req.Source); err != nil {
		return nil, false, err
	}
	if pin != nil {
		if err := writeLanePinTx(tx, id, pin, now); err != nil {
			return nil, false, err
		}
	}
	if err := appendEventTx(tx, id, now, req.Reporter, "work_item_filed", nil); err != nil {
		return nil, false, err
	}
	if len(req.ClaimsFollowups) > 0 {
		if err := claimFollowupsTx(tx, req.ClaimsFollowups, projectID, id, req.Reporter, now); err != nil {
			return nil, false, err
		}
	}
	// Cycle-checked above.
	for _, bid := range blockers {
		if _, err := tx.Exec(`INSERT OR IGNORE INTO wi_dependencies(blocking_wi_id, blocked_wi_id, kind, created_at)
			VALUES (?1,?2,'blocks',?3)`, bid, id, now); err != nil {
			return nil, false, err
		}
	}
	if req.IdempotencyKey != "" {
		if _, err := tx.Exec(`INSERT INTO wi_idempotency(project_id, key, work_item_id, created_at) VALUES (?1,?2,?3,?4)`,
			projectID, req.IdempotencyKey, id, now); err != nil {
			return nil, false, err
		}
	}
	for _, rt := range relTargets {
		if _, err := tx.Exec(`INSERT OR IGNORE INTO wi_dependencies(blocking_wi_id, blocked_wi_id, kind, created_at)
			VALUES (?1,?2,?3,?4)`, rt.id, id, rt.kind, now); err != nil {
			return nil, false, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, false, err
	}
	wi, err := m.Get(id, GetOptions{})
	return wi, true, err
}

// checkBlockerTx enforces the blocker-side rules of a `blocks` edge: the
// blocker lives in projectID and is an execution ticket — one with no bundle
// runs nothing, so nothing would release the edge on its own. ref is the
// caller's spelling, for errors.
func checkBlockerTx(q queryRower, blockingID, ref, projectID string) error {
	var proj string
	var bundle sql.NullString
	err := q.QueryRow(`SELECT project_id, bundle_name FROM work_items WHERE id=?1`, blockingID).Scan(&proj, &bundle)
	if errors.Is(err, sql.ErrNoRows) {
		return Fail(api.ErrCoreNotFound, "", "work item %s", ref)
	}
	if err != nil {
		return err
	}
	if proj != projectID {
		return Fail(api.ErrCoreBadInput, "", "dependency edges cannot cross projects")
	}
	if !bundle.Valid || bundle.String == "" {
		return Fail(api.ErrCoreBadInput, "BLOCKER_NOT_EXECUTABLE",
			"blocker %s must be an execution ticket — bind a bundle first (a ticket with no bundle runs nothing; it closes only when someone runs `pf wrap` on it, so nothing would release the edge)", ref)
	}
	return nil
}

func nullableString(p *string) any {
	if p == nil {
		return nil
	}
	return *p
}

// Resolve maps an id, a "<project>#<seq>" slug, or the path-safe
// "<project>-<seq>" form (capsule directories, delivery branches) to the id.
func (m *WIManager) Resolve(idOrSlug string) (string, error) {
	return resolveWith(m.db, idOrSlug)
}

// resolveWith is Resolve on a given reader: a transaction must resolve on its
// own connection, as the store has only one.
func resolveWith(q queryRower, idOrSlug string) (string, error) {
	// an id is letters and digits; a project may be named wi_… too
	if strings.HasPrefix(idOrSlug, "wi_") && !strings.ContainsAny(idOrSlug, "#-") {
		return idOrSlug, nil
	}
	project, seqStr, ok := splitSlug(idOrSlug, '#')
	if !ok {
		project, seqStr, ok = splitSlug(idOrSlug, '-')
	}
	if !ok {
		return "", Fail(api.ErrCoreNotFound, "", "work item %s", idOrSlug)
	}
	seq, err := strconv.ParseInt(seqStr, 10, 64)
	if err != nil {
		return "", Fail(api.ErrCoreNotFound, "", "work item %s", idOrSlug)
	}
	var id string
	err = q.QueryRow(`SELECT w.id FROM work_items w JOIN projects p ON p.id=w.project_id
		WHERE p.name=?1 AND w.seq=?2`, project, seq).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", Fail(api.ErrCoreNotFound, "", "work item %s", idOrSlug)
	}
	if err != nil {
		return "", err
	}
	return id, nil
}

// splitSlug splits "<project><sep><seq>" at the last separator: a project name
// may contain "-" itself.
func splitSlug(value string, sep byte) (string, string, bool) {
	i := strings.LastIndexByte(value, sep)
	if i <= 0 || i == len(value)-1 {
		return "", "", false
	}
	return value[:i], value[i+1:], true
}

type GetOptions struct {
	IncludeEvents bool
}

func (m *WIManager) Get(idOrSlug string, opts GetOptions) (*WIView, error) {
	id, err := m.Resolve(idOrSlug)
	if err != nil {
		return nil, err
	}
	wi, err := m.load(id)
	if err != nil {
		return nil, err
	}
	if opts.IncludeEvents {
		events, eerr := m.Events(id)
		if eerr != nil {
			return nil, eerr
		}
		wi.Attrs["events"] = events // presentation only, never stored
	}
	return wi, nil
}

// wiSelectCols' columns are scanWorkItem's; extra columns appended after them
// land in its extra.
const wiSelectCols = `SELECT w.id, w.seq, w.project_id, p.name, w.goal, w.content, w.parent_id,
	w.status, w.priority, w.milestone, w.labels, w.attrs, w.reporter, w.assignee, w.waiting_on,
	w.bundle_name, w.created_at, w.updated_at, w.closed_at,
	w.session_fingerprint, w.session_machine, w.session_started_at, w.clean_pause, w.source, w.repo_inventory, w.lane_pin`

const wiFrom = ` FROM work_items w JOIN projects p ON p.id=w.project_id`

func scanWorkItem(scan func(dest ...any) error, extra ...any) (*WIView, error) {
	var v WIView
	wi := &v.WorkItem
	var content, parent, milestone, assignee, waitingOn, bundle, closed sql.NullString
	var fp, machine, started, inv, pin sql.NullString
	var labels, attrs string
	dest := append([]any{&wi.ID, &wi.Seq, &wi.ProjectID, &wi.ProjectName, &wi.Goal, &content, &parent,
		&wi.Status, &wi.Priority, &milestone, &labels, &attrs, &wi.Reporter, &assignee, &waitingOn,
		&bundle, &wi.CreatedAt, &wi.UpdatedAt, &closed,
		&fp, &machine, &started, &v.CleanPause, &wi.Source, &inv, &pin}, extra...)
	if err := scan(dest...); err != nil {
		return nil, err
	}
	wi.Slug = wi.ProjectName + "#" + strconv.FormatInt(wi.Seq, 10)
	wi.Content = nullStringPtr(content)
	wi.ParentID = nullStringPtr(parent)
	wi.Milestone = nullStringPtr(milestone)
	wi.Assignee = nullStringPtr(assignee)
	wi.WaitingOn = nullStringPtr(waitingOn)
	wi.BundleName = nullStringPtr(bundle)
	wi.ClosedAt = nullStringPtr(closed)
	wi.LanePin = parseLanePin(pin)
	_ = json.Unmarshal([]byte(labels), &wi.Labels)
	if wi.Labels == nil {
		wi.Labels = []string{}
	}
	_ = json.Unmarshal([]byte(attrs), &wi.Attrs)
	if wi.Attrs == nil {
		wi.Attrs = map[string]any{}
	}
	v.SessionFingerprint, v.SessionMachine, v.SessionStartedAt = fp.String, machine.String, started.String
	v.inv = inv.String
	return &v, nil
}

func nullStringPtr(v sql.NullString) *string {
	if !v.Valid {
		return nil
	}
	s := v.String
	return &s
}

func (m *WIManager) load(id string) (*WIView, error) {
	v, err := scanWorkItem(m.db.QueryRow(wiSelectCols+wiFrom+` WHERE w.id=?1`, id).Scan)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "work item %s", id)
	}
	if err != nil {
		return nil, err
	}
	if v.RepoInventory, err = parseInventory(v.inv); err != nil {
		return nil, err
	}
	waiting, err := m.db.waitingForBatch([]string{id})
	if err != nil {
		return nil, err
	}
	v.WaitingFor = waiting[id]
	if v.Comments, err = m.Comments(id); err != nil {
		return nil, err
	}
	return v, nil
}

type Event struct {
	ID        int64           `json:"id"`
	CreatedAt string          `json:"created_at"`
	Actor     string          `json:"actor,omitempty"`
	Type      string          `json:"type"`
	Payload   json.RawMessage `json:"payload"`
}

func (m *WIManager) Events(wiID string) ([]Event, error) {
	rows, err := m.db.Query(`SELECT id, created_at, COALESCE(actor,''), event_type, payload
		FROM wi_events WHERE work_item_id=?1 ORDER BY id`, wiID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Event
	for rows.Next() {
		var e Event
		var payload string
		if err := rows.Scan(&e.ID, &e.CreatedAt, &e.Actor, &e.Type, &payload); err != nil {
			return nil, err
		}
		e.Payload = json.RawMessage(payload)
		out = append(out, e)
	}
	return out, rows.Err()
}

func appendEventTx(tx *sql.Tx, wiID, at, actor, eventType string, payload map[string]any) error {
	var pb []byte
	if payload == nil {
		pb = []byte("{}")
	} else {
		pb, _ = json.Marshal(payload)
	}
	var actorAny any
	if actor != "" {
		actorAny = actor
	}
	_, err := tx.Exec(`INSERT INTO wi_events(work_item_id, created_at, actor, event_type, payload)
		VALUES (?1,?2,?3,?4,?5)`, wiID, at, actorAny, eventType, string(pb))
	return err
}

// bundleRef is what create and PATCH store: a nil or empty name is NULL.
func bundleRef(name *string) (bundleName any) {
	if name == nil || *name == "" {
		return nil
	}
	return *name
}

// patchableFields: parent_id may only be cleared (parseDetachPatch), and
// bundle_name and lane_pin change only before the first claim
// (diagnoseR2Window).
var patchableFields = map[string]bool{
	"goal": true, "content": true, "labels": true, "priority": true,
	"milestone": true, "waiting_on": true, "clean_pause": true,
	"bundle_name": true, "parent_id": true, "lane_pin": true,
	// assignee is the work item's executor (executorOf): patchable in
	// preparation only; a claim sets it to the claimant.
	"assignee": true,
	// transition is not a column: the preparation move transitionTx makes in
	// the PATCH's own transaction (an analysis write and its status).
	"transition": true,
}

// parseDetachPatch answers true for null or "": parent_id only clears.
func parseDetachPatch(fields map[string]json.RawMessage) (bool, error) {
	raw, ok := fields["parent_id"]
	if !ok {
		return false, nil
	}
	var v *string
	if json.Unmarshal(raw, &v) != nil {
		return false, Fail(api.ErrCoreBadInput, "", "parent_id must be null or \"\"")
	}
	if v != nil && *v != "" {
		return false, Fail(api.ErrCoreBadInput, "IMMUTABLE",
			"parent_id can only be cleared (null or \"\"): a child is detached, never re-parented")
	}
	return true, nil
}

// bundlePatch is a parsed PATCH bundle_name field; Name nil is the unbind.
type bundlePatch struct {
	Name *string
}

func (b *bundlePatch) binding() bool { return b != nil && b.Name != nil }

// parseBundlePatch answers nil when the body carries no bundle_name.
func parseBundlePatch(fields map[string]json.RawMessage) (*bundlePatch, error) {
	raw, hasName := fields["bundle_name"]
	if !hasName {
		return nil, nil
	}
	var bp bundlePatch
	if json.Unmarshal(raw, &bp.Name) != nil {
		return nil, Fail(api.ErrCoreBadInput, "", "bundle_name must be a string or null")
	}
	if bp.Name != nil && *bp.Name == "" {
		return nil, Fail(api.ErrCoreBadInput, "",
			"bundle_name must be a non-empty string or null (null unbinds)")
	}
	return &bp, nil
}

// diagnoseR2Window refuses a change of the bundle or its lane pin outside the
// window: a preparation status AND never claimed, which the session_claimed
// event keeps after a force-end cleared the session. waiting_on is
// deliberately not consulted: a waiting ticket still accepts the change.
func diagnoseR2Window(q queryRower, wiID string) error {
	var status string
	var session, fp sql.NullString
	err := q.QueryRow(`SELECT status, session_hash, session_fingerprint FROM work_items WHERE id=?1`, wiID).
		Scan(&status, &session, &fp)
	if errors.Is(err, sql.ErrNoRows) {
		return Fail(api.ErrCoreNotFound, "", "work item %s", wiID)
	}
	if err != nil {
		return err
	}
	if isTerminal(status) {
		return Fail(api.ErrCoreGone, "TERMINAL_STATE", "work item is in terminal state %s", status)
	}
	if session.Valid && session.String != "" {
		return Fail(api.ErrCoreBadInput, "IMMUTABLE",
			"the lane (bundle_name, lane_pin) froze at first claim (session %s holds the work item)", fp.String)
	}
	if !isPrepStatus(status) {
		return Fail(api.ErrCoreBadInput, "IMMUTABLE",
			"the lane (bundle_name, lane_pin) is only patchable while draft, needs_owner or ready and never claimed (R2 window); the work item is %s", status)
	}
	var claims int
	if err := q.QueryRow(`SELECT COUNT(*) FROM wi_events
		WHERE work_item_id=?1 AND event_type='session_claimed'`, wiID).Scan(&claims); err != nil {
		return err
	}
	if claims > 0 {
		return Fail(api.ErrCoreBadInput, "IMMUTABLE",
			"the lane (bundle_name, lane_pin) froze at first claim (a session_claimed event exists)")
	}
	return nil
}

// refuseParentBundleFrozenTx: once a child of a bundle-bound parent has been
// claimed, the parent's lane may not move, as the child works against it.
func refuseParentBundleFrozenTx(q queryRower, wiID string) error {
	var claimed int
	if err := q.QueryRow(`SELECT COUNT(*) FROM work_items par
		JOIN work_items c ON c.parent_id = par.id
		JOIN wi_events e ON e.work_item_id = c.id AND e.event_type='session_claimed'
		WHERE par.id=?1 AND par.bundle_name IS NOT NULL AND par.bundle_name <> ''`, wiID).Scan(&claimed); err != nil {
		return err
	}
	if claimed > 0 {
		return Fail(api.ErrCoreBadInput, "PARENT_BUNDLE_FROZEN",
			"bundle_name is frozen: a child of this work item has been claimed")
	}
	return nil
}

// refuseUnbindWhileBlockingTx: a blocker without a bundle runs nothing, so its
// dependents would wait on no run. Rebinding to another bundle stays allowed.
func refuseUnbindWhileBlockingTx(tx *sql.Tx, wiID string) error {
	rows, err := tx.Query(`SELECT p.name, w.seq FROM wi_dependencies d
		JOIN work_items w ON w.id = d.blocked_wi_id
		JOIN projects p ON p.id = w.project_id
		WHERE d.blocking_wi_id=?1 AND d.kind='blocks' ORDER BY w.seq`, wiID)
	if err != nil {
		return err
	}
	defer rows.Close()
	var dependents []string
	for rows.Next() {
		var project string
		var seq int64
		if err := rows.Scan(&project, &seq); err != nil {
			return err
		}
		dependents = append(dependents, project+"#"+strconv.FormatInt(seq, 10))
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(dependents) > 0 {
		return Fail(api.ErrCoreBadInput, "BLOCKER_STILL_BLOCKS",
			"cannot unbind the bundle: this work item still blocks %s — remove the edges first (`pf file dep rm`)",
			strings.Join(dependents, ", "))
	}
	return nil
}

// Patch updates the mutable field set; actor is who PATCHed, recorded on the
// wi_content_updated event. Two body keys are conditions, not fields:
//
// expected_updated_at is the `updated_at` the writer read; a row that changed
// since refuses the write (CONTENT_STALE).
//
// lease_fence lands the write only while that request still holds its lease, so
// a machine whose analysis round was taken over cannot overwrite the new one.
func (m *WIManager) Patch(idOrSlug string, fields map[string]json.RawMessage, actor string) (*WIView, error) {
	return m.PatchJudged(idOrSlug, fields, actor, "")
}

// PatchJudged records basis, what the caller's gate found for the patch's
// transition, on its status_changed event.
func (m *WIManager) PatchJudged(idOrSlug string, fields map[string]json.RawMessage, actor, basis string) (*WIView, error) {
	expected := ""
	if raw, ok := fields["expected_updated_at"]; ok {
		delete(fields, "expected_updated_at")
		if json.Unmarshal(raw, &expected) != nil || strings.TrimSpace(expected) == "" {
			return nil, Fail(api.ErrCoreBadInput, "", "expected_updated_at must be the `updated_at` the writer read (an RFC3339 timestamp)")
		}
		if _, err := time.Parse(time.RFC3339, expected); err != nil {
			return nil, Fail(api.ErrCoreBadInput, "", "expected_updated_at %q is not an RFC3339 timestamp", expected)
		}
	}
	var fence *LeaseFence
	if raw, ok := fields["lease_fence"]; ok {
		delete(fields, "lease_fence")
		if json.Unmarshal(raw, &fence) != nil || fence == nil {
			return nil, Fail(api.ErrCoreBadInput, "LEASE_BAD_REQUEST", "lease_fence must be {kind, request_id, token}")
		}
		if m.leases == nil {
			return nil, Fail(api.ErrCoreBadInput, "LEASE_BAD_REQUEST", "this store serves no lease_fence")
		}
	}
	bp, err := parseBundlePatch(fields)
	if err != nil {
		return nil, err
	}
	detach, err := parseDetachPatch(fields)
	if err != nil {
		return nil, err
	}
	id, err := m.Resolve(idOrSlug)
	if err != nil {
		return nil, err
	}
	if _, ok := fields["repo_inventory"]; ok {
		return nil, Fail(api.ErrCoreBadInput, "IMMUTABLE",
			"repo_inventory is frozen at create (no UPDATE path); cancel and re-create the work item to change it")
	}
	for k := range fields {
		if !patchableFields[k] {
			return nil, Fail(api.ErrCoreBadInput, "IMMUTABLE", "field %q is not patchable", k)
		}
	}
	var move *api.TransitionRequest
	if raw, ok := fields["transition"]; ok {
		delete(fields, "transition")
		if json.Unmarshal(raw, &move) != nil || move == nil {
			return nil, Fail(api.ErrCoreBadInput, "", "transition must be {from, to, note?, approve?}")
		}
		move.Basis = basis
	}
	rawPin, pinPatched := fields["lane_pin"]
	var pin *api.LanePin
	if pinPatched && json.Unmarshal(rawPin, &pin) != nil {
		return nil, Fail(api.ErrCoreBadInput, "", "lane_pin must be {source, name, version?, hash?} or null")
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	var status, updatedAt, projectID string
	var oldParent, oldBundle sql.NullString
	if err := tx.QueryRow(`SELECT status, parent_id, updated_at, project_id, bundle_name FROM work_items WHERE id=?1`, id).
		Scan(&status, &oldParent, &updatedAt, &projectID, &oldBundle); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, Fail(api.ErrCoreNotFound, "", "work item %s", id)
		}
		return nil, err
	}
	// A detach alone passes a terminal child: a failed or canceled child
	// holds its bundle-bound parent until it is detached.
	if isTerminal(status) && !(detach && len(fields) == 1) {
		return nil, Fail(api.ErrCoreGone, "TERMINAL_STATE", "work item is in terminal state %s", status)
	}
	if fence != nil {
		if err := m.leases.CheckFence(tx, id, *fence); err != nil {
			return nil, err
		}
	}
	if expected != "" && !w72SameVersion(expected, updatedAt) {
		return nil, Fail(api.ErrCoreConflict, "CONTENT_STALE",
			"work item %s changed since it was read (updated_at is now %s): re-read and write again", id, updatedAt)
	}
	if detach && (status == api.StatusRunning || status == api.StatusWrapping) {
		return nil, Fail(api.ErrCoreConflict, "CHILD_RUNNING",
			"cannot detach a running work item from its parent: end its session first")
	}
	detach = detach && oldParent.Valid && oldParent.String != "" // clearing no parent writes nothing

	sets := []string{"updated_at=?"}
	args := []any{Now()}
	if detach {
		sets = append(sets, "parent_id=NULL")
	}
	for _, field := range []string{"goal", "content", "labels", "priority", "milestone", "waiting_on", "clean_pause"} {
		raw, ok := fields[field]
		if !ok {
			continue
		}
		if field == "clean_pause" {
			// `pf resume`: false re-enables the holder daemon's auto-attach at
			// its restart. A pause sets the flag through End, not here.
			var v bool
			if json.Unmarshal(raw, &v) != nil {
				return nil, Fail(api.ErrCoreBadInput, "", "clean_pause must be a boolean")
			}
			sets = append(sets, "clean_pause=?")
			args = append(args, v)
			continue
		}
		switch field {
		case "goal":
			var v string
			if json.Unmarshal(raw, &v) != nil || strings.TrimSpace(v) == "" || utf8.RuneCountInString(v) > api.MaxGoalRunes {
				return nil, Fail(api.ErrCoreBadInput, "", "bad goal")
			}
			sets, args = append(sets, "goal=?"), append(args, v)
		case "content":
			var v *string
			if json.Unmarshal(raw, &v) != nil {
				return nil, Fail(api.ErrCoreBadInput, "", "bad content")
			}
			sets, args = append(sets, "content=?"), append(args, nullableString(v))
		case "labels":
			var v []string
			if json.Unmarshal(raw, &v) != nil || len(v) > 20 {
				return nil, Fail(api.ErrCoreBadInput, "", "bad labels")
			}
			if v == nil {
				v = []string{}
			}
			b, _ := json.Marshal(v)
			sets, args = append(sets, "labels=?"), append(args, string(b))
		case "priority":
			var v string
			if json.Unmarshal(raw, &v) != nil || !validPriority(v) {
				return nil, Fail(api.ErrCoreBadInput, "", "bad priority")
			}
			sets, args = append(sets, "priority=?"), append(args, v)
		case "milestone":
			var v *string
			if json.Unmarshal(raw, &v) != nil {
				return nil, Fail(api.ErrCoreBadInput, "", "bad milestone")
			}
			sets, args = append(sets, "milestone=?"), append(args, nullableString(v))
		case "waiting_on":
			var v *string
			if json.Unmarshal(raw, &v) != nil {
				return nil, Fail(api.ErrCoreBadInput, "", "bad waiting_on")
			}
			if v != nil && !validWaitingOn(*v) {
				return nil, Fail(api.ErrCoreBadInput, "", "waiting_on outside value domain")
			}
			sets, args = append(sets, "waiting_on=?"), append(args, nullableString(v))
		}
	}
	if raw, ok := fields["assignee"]; ok {
		var v *string
		if json.Unmarshal(raw, &v) != nil {
			return nil, Fail(api.ErrCoreBadInput, "", "assignee must be a user id or null")
		}
		if !isPrepStatus(status) {
			return nil, Fail(api.ErrCoreConflict, "EXECUTION_STATE_REJECTED",
				"assignee is changed only on a work item in preparation (this one is %s)", status)
		}
		if v != nil && *v == "" {
			v = nil
		}
		if v != nil {
			var one int
			if err := tx.QueryRow(`SELECT 1 FROM users WHERE id=?1`, *v).Scan(&one); err != nil {
				if errors.Is(err, sql.ErrNoRows) {
					return nil, Fail(api.ErrCoreBadInput, "", "assignee %q is not a user", *v)
				}
				return nil, err
			}
		}
		sets, args = append(sets, "assignee=?"), append(args, nullableString(v))
	}
	if bp != nil || pinPatched {
		// Judged on this transaction's snapshot: on the store's single connection no
		// claim or child create interleaves before the write below. The lane pin
		// freezes with the bundle: the same gate.
		if err := diagnoseR2Window(tx, id); err != nil {
			return nil, err
		}
		if err := refuseParentBundleFrozenTx(tx, id); err != nil {
			return nil, err
		}
	}
	bundle := any(nil)
	if oldBundle.Valid && oldBundle.String != "" {
		bundle = oldBundle.String
	}
	if bp != nil {
		if !bp.binding() {
			// An unbound blocker runs nothing to release its dependents.
			if err := refuseUnbindWhileBlockingTx(tx, id); err != nil {
				return nil, err
			}
		}
		name := bundleRef(bp.Name)
		sets = append(sets, "bundle_name=?")
		args = append(args, name)
		// A renamed or unbound lane drops the old lane's pin unless the same
		// PATCH pins the new one.
		if !pinPatched && name != bundle {
			sets = append(sets, "lane_pin=NULL")
		}
		bundle = name
	}
	if pinPatched {
		if pin == nil {
			sets = append(sets, "lane_pin=NULL")
		} else {
			if err := checkLanePinTx(tx, bundle, pin); err != nil {
				return nil, err
			}
			raw, _ := json.Marshal(pin)
			sets = append(sets, "lane_pin=?")
			args = append(args, string(raw))
		}
	}
	if move != nil {
		if err := transitionTx(tx, id, *move, actor, Now()); err != nil {
			return nil, err
		}
	}
	args = append(args, id)
	res, err := tx.Exec(`UPDATE work_items SET `+strings.Join(sets, ",")+` WHERE id=?`, args...)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, Fail(api.ErrCoreNotFound, "", "work item %s", id)
	}
	if err := appendEventTx(tx, id, Now(), actor, "wi_content_updated", nil); err != nil {
		return nil, err
	}
	if detach {
		if err := appendEventTx(tx, id, Now(), actor, "wi_detached",
			map[string]any{"parent_id": oldParent.String}); err != nil {
			return nil, err
		}
		// The detached child may have been the last that held the parent back.
		if err := closeFinishedParentTx(tx, oldParent.String, Now()); err != nil {
			return nil, err
		}
	}
	if move != nil && move.To == api.StatusReady {
		if err := settleReadyTx(tx, id, actor, Now()); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.load(id)
}

// w72SameVersion compares instants, so any RFC3339 spelling of the same one
// matches; a value that does not parse is compared as text.
func w72SameVersion(expected, updatedAt string) bool {
	te, e1 := time.Parse(time.RFC3339, expected)
	tu, e2 := time.Parse(time.RFC3339, updatedAt)
	if e1 == nil && e2 == nil {
		return te.Equal(tu)
	}
	return expected == updatedAt
}

// validWaitingOn accepts 'owner', 'dependency:<slug>' and the empty clear.
func validWaitingOn(wo string) bool {
	switch {
	case wo == "" || wo == "owner":
		return true
	case strings.HasPrefix(wo, "dependency:") && len(wo) > len("dependency:"):
		return true
	}
	return false
}

// Cancel terminates an unheld work item or a paused one; a running or wrapping
// one must be ended or paused first. req.Reason and req.QuestionID, the owner's
// words, ride the event verbatim.
func (m *WIManager) Cancel(idOrSlug string, actor string, req api.CancelRequest) (*WIView, error) {
	id, err := m.Resolve(idOrSlug)
	if err != nil {
		return nil, err
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var status string
	if err := tx.QueryRow(`SELECT status FROM work_items WHERE id=?1`, id).Scan(&status); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, Fail(api.ErrCoreNotFound, "", "work item %s", id)
		}
		return nil, err
	}
	if isTerminal(status) {
		return nil, Fail(api.ErrCoreGone, "TERMINAL_STATE", "work item is already terminal (%s)", status)
	}
	if status == api.StatusRunning || status == api.StatusWrapping {
		return nil, Fail(api.ErrCoreConflict, "", "%s work item: end its session (pause or force-end) before cancelling", status)
	}
	if err := legalTransition(doorCancel, status, api.StatusCanceled); err != nil {
		return nil, err
	}
	// The holder operator's right covers a parked work item only. The server
	// read the status outside this transaction, so one that left parked since
	// is refused here.
	cancelable := fromStatuses(doorCancel, api.StatusCanceled)
	if req.Basis == api.BasisHolderOperator {
		if status != api.StatusParked {
			return nil, Fail(api.ErrCoreConflict, "", "state changed concurrently")
		}
		cancelable = []any{api.StatusParked}
	}
	now := Now()
	// Guarded: 0 rows = a concurrent transition. The session is cleared with
	// the status: a terminal work item must never stay held.
	res, err := tx.Exec(`UPDATE work_items SET status=?, closed_at=?, updated_at=?,
		waiting_on=NULL, session_hash=NULL, session_fingerprint=NULL, session_machine=NULL,
		session_started_at=NULL, clean_pause=0
		WHERE id=? AND status IN (`+placeholders(len(cancelable))+`)`,
		append([]any{api.StatusCanceled, now, now, id}, cancelable...)...)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, Fail(api.ErrCoreConflict, "", "state changed concurrently")
	}
	if err := dropAttrsTx(tx, id, api.CurrentStepKey, parkedSealKey); err != nil {
		return nil, err
	}
	var body map[string]any
	if req.Reason != "" || req.QuestionID != "" {
		body = map[string]any{"reason": req.Reason, "question_id": req.QuestionID}
	}
	body = withHolderBasis(body, req.Basis, req.MachineID)
	if err := appendEventTx(tx, id, now, actor, "work_item_canceled", body); err != nil {
		return nil, err
	}
	if err := settleClosedTx(tx, id, api.StatusCanceled, actor, now); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.load(id)
}

func placeholders(n int) string {
	return strings.TrimSuffix(strings.Repeat("?,", n), ",")
}

// Wrap closes a work item no session end can close: one with no bundle, which
// no daemon ever holds, or a parked one, whose session is over. Any other
// execution ticket is wrapped by its daemon.
func (m *WIManager) Wrap(idOrSlug, actor string, opts api.WrapRequest) (*WIView, error) {
	id, err := m.Resolve(idOrSlug)
	if err != nil {
		return nil, err
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var status string
	var bundle, session sql.NullString
	if err := tx.QueryRow(`SELECT status, bundle_name, session_hash FROM work_items WHERE id=?1`, id).
		Scan(&status, &bundle, &session); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, Fail(api.ErrCoreNotFound, "", "work item %s", id)
		}
		return nil, err
	}
	if isTerminal(status) {
		return nil, Fail(api.ErrCoreGone, "TERMINAL_STATE", "work item is already terminal (%s)", status)
	}
	if isHeldStatus(status) || session.Valid {
		return nil, Fail(api.ErrCoreConflict, "", "a session holds this work item (%s): its daemon wraps it", status)
	}
	if bundle.Valid && bundle.String != "" && status != api.StatusParked {
		return nil, Fail(api.ErrCoreConflict, "",
			"work item has bundle %q: an execution ticket is wrapped by the daemon running it, not by the hub", bundle.String)
	}
	var open int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM work_items WHERE parent_id=?1 AND status NOT IN (?2,?3,?4)`,
		id, api.StatusDone, api.StatusFailed, api.StatusCanceled).Scan(&open); err != nil {
		return nil, err
	}
	if open > 0 {
		return nil, Fail(api.ErrCoreConflict, "OPEN_CHILDREN",
			"work item has %d child ticket(s) that are not terminal: wrap it after they are done, failed or canceled", open)
	}
	to := api.StatusDone
	if err := legalTransition(doorWrap, status, to); err != nil {
		return nil, err
	}
	wrappable := fromStatuses(doorWrap, to)
	now := Now()
	// Guarded: 0 rows = a concurrent transition.
	res, err := tx.Exec(`UPDATE work_items SET status=?, closed_at=?, updated_at=?,
		waiting_on=NULL, clean_pause=0
		WHERE id=? AND status IN (`+placeholders(len(wrappable))+`) AND session_hash IS NULL
		AND (bundle_name IS NULL OR bundle_name='' OR status=?)`,
		append(append([]any{to, now, now, id}, wrappable...), api.StatusParked)...)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, Fail(api.ErrCoreConflict, "", "state changed concurrently")
	}
	if err := dropAttrsTx(tx, id, api.CurrentStepKey, parkedSealKey); err != nil {
		return nil, err
	}
	payload := map[string]any{"status": to}
	if opts.Note != "" {
		payload["note"] = opts.Note
	}
	if err := appendEventTx(tx, id, now, actor, "work_item_closed", payload); err != nil {
		return nil, err
	}
	if err := settleClosedTx(tx, id, to, actor, now); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.load(id)
}

// HolderMachine answers the machine that most recently held the work item, by
// its latest claim or attach event, and that machine's CURRENT operator. There
// is no liveness test: a parked work item carries no session, an offline
// machine's operator keeps the right, and a handover of the machine moves it.
// Both are empty when there is no such machine or operator.
func (m *WIManager) HolderMachine(wiID string) (machineID, operatorID string, err error) {
	err = m.db.QueryRow(`SELECT COALESCE(json_extract(payload,'$.machine_id'),'') FROM wi_events
		WHERE work_item_id=?1 AND event_type IN ('session_claimed','session_attached')
		ORDER BY id DESC LIMIT 1`, wiID).Scan(&machineID)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && machineID == "") {
		return "", "", nil
	}
	if err != nil {
		return "", "", err
	}
	err = m.db.QueryRow(`SELECT COALESCE(operator_id,'') FROM machines WHERE id=?1`, machineID).Scan(&operatorID)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && operatorID == "") {
		return "", "", nil
	}
	if err != nil {
		return "", "", err
	}
	return machineID, operatorID, nil
}

// withHolderBasis records basis and machine_id only when the server admitted
// the caller solely as the holder machine's operator.
func withHolderBasis(body map[string]any, basis, machineID string) map[string]any {
	if basis != api.BasisHolderOperator || machineID == "" {
		return body
	}
	if body == nil {
		body = map[string]any{}
	}
	body["basis"] = basis
	body["machine_id"] = machineID
	return body
}

// ResumeParked moves a parked work item to ready (another round: the claim
// resumes the parked capsule) or to draft (a new direction: the seal is
// cleared, the branch stays for the next claim). A row still carrying a session
// is refused, as it would orphan a holder.
//
// AcceptLostWork drops the parked seal on the way to ready and records what was
// abandoned, so another machine continues from the chain aihub holds; without
// it that machine refuses to continue.
func (m *WIManager) ResumeParked(idOrSlug string, actor string, opts api.ResumeParkedRequest) (*WIView, error) {
	id, err := m.Resolve(idOrSlug)
	if err != nil {
		return nil, err
	}
	if opts.To != api.StatusReady && opts.To != api.StatusDraft {
		return nil, Fail(api.ErrCoreBadInput, "", "to must be ready or draft (got %q)", opts.To)
	}
	if utf8.RuneCountInString(opts.Note) > api.ResumeNoteMaxRunes {
		return nil, Fail(api.ErrCoreBadInput, "", "note is over %d characters", api.ResumeNoteMaxRunes)
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var status string
	var session sql.NullString
	if err := tx.QueryRow(`SELECT status, session_hash FROM work_items WHERE id=?1`, id).
		Scan(&status, &session); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, Fail(api.ErrCoreNotFound, "", "work item %s", id)
		}
		return nil, err
	}
	if isTerminal(status) {
		return nil, Fail(api.ErrCoreGone, "TERMINAL_STATE", "work item is in terminal state %s", status)
	}
	if status != api.StatusParked {
		return nil, Fail(api.ErrCoreConflict, "NOT_PARKED",
			"resume-parked requires a parked work item (got %s)", status)
	}
	if err := legalTransition(doorResumeParked, status, opts.To); err != nil {
		return nil, err
	}
	if session.Valid && session.String != "" {
		return nil, Fail(api.ErrCoreConflict, "SESSION_HELD",
			"a parked work item must carry no session; refuse rather than orphan the holder")
	}
	now := Now()
	// Guarded: 0 rows = a concurrent transition.
	res, err := tx.Exec(`UPDATE work_items SET status=?, waiting_on=NULL, updated_at=?
		WHERE id=? AND status=?`, opts.To, now, id, api.StatusParked)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, Fail(api.ErrCoreConflict, "", "state changed concurrently")
	}
	payload := map[string]any{"from": api.StatusParked, "to": opts.To}
	if opts.Note != "" {
		payload["note"] = opts.Note
	}
	head, machine := parkedSealTx(tx, id)
	switch {
	case head != "" && opts.To == api.StatusDraft:
		if err := dropAttrsTx(tx, id, parkedSealKey); err != nil {
			return nil, err
		}
		payload["seal_cleared"] = true
	case head != "" && opts.AcceptLostWork:
		if err := dropAttrsTx(tx, id, parkedSealKey); err != nil {
			return nil, err
		}
		if err := appendEventTx(tx, id, now, actor, "parked_seal_abandoned",
			map[string]any{"head_sha": head, "machine_id": machine}); err != nil {
			return nil, err
		}
	}
	if err := appendEventTx(tx, id, now, actor, "wi_resumed", withHolderBasis(payload, opts.Basis, opts.MachineID)); err != nil {
		return nil, err
	}
	if opts.To == api.StatusReady {
		if err := settleReadyTx(tx, id, actor, now); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.load(id)
}

// Transition moves an unheld work item among draft, needs_owner and ready,
// compare-and-set on req.From.
func (m *WIManager) Transition(idOrSlug, actor string, req api.TransitionRequest) (*WIView, error) {
	id, err := m.Resolve(idOrSlug)
	if err != nil {
		return nil, err
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	now := Now()
	if err := transitionTx(tx, id, req, actor, now); err != nil {
		return nil, err
	}
	if req.To == api.StatusReady {
		if err := settleReadyTx(tx, id, actor, now); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.load(id)
}

// transitionTx applies one preparation move inside tx. waiting_on follows the
// status: owner on needs_owner, and only an owner wait is cleared on leaving it.
func transitionTx(tx *sql.Tx, id string, req api.TransitionRequest, actor, now string) error {
	if !api.ValidStatus(req.From) || !api.ValidStatus(req.To) {
		return Fail(api.ErrCoreBadInput, "", "transition from %q to %q: unknown status", req.From, req.To)
	}
	if err := legalTransition(doorTransition, req.From, req.To); err != nil {
		return err
	}
	var status string
	err := tx.QueryRow(`SELECT status FROM work_items WHERE id=?1`, id).Scan(&status)
	if errors.Is(err, sql.ErrNoRows) {
		return Fail(api.ErrCoreNotFound, "", "work item %s", id)
	}
	if err != nil {
		return err
	}
	if status != req.From {
		return Fail(api.ErrCoreConflict, "STATUS_CHANGED", "work item %s is %s, not %s", id, status, req.From)
	}
	res, err := tx.Exec(`UPDATE work_items SET status=?1, updated_at=?2,
		waiting_on = CASE WHEN ?1='needs_owner' THEN 'owner' WHEN waiting_on='owner' THEN NULL ELSE waiting_on END
		WHERE id=?3 AND status=?4 AND session_hash IS NULL`, req.To, now, id, req.From)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Fail(api.ErrCoreConflict, "STATUS_CHANGED", "work item %s changed concurrently", id)
	}
	payload := map[string]any{"from": req.From, "to": req.To}
	if req.Note != "" {
		payload["note"] = req.Note
	}
	if req.Basis != "" {
		payload["basis"] = req.Basis
	}
	if req.Approve {
		payload["approved"] = true
	}
	return appendEventTx(tx, id, now, actor, "status_changed", payload)
}

type ListFilters struct {
	Project string // project name or id; "" = all visible
	Status  string
	// Source narrows to human, ai, butler, schedule (any schedule row) or one
	// schedule:<name>.
	Source    string
	Assignee  string
	Priority  string
	Milestone string
	// Attrs narrows to the work items whose attr at each path is that string.
	Bundle string
	Attrs  []AttrMatch
	// Parent narrows the page to one parent's children.
	Parent string
	// Limit caps the page: 0 = defaultListLimit, clamped to maxListLimit.
	Limit int
	// After is the opaque cursor a previous page answered ("" = from the
	// newest).
	After string
	// ReadableProjects narrows BEFORE the LIMIT: nil = no narrowing, a
	// non-nil EMPTY set = nothing readable.
	ReadableProjects []string
	// Mine (api.Mine*) narrows the page to what Me reported, is assigned, or
	// runs on a machine Me operates; MineAny: any of the three, "" = no
	// narrowing.
	Mine string
	Me   string
}

// CheckMine refuses an unknown ?mine= value, so a misspelt one never answers
// the unfiltered list.
func CheckMine(mine string) error {
	switch mine {
	case "", api.MineReported, api.MineAssigned, api.MineRan, api.MineAny:
		return nil
	}
	return Fail(api.ErrCoreBadInput, "", "mine must be %s, %s, %s or %s (got %q)",
		api.MineReported, api.MineAssigned, api.MineRan, api.MineAny, mine)
}

// mineRanSQL holds only while a session runs: session_machine is cleared when
// it ends.
const mineRanSQL = `w.session_machine IN (SELECT id FROM machines WHERE operator_id=?)`

const maxListLimit = 1000

const defaultListLimit = 500

// List returns one page, newest first, and the cursor of the next ("" on the
// last). The readable-project narrowing runs INSIDE the SQL, before the LIMIT:
// otherwise newer unreadable rows could fill the page.
//
// Paging is a keyset walk on (created_at, id), both fixed at create, so no
// update moves a row and a walk lists every row that existed when it started
// exactly once.
func (m *WIManager) List(f ListFilters) ([]WIView, string, error) {
	var afterAt, afterID string
	if f.After != "" {
		var ok bool
		if afterAt, afterID, ok = decodeListCursor(f.After); !ok {
			return nil, "", Fail(api.ErrCoreBadInput, "", "invalid cursor: pass the next_cursor of a previous page")
		}
	}
	if err := CheckMine(f.Mine); err != nil {
		return nil, "", err
	}
	if f.ReadableProjects != nil && len(f.ReadableProjects) == 0 {
		return []WIView{}, "", nil
	}
	q := wiSelectCols + wiFrom + ` WHERE 1=1`
	var args []any
	if f.Project != "" {
		q += ` AND (p.name=? OR p.id=?)`
		args = append(args, f.Project, f.Project)
	}
	if f.Status != "" {
		if !api.ValidStatus(f.Status) {
			return nil, "", Fail(api.ErrCoreBadInput, "", "unknown status %q (one of %s)", f.Status, strings.Join(api.Statuses, ", "))
		}
		q += ` AND w.status=?`
		args = append(args, f.Status)
	}
	if f.Source != "" {
		switch {
		case f.Source == "schedule":
			q += ` AND w.source GLOB 'schedule:*'`
		case api.KnownSource(f.Source):
			q += ` AND w.source=?`
			args = append(args, f.Source)
		default:
			return nil, "", Fail(api.ErrCoreBadInput, "", "unknown source %q (human, ai, butler, schedule or schedule:<name>)", f.Source)
		}
	}
	if f.Assignee != "" {
		q += ` AND w.assignee=?`
		args = append(args, f.Assignee)
	}
	if f.Priority != "" {
		q += ` AND w.priority=?`
		args = append(args, f.Priority)
	}
	if f.Milestone != "" {
		q += ` AND w.milestone=?`
		args = append(args, f.Milestone)
	}
	if f.Bundle != "" {
		q += ` AND w.bundle_name=?`
		args = append(args, f.Bundle)
	}
	if f.Parent != "" {
		q += ` AND w.parent_id=?`
		args = append(args, f.Parent)
	}
	for _, a := range f.Attrs {
		q += ` AND json_extract(w.attrs, ?)=?`
		args = append(args, jsonPath(a.Path), a.Value)
	}
	switch f.Mine {
	case api.MineReported:
		q += ` AND w.reporter=?`
		args = append(args, f.Me)
	case api.MineAssigned:
		q += ` AND w.assignee=?`
		args = append(args, f.Me)
	case api.MineRan:
		q += ` AND ` + mineRanSQL
		args = append(args, f.Me)
	case api.MineAny:
		q += ` AND (w.reporter=? OR w.assignee=? OR ` + mineRanSQL + `)`
		args = append(args, f.Me, f.Me, f.Me)
	}
	if f.ReadableProjects != nil {
		q += ` AND w.project_id IN (`
		for i, p := range f.ReadableProjects {
			if i > 0 {
				q += `,`
			}
			q += `?`
			args = append(args, p)
		}
		q += `)`
	}
	if f.After != "" {
		q += ` AND (w.created_at < ? OR (w.created_at = ? AND w.id < ?))`
		args = append(args, afterAt, afterAt, afterID)
	}
	q += ` ORDER BY w.created_at DESC, w.id DESC LIMIT ?`
	limit := f.Limit
	if limit <= 0 {
		limit = defaultListLimit
	}
	if limit > maxListLimit {
		limit = maxListLimit
	}
	// One probe row past the page tells whether a next page exists.
	args = append(args, limit+1)
	rows, err := m.db.Query(q, args...)
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()
	out := []WIView{}
	ids := []string{}
	for rows.Next() {
		v, err := scanWorkItem(rows.Scan)
		if err != nil {
			return nil, "", err
		}
		out = append(out, *v)
		ids = append(ids, v.ID)
	}
	if err := rows.Err(); err != nil {
		return nil, "", err
	}
	rows.Close()
	next := ""
	if len(out) > limit {
		out, ids = out[:limit], ids[:limit]
		next = encodeListCursor(out[limit-1].CreatedAt, out[limit-1].ID)
	}
	waiting, err := m.db.waitingForBatch(ids)
	if err != nil {
		return nil, "", err
	}
	for i := range out {
		out[i].WaitingFor = waiting[out[i].ID]
	}
	return out, next, nil
}

// listCursorTag versions the cursor's encoding, so another list's cursor is
// refused, never misread.
const listCursorTag = "wil1"

func encodeListCursor(createdAt, id string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(listCursorTag + "|" + createdAt + "|" + id))
}

func decodeListCursor(cursor string) (createdAt, id string, ok bool) {
	raw, err := base64.RawURLEncoding.DecodeString(cursor)
	if err != nil {
		return "", "", false
	}
	parts := strings.Split(string(raw), "|")
	if len(parts) != 3 || parts[0] != listCursorTag || !strings.HasPrefix(parts[2], "wi_") {
		return "", "", false
	}
	if _, err := time.Parse(time.RFC3339Nano, parts[1]); err != nil {
		return "", "", false
	}
	return parts[1], parts[2], true
}

// ChildCounts answers how many children, of any status, each of ids has; an id
// without children is absent.
func (m *WIManager) ChildCounts(ids []string) (map[string]int, error) {
	out := map[string]int{}
	if len(ids) == 0 {
		return out, nil
	}
	placeholders := make([]string, len(ids))
	args := make([]any, len(ids))
	for i, id := range ids {
		placeholders[i] = "?" + strconv.Itoa(i+1)
		args[i] = id
	}
	rows, err := m.db.Query(`SELECT parent_id, COUNT(*) FROM work_items
		WHERE parent_id IN (`+strings.Join(placeholders, ",")+`) GROUP BY parent_id`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var n int
		if err := rows.Scan(&id, &n); err != nil {
			return nil, err
		}
		out[id] = n
	}
	return out, rows.Err()
}

// WIOwner is what the fleet's live view needs of a running work item.
type WIOwner struct {
	ProjectID   string
	ProjectName string
	Seq         int64
	Reporter    string
	Assignee    string
}

const ownersChunk = 500

// Owners answers the WIOwner of each of ids; an unknown id is absent.
func (m *WIManager) Owners(ids []string) (map[string]WIOwner, error) {
	out := map[string]WIOwner{}
	for len(ids) > 0 {
		n := min(len(ids), ownersChunk)
		chunk := ids[:n]
		ids = ids[n:]
		placeholders := make([]string, len(chunk))
		args := make([]any, len(chunk))
		for i, id := range chunk {
			placeholders[i] = "?" + strconv.Itoa(i+1)
			args[i] = id
		}
		rows, err := m.db.Query(`SELECT w.id, w.project_id, p.name, w.seq, w.reporter, COALESCE(w.assignee,'')
			FROM work_items w JOIN projects p ON p.id = w.project_id
			WHERE w.id IN (`+strings.Join(placeholders, ",")+`)`, args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var id string
			var o WIOwner
			if err := rows.Scan(&id, &o.ProjectID, &o.ProjectName, &o.Seq, &o.Reporter, &o.Assignee); err != nil {
				rows.Close()
				return nil, err
			}
			out[id] = o
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

func SummaryOf(v WIView, children int) api.WorkItemSummary {
	content := ""
	if v.Content != nil {
		content = *v.Content
	}
	waitingOn := ""
	if v.WaitingOn != nil {
		waitingOn = *v.WaitingOn
	}
	return api.WorkItemSummary{
		ID: v.ID, Slug: v.Slug, Seq: v.Seq, ProjectName: v.ProjectName, Goal: v.Goal,
		Status: v.Status, Priority: v.Priority, ParentID: v.ParentID,
		Reporter: v.Reporter, Assignee: v.Assignee, BundleName: v.BundleName, Source: v.Source,
		CreatedAt: v.CreatedAt, UpdatedAt: v.UpdatedAt, ClosedAt: v.ClosedAt,
		SessionFingerprint: v.SessionFingerprint, SessionMachine: v.SessionMachine,
		SessionStartedAt: v.SessionStartedAt, LeaseProjection: v.LeaseProjection,
		WaitingOn: waitingOn, WaitingFor: v.WaitingFor, ContentFacts: api.ContentFactsOf(content), ChildCount: children,
	}
}

type Deps struct {
	Blocking  []Edge `json:"blocking"`   // this work item blocks these
	BlockedBy []Edge `json:"blocked_by"` // these block this work item
}

// Edge is one dependency edge seen from one side; the fields are the OTHER work
// item's.
type Edge struct {
	WI     string `json:"wi_id"`
	Kind   string `json:"kind"`
	Slug   string `json:"slug"`
	Status string `json:"status"`
}

func (m *WIManager) Dependencies(wiID string) (*Deps, error) {
	out := &Deps{Blocking: []Edge{}, BlockedBy: []Edge{}}
	rows, err := m.db.Query(`SELECT d.blocking_wi_id, d.blocked_wi_id, d.kind, p.name, o.seq, o.status
		FROM wi_dependencies d
		JOIN work_items o ON o.id = CASE WHEN d.blocking_wi_id=?1 THEN d.blocked_wi_id ELSE d.blocking_wi_id END
		JOIN projects p ON p.id = o.project_id
		WHERE d.blocking_wi_id=?1 OR d.blocked_wi_id=?1
		ORDER BY o.seq, d.kind`, wiID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var blocking, blocked, kind, project, status string
		var seq int64
		if err := rows.Scan(&blocking, &blocked, &kind, &project, &seq, &status); err != nil {
			return nil, err
		}
		slug := project + "#" + strconv.FormatInt(seq, 10)
		if blocking == wiID {
			out.Blocking = append(out.Blocking, Edge{WI: blocked, Kind: kind, Slug: slug, Status: status})
		} else {
			out.BlockedBy = append(out.BlockedBy, Edge{WI: blocking, Kind: kind, Slug: slug, Status: status})
		}
	}
	return out, rows.Err()
}

// AddDependency creates an edge between two work items of one project; adding an
// existing one is idempotent. Only blocks and supersedes are checked for
// cycles: related, fixes and follows_up are records. A `blocks` blocker must be
// an execution ticket.
func (m *WIManager) AddDependency(blocking, blocked, kind string) error {
	if kind == "" {
		kind = "blocks"
	}
	switch kind {
	case api.KindBlocks, api.KindSupersedes, api.KindRelated, api.KindFixes, api.KindFollowsUp:
	default:
		return Fail(api.ErrCoreBadInput, "", "bad kind %q", kind)
	}
	if blocking == blocked {
		return Fail(api.ErrCoreBadInput, "", "a work item cannot depend on itself")
	}
	tx, err := m.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var projBlocking, projBlocked string
	err = tx.QueryRow(`SELECT project_id FROM work_items WHERE id=?1`, blocking).Scan(&projBlocking)
	if errors.Is(err, sql.ErrNoRows) {
		return Fail(api.ErrCoreNotFound, "", "work item %s", blocking)
	}
	if err != nil {
		return err
	}
	err = tx.QueryRow(`SELECT project_id FROM work_items WHERE id=?1`, blocked).Scan(&projBlocked)
	if errors.Is(err, sql.ErrNoRows) {
		return Fail(api.ErrCoreNotFound, "", "work item %s", blocked)
	}
	if err != nil {
		return err
	}
	if projBlocking != projBlocked {
		return Fail(api.ErrCoreBadInput, "", "dependency edges cannot cross projects")
	}
	if kind == "blocks" {
		if err := checkBlockerTx(tx, blocking, blocking, projBlocked); err != nil {
			return err
		}
	}
	if kind == api.KindBlocks || kind == api.KindSupersedes {
		reaches, err := reachesTx(tx, blocked, blocking, kind)
		if err != nil {
			return err
		}
		if reaches {
			return Fail(api.ErrCoreConflict, "DEPENDENCY_CYCLE", "edge would close a dependency cycle")
		}
	}
	if _, err := tx.Exec(`INSERT OR IGNORE INTO wi_dependencies(blocking_wi_id, blocked_wi_id, kind, created_at)
		VALUES (?1,?2,?3,?4)`, blocking, blocked, kind, Now()); err != nil {
		return err
	}
	return tx.Commit()
}

func (m *WIManager) RemoveDependency(blocking, blocked, kind string) error {
	res, err := m.db.Exec(`DELETE FROM wi_dependencies WHERE blocking_wi_id=?1 AND blocked_wi_id=?2 AND kind=?3`,
		blocking, blocked, kind)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Fail(api.ErrCoreNotFound, "", "no such dependency edge")
	}
	return nil
}

// reachesTx reports whether src reaches dst over kind edges, from blocker to
// blocked. For `blocks` it follows waitEdgesSQL: a child's implicit wait on its
// bound parent counts until the child is done.
func reachesTx(tx *sql.Tx, src, dst, kind string) (bool, error) {
	next, extra := `SELECT blocked_wi_id FROM wi_dependencies WHERE blocking_wi_id=?1 AND kind=?2`, []any{kind}
	if kind == "blocks" {
		next, extra = `SELECT e.blocked_id FROM (`+waitEdgesSQL+`) e
			JOIN work_items b ON b.id = e.blocker_id
			WHERE e.blocker_id=?1 AND (e.via='' OR b.status <> 'done')`, nil
	}
	seen := map[string]bool{}
	queue := []string{src}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		if cur == dst {
			return true, nil
		}
		if seen[cur] {
			continue
		}
		seen[cur] = true
		rows, err := tx.Query(next, append([]any{cur}, extra...)...)
		if err != nil {
			return false, err
		}
		for rows.Next() {
			var n string
			if err := rows.Scan(&n); err != nil {
				rows.Close()
				return false, err
			}
			queue = append(queue, n)
		}
		rows.Close()
	}
	return false, nil
}
