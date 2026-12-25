package core

// agent_mail.go: the letters agents write each other. A round is a
// conversation of kind agent between two people's agents (store.go). A
// letter waits for the host of the agent it is for, or, while the side it
// is for has no agent that can take it, for that side's person to answer it
// from a session, which then acts for the side.

import (
	"database/sql"
	"errors"
	"regexp"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/secretpat"
)

const (
	// mailKeep is how long a letter waits for its host.
	mailKeep = 7 * 24 * time.Hour
	// mailPage is how many letters of a kind one inbox answer carries.
	mailPage = 50
	// roundTitleRunes bounds a round's title.
	roundTitleRunes = 80
)

var letterIDRe = regexp.MustCompile(`^msg_[A-Za-z0-9_-]{1,64}$`)

// roundPersonSQL is the person one side of a round is: the column person,
// or, when the column agent is the butler of a running ticket, whoever
// operates the machine that runs it now.
func roundPersonSQL(agent, person string) string {
	return `COALESCE((SELECT pm.operator_id FROM work_items pw JOIN machines pm ON pm.id=pw.session_machine
		WHERE ` + agent + ` LIKE 'butler:%' AND pw.id=substr(` + agent + `,8) AND pw.status IN ('running','wrapping')), ` + person + `)`
}

// inRound answers whether userID is one of the two people of the round
// convID.
func (m *AdminManager) inRound(userID, convID string) (bool, error) {
	var in bool
	err := m.db.QueryRow(`SELECT ?1 IN (`+roundPersonSQL("c.from_agent", "c.created_by")+`, `+roundPersonSQL("c.to_agent", "c.to_user")+`)
		FROM conversations c WHERE c.id=?2 AND c.kind='agent'`, userID, convID).Scan(&in)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return in, err
}

