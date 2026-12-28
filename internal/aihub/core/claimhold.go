package core

// The project-wide holds a claim meets besides its own work item's state.
// They are judged inside the claim's transaction, so of two hosts claiming
// conflicting work items only one starts one; the ready queue answers the same
// judgement as held_by, so a host skips a held row.
//
// Before them, only the executor's primary machine may claim (executorHold). A
// user with no primary machine holds nothing: their work items go to any host
// rather than never running.

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"

	"github.com/silgrid/polyforge/internal/common/api"
)

const (
	// ReasonClaimHeld's detail is the row's held_by.
	ReasonClaimHeld = "CLAIM_HELD"
	// The max_running column's default and CHECK must agree with these.
	DefaultProjectRunning = 8
	MaxProjectRunning     = 1000
)

type holdQuerier interface {
	QueryRow(query string, args ...any) *sql.Row
	Query(query string, args ...any) (*sql.Rows, error)
}

type holdRow struct {
	id, slug, status string
	components       []string
	foundational     bool
	bundled          bool
}

type holdView struct {
	project    string
	maxRunning int
	rows       []holdRow
}

func loadHoldView(q holdQuerier, projectID string) (*holdView, error) {
	v := &holdView{}
	if err := q.QueryRow(`SELECT name, max_running FROM projects WHERE id=?1`, projectID).Scan(&v.project, &v.maxRunning); err != nil {
		return nil, err
	}
	rows, err := q.Query(`SELECT id, seq, status, attrs, COALESCE(bundle_name, '') FROM work_items
		WHERE project_id=?1 AND status IN (?2, ?3, ?4, ?5) ORDER BY seq`,
		projectID, api.StatusReady, api.StatusRunning, api.StatusWrapping, api.StatusPaused)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var r holdRow
		var seq int64
		var attrsText, bundle string
		if err := rows.Scan(&r.id, &seq, &r.status, &attrsText, &bundle); err != nil {
			return nil, err
		}
		attrs := map[string]any{}
		_ = json.Unmarshal([]byte(attrsText), &attrs)
		r.slug = v.project + "#" + strconv.FormatInt(seq, 10)
		r.components, r.foundational = analysisFactsOf(attrs)
		r.bundled = bundle != ""
		v.rows = append(v.rows, r)
	}
	return v, rows.Err()
}

func inFlight(status string) bool {
	return status == api.StatusRunning || status == api.StatusWrapping || status == api.StatusPaused
}

func sharedComponent(a, b []string) string {
	for _, x := range a {
		for _, y := range b {
			if x == y {
				return x
			}
		}
	}
	return ""
}

// heldBy answers why the ready work item id may not be claimed now ("" when
// nothing does): max_running is reached, a component of it is taken, or a
// foundational work item shares one and goes first — unless that one waits on
// this one, which would hold both forever. One whose analysis wrote no
// components is held by max_running only.
func (v *holdView) heldBy(q holdQuerier, id string) (string, error) {
	var self *holdRow
	running := 0
	for i := range v.rows {
		r := &v.rows[i]
		if r.id == id {
			self = r
		} else if r.status == api.StatusRunning || r.status == api.StatusWrapping {
			running++
		}
	}
	if self == nil {
		return "", nil
	}
	if len(self.components) > 0 {
		for _, r := range v.rows {
			if r.id == id || !inFlight(r.status) {
				continue
			}
			if c := sharedComponent(self.components, r.components); c != "" {
				return fmt.Sprintf("component %s is taken by %s (%s)", c, r.slug, r.status), nil
			}
		}
		if !self.foundational {
			for _, r := range v.rows {
				if r.id == id || !r.foundational || r.status != api.StatusReady || !r.bundled {
					continue
				}
				c := sharedComponent(self.components, r.components)
				if c == "" {
					continue
				}
				waits, err := waitsOn(q, r.id, id)
				if err != nil {
					return "", err
				}
				if !waits {
					return fmt.Sprintf("foundational %s goes first on component %s", r.slug, c), nil
				}
			}
		}
	}
	if running >= v.maxRunning {
		return fmt.Sprintf("project %s runs %d work items, its max_running", v.project, running), nil
	}
	return "", nil
}

// waitsOn reports whether waiter waits on blocker, directly or through others;
// the relation and release predicate must be unfinishedBlockers'.
func waitsOn(q holdQuerier, waiter, blocker string) (bool, error) {
	var hit bool
	err := q.QueryRow(`WITH RECURSIVE up(id) AS (
		SELECT e.blocker_id FROM (`+waitEdgesSQL+`) e JOIN work_items b ON b.id = e.blocker_id
		WHERE e.blocked_id = ?1 AND b.status <> 'done'
		UNION
		SELECT e.blocker_id FROM (`+waitEdgesSQL+`) e JOIN up ON e.blocked_id = up.id
		JOIN work_items b ON b.id = e.blocker_id WHERE b.status <> 'done')
		SELECT EXISTS(SELECT 1 FROM up WHERE id = ?2)`, waiter, blocker).Scan(&hit)
	return hit, err
}

func executorOf(reporter string, assignee *string, attrs map[string]any) string {
	if assignee != nil && *assignee != "" {
		return *assignee
	}
	if u := claimForOf(attrs); u != "" {
		return u
	}
	return reporter
}

// executorHold answers why machine may not claim a work item executor executes
// ("" when it may). The claim checks the machine's operator afterwards
// (resolveSessionMachine), so naming another user's machine gains nothing.
func executorHold(q holdQuerier, executor, machine string) (string, error) {
	var name, primary string
	err := q.QueryRow(`SELECT display_name, COALESCE(primary_machine_id,'') FROM users WHERE id=?1`, executor).Scan(&name, &primary)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil || primary == "" || primary == machine {
		return "", err
	}
	return fmt.Sprintf("waits for the primary host %s of its executor %s (%s)", primary, name, executor), nil
}

func claimHold(q holdQuerier, projectID, wiID, machine string) error {
	var reporter, attrsText string
	var assignee sql.NullString
	if err := q.QueryRow(`SELECT reporter, assignee, attrs FROM work_items WHERE id=?1`, wiID).Scan(&reporter, &assignee, &attrsText); err != nil {
		return err
	}
	attrs := map[string]any{}
	_ = json.Unmarshal([]byte(attrsText), &attrs)
	why, err := executorHold(q, executorOf(reporter, &assignee.String, attrs), machine)
	if err != nil {
		return err
	}
	if why == "" {
		v, err := loadHoldView(q, projectID)
		if err != nil {
			return err
		}
		if why, err = v.heldBy(q, wiID); err != nil || why == "" {
			return err
		}
	}
	return Fail(api.ErrCoreConflict, ReasonClaimHeld, "%s", why)
}
