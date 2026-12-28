package api

// Messages are append-only. A direct conversation is permanent; a group lives
// until its creator deletes it.

// In UTF-8 bytes, a person's message and an agent's letter alike; over it is CORE-413.
const MessageTextMaxBytes = 16384

// A person's message holds at most this many images, counted decoded; over a bound is CORE-413.
const (
	MessageImagesMax      = 4
	MessageImageMaxBytes  = 2 << 20
	MessageImagesMaxBytes = 4 << 20
)

// MessageImageTypes are read off the file's first bytes; another format, or one
// that is not the declared mime, is CORE-400.
var MessageImageTypes = []string{"image/png", "image/jpeg", "image/gif", "image/webp"}

// extra.reason of an image refusal. ReasonImageDeleted answers the read of an image its sender deleted.
const (
	ReasonImageCount   = "IMAGE_COUNT"
	ReasonImageSize    = "IMAGE_SIZE"
	ReasonImageTotal   = "IMAGE_TOTAL"
	ReasonImageType    = "IMAGE_TYPE"
	ReasonImageDeleted = "IMAGE_DELETED"
)

// A direct conversation is the one history of a user pair. Only a group's
// creator adds members or deletes it; any member may leave. An agent
// conversation is one round of letters, which no chat face lists.
const (
	ConversationKindDirect = "direct"
	ConversationKindGroup  = "group"
	ConversationKindAgent  = "agent"
)

// Over either bound is CORE-413; the creator counts as a member.
const (
	GroupNameMaxBytes = 128
	GroupMembersMax   = 64
)

// Conversation: MemberNames holds exactly the members, one without a display
// name keeping its key with an empty value. Name and CreatedBy are a group's own.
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

// Message: AIDrafted marks a person's message an AI drafted; Images are a
// person's message's own. The fields after Images are an agent's letter's own:
// the sending agent's address, its name ("" when this reader may see none: name
// its owner), its owner's name (SenderID is the owner), whether the side that
// started the round wrote it, and when the receiving host stored it or it was
// given up as undelivered.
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

// MessageImage carries no bytes. Deleted: its sender deleted it, the bytes are gone.
type MessageImage struct {
	ID      string `json:"id"`
	Mime    string `json:"mime"`
	Size    int64  `json:"size"`
	Deleted bool   `json:"deleted,omitempty"`
}

type SendMessageImage struct {
	Mime string `json:"mime"`
	Data []byte `json:"data"`
}

// SendMessage names exactly one address: To, a human user (the pair's direct
// conversation), or ConversationID, a conversation the sender is a member of.
// Text is never empty, images or not.
type SendMessage struct {
	To             string             `json:"to,omitempty"`
	ConversationID string             `json:"conversation_id,omitempty"`
	Text           string             `json:"text"`
	AboutWI        string             `json:"about_wi,omitempty"`
	ReplyTo        string             `json:"reply_to,omitempty"`
	AIDrafted      bool               `json:"ai_drafted,omitempty"`
	Images         []SendMessageImage `json:"images,omitempty"`
}

// CreateGroup: the creator is always a member and need not be listed.
type CreateGroup struct {
	Name    string   `json:"name"`
	Members []string `json:"members"`
}

type AddMembers struct {
	Members []string `json:"members"`
}

type MessagePage struct {
	Messages []Message `json:"messages"`
	LastSeq  int64     `json:"last_seq"`
	AfterSeq int64     `json:"after_seq,omitempty"`
}

type ConversationsAnswer struct {
	Conversations []Conversation `json:"conversations"`
}

// AckMessage moves the read cursor forward only; repeating it is safe.
type AckMessage struct {
	ConversationID string `json:"conversation_id"`
	Seq            int64  `json:"seq"`
}
