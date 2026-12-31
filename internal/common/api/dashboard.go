package api

type DashboardWorkItem struct {
	ID          string `json:"id"`
	Slug        string `json:"slug"`
	Goal        string `json:"goal"`
	Project     string `json:"project"`
	Status      string `json:"status"`
	CreatedAt   string `json:"created_at"`
	UpdatedAt   string `json:"updated_at"`
	StartedAt   string `json:"started_at,omitempty"`
	ClosedAt    string `json:"closed_at,omitempty"`
	LastEventAt string `json:"last_event_at,omitempty"`
	Reporter    string `json:"reporter,omitempty"`
	Assignee    string `json:"assignee,omitempty"`
	BundleName  string `json:"bundle_name,omitempty"`
	Step        string `json:"step,omitempty"`
}

type DashboardWorkItems struct {
	Me       string              `json:"me"`
	People   map[string]string   `json:"people"`
	Projects []string            `json:"projects"`
	Items    []DashboardWorkItem `json:"items"`
	Before   map[string]int      `json:"before"`
}

type DashboardPerson struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Since string `json:"since,omitempty"`
	Busy  *int   `json:"busy,omitempty"`
}

type DashboardNode struct {
	ID      string `json:"id"`
	Kind    string `json:"kind"`
	Name    string `json:"name"`
	Harness string `json:"harness,omitempty"`
}

type DashboardStart struct {
	At      string `json:"at"`
	Person  string `json:"person"`
	From    string `json:"from"`
	To      string `json:"to"`
	Project string `json:"project,omitempty"`
	Count   int    `json:"count"`
}

type DashboardLetter struct {
	At    string `json:"at"`
	A     string `json:"a"`
	B     string `json:"b"`
	Count int    `json:"count"`
}

type DashboardLinks struct {
	People  []DashboardPerson `json:"people"`
	Nodes   []DashboardNode   `json:"nodes"`
	Starts  []DashboardStart  `json:"starts"`
	Letters []DashboardLetter `json:"letters"`
}
