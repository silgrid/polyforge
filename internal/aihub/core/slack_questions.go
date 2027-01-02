package core

import (
	"encoding/json"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/secretpat"
)

// Values of slack_questions.state; the others are answered and refused. A notice only says that a question waits. A
// question that is gone has its message closed and is then deleted.
const (
	QuestionWaiting = "waiting"
	QuestionRefused = "refused"
	QuestionNotice  = "notice"
	QuestionGone    = "gone"
)

// SlackQuestion is a question a machine reported and its private message TS, "" before it is sent. Replaced says that
// its work item has asked a later one.
type SlackQuestion struct {
	ID                                                                        int64
	UserID, MachineID, QuestionID, WorkItemID, Title, Text, TS, Answer, State string
	Options                                                                   []string
	Replaced                                                                  bool
}

const slackTitleSQL = `p.name || '#' || w.seq || ' ' || w.goal`

func (m *SlackManager) questions(where string, args ...any) ([]SlackQuestion, error) {
	rows, err := m.db.Query(`SELECT q.id, q.user_id, q.machine_id, q.question_id, q.work_item_id, COALESCE(`+slackTitleSQL+`,''),
			q.text, q.ts, q.answer, q.state, q.options, EXISTS (SELECT 1 FROM slack_questions n
				WHERE n.machine_id=q.machine_id AND n.work_item_id=q.work_item_id AND n.id>q.id)
		FROM slack_questions q LEFT JOIN work_items w ON w.id=q.work_item_id LEFT JOIN projects p ON p.id=w.project_id
		WHERE (`+where+`) AND (p.id IS NULL OR p.deleted_at IS NULL) ORDER BY q.id`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []SlackQuestion
	for rows.Next() {
		var q SlackQuestion
		var options string
		if err := rows.Scan(&q.ID, &q.UserID, &q.MachineID, &q.QuestionID, &q.WorkItemID, &q.Title,
			&q.Text, &q.TS, &q.Answer, &q.State, &options, &q.Replaced); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(options), &q.Options); err != nil {
			return nil, err
		}
		out = append(out, q)
	}
	return out, rows.Err()
}

// SaveQuestions takes the whole list machineID reports for its operator userID and returns the questions whose kept
// answer the machine has not taken yet.
func (m *SlackManager) SaveQuestions(machineID, userID string, asked []api.MachineQuestion) ([]SlackQuestion, error) {
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	ids := make([]string, len(asked))
	for i, q := range asked {
		ids[i] = q.ID
		state, text, options := QuestionWaiting, q.Text, q.Options
		found := false
		for _, words := range append([]string{text}, options...) {
			_, hit := secretpat.Scan(words)
			found = found || hit
		}
		if found {
			state, text, options = QuestionNotice, "", nil
		}
		raw, _ := json.Marshal(options)
		if _, err := tx.Exec(`INSERT INTO slack_questions(user_id, machine_id, question_id, work_item_id, text, options, state)
			SELECT s.user_id, ?2, ?3, w.id, ?5, ?6, ?7 FROM slack_users s JOIN work_items w ON w.id=?4
			JOIN projects p ON p.id=w.project_id
			JOIN project_members pm ON pm.project_id=w.project_id AND pm.user_id=s.user_id
			WHERE s.user_id=?1 AND p.deleted_at IS NULL
			ON CONFLICT DO NOTHING`, userID, machineID, q.ID, q.WorkItem, text, string(raw), state); err != nil {
			return nil, err
		}
	}
	listed, _ := json.Marshal(ids)
	const liveProject = ` AND NOT EXISTS (SELECT 1 FROM work_items w JOIN projects p ON p.id=w.project_id WHERE w.id=slack_questions.work_item_id AND p.deleted_at IS NOT NULL)`
	if _, err := tx.Exec(`UPDATE slack_questions SET state='gone'
		WHERE machine_id=?1 AND question_id NOT IN (SELECT value FROM json_each(?2))`+liveProject, machineID, string(listed)); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`UPDATE slack_questions SET state='notice', ts='' WHERE machine_id=?1 AND state='refused'`+liveProject, machineID); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.questions(`q.machine_id=?1 AND q.state='answered'`, machineID)
}

// DueQuestions is what userID has to be sent: a new question or notice, and the messages to close.
func (m *SlackManager) DueQuestions(userID string) ([]SlackQuestion, error) {
	return m.questions(`q.user_id=?1 AND (q.state='gone' OR (q.ts='' AND q.state IN ('waiting','notice')))`, userID)
}

// Question is userID's question id, nil when they have none.
func (m *SlackManager) Question(userID string, id int64) (*SlackQuestion, error) {
	return first(m.questions(`q.user_id=?1 AND q.id=?2`, userID, id))
}

// QuestionAt is the question userID's private message ts asks, nil when it asks none.
func (m *SlackManager) QuestionAt(userID, ts string) (*SlackQuestion, error) {
	return first(m.questions(`q.user_id=?1 AND q.ts=?2 AND q.ts<>''`, userID, ts))
}

func (m *SlackManager) SetQuestionTS(id int64, ts string) error {
	_, err := m.db.Exec(`UPDATE slack_questions SET ts=?2 WHERE id=?1`, id, ts)
	return err
}

// Answer keeps the first answer to a waiting question; false when it does not wait for one.
func (m *SlackManager) Answer(id int64, answer string) (bool, error) {
	return m.move(`UPDATE slack_questions SET state='answered', answer=?2 WHERE id=?1 AND state='waiting'`, id, answer)
}

// Refuse drops an answer the machine did not take; false when nothing waits on it any more.
func (m *SlackManager) Refuse(id int64) (bool, error) {
	return m.move(`UPDATE slack_questions SET state='refused', answer='' WHERE id=?1 AND state='answered'`, id)
}

func (m *SlackManager) move(stmt string, args ...any) (bool, error) {
	res, err := m.db.Exec(stmt, args...)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n == 1, err
}

func (m *SlackManager) DeleteQuestion(id int64) error {
	_, err := m.db.Exec(`DELETE FROM slack_questions WHERE id=?1
		AND NOT EXISTS (SELECT 1 FROM work_items w JOIN projects p ON p.id=w.project_id WHERE w.id=slack_questions.work_item_id AND p.deleted_at IS NOT NULL)`, id)
	return err
}
