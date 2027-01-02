package core

import (
	"database/sql"
	"encoding/json"
	"errors"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/silgrid/polyforge/internal/common/api"
)

type WIManager struct {
	db     *DB
	leases *LeaseManager
}

func NewWIManager(db *DB) *WIManager { return &WIManager{db: db} }

func (m *WIManager) SetLeases(l *LeaseManager) { m.leases = l }

type CreateRequest struct {
	Project         string             `json:"project"`
	Goal            string             `json:"goal"`
	Content         *string            `json:"content"`
	ParentID        *string            `json:"parent_id"`
	Priority        string             `json:"priority"`
	Milestone       *string            `json:"milestone"`
	Labels          []string           `json:"labels"`
	Attrs           map[string]any     `json:"attrs"`
	Reporter        string             `json:"reporter"`
	BundleName      *string            `json:"bundle_name"`
	RepoInventory   RepoInventoryInput `json:"repo_inventory"`
	After           []string           `json:"after"`
	Exclusive       bool               `json:"exclusive"`
	LanePin         *api.LanePin       `json:"lane_pin"`
	Status          string             `json:"status"`
	Source          string             `json:"source"`
	Relations       []Relation         `json:"relations"`
	ClaimsFollowups []string           `json:"claims_followups"`
	IdempotencyKey  string             `json:"idempotency_key"`
	// Counted after the replay check, so a rerun always finds its work item, and in the create's transaction, so two
	// hosts never file past the bound.
	OpenMax int `json:"open_max,omitempty"`
}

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

// A key with a dot is refused: every reader walks dot paths, so no query would reach its value.
func checkCreateAttrs(attrs map[string]any) error {
	if err := checkAttrs(attrs); err != nil {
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
	// Inside the create transaction: a deactivation after the server handler's check would leave a work item the project
	// can neither claim nor cancel.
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

func nullableString(p *string) any {
	if p == nil {
		return nil
	}
	return *p
}
