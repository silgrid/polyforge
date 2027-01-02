package core

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/silgrid/polyforge/internal/common/api"
)

func bundleRef(name *string) (bundleName any) {
	if name == nil || *name == "" {
		return nil
	}
	return *name
}

var patchableFields = map[string]bool{
	"goal": true, "content": true, "labels": true, "priority": true,
	"milestone": true, "waiting_on": true, "clean_pause": true,
	"bundle_name": true, "parent_id": true, "lane_pin": true,
	"assignee":   true,
	"transition": true,
}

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

type bundlePatch struct {
	Name *string
}

func (b *bundlePatch) binding() bool { return b != nil && b.Name != nil }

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
	detach = detach && oldParent.Valid && oldParent.String != ""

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
			if err := refuseUnbindWhileBlockingTx(tx, id); err != nil {
				return nil, err
			}
		}
		name := bundleRef(bp.Name)
		sets = append(sets, "bundle_name=?")
		args = append(args, name)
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

func w72SameVersion(expected, updatedAt string) bool {
	te, e1 := time.Parse(time.RFC3339, expected)
	tu, e2 := time.Parse(time.RFC3339, updatedAt)
	if e1 == nil && e2 == nil {
		return te.Equal(tu)
	}
	return expected == updatedAt
}

func validWaitingOn(wo string) bool {
	switch {
	case wo == "" || wo == "owner":
		return true
	case strings.HasPrefix(wo, "dependency:") && len(wo) > len("dependency:"):
		return true
	}
	return false
}
