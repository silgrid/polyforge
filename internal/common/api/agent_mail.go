package api

// agent_mail.go: the wire contract of the agent directory and of the
// letters agents write each other. A round of letters is a conversation of
// kind "agent" between two sides, each a person and the agent that acts for
// them; its letters are Message rows. A side whose agent is empty, or is a
// closed session or a finished ticket's butler, waits for its person to
// pick a session: whichever of their agents replies becomes that side's.

// An agent's address on this contract and in the store: AgentAddress plus
// the session id, or ButlerAddress plus the work item id (wi_…). The @aihub
// a host writes behind it is the host's own spelling and never arrives here.
const (
	AgentAddress  = "agent:"
	ButlerAddress = "butler:"
)

// AgentRow is one session a host registers. Projects are ids or names of
// projects its workspace is bound to; Name is the one a person gave,
// AutoName the head of the first message (AIHub keeps none that looks like
// a secret). LastActiveAt is RFC3339 UTC.
type AgentRow struct {
	ID           string   `json:"id"`
	Projects     []string `json:"projects"`
	Name         string   `json:"name,omitempty"`
	AutoName     string   `json:"auto_name,omitempty"`
	Public       bool     `json:"public,omitempty"`
	Harness      string   `json:"harness,omitempty"`
	Model        string   `json:"model,omitempty"`
	LastActiveAt string   `json:"last_active_at"`
}

// AgentsReport is the signed PUT /api/v1/machines/agents body: every open
// session of the signing machine. One the machine registered before and
// leaves out here is closed; one registered on another machine of the same
// person moves to this one.
type AgentsReport struct {
	Agents []AgentRow `json:"agents"`
}

// AgentsReported is the PUT's answer: the ids refused because they are
// registered on another person's machine. The rest was taken.
type AgentsReported struct {
	Refused []string `json:"refused"`
}

// AgentEntry is one row of the directory: a session, or the butler of a
// running ticket (WorkItem, its <project>#<seq>, is set). Name is the name
// this reader may see, "" when there is none to show. A machine's name is
// its id without the m- prefix. ClosedAt is set only on a closed session.
type AgentEntry struct {
	Address      string   `json:"address"`
	Name         string   `json:"name,omitempty"`
	WorkItem     string   `json:"work_item,omitempty"`
	Public       bool     `json:"public,omitempty"`
	Projects     []string `json:"projects"`
	UserID       string   `json:"user_id"`
	UserName     string   `json:"user_name"`
	MachineID    string   `json:"machine_id"`
	MachineName  string   `json:"machine_name"`
	Harness      string   `json:"harness,omitempty"`
	Model        string   `json:"model,omitempty"`
	LastActiveAt string   `json:"last_active_at"`
	ClosedAt     string   `json:"closed_at,omitempty"`
}

// AgentsList answers GET /api/v1/agents, most recently active first: the
// caller's own agents and the public ones of the people it shares a project
// with (Projects holds the names both are in; every one of the caller's own).
// NextCursor, when set, is the ?after= of the next page.
type AgentsList struct {
	Agents     []AgentEntry `json:"agents"`
	NextCursor string       `json:"next_cursor,omitempty"`
}

// AgentLetter is the signed POST /api/v1/agent-messages body. It opens a
// round — to ToAgent, or to ToUser when no session is known yet — or, with
// ReplyTo, continues the one that letter is in. Between two people it is
// written for the side FromAgent's owner is; when both sides are one person,
// for the side FromAgent last wrote for in the round, and if it has not, for
// the one opposite that letter. FromAgent acts for that side from then on:
// the first time it does, every letter to the side up to ReplyTo counts as
// delivered, as the session was handed them to answer, and the later ones
// are sent to it. A session closed since it wrote the letter does not
// replace an open one.
// ID (msg_…) is the host's: the same letter sent again answers the row first
// stored.
type AgentLetter struct {
	ID        string `json:"id"`
	FromAgent string `json:"from_agent"`
	ToAgent   string `json:"to_agent,omitempty"`
	ToUser    string `json:"to_user,omitempty"`
	ReplyTo   string `json:"reply_to,omitempty"`
	Text      string `json:"text"`
}