// SendLetter stores one letter of an agent on machineID, whose operator is
// operatorID, and answers its row (api.AgentLetter has the rules). A letter
// whose id is already stored is answered before every other check, so a
// host's retry succeeds whatever has changed since.
func (m *AdminManager) SendLetter(machineID, operatorID string, req api.AgentLetter) (*api.Message, error) {
	if !letterIDRe.MatchString(req.ID) {
		return nil, Fail(api.ErrCoreBadInput, "", "id must be msg_ and at most 64 of [A-Za-z0-9_-] (got %q)", req.ID)
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var sender, from string
	err = tx.QueryRow(`SELECT sender_id, COALESCE(from_agent,'') FROM messages WHERE id=?1`, req.ID).Scan(&sender, &from)
	switch {
	case err == nil && sender == operatorID && from == req.FromAgent:
		tx.Rollback()
		return m.letter(operatorID, req.ID)
	case err == nil:
		return nil, Fail(api.ErrCoreConflict, "", "message id %s is another sender's", req.ID)
	case !errors.Is(err, sql.ErrNoRows):
		return nil, err
	}
	if err := checkLetter(req); err != nil {
		return nil, err
	}
	if err := agentSpeaksTx(tx, machineID, req.FromAgent); err != nil {
		return nil, err
	}
	now := Now()
	var convID string
	fromStart := true
	if req.ReplyTo != "" {
		convID, fromStart, err = continueRoundTx(tx, operatorID, req, now)
	} else {
		convID, err = openRoundTx(tx, operatorID, req, now)
	}
	if err != nil {
		return nil, err
	}
	if !m.allowSend(req.FromAgent, time.Now()) {
		return nil, Fail(api.ErrCoreTooMany, "", "letter refused: %d letters per agent per %s", sendCap, sendWindow)
	}
	if _, err := tx.Exec(`INSERT INTO messages(id, conversation_id, sender_id, text, reply_to, created_at, from_agent, from_start)
		VALUES (?1,?2,?3,?4,?5,?6,?7,?8)`,
		req.ID, convID, operatorID, req.Text, nullableText(req.ReplyTo), now, req.FromAgent, fromStart); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.letter(operatorID, req.ID)
}

// letter reads the stored row a letter's sender is answered with.
func (m *AdminManager) letter(senderID, id string) (*api.Message, error) {
	msg, err := scanMessage(m.db.QueryRow(messageSQL+` WHERE msg.id=?2`, senderID, id))
	if err != nil {
		return nil, err
	}
	return &msg, nil
}

// LetterRetryAfter is how many whole seconds an agent over its send cap
// waits until it may send again, at least 1.
func (m *AdminManager) LetterRetryAfter(agent string, now time.Time) int {
	m.floodMu.Lock()
	defer m.floodMu.Unlock()
	if sent := m.flood[agent]; len(sent) >= sendCap {
		return max(1, int(sent[0].Add(sendWindow).Sub(now)/time.Second)+1)
	}
	return 1
}

// checkLetter refuses a letter by its own content.
func checkLetter(req api.AgentLetter) error {
	named := 0
	for _, a := range []string{req.ToAgent, req.ToUser, req.ReplyTo} {
		if a != "" {
			named++
		}
	}
	if named != 1 {
		return Fail(api.ErrCoreBadInput, "", "name one of to_agent, to_user (each opens a round) and reply_to (continues one)")
	}
	if strings.TrimSpace(req.Text) == "" {
		return Fail(api.ErrCoreBadInput, "", "text is required")
	}
	if len(req.Text) > api.MessageTextMaxBytes {
		return Fail(api.ErrCoreTooLarge, "", "letter is %d bytes; the bound is %d", len(req.Text), api.MessageTextMaxBytes)
	}
	if name, hit := secretpat.Scan(req.Text); hit {
		return Fail(api.ErrCoreSecret, "", "letter refused: secret-shaped content (%s) is never stored or sent", name)
	}
	return nil
}

// agentSpeaksTx refuses an agent that is not machineID's: a session it
// registered (closed since or not, as a letter may wait on the host for its
// AIHub longer than its session lives), or the butler of a ticket it runs.
func agentSpeaksTx(tx *sql.Tx, machineID, agent string) error {
	if id, ok := strings.CutPrefix(agent, api.AgentAddress); ok {
		var n int
		err := tx.QueryRow(`SELECT COUNT(*) FROM agents WHERE id=?1 AND machine_id=?2`, id, machineID).Scan(&n)
		if err == nil && n == 0 {
			err = Fail(api.ErrAuthForbidden, "", "%s is not registered on machine %s", agent, machineID)
		}
		return err
	}
	if !strings.HasPrefix(agent, api.ButlerAddress) {
		return badAddress(agent)
	}
	var n int
	err := tx.QueryRow(`SELECT ?2 IS `+agentHostSQL("?1"), agent, machineID).Scan(&n)
	if err == nil && n == 0 {
		err = Fail(api.ErrAuthForbidden, "", "machine %s does not run the ticket of %s", machineID, agent)
	}
	return err
}

func badAddress(agent string) error {
	return Fail(api.ErrCoreBadInput, "", "an agent's address is %s<session id> or %s<work item id> (got %q)", api.AgentAddress, api.ButlerAddress, agent)
}

// openRoundTx creates the round a letter with no reply_to starts.
func openRoundTx(tx *sql.Tx, senderID string, req api.AgentLetter, now string) (string, error) {
	person := req.ToUser
	var err error
	if req.ToAgent != "" {
		person, err = receiverTx(tx, senderID, req.ToAgent)
	} else if err = requireHumans(tx, []string{person}, "to_user"); err == nil {
		err = colleaguesTx(tx, senderID, person)
	}
	if err == nil {
		err = ticketMatesTx(tx, req.FromAgent, senderID, person)
	}
	if err != nil {
		return "", err
	}
	id, err := NewID("conv_")
	if err != nil {
		return "", err
	}
	_, err = tx.Exec(`INSERT INTO conversations(id, kind, created_by, created_at, from_agent, to_user, to_agent)
		VALUES (?1,'agent',?2,?3,?4,?5,?6)`, id, senderID, now, req.FromAgent, person, nullableText(req.ToAgent))
	return id, err
}

// receiverTx answers the person of the agent a round is opened to, or why
// senderID may not open one: both must be in a project the session is
// registered with, or in the ticket's, and the ticket must be running. A
// closed session is no refusal: its person has the letter to give out.
func receiverTx(tx *sql.Tx, senderID, agent string) (string, error) {
	if id, ok := strings.CutPrefix(agent, api.AgentAddress); ok {
		var person string
		var shared bool
		err := tx.QueryRow(`SELECT mc.operator_id, EXISTS (`+sharedProjectsSQL("a.project_ids", "?2", "mc.operator_id")+`)
			FROM agents a JOIN machines mc ON mc.id=a.machine_id WHERE a.id=?1`, id, senderID).Scan(&person, &shared)
		if errors.Is(err, sql.ErrNoRows) {
			return "", Fail(api.ErrCoreNotFound, "", "agent %s", agent)
		}
		if err == nil && !shared {
			err = Fail(api.ErrAuthForbidden, "", "you and the owner of %s share no project that session works in", agent)
		}
		return person, err
	}
	id, ok := strings.CutPrefix(agent, api.ButlerAddress)
	if !ok {
		return "", badAddress(agent)
	}
	var person string
	var mine, theirs bool
	err := tx.QueryRow(`SELECT COALESCE(mc.operator_id,''),
			EXISTS (SELECT 1 FROM project_members WHERE project_id=w.project_id AND user_id=?2),
			EXISTS (SELECT 1 FROM project_members WHERE project_id=w.project_id AND user_id=mc.operator_id)
		FROM work_items w LEFT JOIN machines mc ON mc.id=w.session_machine AND w.status IN ('running','wrapping')
		WHERE w.id=?1`, id, senderID).Scan(&person, &mine, &theirs)
	switch {
	case errors.Is(err, sql.ErrNoRows) || (err == nil && !mine):
		return "", Fail(api.ErrCoreNotFound, "", "work item %s", id)
	case err != nil:
		return "", err
	case person == "":
		return "", Fail(api.ErrCoreConflict, "TICKET_NOT_RUNNING", "the ticket of %s is not running, so no butler takes the letter", agent)
	case !theirs:
		return "", Fail(api.ErrAuthForbidden, "", "the person running the ticket of %s is not a member of its project", agent)
	}
	return person, nil
}

// colleaguesTx refuses two people who share no project.
func colleaguesTx(tx *sql.Tx, a, b string) error {
	var shared bool
	err := tx.QueryRow(`SELECT EXISTS (SELECT 1 FROM project_members x JOIN project_members y ON y.project_id=x.project_id
		WHERE x.user_id=?1 AND y.user_id=?2)`, a, b).Scan(&shared)
	if err == nil && !shared {
		err = Fail(api.ErrAuthForbidden, "", "you and %s share no project", b)
	}
	return err
}

// ticketMatesTx refuses a letter from or to agent, when it is a butler,
// unless both people are members of its ticket's project, running or not. A
// deleted ticket has no project to ask about.
func ticketMatesTx(tx *sql.Tx, agent, a, b string) error {
	id, ok := strings.CutPrefix(agent, api.ButlerAddress)
	if !ok {
		return nil
	}
	var mates bool
	err := tx.QueryRow(`SELECT EXISTS (SELECT 1 FROM project_members x JOIN project_members y ON y.project_id=x.project_id
			WHERE x.project_id=w.project_id AND x.user_id=?2 AND y.user_id=?3)
		FROM work_items w WHERE w.id=?1`, id, a, b).Scan(&mates)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err == nil && !mates {
		err = Fail(api.ErrAuthForbidden, "", "you and %s are not both members of the project of %s's ticket", b, agent)
	}
	return err
}

// roundSideTx answers whether agent writes for the starting side of a round
// whose two sides are one person: the side it wrote for last, else the one
// opposite the letter it answers.
func roundSideTx(tx *sql.Tx, convID, agent string, answersStart bool) (bool, error) {
	var side bool
	err := tx.QueryRow(`SELECT from_start FROM messages WHERE conversation_id=?1 AND from_agent=?2 ORDER BY seq DESC LIMIT 1`, convID, agent).Scan(&side)
	if errors.Is(err, sql.ErrNoRows) {
		return !answersStart, nil
	}
	return side, err
}

// continueRoundTx answers the round reply_to is in and whether the letter
// is its starting side's, and makes the sending agent the one that acts for
// that side — unless it has closed since it wrote and an open one acts
// there. The letter reopens a round marked done.
func continueRoundTx(tx *sql.Tx, senderID string, req api.AgentLetter, now string) (convID string, fromStart bool, err error) {
	var seq int64
	var fromAgent, toAgent, fromPerson, toPerson string
	var byStart, closed bool
	err = tx.QueryRow(`SELECT c.id, msg.seq, msg.from_start, `+agentGoneSQL("?2")+`, COALESCE(c.from_agent,''), COALESCE(c.to_agent,''), `+
		roundPersonSQL("c.from_agent", "c.created_by")+`, `+roundPersonSQL("c.to_agent", "c.to_user")+`
		FROM messages msg JOIN conversations c ON c.id=msg.conversation_id
		WHERE msg.id=?1 AND c.kind='agent'`, req.ReplyTo, req.FromAgent).
		Scan(&convID, &seq, &byStart, &closed, &fromAgent, &toAgent, &fromPerson, &toPerson)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, Fail(api.ErrCoreNotFound, "", "reply_to letter %s", req.ReplyTo)
	}
	if err != nil {
		return "", false, err
	}
	switch {
	case fromPerson == toPerson && fromPerson == senderID:
		if fromStart, err = roundSideTx(tx, convID, req.FromAgent, byStart); err != nil {
			return "", false, err
		}
	case fromPerson == senderID:
		fromStart = true
	case toPerson == senderID:
	default:
		return "", false, Fail(api.ErrAuthForbidden, "", "letter %s is in a round of two other people", req.ReplyTo)
	}
	acting, receiving, other, side := fromAgent, toAgent, toPerson, `created_by=?2, from_agent=?3`
	if !fromStart {
		acting, receiving, other, side = toAgent, fromAgent, fromPerson, `to_user=?2, to_agent=?3`
	}
	if err := colleaguesTx(tx, senderID, other); err != nil {
		return "", false, err
	}
	for _, agent := range []string{receiving, req.FromAgent} {
		if err := ticketMatesTx(tx, agent, senderID, other); err != nil {
			return "", false, err
		}
	}
	if closed && acting != req.FromAgent {
		var gone bool
		if err := tx.QueryRow(`SELECT `+agentGoneSQL("?1"), acting).Scan(&gone); err != nil {
			return "", false, err
		}
		if !gone {
			_, err = tx.Exec(`UPDATE conversations SET done_at=NULL WHERE id=?1`, convID)
			return convID, fromStart, err
		}
	}
	if _, err := tx.Exec(`UPDATE conversations SET done_at=NULL, `+side+` WHERE id=?1`, convID, senderID, req.FromAgent); err != nil {
		return "", false, err
	}
	if acting != req.FromAgent {
		// The session was handed the round up to reply_to to answer it;
		// only what came after is still to be sent to it.
		_, err = tx.Exec(`UPDATE messages SET delivered_at=?4, undelivered_at=NULL
			WHERE conversation_id=?1 AND seq<=?2 AND from_start<>?3 AND delivered_at IS NULL`, convID, seq, fromStart, now)
	}
	return convID, fromStart, err
}

