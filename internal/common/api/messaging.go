package api

// messaging.go: the user-to-user messaging wire contract:
// one direct conversation per user pair, named group conversations,
// append-only history (a direct conversation is permanent, a group lives
// until its creator deletes it), per-member read cursors, and the
// send/ack/group/analyze/prompt bodies. Agent mail, which shares the
// message row, is agent_mail.go.

// Message text bound (bytes, UTF-8), a person's message and an agent's
// letter alike — over it is CORE-413.
const MessageTextMaxBytes = 16384

// The images of one person's message: at most MessageImagesMax, each at
// most MessageImageMaxBytes and all together at most MessageImagesMaxBytes,
// counted decoded; over a bound is CORE-413.
const (
	MessageImagesMax      = 4
	MessageImageMaxBytes  = 2 << 20
	MessageImagesMaxBytes = 4 << 20
)

// MessageImageTypes are the image formats a message takes, read off the
// file's first bytes; another one, or one that is not the declared mime, is
// CORE-400.
var MessageImageTypes = []string{"image/png", "image/jpeg", "image/gif", "image/webp"}

// The reasons an image refusal carries in extra.reason: more images than a
// message takes, one too large, all together too large, a format refused,
// and a read of one its sender deleted.
const (
	ReasonImageCount   = "IMAGE_COUNT"
	ReasonImageSize    = "IMAGE_SIZE"
	ReasonImageTotal   = "IMAGE_TOTAL"
	ReasonImageType    = "IMAGE_TYPE"
	ReasonImageDeleted = "IMAGE_DELETED"
)

// Conversation kinds: a direct conversation is the one 1:1 history of a
// user pair, created by the pair's first message; a group is a named
// conversation its creator creates, adds members to and alone deletes,
// and any member may leave; an agent conversation is one round of letters
// between two agents, which no chat face lists.
const (
	ConversationKindDirect = "direct"
	ConversationKindGroup  = "group"
	ConversationKindAgent  = "agent"
)

// Group bounds: a group name is one line of at most GroupNameMaxBytes
// (over it is CORE-413), and a group holds at most GroupMembersMax
// members, its creator included (over it is CORE-413).
const (
	GroupNameMaxBytes = 128
	GroupMembersMax   = 64
)

// Conversation is one member-visible conversation row. MemberNames maps
// exactly the members' user ids to their display names:
// the scope is membership only, with no admin branch, no directory and no
// name resolution. A member with an empty display name keeps its key with
// an empty value, so the key set always equals Members. Name and
// CreatedBy are a group's own (absent on a direct row).
type Conversation struct {
	ID          string            `json:"id"`
	Kind        string            `json:"kind"`
	Name        string            `json:"name,omitempty"`
	CreatedBy   string            `json:"created_by,omitempty"`
	Members     []string          `json:"members"`
	MemberNames map[string]string `json:"member_names"`
	CreatedAt   string            `json:"created_at"`
	LastSeq     int64             `json:"last_seq"`
	Unread      int               `json:"unread,omitempty"`
}

// Message is one append-only message row. AIDrafted marks a person's
// message an AI drafted. Images are a person's message's own, in their
// order. The fields after it are an agent's letter's own,
// absent on a person's message: the sending agent's address and the name
// this reader may see ("" when it has none to show: name its owner), its
// owner's name (SenderID is the owner), whether the side that started the
// round wrote it, and when the receiving host stored it or it was given up
// as undelivered.
type Message struct {
	ID             string         `json:"id"`
	Seq            int64          `json:"seq"`
	ConversationID string         `json:"conversation_id"`
	SenderID       string         `json:"sender_id"`
	Text           string         `json:"text"`
	AboutWI        string         `json:"about_wi,omitempty"`
	ReplyTo        string         `json:"reply_to,omitempty"`
	CreatedAt      string         `json:"created_at"`
	AIDrafted      bool           `json:"ai_drafted,omitempty"`
	Images         []MessageImage `json:"images,omitempty"`
	FromAgent      string         `json:"from_agent,omitempty"`
	FromAgentName  string         `json:"from_agent_name,omitempty"`
	SenderName     string         `json:"sender_name,omitempty"`
	FromStart      bool           `json:"from_start,omitempty"`
	DeliveredAt    string         `json:"delivered_at,omitempty"`
	UndeliveredAt  string         `json:"undelivered_at,omitempty"`
}

