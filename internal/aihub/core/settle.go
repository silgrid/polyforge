package core

// settle.go — what a status change owes the work items around it. It runs
// inside the transaction that made the change, so every caller sees one
// outcome and two hosts closing at once move a neighbour once (the single
// writer serializes them; each move is guarded on the status it read).
//   - A ready work item whose `blocks` blocker failed or was canceled can
//     never start: it moves to needs_owner with a comment naming the ways on.
//   - A ready parent with no lane whose children all finished, none failed,
//     is closed done, its note one line per child. A failed child leaves it
//     to a person; a lane-bound parent is closed by the daemon running it.
// The moves are written with no actor: no person made them.

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"

	"github.com/silgrid/polyforge/internal/common/api"
)

// triggerPredecessor is the note of a cascade move; it equals pf-core
// workflow TriggerPredecessor, the words the analysis prep asks with.
const triggerPredecessor = "前置票取消或失败"

// parentCloseNoteMax bounds the parent's close note: rows past it are counted.
const parentCloseNoteMax = 8 * 1024

// conclusionMax cuts a child's conclusion line (in runes).
const conclusionMax = 200

// settleClosedTx is owed after id became terminal at status; actor closed it.
func settleClosedTx(tx *sql.Tx, id, status, actor, now string) error {
	if status == api.StatusFailed || status == api.StatusCanceled {
		rows, err := tx.Query(`SELECT d.blocked_wi_id FROM wi_dependencies d
			JOIN work_items w ON w.id = d.blocked_wi_id
			WHERE d.blocking_wi_id=?1 AND d.kind='blocks' AND w.status='ready'
			ORDER BY w.seq`, id)
		if err != nil {
			return err
		}
		var deps []string
		for rows.Next() {
			var d string
			if err := rows.Scan(&d); err != nil {
				rows.Close()
				return err
			}
			deps = append(deps, d)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		for _, d := range deps {
			if _, err := cascadeTx(tx, d, actor, now); err != nil {
				return err
			}
		}
	}
	var parent sql.NullString
	if err := tx.QueryRow(`SELECT parent_id FROM work_items WHERE id=?1`, id).Scan(&parent); err != nil {
		return err
	}
	if !parent.Valid || parent.String == "" {
		return nil
	}
	return closeFinishedParentTx(tx, parent.String, now)
}

// settleReadyTx is owed after id entered ready; actor moved it.
func settleReadyTx(tx *sql.Tx, id, actor, now string) error {
	moved, err := cascadeTx(tx, id, actor, now)
	if err != nil || moved {
		return err
	}
	return closeFinishedParentTx(tx, id, now)
}

type deadBlocker struct{ slug, status string }

// cascadeTx moves id to needs_owner when it is ready and a `blocks`
// blocker of it failed or was canceled. The comment is the closer's: a
// comment needs a user as its author, and none is written without one.
func cascadeTx(tx *sql.Tx, id, actor, now string) (bool, error) {
	var status, slug string
	if err := tx.QueryRow(`SELECT w.status, p.name || '#' || w.seq FROM work_items w
		JOIN projects p ON p.id = w.project_id WHERE w.id=?1`, id).Scan(&status, &slug); err != nil {
		return false, err
	}
	if status != api.StatusReady {
		return false, nil
	}
	rows, err := tx.Query(`SELECT p.name, b.seq, b.status FROM wi_dependencies d
		JOIN work_items b ON b.id = d.blocking_wi_id
		JOIN projects p ON p.id = b.project_id
		WHERE d.blocked_wi_id=?1 AND d.kind='blocks' AND b.status IN ('failed','canceled')
		ORDER BY b.seq`, id)
	if err != nil {
		return false, err
	}
	var dead []deadBlocker
	for rows.Next() {
		var project, st string
		var seq int64
		if err := rows.Scan(&project, &seq, &st); err != nil {
			rows.Close()
			return false, err
		}
		dead = append(dead, deadBlocker{project + "#" + strconv.FormatInt(seq, 10), st})
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return false, err
	}
	if len(dead) == 0 {
		return false, nil
	}
	if err := transitionTx(tx, id, api.TransitionRequest{From: api.StatusReady, To: api.StatusNeedsOwner, Note: triggerPredecessor}, "", now); err != nil {
		return false, err
	}
	if actor == "" {
		return true, nil
	}
	cid, err := NewID("wic_")
	if err != nil {
		return false, err
	}
	if _, err := tx.Exec(`INSERT INTO wi_comments(id, work_item_id, author, body, reply_to, created_at)
		VALUES (?1,?2,?3,?4,NULL,?5)`, cid, id, actor, cascadeComment(slug, dead), now); err != nil {
		return false, err
	}
	return true, nil
}

// cascadeComment is the comment a cascade move leaves: what happened and
// the three ways on.
func cascadeComment(slug string, dead []deadBlocker) string {
	what := make([]string, len(dead))
	for i, b := range dead {
		word := "已取消"
		if b.status == api.StatusFailed {
			word = "失败"
		}
		what[i] = b.slug + "（" + word + "）"
	}
	return "前置票 " + strings.Join(what, "、") + " 不会再完成，本票转为等你确认。三个出口：解除依赖继续（pf file dep rm <前置> " + slug +
		"，再 pf file analysis confirm " + slug + "）；一起取消（pf cancel " + slug + "）；改方案（改好正文，再 pf file review " + slug + " --content @<审查结论>）。"
}

type finishedChild struct {
	seq                int64
	slug, goal, status string
	conclusion         string
}

// closeFinishedParentTx closes pid done when it is a ready, unbound,
// unheld parent whose children all finished with none failed.
func closeFinishedParentTx(tx *sql.Tx, pid, now string) error {
	var status string
	var bundle, session sql.NullString
	if err := tx.QueryRow(`SELECT status, bundle_name, session_hash FROM work_items WHERE id=?1`, pid).
		Scan(&status, &bundle, &session); err != nil {
		return err
	}
	if status != api.StatusReady || (bundle.Valid && bundle.String != "") || session.Valid {
		return nil
	}
	rows, err := tx.Query(`SELECT w.seq, p.name, w.goal, w.status, COALESCE(w.attrs,'{}') FROM work_items w
		JOIN projects p ON p.id = w.project_id WHERE w.parent_id=?1 ORDER BY w.seq`, pid)
	if err != nil {
		return err
	}
	var children []finishedChild
	for rows.Next() {
		var c finishedChild
		var project, attrs string
		if err := rows.Scan(&c.seq, &project, &c.goal, &c.status, &attrs); err != nil {
			rows.Close()
			return err
		}
		c.slug = project + "#" + strconv.FormatInt(c.seq, 10)
		c.conclusion = conclusionOf(attrs)
		children = append(children, c)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	if len(children) == 0 {
		return nil
	}
	for _, c := range children {
		if !isTerminal(c.status) || c.status == api.StatusFailed {
			return nil
		}
	}
	if err := legalTransition(doorWrap, status, api.StatusDone); err != nil {
		return err
	}
	res, err := tx.Exec(`UPDATE work_items SET status=?1, closed_at=?2, updated_at=?2, waiting_on=NULL, clean_pause=0
		WHERE id=?3 AND status=?4 AND session_hash IS NULL AND (bundle_name IS NULL OR bundle_name='')`,
		api.StatusDone, now, pid, api.StatusReady)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil
	}
	if err := clearHeldAttrsTx(tx, pid, true); err != nil {
		return err
	}
	return appendEventTx(tx, pid, now, "", "work_item_closed",
		map[string]any{"status": api.StatusDone, "note": parentCloseNote(children)})
}

// conclusionOf is the first line of a child's wrap_report conclusion.
func conclusionOf(attrs string) string {
	var a struct {
		WrapReport struct {
			Conclusion string `json:"conclusion"`
		} `json:"wrap_report"`
	}
	if json.Unmarshal([]byte(attrs), &a) != nil {
		return ""
	}
	line := strings.TrimSpace(strings.SplitN(strings.TrimSpace(a.WrapReport.Conclusion), "\n", 2)[0])
	if r := []rune(line); len(r) > conclusionMax {
		return string(r[:conclusionMax]) + "…"
	}
	return line
}

// parentCloseNote: counts by status, then one row per child, within
// parentCloseNoteMax.
func parentCloseNote(children []finishedChild) string {
	counts := map[string]int{}
	for _, c := range children {
		counts[c.status]++
	}
	keys := make([]string, 0, len(counts))
	for k := range counts {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, len(keys))
	for i, k := range keys {
		parts[i] = fmt.Sprintf("%s %d", k, counts[k])
	}
	head := fmt.Sprintf("子票全部结束，自动收尾：%d 张子票都已结束（%s）。", len(children), strings.Join(parts, "、"))
	out := []string{head, ""}
	size := len(head) + 1
	for i, c := range children {
		row := "- " + c.slug + " " + c.goal + "（" + c.status + "）"
		if c.conclusion != "" {
			row += "：" + c.conclusion
		}
		if size+len(row)+1 > parentCloseNoteMax-64 {
			out = append(out, fmt.Sprintf("- …另 %d 张", len(children)-i))
			break
		}
		out = append(out, row)
		size += len(row) + 1
	}
	return strings.Join(out, "\n")
}
