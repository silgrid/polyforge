package api

type Comment struct {
	ID        string `json:"id"`
	Author    string `json:"author"`
	Body      string `json:"body"`
	ReplyTo   string `json:"reply_to,omitempty"`
	CreatedAt string `json:"created_at"`
}

type AddCommentRequest struct {
	Body    string `json:"body"`
	ReplyTo string `json:"reply_to,omitempty"`
}

type ThreadComment struct {
	ID         string `json:"id"`
	Author     string `json:"author"`
	AuthorName string `json:"author_name"`
	AIDrafted  bool   `json:"ai_drafted,omitempty"`
	Body       string `json:"body"`
	ReplyTo    string `json:"reply_to,omitempty"`
	CreatedAt  string `json:"created_at"`
}

type ThreadCommentRequest struct {
	Body      string `json:"body"`
	ReplyTo   string `json:"reply_to,omitempty"`
	AIDrafted bool   `json:"ai_drafted,omitempty"`
}
