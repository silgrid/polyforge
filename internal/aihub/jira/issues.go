package jira

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"slices"
)

// The keys of the three categories every Jira status belongs to.
const (
	ToDo       = "new"
	InProgress = "indeterminate"
	Done       = "done"
)

// Client calls one site as one person.
type Client struct {
	APIURL string
	Cloud  string
	Token  string
}

func (c *Client) call(ctx context.Context, method, path string, body, out any) error {
	return call(ctx, method, c.APIURL+"/ex/jira/"+url.PathEscape(c.Cloud)+"/rest/api"+path, c.Token, body, out)
}

func (c *Client) Myself(ctx context.Context) (name string, err error) {
	var out struct {
		Name string `json:"displayName"`
	}
	err = c.call(ctx, http.MethodGet, "/3/myself", nil, &out)
	return out.Name, err
}

type Project struct {
	ID   string `json:"id"`
	Key  string `json:"key"`
	Name string `json:"name"`
}

func (c *Client) Projects(ctx context.Context) ([]Project, error) {
	var all []Project
	for {
		var page struct {
			Values []Project `json:"values"`
			Last   bool      `json:"isLast"`
		}
		if err := c.call(ctx, http.MethodGet, fmt.Sprintf("/3/project/search?startAt=%d&maxResults=50", len(all)), nil, &page); err != nil {
			return nil, err
		}
		all = append(all, page.Values...)
		if page.Last || len(page.Values) == 0 {
			return all, nil
		}
	}
}

type Option struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// Types is the project's issue types without subtasks.
func (c *Client) Types(ctx context.Context, project string) ([]Option, error) {
	var out struct {
		Types []struct {
			Option
			Subtask bool `json:"subtask"`
		} `json:"issueTypes"`
	}
	if err := c.call(ctx, http.MethodGet, "/3/issue/createmeta/"+url.PathEscape(project)+"/issuetypes", nil, &out); err != nil {
		return nil, err
	}
	types := []Option{}
	for _, t := range out.Types {
		if !t.Subtask {
			types = append(types, t.Option)
		}
	}
	return types, nil
}

type status struct {
	Option
	Category struct {
		Key string `json:"key"`
	} `json:"statusCategory"`
}

// DoneStatuses is the project's statuses that count as done, each once.
func (c *Client) DoneStatuses(ctx context.Context, project string) ([]Option, error) {
	var byType []struct {
		Statuses []status `json:"statuses"`
	}
	if err := c.call(ctx, http.MethodGet, "/3/project/"+url.PathEscape(project)+"/statuses", nil, &byType); err != nil {
		return nil, err
	}
	done := []Option{}
	for _, t := range byType {
		for _, s := range t.Statuses {
			if s.Category.Key == Done && !slices.Contains(done, s.Option) {
				done = append(done, s.Option)
			}
		}
	}
	return done, nil
}

type Draft struct {
	Project, Type, Title string
	Body                 Body
}

type Issue struct {
	ID  string `json:"id"`
	Key string `json:"key"`
}

func (c *Client) Create(ctx context.Context, d Draft) (out Issue, err error) {
	id := func(v string) map[string]string { return map[string]string{"id": v} }
	err = c.call(ctx, http.MethodPost, "/3/issue", map[string]any{"fields": map[string]any{
		"project": id(d.Project), "issuetype": id(d.Type), "summary": d.Title, "description": d.Body.doc()}}, &out)
	return out, err
}

type Found struct {
	Issue
	Fields struct {
		Description node `json:"description"`
	} `json:"fields"`
}

func (f Found) LinksTo(url string) bool { return f.Fields.Description.linksTo(url) }

// Mine is the 50 issues the person created last in the project.
func (c *Client) Mine(ctx context.Context, project string) ([]Found, error) {
	var out struct {
		Issues []Found `json:"issues"`
	}
	err := c.call(ctx, http.MethodPost, "/3/search/jql", map[string]any{
		"jql": "project = " + project + " AND creator = currentUser() ORDER BY created DESC", "maxResults": 50, "fields": []string{"description"}}, &out)
	return out.Issues, err
}

// Change is what an edit writes; nil leaves a field alone.
type Change struct {
	Title *string
	Body  *Body
}

func (c *Client) Edit(ctx context.Context, issue string, ch Change) error {
	fields := map[string]any{}
	if ch.Title != nil {
		fields["summary"] = *ch.Title
	}
	if ch.Body != nil {
		fields["description"] = ch.Body.doc()
	}
	return c.call(ctx, http.MethodPut, "/3/issue/"+url.PathEscape(issue), map[string]any{"fields": fields}, nil)
}

// Category is the category of the status the issue is in now.
func (c *Client) Category(ctx context.Context, issue string) (string, error) {
	var out struct {
		Fields struct {
			Status status `json:"status"`
		} `json:"fields"`
	}
	err := c.call(ctx, http.MethodGet, "/3/issue/"+url.PathEscape(issue)+"?fields=status", nil, &out)
	return out.Fields.Status.Category.Key, err
}

type Transition struct {
	ID     string `json:"id"`
	To     status `json:"to"`
	Fields map[string]struct {
		Name     string `json:"name"`
		Required bool   `json:"required"`
	} `json:"fields"`
}

func (t Transition) Category() string { return t.To.Category.Key }

// Asks is the fields a person has to fill in for it.
func (t Transition) Asks() (names []string) {
	for _, f := range t.Fields {
		if f.Required {
			names = append(names, f.Name)
		}
	}
	slices.Sort(names)
	return names
}

func (c *Client) Transitions(ctx context.Context, issue string) ([]Transition, error) {
	var out struct {
		Transitions []Transition `json:"transitions"`
	}
	err := c.call(ctx, http.MethodGet, "/3/issue/"+url.PathEscape(issue)+"/transitions?expand=transitions.fields", nil, &out)
	return out.Transitions, err
}

func (c *Client) Move(ctx context.Context, issue, transition string) error {
	return c.call(ctx, http.MethodPost, "/3/issue/"+url.PathEscape(issue)+"/transitions",
		map[string]any{"transition": map[string]string{"id": transition}}, nil)
}

// Content is an issue as version 2 of the API answers it, where every text is plain. Its zero person or priority is none.
type Content struct {
	Fields struct {
		Title    string `json:"summary"`
		Body     string `json:"description"`
		Status   Option `json:"status"`
		Assignee person `json:"assignee"`
		Priority Option `json:"priority"`
		Updated  string `json:"updated"`
	} `json:"fields"`
}

type person struct {
	Name string `json:"displayName"`
}

type Comment struct {
	Author  person `json:"author"`
	Created string `json:"created"`
	Body    string `json:"body"`
}

func (c *Client) Read(ctx context.Context, issue string) (out Content, err error) {
	err = c.call(ctx, http.MethodGet, "/2/issue/"+url.PathEscape(issue)+"?fields=summary,description,status,assignee,priority,updated", nil, &out)
	return out, err
}

// Comments is the newest 50, the oldest first.
func (c *Client) Comments(ctx context.Context, issue string) ([]Comment, error) {
	var out struct {
		Comments []Comment `json:"comments"`
	}
	err := c.call(ctx, http.MethodGet, "/2/issue/"+url.PathEscape(issue)+"/comment?orderBy=-created&maxResults=50", nil, &out)
	slices.Reverse(out.Comments)
	return out.Comments, err
}
