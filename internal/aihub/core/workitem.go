package core

// Work items: CRUD, WI state machine, dependencies and events.
//
// The state machine is wistatus.go's table (conformance/tables/
// wi-status.json): each door here asks legalTransition and writes with a
// guarded UPDATE. Terminal states are read-only (CORE-410).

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
	"github.com/silgrid/polyforge/internal/common/workflow"
)

// WIManager is the work-item state machine.
type WIManager struct {
	db *DB
	// leases judges a write's optional lease_fence; nil refuses a fenced
	// write rather than letting it through unchecked.
	leases *LeaseManager
}

func NewWIManager(db *DB) *WIManager { return &WIManager{db: db} }

// SetLeases binds the lease store a fenced write is judged against (the
// server does it once at assembly, over the same database).
func (m *WIManager) SetLeases(l *LeaseManager) { m.leases = l }

// CreateRequest is the POST /api/v1/work-items body.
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
	// BundleName non-empty marks an execution ticket; NULL leaves a pure
	// registration ticket (wi-kind-contract.md §1: not claimable, CORE-409 NOT_CLAIMABLE).
	// The bundle reference freezes at FIRST CLAIM (the R2 window, w140):
	// while the WI is queued and never claimed, PATCH may set, rename or
	// clear bundle_name through the shared persist path (bundleRef);
	// after the first claim it is immutable again (INV-2e as amended).
	BundleName *string `json:"bundle_name"`
	// Repo inventory (reference.md §2.1): the project repos this WI works in,
	// [{name}] only, frozen at create into work_items.repo_inventory and
	// served by the claim (URLs resolved from the project then) in place
	// of the project's full repo list.
	RepoInventory RepoInventoryInput `json:"repo_inventory"`
	// After (polyforge#161) names the work items (id or slug) this one
	// runs after: one `blocks` edge per entry, written INSIDE the create
	// transaction under the AddDependency rules (same project, blocker
	// must be an execution ticket). Any bad entry refuses the whole
	// create — nothing is written.
	After []string `json:"after"`
	// Exclusive refuses the create CORE-409
	// OPEN_ON_BUNDLE while another work item of the same project on the
	// same bundle is not done, failed or canceled. It needs a
	// bundle_name. The check runs inside the create transaction on the
	// single writer connection, so two racing creators never both commit:
	// a lane's `exclusive: true`, stated by the caller because only the
	// work machine's daemon knows the lane set (its proxy sets it).
	Exclusive bool `json:"exclusive"`
	// LanePin (polyforge#286 dev.31, the workflow registry) pins the
	// work item's lane at create: it names bundle_name, and a public pin
	// is the AIHub's current install (checkLanePinTx). Ignored on a
	// store without the registry's schema (RegistryPresent), as an older
	// AIHub ignores the unknown key.
	LanePin *api.LanePin `json:"lane_pin"`
	// Status is the status a create files: "" or draft, or ready — only
	// for a schedule's create (Source schedule:*) with a bundle_name.
	Status string `json:"status"`
	// Source is who files it (api.Source*). The server sets it: from a
	// machine-signed create's body, else human whatever the body said.
	Source string `json:"source"`
	// Relations names the work items this one relates to: one edge per
	// entry, the new work item on the blocked_wi_id side, written in the
	// create transaction under AddDependency's rules for its kind
	// (blocks entries also join After's checks). Any bad entry refuses
	// the whole create.
	Relations []Relation `json:"relations"`
	// ClaimsFollowups names follow-ups of the project the new work item
	// claims in the create transaction: one that is not unclaimed refuses
	// the whole create, so a work item filed for them never exists
	// without its claims.
	ClaimsFollowups []string `json:"claims_followups"`
	// IdempotencyKey makes the create idempotent within the project: the
	// first create carrying a key files the work item and records the key
	// in the same transaction; any later one answers that work item and
	// writes nothing (a schedule's runs on several hosts, a retry after a
	// crash).
	IdempotencyKey string `json:"idempotency_key"`
	// OpenMax bounds a schedule's open work items: a create that files
	// (no replay of its idempotency key) is refused CORE-409 OPEN_LIMIT
	// while the project holds this many unfinished work items of the
	// create's own source. The count runs after the replay check and in
	// the create's transaction, so a rerun always finds its work item and
	// two hosts never file past the bound. Only a schedule's create takes it.
	OpenMax int `json:"open_max,omitempty"`
	// ResolvesNote makes the new work item the follow-up of a person's
	// disagreement with a run note: the note is concluded disagreed in the
	// create transaction, and the create must carry a follows_up relation
	// to the note's work item. ResolvesNoteBasis is the role the server
	// authorized the caller in, never read from the body.
	ResolvesNote      *api.RunNoteDisagree `json:"resolves_note"`
	ResolvesNoteBasis string               `json:"-"`
}