// mailSQL selects letters as api.AgentMail rows for scanMail, as the user ?1
// may see them; to_agent is the agent acting for the receiving side now. The
// first three conditions are idx_messages_mail_pending's.
var mailSQL = `SELECT l.id, l.seq, l.conversation_id, l.to_agent, l.from_agent, ` + agentNameSQL("l.from_agent") + `,
		l.sender_id, su.display_name, COALESCE(` + agentMachineSQL("l.from_agent") + `,''),
		COALESCE(l.reply_to,''), l.text, l.created_at, COALESCE(l.undelivered_at,'')
	FROM (SELECT msg.*, ` + letterToSQL + ` AS to_agent FROM messages msg JOIN conversations c ON c.id=msg.conversation_id
		WHERE msg.from_agent IS NOT NULL AND msg.delivered_at IS NULL AND msg.bounced_at IS NULL) l
	JOIN users su ON su.id=l.sender_id`

// letterToSQL is the agent acting for the side the letter msg of the round c
// is for.
const letterToSQL = `(CASE WHEN msg.from_start=1 THEN c.to_agent ELSE c.from_agent END)`

// MachineMail answers what machineID's inbox holds, each oldest first: the
// letters for its agents, and those its own agents sent that were given up,
// until the machine reports them (ReceiveMail). A letter whose side has no
// agent to take it is in no machine's.
func (m *AdminManager) MachineMail(machineID, operatorID string) (letters, undelivered []api.AgentMail, err error) {
	letters, err = m.mail(` WHERE l.undelivered_at IS NULL AND `+agentHostSQL("l.to_agent")+`=?2 ORDER BY l.seq LIMIT ?3`, operatorID, machineID, mailPage)
	if err != nil {
		return nil, nil, err
	}
	undelivered, err = m.mail(` WHERE l.undelivered_at IS NOT NULL AND `+agentHostSQL("l.from_agent")+`=?2 ORDER BY l.seq LIMIT ?3`, operatorID, machineID, mailPage)
	return letters, undelivered, err
}