// MessageImage is one image of a message, without its bytes: those are
// GET /api/v1/messages/{id}/images/{image}. Deleted: its sender deleted it,
// the bytes are gone.
type MessageImage struct {
	ID      string `json:"id"`
	Mime    string `json:"mime"`
	Size    int64  `json:"size"`
	Deleted bool   `json:"deleted,omitempty"`
}

// SendMessageImage is one image of a send: its declared mime (one of
// MessageImageTypes) and its bytes, base64 on the wire.
type SendMessageImage struct {
	Mime string `json:"mime"`
	Data []byte `json:"data"`
}

// SendMessage is the POST /api/v1/messages body. It names exactly one
// address: `to`, a human user id (the pair's direct conversation), or
// `conversation_id`, a conversation the sender is a member of (a group's
// one address). There is deliberately no WI/machine/broadcast address.
// AIDrafted says an AI drafted the text the person sends. Images go with
// the text, which is never empty.
type SendMessage struct {
	To             string             `json:"to,omitempty"`
	ConversationID string             `json:"conversation_id,omitempty"`
	Text           string             `json:"text"`
	AboutWI        string             `json:"about_wi,omitempty"`
	ReplyTo        string             `json:"reply_to,omitempty"`
	AIDrafted      bool               `json:"ai_drafted,omitempty"`
	Images         []SendMessageImage `json:"images,omitempty"`
}

// CreateGroup is the POST /api/v1/conversations body: the group's name
// and its human members besides the creator (the creator is always a
// member).
type CreateGroup struct {
	Name    string   `json:"name"`
	Members []string `json:"members"`
}

// AddMembers is the POST /api/v1/conversations/{id}/members body: the
// human users a group's creator adds.
type AddMembers struct {
	Members []string `json:"members"`
}

// MessagePage is the conversation history answer.
type MessagePage struct {
	Messages []Message `json:"messages"`
	LastSeq  int64     `json:"last_seq"`
	AfterSeq int64     `json:"after_seq,omitempty"`
}

// ConversationsAnswer is the GET /api/v1/conversations answer.
type ConversationsAnswer struct {
	Conversations []Conversation `json:"conversations"`
}

// AckMessage is the POST /api/v1/messages/ack body: a per-message read
// cursor advance (max-advance, idempotent).
type AckMessage struct {
	ConversationID string `json:"conversation_id"`
	Seq            int64  `json:"seq"`
}

// AnalyzeResult is the daemon analyzer answer: the
// structured result of one terminal analysis task, answered only to the
// caller (the task record is the only stored copy). Type is one of
// AnalyzeTypes; SuggestedActions is a possibly-empty subset of
// AnalyzeActions (always an array); ReplyDraft appears only beside a
// reply suggestion. Model is the task's candidate, Duration its wall time
// as a Go duration string, Project the project the task ran in.
type AnalyzeResult struct {
	MessageID        string   `json:"message_id"`
	TaskID           string   `json:"task_id"`
	Project          string   `json:"project"`
	Type             string   `json:"type"`
	Summary          string   `json:"summary"`
	SuggestedActions []string `json:"suggested_actions"`
	Model            string   `json:"model"`
	Duration         string   `json:"duration"`
	ReplyDraft       string   `json:"reply_draft,omitempty"`
}

// MessagePromptResult is the daemon's message-to-prompt answer
// the execution prompt one terminal read-only task wrote
// for one message, and that task's facts. These four fields are the whole
// wire shape (pi-web's sanitizer accepts exactly these keys); the task
// record is the only stored copy. Model is the task's candidate, Duration
// its wall time as a Go duration string.
type MessagePromptResult struct {
	Prompt   string `json:"prompt"`
	TaskID   string `json:"task_id"`
	Model    string `json:"model"`
	Duration string `json:"duration"`
}

// The analysis vocabularies are closed sets.
const (
	AnalyzeTypeOther        = "other"
	AnalyzeActionFileTicket = "file_ticket"
	AnalyzeActionReply      = "reply"
	AnalyzeActionNoteOnly   = "note_only"
)

// AnalyzeTypes is the closed set of analysis types.
var AnalyzeTypes = []string{"requirement", "bug", "ruling", "discussion", "clarification", "outreach", AnalyzeTypeOther}

// AnalyzeActions is the closed set of suggested actions.
var AnalyzeActions = []string{AnalyzeActionFileTicket, AnalyzeActionReply, AnalyzeActionNoteOnly}
