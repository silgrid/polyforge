package api

// A round of letters is a conversation of kind "agent" between two sides,
// each a person and the agent that acts for them; its letters are Message
// rows. A side whose agent is empty, a closed session or a finished ticket's
// butler waits for its person to pick a session: whichever of their agents
// replies becomes that side's.

// An agent's address is AgentAddress plus the session id, or ButlerAddress
// plus the work item id. The @aihub a host writes behind it is the host's own
// spelling and never arrives here.
const (
	AgentAddress  = "agent:"
	ButlerAddress = "butler:"
)

// AgentRow is one session a host registers. Projects are ids or names. Name
// is the one a person gave, AutoName the head of the first message (AIHub
// keeps none that looks like a secret). LastActiveAt is RFC3339 UTC.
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

// AgentsReport is every open session of the signing machine: one it
// registered before and leaves out here is closed, one registered on another
// machine of the same person moves to this one.
type AgentsReport struct {
	Agents []AgentRow `json:"agents"`
}

// AgentsReported lists the ids refused because they are registered on another
// person's machine; the rest was taken.
type AgentsReported struct {
	Refused []string `json:"refused"`
}

// AgentEntry is a session, or the butler of a running ticket (WorkItem, its
// <project>#<seq>, is set). Name is what this reader may see, "" when there is
// none to show. A machine's name is its id without the m- prefix.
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

// AgentsList has the caller's own agents and the public ones of the people it
// shares a project with, most recently active first. Projects holds the names
// both are in, or every one of the caller's own. NextCursor is the ?after= of
// the next page.
type AgentsList struct {
	Agents     []AgentEntry `json:"agents"`
	NextCursor string       `json:"next_cursor,omitempty"`
}

// AgentLetter opens a round (ToAgent, or ToUser when no session is known yet)
// or continues the one ReplyTo is in, for the side of FromAgent's owner; when
// both sides are one person, for the side FromAgent last wrote for, else the
// one opposite that letter. FromAgent acts for the side from then on: the
// letters up to ReplyTo count as delivered (the session was handed them to
// answer), later ones are sent to it. A session closed since it wrote does not
// replace an open one. ID (msg_…) is the host's: a letter sent again answers
// the row first stored.
type AgentLetter struct {
	ID        string `json:"id"`
	FromAgent string `json:"from_agent"`
	ToAgent   string `json:"to_agent,omitempty"`
	ToUser    string `json:"to_user,omitempty"`
	ReplyTo   string `json:"reply_to,omitempty"`
	Text      string `json:"text"`
}

// AgentMail is one letter in a machine's inbox. ToAgent acts for the receiving
// side now; the sender is FromAgent's owner; FromAgentName is what the receiver
// may see. UndeliveredAt marks a letter handed back to its sender's machine.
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

const (
	MailStored     = "stored"
	MailAgentGone  = "agent_gone"
	MailSenderTold = "sender_told"
)

// MailReceipt: Agent is the ToAgent the letter came with, or its FromAgent for
// MailSenderTold. A MailStored naming an agent that has stopped acting for its
// side delivers nothing: the letter goes to the one that does now.
// MailAgentGone names a session only (a host stores every butler's letter, and
// AIHub knows whether the ticket runs); it may follow a MailStored of the same
// letter when the session went away unread, which then counts as not delivered.
type MailReceipt struct {
	ID      string `json:"id"`
	Outcome string `json:"outcome"`
	Agent   string `json:"agent"`
}

type MailReceipts struct {
	Receipts []MailReceipt `json:"receipts"`
}

// Round states, as the caller sees one.
const (
	RoundDone        = "done"        // marked done, no letter since
	RoundPending     = "pending"     // the caller's side has no agent and a question to answer, or an answer it never got
	RoundUndelivered = "undelivered" // the last letter was given up
	RoundAnswered    = "answered"    // the side that did not start it wrote last
	RoundWaiting     = "waiting"     // the starter wrote last, seen by the starter
	RoundWorking     = "working"     // the starter wrote last, seen by the other side
)

// AgentParty is one side of a round: Agent is "" when none has taken it, Name
// what this reader may see. Closed: the agent cannot be reached any more (a
// deleted or archived session, a finished ticket's butler).
type AgentParty struct {
	UserID      string `json:"user_id"`
	UserName    string `json:"user_name"`
	Agent       string `json:"agent,omitempty"`
	AgentName   string `json:"agent_name,omitempty"`
	MachineID   string `json:"machine_id,omitempty"`
	MachineName string `json:"machine_name,omitempty"`
	Closed      bool   `json:"closed,omitempty"`
}

// AgentConversation: From started it. Title is the first letter's first line,
// shortened; LastID, LastSeq and LastAt are the last letter's.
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

// AgentConversationsList is newest last letter first. ?state= is pending, done
// or open (every other state); pending and open are two filters because each
// pages on its own. NextBefore is the ?before= (a LastSeq) of the next page.
// Pending, Open and Done count all of the caller's rounds, whatever the page
// or the filter.
type AgentConversationsList struct {
	Conversations []AgentConversation `json:"conversations"`
	NextBefore    int64               `json:"next_before,omitempty"`
	Pending       int                 `json:"pending"`
	Open          int                 `json:"open"`
	Done          int                 `json:"done"`
}

// AgentDone is empty from a person; from an agent, over the machine's
// signature, it is the address acting for the side that started the round.
type AgentDone struct {
	Agent string `json:"agent,omitempty"`
}