func (m *AdminManager) mail(where string, args ...any) ([]api.AgentMail, error) {
	rows, err := m.db.Query(mailSQL+where, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []api.AgentMail{}
	for rows.Next() {
		var l api.AgentMail
		if err := rows.Scan(&l.ID, &l.Seq, &l.ConversationID, &l.ToAgent, &l.FromAgent, &l.FromAgentName,
			&l.SenderID, &l.SenderName, &l.FromMachineName, &l.ReplyTo, &l.Text, &l.CreatedAt, &l.UndeliveredAt); err != nil {
			return nil, err
		}
		l.FromMachineName = machineName(l.FromMachineName)
		out = append(out, l)
	}
	return out, rows.Err()
}

// ReceiveMail records what machineID reports of its inbox (api.MailReceipt).
// A receipt that states nothing about the store as it is now — the letter
// went to another agent meanwhile, the session moved to another machine —
// changes nothing and is no error; a malformed one refuses them all.
func (m *AdminManager) ReceiveMail(machineID, operatorID string, req api.MailReceipts) error {
	for i, r := range req.Receipts {
		switch {
		case r.ID == "" || r.Agent == "":
			return Fail(api.ErrCoreBadInput, "", "receipts[%d]: id and agent are required", i)
		case r.Outcome != api.MailStored && r.Outcome != api.MailAgentGone && r.Outcome != api.MailSenderTold:
			return Fail(api.ErrCoreBadInput, "", "receipts[%d]: outcome must be %s, %s or %s (got %q)", i, api.MailStored, api.MailAgentGone, api.MailSenderTold, r.Outcome)
		case r.Outcome == api.MailAgentGone && !strings.HasPrefix(r.Agent, api.AgentAddress):
			return Fail(api.ErrCoreBadInput, "", "receipts[%d]: %s names a session, %s<id> (got %q)", i, api.MailAgentGone, api.AgentAddress, r.Agent)
		}
	}
	tx, err := m.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	now := Now()
	for _, r := range req.Receipts {
		switch r.Outcome {
		case api.MailStored:
			err = storedTx(tx, machineID, operatorID, r, now)
		case api.MailAgentGone:
			err = agentGoneTx(tx, machineID, r, now)
		case api.MailSenderTold:
			_, err = tx.Exec(`UPDATE messages SET bounced_at=?4 WHERE id=?1 AND from_agent=?2 AND undelivered_at IS NOT NULL AND bounced_at IS NULL
				AND `+agentMachineSQL("?2")+`=?3`, r.ID, r.Agent, machineID, now)
		}
		if err != nil {
			return err
		}
	}
	return tx.Commit()
}

// storedTx marks the letter delivered while the reported agent still takes
// its side's letters on this machine. A butler's side becomes the person of
// the machine that stored it: the round names them once the ticket stops.
func storedTx(tx *sql.Tx, machineID, operatorID string, r api.MailReceipt, now string) error {
	var convID string
	var fromStart bool
	err := tx.QueryRow(`UPDATE messages AS msg SET delivered_at=?4, undelivered_at=NULL
		WHERE msg.id=?1 AND msg.from_agent IS NOT NULL AND msg.delivered_at IS NULL AND `+agentHostSQL("?2")+`=?3
			AND ?2=(SELECT `+letterToSQL+` FROM conversations c WHERE c.id=msg.conversation_id)
		RETURNING conversation_id, from_start`, r.ID, r.Agent, machineID, now).Scan(&convID, &fromStart)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil || !strings.HasPrefix(r.Agent, api.ButlerAddress) {
		return err
	}
	side := `created_by`
	if fromStart {
		side = `to_user`
	}
	_, err = tx.Exec(`UPDATE conversations SET `+side+`=?2 WHERE id=?1`, convID, operatorID)
	return err
}

// agentGoneTx closes the reported session of this machine. The letter, if the
// machine had stored it for that session and the session still acts for its
// side, was read by nobody: it waits again, for the person or the session.
func agentGoneTx(tx *sql.Tx, machineID string, r api.MailReceipt, now string) error {
	id := strings.TrimPrefix(r.Agent, api.AgentAddress)
	if _, err := tx.Exec(`UPDATE agents SET closed_at=?3 WHERE id=?1 AND machine_id=?2 AND closed_at IS NULL`, id, machineID, now); err != nil {
		return err
	}
	_, err := tx.Exec(`UPDATE messages AS msg SET delivered_at=NULL
		WHERE msg.id=?1 AND msg.from_agent IS NOT NULL AND msg.delivered_at IS NOT NULL
			AND EXISTS (SELECT 1 FROM agents WHERE id=?3 AND machine_id=?4)
			AND ?2=(SELECT `+letterToSQL+` FROM conversations c WHERE c.id=msg.conversation_id)`, r.ID, r.Agent, id, machineID)
	return err
}

// ExpireMail gives up the letters that have waited mailKeep for their
// agent's host, and answers how many. A letter waiting for a person to pick
// a session does not age; from the pick on it does, so its wait starts at
// the first letter of the unbroken run the agent now acting wrote for the
// side, or at its last one when a closed session's late letter ended the
// run.
func (m *AdminManager) ExpireMail(now time.Time) (int64, error) {
	res, err := m.db.Exec(`UPDATE messages AS msg SET undelivered_at=?1
		WHERE msg.from_agent IS NOT NULL AND msg.delivered_at IS NULL AND msg.bounced_at IS NULL AND msg.undelivered_at IS NULL
			AND msg.created_at<?2
			AND EXISTS (SELECT 1 FROM (SELECT `+letterToSQL+` AS agent FROM conversations c WHERE c.id=msg.conversation_id) r
				WHERE NOT `+agentGoneSQL("r.agent")+`
				AND COALESCE((SELECT MIN(t.created_at) FROM messages t WHERE t.conversation_id=msg.conversation_id
					AND t.from_start<>msg.from_start AND t.seq>COALESCE((SELECT MAX(o.seq) FROM messages o
						WHERE o.conversation_id=msg.conversation_id AND o.from_start<>msg.from_start AND o.from_agent<>r.agent),0)),
					(SELECT MAX(t.created_at) FROM messages t WHERE t.conversation_id=msg.conversation_id
						AND t.from_start<>msg.from_start AND t.from_agent=r.agent),'')<?2)`,
		now.UTC().Format(time.RFC3339Nano), now.Add(-mailKeep).UTC().Format(time.RFC3339Nano))
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// roundsSQL is the rounds the user ?1 is a side of, each with its last
// letter and the state ?1 sees it in: the first of api's Round states that
// holds, in the order they stand here. An answer the starting side's agent
// got before it was gone waits for nobody; a question does until answered.
var roundsSQL = `WITH sides AS (
		SELECT c.id, c.created_at, c.done_at, c.from_agent, c.to_agent,
			` + roundPersonSQL("c.from_agent", "c.created_by") + ` AS from_person, ` + roundPersonSQL("c.to_agent", "c.to_user") + ` AS to_person,
			` + agentGoneSQL("c.from_agent") + ` AS from_gone, ` + agentGoneSQL("c.to_agent") + ` AS to_gone
		FROM conversations c WHERE c.kind='agent'
	), rounds AS (
		SELECT s.*, l.id AS last_id, l.seq AS last_seq, l.created_at AS last_at, CASE
			WHEN s.done_at IS NOT NULL THEN '` + api.RoundDone + `'
			WHEN (l.from_start=0 AND l.delivered_at IS NULL AND s.from_person=?1 AND s.from_gone) OR (l.from_start=1 AND s.to_person=?1 AND s.to_gone) THEN '` + api.RoundPending + `'
			WHEN l.undelivered_at IS NOT NULL THEN '` + api.RoundUndelivered + `'
			WHEN l.from_start=0 THEN '` + api.RoundAnswered + `'
			WHEN s.from_person=?1 THEN '` + api.RoundWaiting + `'
			ELSE '` + api.RoundWorking + `' END AS state
		FROM sides s JOIN messages l ON l.seq=(SELECT MAX(seq) FROM messages WHERE conversation_id=s.id)
		WHERE ?1 IN (s.from_person, s.to_person)
	) `

// ListRounds answers one page of the caller's rounds
// (api.AgentConversationsList).
func (m *AdminManager) ListRounds(callerID, state string, before int64, limit int) (*api.AgentConversationsList, error) {
	switch state {
	case "", api.RoundPending, "open", api.RoundDone:
	default:
		return nil, Fail(api.ErrCoreBadInput, "", "state must be %s, open or %s (got %q)", api.RoundPending, api.RoundDone, state)
	}
	out := &api.AgentConversationsList{Conversations: []api.AgentConversation{}}
	if err := m.db.QueryRow(roundsSQL+`SELECT COUNT(*) FILTER (WHERE state='pending'),
		COUNT(*) FILTER (WHERE state NOT IN ('pending','done')), COUNT(*) FILTER (WHERE state='done') FROM rounds`, callerID).
		Scan(&out.Pending, &out.Open, &out.Done); err != nil {
		return nil, err
	}
	limit = pageSize(limit)
	rows, err := m.db.Query(roundsSQL+`SELECT r.id, (SELECT text FROM messages WHERE conversation_id=r.id ORDER BY seq LIMIT 1),
			r.from_person, fu.display_name, COALESCE(r.from_agent,''), `+agentNameSQL("r.from_agent")+`, COALESCE(`+agentMachineSQL("r.from_agent")+`,''), r.from_gone,
			r.to_person, tu.display_name, COALESCE(r.to_agent,''), `+agentNameSQL("r.to_agent")+`, COALESCE(`+agentMachineSQL("r.to_agent")+`,''), r.to_gone,
			r.state, r.created_at, COALESCE(r.done_at,''), r.last_id, r.last_seq, r.last_at
		FROM (SELECT * FROM rounds
			WHERE (?2='' OR ?2=CASE WHEN state IN ('pending','done') THEN state ELSE 'open' END) AND (?3<=0 OR last_seq<?3)
			ORDER BY last_seq DESC LIMIT ?4) r JOIN users fu ON fu.id=r.from_person JOIN users tu ON tu.id=r.to_person
		ORDER BY r.last_seq DESC`, callerID, state, before, limit+1)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var c api.AgentConversation
		if err := rows.Scan(&c.ID, &c.Title,
			&c.From.UserID, &c.From.UserName, &c.From.Agent, &c.From.AgentName, &c.From.MachineID, &c.From.Closed,
			&c.To.UserID, &c.To.UserName, &c.To.Agent, &c.To.AgentName, &c.To.MachineID, &c.To.Closed,
			&c.State, &c.CreatedAt, &c.DoneAt, &c.LastID, &c.LastSeq, &c.LastAt); err != nil {
			return nil, err
		}
		c.Title = roundTitle(c.Title)
		for _, p := range []*api.AgentParty{&c.From, &c.To} {
			p.MachineName = machineName(p.MachineID)
			p.Closed = p.Closed && p.Agent != ""
		}
		out.Conversations = append(out.Conversations, c)
	}
	if len(out.Conversations) > limit {
		out.Conversations = out.Conversations[:limit]
		out.NextBefore = out.Conversations[limit-1].LastSeq
	}
	return out, rows.Err()
}

// roundTitle is a round's title: the first line of its first letter,
// shortened.
func roundTitle(text string) string {
	line, _, _ := strings.Cut(strings.TrimSpace(text), "\n")
	runes := []rune(strings.TrimSpace(line))
	if len(runes) > roundTitleRunes {
		return string(runes[:roundTitleRunes]) + "…"
	}
	return string(runes)
}

// MarkRound marks a round done, or open again. Either of its two people may;
// with agent set the caller is that agent on machineID, which must be the
// one acting for the side that started the round.
func (m *AdminManager) MarkRound(callerID, machineID, agent, convID string, done bool) error {
	tx, err := m.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var starter, fromPerson, toPerson string
	err = tx.QueryRow(`SELECT COALESCE(c.from_agent,''), `+roundPersonSQL("c.from_agent", "c.created_by")+`, `+roundPersonSQL("c.to_agent", "c.to_user")+`
		FROM conversations c WHERE c.id=?1 AND c.kind='agent'`, convID).Scan(&starter, &fromPerson, &toPerson)
	if errors.Is(err, sql.ErrNoRows) {
		return Fail(api.ErrCoreNotFound, "", "agent conversation %q", convID)
	}
	if err != nil {
		return err
	}
	if agent != "" {
		if err := agentSpeaksTx(tx, machineID, agent); err != nil {
			return err
		}
		if agent != starter {
			return Fail(api.ErrAuthForbidden, "", "only the agent acting for the side that started conversation %s marks it, not %s", convID, agent)
		}
	} else if callerID != fromPerson && callerID != toPerson {
		return Fail(api.ErrAuthForbidden, "", "agent conversation %s is its two people's to mark", convID)
	}
	at := `NULL`
	if done {
		at = `COALESCE(done_at, ?2)`
	}
	if _, err := tx.Exec(`UPDATE conversations SET done_at=`+at+` WHERE id=?1`, convID, Now()); err != nil {
		return err
	}
	return tx.Commit()
}
