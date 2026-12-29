package api

// JiraIssue is a work item's issue, on the answer that reads that one work item. Key and URL are "" until Jira has it;
// Error is why the newest state is not there, in the reader's words and without the final full stop.
type JiraIssue struct {
	Key   string `json:"key"`
	URL   string `json:"url"`
	Error string `json:"error"`
}

// JiraApp is the OAuth app registered at Atlassian; URL is where a browser opens this AIHub.
type JiraApp struct {
	URL          string `json:"url"`
	ClientID     string `json:"client_id"`
	ClientSecret string `json:"client_secret"`
}

// JiraStatus is what a user sees of their AIHub's Jira. Name is theirs in Jira, "" while they are not connected; Broken
// says that Jira refuses their login.
type JiraStatus struct {
	Connected bool   `json:"connected"`
	URL       string `json:"url,omitempty"`
	ClientID  string `json:"client_id,omitempty"`
	Name      string `json:"name,omitempty"`
	Broken    bool   `json:"broken,omitempty"`
}

type JiraLink struct {
	URL string `json:"url"`
}

// JiraProject is a Jira project a user can see.
type JiraProject struct {
	CloudID  string `json:"cloud_id"`
	SiteURL  string `json:"site_url"`
	JiraID   string `json:"jira_id"`
	JiraKey  string `json:"jira_key"`
	JiraName string `json:"jira_name"`
}

type JiraProjects struct {
	Projects []JiraProject `json:"projects"`
}

type JiraOption struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// JiraOptions is what a Jira project offers: its issue types without subtasks, and its statuses that count as done.
type JiraOptions struct {
	Types []JiraOption `json:"types"`
	Done  []JiraOption `json:"done"`
}

// ProjectJira is where a project's work items go. JiraID "" is nowhere, DoneID "" leaves the done status to Jira.
type ProjectJira struct {
	CloudID  string `json:"cloud_id"`
	SiteURL  string `json:"site_url"`
	JiraID   string `json:"jira_id"`
	JiraKey  string `json:"jira_key"`
	JiraName string `json:"jira_name"`
	TypeID   string `json:"type_id"`
	TypeName string `json:"type_name"`
	DoneID   string `json:"done_id"`
	DoneName string `json:"done_name"`
}

// JiraContent is what Jira holds of a work item's issue now, its newest 50 comments with the oldest first.
type JiraContent struct {
	Key       string        `json:"key"`
	URL       string        `json:"url"`
	Status    string        `json:"status"`
	Title     string        `json:"title"`
	Body      string        `json:"body"`
	Assignee  string        `json:"assignee"`
	Priority  string        `json:"priority"`
	UpdatedAt string        `json:"updated_at"`
	Comments  []JiraComment `json:"comments"`
}

type JiraComment struct {
	Author    string `json:"author"`
	CreatedAt string `json:"created_at"`
	Text      string `json:"text"`
}