// Relation is one create-time edge: kind and the other work item (id or
// slug) it points at.
type Relation struct {
	Kind string `json:"kind"`
	From string `json:"from"`
}

// MaxIdempotencyKeyBytes bounds a create's idempotency key.
const MaxIdempotencyKeyBytes = 256

// checkExclusiveTx refuses an exclusive create while another work item of
// the project on bundle is unfinished, naming it and its
// status.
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

// maxAfter caps the create-time blockers of one work item.
const maxAfter = 20

// isPrepStatus answers whether status is a preparation one: draft,
// needs_owner or ready.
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

// reservedAttrs are the top-level attrs keys no create, PATCH or session
// end may set: the hub writes parked_seal (End(parked)) and reads it at
// the top level only; current_step is the holding daemon's own and
// claim_for a step's whose lane declares it (both through WriteAttr, each
// checked there), cleared by the hub.
var reservedAttrs = []string{parkedSealKey, api.CurrentStepKey, api.ClaimForKey}

// checkAttrs refuses a reserved key (reservedAttrs) and the analysis
// facts (checkAnalysisFacts).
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

// checkCreateAttrs is checkAttrs for the create path: it also refuses the
// daemon-written reserved key a create must not plant — `step_params`, a
// queued work item's per-ticket step params (polyforge#79). The daemon's
// machine-signed attrs route is its one writer (validating the params
// against a lane before they ride the key); a filer planting them at
// create would hand a lane values no lane ever judged.
//
// It also refuses a top-level attrs key that carries a dot (polyforge#174):
// every reader — the list filter's json_extract, WriteAttr's `if` — walks
// dot paths, and the CLI writes a dotted --attr key as the nested path it
// names, so a flat dotted key is a value no query can ever reach (the
// defect that kept the epic split's duplicate check from ever matching).
// The one accepted new-write shape is the nested path; the old flat rows
// move with the v0.2.4 migration. Create-only: WriteAttr's key pattern
// admits no dot, and the list filter's path shape is its own rule.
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

// Create inserts a new work item (draft, or ready for a schedule's) and
// returns it.
func (m *WIManager) Create(req CreateRequest) (*WIView, error) {
	wi, _, err := m.CreateIdempotent(req)
	return wi, err
}