// AgentMail is one letter in a machine's inbox: ToAgent is the agent that
// acts for the receiving side now. SenderID and SenderName are the sending
// agent's owner, FromAgentName the name the receiver may see of it.
// UndeliveredAt is set on a letter handed back to its sender's machine.
type AgentMail struct {
	ID              string `json:"id"`
	Seq             int64  `json:"seq"`
	ConversationID  string `json:"conversation_id"`
	ToAgent         string `json:"to_agent"`
	FromAgent       string `json:"from_agent"`
	FromAgentName   string `json:"from_agent_name,omitempty"`
	SenderID        string `json:"sender_id"`
	SenderName      string `json:"sender_name"`
	FromMachineName string `json:"from_machine_name,omitempty"`
	ReplyTo         string `json:"reply_to,omitempty"`
	Text            string `json:"text"`
	CreatedAt       string `json:"created_at"`
	UndeliveredAt   string `json:"undelivered_at,omitempty"`
}

// What a machine reports of one inbox letter (MailReceipt.Outcome): it
// stored the letter, the session it was for is gone, or it told the sending
// session that the letter was not delivered.
const (
	MailStored     = "stored"
	MailAgentGone  = "agent_gone"
	MailSenderTold = "sender_told"
)

// MailReceipt is one letter's report. Agent is always set: the ToAgent the
// letter came with for MailStored and MailAgentGone, its FromAgent for
// MailSenderTold. A MailStored naming an agent that has stopped acting for
// its side delivers nothing: the letter goes to the one that does now.
// MailAgentGone names a session only; a butler: address is refused
// (CORE-400), as a host stores every butler's letter and AIHub itself knows
// whether the ticket runs. It may follow a MailStored of the same letter,
// when the session went away before reading it: while that session still acts
// for its side, the letter counts as not delivered again.
type MailReceipt struct {
	ID      string `json:"id"`
	Outcome string `json:"outcome"`
	Agent   string `json:"agent"`
}

// MailReceipts is the signed POST /api/v1/machines/messages/received body.
type MailReceipts struct {
	Receipts []MailReceipt `json:"receipts"`
}

// Round states, as the caller sees one (AgentConversation.State).
const (
	RoundDone        = "done"        // marked done, no letter since
	RoundPending     = "pending"     // the caller's side has no agent and a question to answer, or an answer it never got
	RoundUndelivered = "undelivered" // the last letter was given up
	RoundAnswered    = "answered"    // the side that did not start it wrote last
	RoundWaiting     = "waiting"     // the starter wrote last, seen by the starter
	RoundWorking     = "working"     // the starter wrote last, seen by the other side
)

// AgentParty is one side of a round: its person, the agent acting for them
// ("" when none has taken it) with the name this reader may see and the
// machine it is on, and whether that agent can still be reached — Closed is
// a deleted or archived session or a finished ticket's butler.
type AgentParty struct {
	UserID      string `json:"user_id"`
	UserName    string `json:"user_name"`
	Agent       string `json:"agent,omitempty"`
	AgentName   string `json:"agent_name,omitempty"`
	MachineID   string `json:"machine_id,omitempty"`
	MachineName string `json:"machine_name,omitempty"`
	Closed      bool   `json:"closed,omitempty"`
}

// AgentConversation is one round the caller is a side of: From started it.
// Title is the first letter's first line, shortened; LastID, LastSeq and
// LastAt are the last letter's.
type AgentConversation struct {
	ID        string     `json:"id"`
	Title     string     `json:"title"`
	From      AgentParty `json:"from"`
	To        AgentParty `json:"to"`
	State     string     `json:"state"`
	CreatedAt string     `json:"created_at"`
	DoneAt    string     `json:"done_at,omitempty"`
	LastID    string     `json:"last_id"`
	LastSeq   int64      `json:"last_seq"`
	LastAt    string     `json:"last_at"`
}

// AgentConversationsList answers GET /api/v1/agent-conversations, the
// newest last letter first. ?state= is pending (RoundPending), done
// (RoundDone) or open, every other state; without it all three are listed.
// Pending and open rounds are two filters because each pages on its own.
// NextBefore, when set, is the ?before= (a LastSeq) of the next page.
// Pending, Open and Done count all of the caller's rounds of each, whatever
// the page or the filter.
type AgentConversationsList struct {
	Conversations []AgentConversation `json:"conversations"`
	NextBefore    int64               `json:"next_before,omitempty"`
	Pending       int                 `json:"pending"`
	Open          int                 `json:"open"`
	Done          int                 `json:"done"`
}

// AgentDone is the POST and DELETE
// /api/v1/agent-conversations/{id}/done body: empty from a person; from an
// agent, over the machine's signature, its address, which must be the one
// acting for the side that started the round.
type AgentDone struct {
	Agent string `json:"agent,omitempty"`
}