// CreateIdempotent is Create that also answers whether the work item was
// filed now (false: the request's idempotency key named an earlier one,
// which it answers unchanged).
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
		return nil, false, Fail(api.ErrCoreBadInput, "", "bad source %q: human, ai or schedule:<name>", req.Source)
	}
	if req.Status == "" {
		req.Status = api.StatusDraft
	}
	if err := legalTransition(doorCreate, "", req.Status); err != nil {
		return nil, false, err
	}
	if req.Status == api.StatusReady {
		if !strings.HasPrefix(req.Source, api.SourceSchedulePrefix) {
			return nil, false, Fail(api.ErrCoreBadInput, "READY_NEEDS_SCHEDULE",
				"only a schedule files a work item ready (source %s): file it draft", req.Source)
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
	// polyforge#30 (review r1#3): the deactivation gate holds INSIDE the
	// create transaction — a deactivation committing between the server
	// handler's pre-check and this transaction would otherwise insert a
	// queued work item a deactivated project can neither claim nor cancel
	// (the same in-transaction discipline OPEN_ON_BUNDLE keeps). The typed
	// answer is the server face's own.
	if projectStatus == api.ProjectStatusDeactivated {
		return nil, false, Fail(api.ErrCoreForbidden, "PROJECT_DEACTIVATED",
			"project %s is deactivated: it is read-only, restore it first (pf projects restore %s)",
			req.Project, req.Project)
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
		if !strings.HasPrefix(req.Source, api.SourceSchedulePrefix) {
			return nil, false, Fail(api.ErrCoreBadInput, "", "open_max goes with a schedule's create (source %s)", req.Source)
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
		// polyforge#77 deleted PARENT_NOT_REGISTRY: a bundle-bound ticket may
		// be a parent (it executes its own workflow and, once bound, waits
		// for its children to merge before it is claimable).
		//
		// Depth is one level (wi-kind-contract.md §2): the parent may not itself have
		// a parent. parent_id is immutable after create (PATCH clears it only),
		// so this create check is the whole rule.
		if grandParent.Valid && grandParent.String != "" {
			return nil, false, Fail(api.ErrCoreBadInput, "PARENT_DEPTH", "parent %q is itself a child; work items nest one level only", *req.ParentID)
		}
		parentID = *req.ParentID
	} else {
		req.ParentID = nil
	}

	// Create-time blockers (polyforge#161): resolved and validated before
	// anything is written.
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
		// polyforge#77: the new work item gains an outgoing wait toward a
		// bundle-bound parent (waitEdgesSQL), so a blocker its parent
		// reaches — or the parent itself — would close a cycle.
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

	if req.ResolvesNote != nil {
		noteWI, err := noteWorkItemTx(tx, req.ResolvesNote.ID)
		if err != nil {
			return nil, false, err
		}
		if !seenRel[relTarget{api.KindFollowsUp, noteWI}] {
			return nil, false, Fail(api.ErrCoreBadInput, "NOTE_FOLLOWUP_RELATION",
				"resolves_note needs a follows_up relation from the note's work item %s", noteWI)
		}
	}

	// Repo inventory (reference.md §2.1): resolved INSIDE the create transaction
	// against the project's repos, so a refused create persists nothing.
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

	// Display seq: PER-PROJECT monotonic (<project>#<seq>). The legacy
	// library numbers WIs per project (aiterm#1 and defswitch#1 both
	// exist) and slugs resolve by (project, seq); the owner ruling makes
	// the numbering match — MAX(seq) scoped to this
	// project, not the whole table.
	var maxSeq sql.NullInt64
	if err := tx.QueryRow(`SELECT MAX(seq) FROM work_items WHERE project_id=?1`, projectID).Scan(&maxSeq); err != nil {
		return nil, false, err
	}
	seq := maxSeq.Int64 + 1

	// Bundle reference (wi-kind-contract.md §1): a non-empty bundle_name makes an
	// execution ticket. The name resolves through the ONE shared persist
	// path (bundleRef — the same helper the PATCH entry uses): a nil/empty
	// name resolves to NULL. Full §4.5 fixation is deleted with the digest
	// chain (polyforge#149): the reference is the name, and the bundle's
	// truth is the materialized checkout.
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
	if !m.db.RegistryPresent() {
		pin = nil
	}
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
	// Cycle-checked above: the new work item's only outgoing wait is the
	// one toward its parent.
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
	if req.ResolvesNote != nil {
		if err := disagreeNote(tx, *req.ResolvesNote, id, req.Reporter, req.ResolvesNoteBasis); err != nil {
			return nil, false, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, false, err
	}
	wi, err := m.Get(id, GetOptions{})
	return wi, true, err
}

// checkBlockerTx enforces the blocker-side rules of a `blocks` edge
// (polyforge#161): the blocker exists, lives in projectID (dependency
// edges never cross projects) and is an execution ticket — a ticket with
// no bundle runs nothing: it closes only when someone runs `pf wrap` on
// it once done (a parent only after its children are terminal), so
// nothing would release the edge on its own. A bundle-bound parent is
// an ordinary execution ticket here (polyforge#77 deleted the
// registry-only parent rule); its waiting on children is the shared
// unfinished-blockers judgment, not this check.
// ref is the caller's spelling for errors.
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
// "<project>-<seq>" form (api.PathName: capsule directory and delivery
// branch spelling) to the work-item id.
func (m *WIManager) Resolve(idOrSlug string) (string, error) {
	return resolveWith(m.db, idOrSlug)
}

// resolveWith is Resolve on a given reader (the create transaction must
// resolve on its own connection: the store is single-connection).
func resolveWith(q queryRower, idOrSlug string) (string, error) {
	if strings.HasPrefix(idOrSlug, "wi_") {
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

// splitSlug splits "<project><sep><seq>" at the last separator. The seq is
// always the part after the last one in both the slug and PathName shapes
// (project names carry neither "#" nor a trailing numeric segment).
func splitSlug(value string, sep byte) (string, string, bool) {
	i := strings.LastIndexByte(value, sep)
	if i <= 0 || i == len(value)-1 {
		return "", "", false
	}
	return value[:i], value[i+1:], true
}

// GetOptions controls detail assembly.
type GetOptions struct {
	IncludeEvents bool
}

// Get loads one work item view (id or slug): the work item, its public
// session audit block, its frozen repo inventory (§4.6) and its derived
// waiting_for list (polyforge#161).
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
		wi.Attrs["events"] = events // presentation-only; not persisted
	}
	return wi, nil
}

// wiSelectCols reads one work item view row: the api.WorkItem columns,
// the public session block, the raw frozen inventory and the lane pin;
// scanWorkItem decodes it (any extra columns appended after the pin land
// in extra).
const wiSelectCols = `SELECT w.id, w.seq, w.project_id, p.name, w.goal, w.content, w.parent_id,
	w.status, w.priority, w.milestone, w.labels, w.attrs, w.reporter, w.assignee, w.waiting_on,
	w.bundle_name, w.created_at, w.updated_at, w.closed_at,
	w.session_fingerprint, w.session_machine, w.session_started_at, w.clean_pause, w.source, w.repo_inventory`

// wiSelect is wiSelectCols with the lane pin: NULL on a store without the
// registry's schema (transition code, deleted with RegistryPresent).
func (db *DB) wiSelect() string {
	if !db.RegistryPresent() {
		return wiSelectCols + `, NULL`
	}
	return wiSelectCols + `, w.lane_pin`
}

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

// load reads one work item view: the row (work item, session block and
// inventory in one read) plus its waiting_for list.
func (m *WIManager) load(id string) (*WIView, error) {
	v, err := scanWorkItem(m.db.QueryRow(m.db.wiSelect()+wiFrom+` WHERE w.id=?1`, id).Scan)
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

// Event is one wi_events row.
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

// bundleRef is the ONE bundle-reference persist path, shared by create
// and PATCH (spec: both entries MUST hit the same code path). A nil/empty
// name resolves to NULL: an unbind clears the reference.
func bundleRef(name *string) (bundleName any) {
	if name == nil || *name == "" {
		return nil
	}
	return *name
}

// patchableFields (reference.md §4.1). Workflow refs are immutable;
// parent_id may only be cleared (polyforge#77, parseDetachPatch: a child
// is detached from its parent, never re-parented).
// clean_pause rides the whitelist per the session-end paused verdict
// (reference.md §3.3): `pf resume` clears the flag via WI PATCH — the
// operator resume face.
//
// bundle_name rides the R2 window (w140): it is patchable exactly
// while the WI is in preparation and never claimed — the window gate below
// refuses it everywhere else. lane_pin (polyforge#286 dev.31) rides the
// same window through the same gate; on a store without the registry's
// schema it is not patchable at all, as on an older AIHub.
var patchableFields = map[string]bool{
	"goal": true, "content": true, "labels": true, "priority": true,
	"milestone": true, "waiting_on": true, "clean_pause": true,
	"bundle_name": true, "parent_id": true, "lane_pin": true,
	// assignee is the work item's executor (claimhold.go executorOf):
	// patchable in preparation only; a claim sets it to the claimant.
	"assignee": true,
	// transition is not a column: the preparation move transitionTx makes
	// in the PATCH's own transaction (an analysis write and its status).
	"transition": true,
}

// parseDetachPatch reads a PATCH parent_id field (polyforge#77): absent →
// false; null or "" → true (detach); any other value is refused — the
// field only clears.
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

// bundlePatch is a parsed PATCH bundle_name field. Name nil = the
// JSON-null unbind; Name non-empty = bind or rename.
type bundlePatch struct {
	Name *string
}

// binding reports whether the patch binds a non-NULL bundle (the
// symmetric child rule applies only to binding, not to unbinding; the
// parser already rejected an empty name).
func (b *bundlePatch) binding() bool { return b != nil && b.Name != nil }

// parseBundlePatch extracts the bundle name from a PATCH body. Absent →
// nil (not a bundle patch); malformed shapes → typed CORE-400. A PATCH
// body carrying a digest key is refused by the patchable-fields gate
// below (the key is not patchable).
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

// diagnoseR2Window is the R2 bundle-PATCH gate's error face (w140). The
// window is a preparation status (draft, needs_owner, ready) AND never
// claimed; "never claimed" uses the
// claim judgment (spec Assumption 4): no live session row AND no
// session_claimed event — a force-end clears the session row but the
// claim event remains, and the freeze stays. waiting_on is deliberately
// NOT consulted: a waiting ticket inside the window still accepts the
// PATCH (whether it executes is a queue-segment question, not an
// immutability one).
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

// refuseParentBundleFrozenTx refuses changing the bundle of a
// bundle-bound parent once any of its children has been claimed
// (polyforge#77): the children started work against the parent's lane,
// so the lane may no longer move. "Claimed" is the R2 judgment on the
// children — a session_claimed event, which outlives the session. An
// unbound parent (no bundle yet) is not under this rule.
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

// refuseUnbindWhileBlockingTx refuses unbinding the bundle of a work item
// that is still the blocker of a `blocks` edge (polyforge#161): without a
// bundle it runs nothing and closes only by a hand `pf wrap`, so its
// dependents would wait on no run.
// Rebinding to another bundle stays allowed.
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

// Patch updates the mutable field set. fields maps field name → raw JSON;
// actor is the requesting user, recorded on the wi_content_updated event
// (the event's actor is who PATCHed, read back through
// GET /work-items/{id}?include=events; the payload stays empty and
// historical events are not backfilled).
//
// expected_updated_at (optional, not a field): the `updated_at` the
// writer read — a value that no longer matches the row is refused
// CORE-409 CONTENT_STALE, the one concurrency check a content write
// carries (polyforge#72 AC4: the daemon's analysis write re-reads and
// rewrites only its section, so an owner edit elsewhere never gets
// overwritten). Without the key the write behaves exactly as before.
//
// lease_fence (optional, not a field): {kind, request_id, token} — the
// write lands only while that request still holds its lease on this work
// item (CheckFence, judged inside this write's transaction, after the
// single writer is ours); otherwise CORE-409 LEASE_LOST and nothing
// changes. A machine whose analysis round expired or was taken over
// therefore cannot overwrite the round that replaced it.
func (m *WIManager) Patch(idOrSlug string, fields map[string]json.RawMessage, actor string) (*WIView, error) {
	return m.PatchJudged(idOrSlug, fields, actor, "")
}

// PatchJudged is Patch with the basis the caller's gate found for the
// patch's transition, recorded on its status_changed event.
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
	// Bundle fields (w140): parsed up front (pure — no DB access); the R2
	// window gate and the CAS write run inside the transaction later on.
	// Concurrency with Claim needs no extra arbitration: the single-writer
	// connection serializes the two transactions and each one's CAS keeps
	// the end state consistent — a claim first freezes the bundle (this
	// write then finds a claimed row and is refused IMMUTABLE), a PATCH
	// first is simply the bundle the later claim freezes.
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
	// The repo inventory (reference.md §2.1) is frozen at create: no UPDATE path.
	if _, ok := fields["repo_inventory"]; ok {
		return nil, Fail(api.ErrCoreBadInput, "IMMUTABLE",
			"repo_inventory is frozen at create (no UPDATE path); cancel and re-create the work item to change it")
	}
	for k := range fields {
		if !patchableFields[k] || (k == "lane_pin" && !m.db.RegistryPresent()) {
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
	// holds its bundle-bound parent until it is detached (polyforge#77).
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
			// Merge amend: the operator resume face. clean_pause=false
			// re-enables the holder daemon's restart auto-attach; a pause
			// sets it through the atomic SessionEnd, not PATCH.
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
		// R2 window, judged on this transaction's snapshot; the store has a
		// single connection (Open: SetMaxOpenConns(1)), so no claim or child
		// create interleaves before the write below. polyforge#77 deleted the
		// symmetric child rule: a parent with children may bind a bundle.
		// The lane pin freezes with the bundle: the same gate.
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
			// polyforge#161: an unbound blocker runs nothing to release its dependents.
			if err := refuseUnbindWhileBlockingTx(tx, id); err != nil {
				return nil, err
			}
		}
		name := bundleRef(bp.Name)
		sets = append(sets, "bundle_name=?")
		args = append(args, name)
		// a renamed or unbound lane drops the old lane's pin unless the
		// same PATCH pins the new one
		if m.db.RegistryPresent() && !pinPatched && name != bundle {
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

// w72SameVersion answers whether the CAS value a writer carried still
// matches the row's updated_at: both sides parse as RFC3339 timestamps
// and name the same instant (the wire format is RFC3339Nano but any
// valid RFC3339 spelling of the same instant is accepted); a value that
// does not parse falls back to the exact string.
func w72SameVersion(expected, updatedAt string) bool {
	te, e1 := time.Parse(time.RFC3339, expected)
	tu, e2 := time.Parse(time.RFC3339, updatedAt)
	if e1 == nil && e2 == nil {
		return te.Equal(tu)
	}
	return expected == updatedAt
}

// validWaitingOn accepts the two LIVE values (the rewind-fix retention:
// 'owner' and 'dependency:<slug>') plus the empty clear. The dead
// branches ('gate' and 'runtime:*') are deleted (polyforge#149).
func validWaitingOn(wo string) bool {
	switch {
	case wo == "" || wo == "owner":
		return true
	case strings.HasPrefix(wo, "dependency:") && len(wo) > len("dependency:"):
		return true
	}
	return false
}

// Cancel terminates an unheld work item or a paused one (wistatus.go's
// cancel door); a running or wrapping work item is first force-ended or
// paused. A non-empty req.Reason / req.QuestionID rides the
// work_item_canceled event body verbatim (the owner's words and message
// stamp a daemon carrying out an `intent: cancel` sends).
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
	// The holder operator's right is parked-only: the server admitted it on
	// a status read outside this transaction, so a work item that left
	// parked since (a concurrent resume) is refused here, and the guarded
	// UPDATE below accepts only parked for that basis.
	cancelable := fromStatuses(doorCancel, api.StatusCanceled)
	if req.Basis == api.BasisHolderOperator {
		if status != api.StatusParked {
			return nil, Fail(api.ErrCoreConflict, "", "state changed concurrently")
		}
		cancelable = []any{api.StatusParked}
	}
	now := Now()
	// Guarded: only a cancelable row flips; 0 rows = concurrent transition.
	// The session row is cleared with the status: a terminal WI must never
	// stay "held" (M2's clearing rule applies to every terminal transition).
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
	if err := clearHeldAttrsTx(tx, id, true); err != nil {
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

// placeholders answers n comma-separated `?`.
func placeholders(n int) string {
	return strings.TrimSuffix(strings.Repeat("?,", n), ",")
}

// Wrap is the terminal verdict on a work item with no bundle: a
// registration ticket (design, decision, tracking) never runs a workflow,
// so no daemon ever holds it and no session end can close it.
// draft/needs_owner/ready/parked -> done (wistatus.go's wrap door),
// closed_at set, event work_item_closed {status, note?} — one transaction. Refused: a
// terminal WI (CORE-410 TERMINAL_STATE), a WI a session holds (CORE-409),
// a WI with a bundle (CORE-409: an execution ticket is wrapped by its
// daemon), an epic whose children are not all terminal (CORE-409
// OPEN_CHILDREN). Authorization (server layer): the reporter/maintainer/admin
// gate — cancel's base gate, without its blocked-only holder operator.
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
	if bundle.Valid && bundle.String != "" {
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
	// Guarded: only a no-bundle, unheld, open row flips; 0 rows = a
	// concurrent transition.
	res, err := tx.Exec(`UPDATE work_items SET status=?, closed_at=?, updated_at=?,
		waiting_on=NULL, clean_pause=0
		WHERE id=? AND status IN (`+placeholders(len(wrappable))+`) AND session_hash IS NULL
		AND (bundle_name IS NULL OR bundle_name='')`,
		append([]any{to, now, now, id}, wrappable...)...)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, Fail(api.ErrCoreConflict, "", "state changed concurrently")
	}
	if err := clearHeldAttrsTx(tx, id, true); err != nil {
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

// HolderMachine resolves the machine that most recently held the work
// item and that machine's CURRENT operator: the
// machine_id on the latest session_claimed/session_attached event, then
// machines.operator_id of that row. No liveness test applies — a blocked
// work item carries no session by construction, an offline machine's
// operator keeps the right, and a handover of the machine row moves it.
// Both answers are empty ("no holder") when there is no such event, that
// latest event recorded no machine, the machine row is gone, or the row
// names no operator.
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

// withHolderBasis adds the sole-basis audit to a decision
// event's payload: basis + machine_id only when the server admitted the
// caller solely as the holder machine's operator; any other call keeps
// today's payload unchanged.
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

// ResumeParked is the parked work item's hub door (wistatus.go's
// resume-parked): to ready (another round — the daemon claims it back and
// the claim/start path resumes the parked capsule in place) or to draft
// (a new direction — the plan is rewritten; the parked seal is cleared and
// the branch stays for the next claim to take as input). Gate: status
// parked AND the session row EMPTY (a parked work item still carrying a
// session would orphan a holder). Authorization (server layer): the
// work item's reporter, a project maintainer, an admin, or the holder
// operator (the current operator of the machine on the latest
// claim/attach, a project writer or maintainer); the same gate as cancel.
// AcceptLostWork is the owner's override of the parked seal on the way
// to ready: in the same transaction the seal is cleared and a
// parked_seal_abandoned event records the abandoned head and machine, so
// the claim that follows carries no seal and a different machine
// continues from the chain aihub holds. Without it the seal stands and a
// different machine's continue still refuses (DAEMON-518).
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
	// Guarded: only a parked row flips; 0 rows = concurrent transition.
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
		if err := setParkedSealTx(tx, id, "", "", true); err != nil {
			return nil, err
		}
		payload["seal_cleared"] = true
	case head != "" && opts.AcceptLostWork:
		if err := setParkedSealTx(tx, id, "", "", true); err != nil {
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

// Transition is the preparation door (POST /work-items/{id}/transition):
// draft, needs_owner and ready move among themselves on a work item no
// session holds, compare-and-set on req.From (transitionTx).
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

// transitionTx applies one preparation move inside tx: the pair must be
// the transition door's, the row must be at req.From with no session
// (CORE-409 STATUS_CHANGED naming the status it is at, else), and
// waiting_on follows the status (owner on needs_owner; an owner wait is
// cleared on leaving it, any other wait stays). Event status_changed.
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

// ListFilters is the list query.
type ListFilters struct {
	Project string // project name or id; "" = all visible
	Status  string
	// Source narrows to human, ai, schedule (any schedule) or one
	// schedule:<name>.
	Source    string
	Assignee  string
	Priority  string
	Milestone string
	// Bundle narrows to one bundle ("" = any); Attrs to the work items
	// whose attr at each path is that string (workflow contract 1: GET
	// /work-items?attr=<path>:<value>).
	Bundle string
	Attrs  []AttrMatch
	// Parent narrows the page to one parent's children ("" = any;
	// polyforge#117: the epic lane's daemon lists an epic's children
	// through GET /work-items?parent=<id>).
	Parent string
	// Limit caps the page. 0 = the production default (500, the queue
	// views). Explicit values are clamped to maxListLimit.
	Limit int
	// After continues the list strictly after the row a previous page's
	// next cursor names ("" = from the newest; polyforge#286). The cursor
	// is opaque: encodeListCursor's, anything else CORE-400.
	After string
	// ReadableProjects narrows the page to the caller's readable
	// projects BEFORE the LIMIT is applied: nil = no
	// narrowing (a global admin); a non-nil EMPTY set = nothing readable
	// anywhere, answered as an empty page without a query.
	ReadableProjects []string
	// Mine narrows the page to Me's own work items (?mine=, polyforge#286
	// dev.31; api.Mine*): reported (reporter = Me), assigned (assignee =
	// Me), ran (the current session's machine is one Me operates) or any
	// of the three; "" = no narrowing, anything else CORE-400 (CheckMine).
	Mine string
	Me   string
}

// CheckMine refuses a ?mine= value that is none of api.Mine* ("" passes:
// no narrowing), so a misspelt one never answers the unfiltered list.
func CheckMine(mine string) error {
	switch mine {
	case "", api.MineReported, api.MineAssigned, api.MineRan, api.MineAny:
		return nil
	}
	return Fail(api.ErrCoreBadInput, "", "mine must be %s, %s, %s or %s (got %q)",
		api.MineReported, api.MineAssigned, api.MineRan, api.MineAny, mine)
}

// mineRanSQL is ran's predicate: the work item's current session runs on
// a machine the caller operates (session_machine is cleared when the
// session ends).
const mineRanSQL = `w.session_machine IN (SELECT id FROM machines WHERE operator_id=?)`

// maxListLimit clamps an explicit list page.
const maxListLimit = 1000

const defaultListLimit = 500

// List returns one page of the work items matching the filters, newest
// first, and the cursor of the next page ("" on the last). The
// readable-project narrowing runs INSIDE the SQL, before the LIMIT —
// a caller with readable items never gets an empty page because newer
// unreadable rows filled the limit window first.
//
// Paging (polyforge#286) is a keyset walk on (created_at, id), both
// fixed at create: the order is created_at DESC (the list's order since
// v0.1 — a string comparison of the stored RFC3339Nano stamps) with the
// id as the tie-break, and a page continues strictly after the previous
// page's last row. No update — a status change, an edit, a claim — moves
// a row, so a walk lists every row that existed when it started exactly
// once (one a filter drops in between excepted); a row created during the
// walk sorts before its cursor and shows on the next walk's first page.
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
		// Nothing readable anywhere: the empty page, no query.
		return []WIView{}, "", nil
	}
	q := m.db.wiSelect() + wiFrom + ` WHERE 1=1`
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
		case api.ValidSource(f.Source):
			q += ` AND w.source=?`
			args = append(args, f.Source)
		default:
			return nil, "", Fail(api.ErrCoreBadInput, "", "unknown source %q (human, ai, schedule or schedule:<name>)", f.Source)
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
	// One probe row past the page proves whether a next page exists.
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

// listCursorTag versions the list cursor's encoding, so a value List did
// not issue — another list's cursor included — is refused, never misread.
const listCursorTag = "wil1"

// encodeListCursor answers the opaque cursor of a page's last row:
// base64url of "<tag>|<created_at>|<id>", unpadded.
func encodeListCursor(createdAt, id string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(listCursorTag + "|" + createdAt + "|" + id))
}

// decodeListCursor parses a cursor encodeListCursor issued.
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

// ChildCounts answers, in one query, how many children (work items whose
// parent_id names it, of any status) each of ids has; an id without
// children is absent.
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

// WIOwner is what the fleet's live view needs of a work item a station
// reports running: its project (id, name), seq, reporter and assignee
// ("" when none).
type WIOwner struct {
	ProjectID   string
	ProjectName string
	Seq         int64
	Reporter    string
	Assignee    string
}

// ownersChunk bounds one Owners query's id list.
const ownersChunk = 500

// Owners answers the WIOwner of each of ids this AIHub holds (an unknown
// id is absent), one query per ownersChunk ids.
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

// SummaryOf answers the summary-list row of v (GET
// /api/v1/work-items/summary, polyforge#286): its list fields, the facts
// its content carries in place of the content itself, and its number of
// children (ChildCounts).
func SummaryOf(v WIView, children int) api.WorkItemSummary {
	content := ""
	if v.Content != nil {
		content = *v.Content
	}
	return api.WorkItemSummary{
		ID: v.ID, Slug: v.Slug, Seq: v.Seq, ProjectName: v.ProjectName, Goal: v.Goal,
		Status: v.Status, Priority: v.Priority, ParentID: v.ParentID,
		Reporter: v.Reporter, Assignee: v.Assignee, BundleName: v.BundleName, Source: v.Source,
		CreatedAt: v.CreatedAt, UpdatedAt: v.UpdatedAt, ClosedAt: v.ClosedAt,
		SessionFingerprint: v.SessionFingerprint, SessionMachine: v.SessionMachine,
		SessionStartedAt: v.SessionStartedAt, LeaseProjection: v.LeaseProjection,
		WaitingFor: v.WaitingFor, ContentFacts: workflow.ContentFactsOf(content), ChildCount: children,
	}
}

// ---------------------------------------------------------------------------
// Dependencies

// Deps is the two-sided dependency view.
type Deps struct {
	Blocking  []Edge `json:"blocking"`   // this WI blocks these
	BlockedBy []Edge `json:"blocked_by"` // these block this WI
}

// Edge is one dependency edge seen from one side: the OTHER work item's
// id plus (additive, polyforge#161) its slug and current status, so a
// client renders "blocked by polyforge#164 (running)" without a second
// read.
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

// AddDependency creates a dependency edge with the v0 write-path rules:
// same-project hard boundary, no self edge, cycle detection for
// blocks/supersedes (related, fixes and follows_up are records: no cycle
// check, the other side may be of any status) (a `blocks` cycle may run through a child's implicit
// wait on its bundle-bound parent, polyforge#77 — reachesTx); a `blocks`
// blocker must be an execution ticket (polyforge#161). Adding an
// existing edge is idempotent.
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
	// Re-adding an existing edge is a no-op (the caller gets the current
	// view), never a raw constraint failure.
	if _, err := tx.Exec(`INSERT OR IGNORE INTO wi_dependencies(blocking_wi_id, blocked_wi_id, kind, created_at)
		VALUES (?1,?2,?3,?4)`, blocking, blocked, kind, Now()); err != nil {
		return err
	}
	return tx.Commit()
}

// RemoveDependency deletes an edge (physical delete).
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

// reachesTx reports whether src can reach dst over kind edges, walking
// from blocker to blocked. For `blocks` the walk follows waitEdgesSQL
// (polyforge#77): explicit edges in any status, plus the implicit wait of
// an unfinished child on its bundle-bound parent (a done child no
// longer holds its parent, so it can close no deadlock).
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
