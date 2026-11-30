package cli

// verbs_msg.go: the user-to-user messaging verbs.
//
//	pf msg send (--to <user> | --conversation <id>) --text <text> [--about-wi <wi>] [--reply-to <msg>]
//	pf msg list [--conversation <id>] [--after <seq>] [--before <seq>] [--limit N]
//	pf msg members <conversation>
//	pf msg group create --name <name> --member <user> [--member <user> ...]
//	pf msg group add <conversation> --member <user> [--member <user> ...]
//	pf msg group leave <conversation>
//	pf msg group delete <conversation>
//	pf msg ack <conversation> [--seq N]
//	pf msg show <id>
//	pf msg analyze <id>
//	pf msg prompt <id>
//	pf msg contacts
//
// send/list/members/group/ack/show/contacts are data-plane (direct to
// aihub with the human's key); analyze and prompt are execution-plane (the local daemon
// runs one read-only, budget-capped task and answers its structured
// analysis, or the execution prompt it wrote). All support --json: passthrough of
// the server body, except contacts, whose answer pf assembles from one
// read per mapped project. Every msg verb is refused inside a workflow
// step (stepctx.go) before any request leaves.

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"math"
	"strings"
	"sync"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/polyforge/mapping"
)

var cmdMsg = &Command{
	Name:    "msg",
	Group:   GroupData,
	Summary: "User-to-user messages: direct and group conversations with permanent, server-owned history",
	Usage: "pf msg send (--to <user> | --conversation <id>) --text <text> [--about-wi <wi>] [--reply-to <msg>]\n" +
		"       pf msg list [--conversation <id>] [--after <seq>] [--before <seq>] [--limit N]\n" +
		"       pf msg members <conversation>\n" +
		"       pf msg group create --name <name> --member <user> [--member <user> ...]\n" +
		"       pf msg group add <conversation> --member <user> [--member <user> ...]\n" +
		"       pf msg group leave <conversation>\n" +
		"       pf msg group delete <conversation>\n" +
		"       pf msg ack <conversation> [--seq N]\n" +
		"       pf msg show <id>\n" +
		"       pf msg analyze <id>\n" +
		"       pf msg prompt <id>\n" +
		"       pf msg contacts",
	Setup: func(fs *flag.FlagSet) {},
	Run: func(ctx *Context, fs *flag.FlagSet, args []string) error {
		if len(args) == 0 {
			return fmt.Errorf("msg: expected send|list|members|group|ack|show|analyze|prompt|contacts")
		}
		sub, rest := args[0], args[1:]
		switch sub {
		case "send":
			f := subFlags(ctx, "msg send")
			to := f.String("to", "", "recipient human user id (its direct conversation)")
			conv := f.String("conversation", "", "conversation id you are a member of (a group's address)")
			text := f.String("text", "", "message text (<=4096 bytes)")
			about := f.String("about-wi", "", "optional work-item anchor (never a route)")
			replyTo := f.String("reply-to", "", "optional message id in the same conversation")
			rest, err := parseCommandArgs(f, rest)
			if err != nil {
				return err
			}
			if *to != "" && *conv != "" {
				return fmt.Errorf("msg send: --to and --conversation are exclusive")
			}
			if len(rest) != 0 || (*to == "" && *conv == "") || *text == "" {
				return fmt.Errorf("msg send: --to (or --conversation) and --text are required")
			}
			raw, err := ctx.aihub().SendMessage(api.SendMessage{To: *to, ConversationID: *conv, Text: *text, AboutWI: *about, ReplyTo: *replyTo})
			if err != nil {
				return err
			}
			finishAs(ctx, raw, func(m *api.Message) {
				if *conv != "" {
					fmt.Fprintf(ctx.Stdout, "sent %s to conversation %s\n", m.ID, m.ConversationID)
					return
				}
				fmt.Fprintf(ctx.Stdout, "sent %s to %s (conversation %s)\n", m.ID, *to, m.ConversationID)
			})
			return nil
		case "members":
			if len(rest) != 1 {
				return fmt.Errorf("msg members: expected exactly one conversation id")
			}
			raw, err := ctx.aihub().GetConversation(rest[0])
			if err != nil {
				return err
			}
			finishAs(ctx, raw, func(c *api.Conversation) { renderMembers(ctx.Stdout, c) })
			return nil
		case "group":
			return msgGroup(ctx, rest)
		case "list":
			f := subFlags(ctx, "msg list")
			conv := f.String("conversation", "", "conversation id (without it: list conversations)")
			after := f.Int64("after", 0, "only messages with seq above this cursor")
			before := f.Int64("before", 0, "only messages with seq below this cursor (backward page)")
			limit := f.Int("limit", 0, "page size (default 50, max 200)")
			rest, err := parseCommandArgs(f, rest)
			if err != nil {
				return err
			}
			if len(rest) != 0 {
				return fmt.Errorf("msg list: no positional arguments")
			}
			if *conv != "" {
				raw, err := ctx.aihub().ListMessages(*conv, *after, *before, *limit)
				if err != nil {
					return err
				}
				finishAs(ctx, raw, func(p *api.MessagePage) { renderMessages(ctx.Stdout, p.Messages) })
				return nil
			}
			raw, err := ctx.aihub().ListConversations()
			if err != nil {
				return err
			}
			finishAs(ctx, raw, func(l *api.ConversationsAnswer) { renderConversations(ctx.Stdout, l.Conversations) })
			return nil
		case "ack":
			f := subFlags(ctx, "msg ack")
			seq := f.Int64("seq", 0, "sequence to acknowledge (without it: the newest message)")
			rest, err := parseCommandArgs(f, rest)
			if err != nil {
				return err
			}
			if len(rest) != 1 {
				return fmt.Errorf("msg ack: expected exactly one conversation id")
			}
			conv := rest[0]
			// Without --seq, read the newest sequence first. An explicit
			// --seq (including 0 or a negative value) is forwarded unchanged
			// so the server stays the single bound enforcer (CORE-400).
			acked := *seq
			explicit := false
			f.Visit(func(fl *flag.Flag) {
				if fl.Name == "seq" {
					explicit = true
				}
			})
			if !explicit {
				raw, err := ctx.aihub().ListMessages(conv, 0, math.MaxInt64, 1)
				if err != nil {
					return err
				}
				var page api.MessagePage
				if err := json.Unmarshal(raw, &page); err != nil {
					return err
				}
				if page.LastSeq <= 0 {
					return fmt.Errorf("msg ack: conversation %s has no messages to acknowledge", conv)
				}
				acked = page.LastSeq
			}
			payload, err := ctx.aihub().Acknowledge(conv, acked)
			if err != nil {
				return err
			}
			ctx.finishLine(payload, "acknowledged %s through seq %d\n", conv, acked)
			return nil
		case "show":
			if len(rest) != 1 {
				return fmt.Errorf("msg show: expected exactly one message id")
			}
			raw, err := ctx.aihub().GetMessage(rest[0])
			if err != nil {
				return err
			}
			finishAs(ctx, raw, func(m *api.Message) { renderMessages(ctx.Stdout, []api.Message{*m}) })
			return nil
		case "analyze":
			if len(rest) != 1 {
				return fmt.Errorf("msg analyze: expected exactly one message id")
			}
			raw, err := ctx.daemon().AnalyzeMessage(rest[0], ctx.Cfg.UserID)
			if err != nil {
				return err
			}
			finishAs(ctx, raw, func(r *api.AnalyzeResult) { renderAnalysis(ctx.Stdout, r) })
			return nil
		case "prompt":
			if len(rest) != 1 {
				return fmt.Errorf("msg prompt: expected exactly one message id")
			}
			raw, err := ctx.daemon().PromptMessage(rest[0], ctx.Cfg.UserID)
			if err != nil {
				return err
			}
			finishAs(ctx, raw, func(r *api.MessagePromptResult) { renderPrompt(ctx.Stdout, r) })
			return nil
		case "contacts":
			if len(rest) != 0 {
				return fmt.Errorf("msg contacts: no arguments")
			}
			if cells := ctx.candidateCells(); len(cells) > 1 {
				return contactsAcrossCells(ctx, cells)
			}
			plan, _, err := ctx.routedCellMapping()
			if err != nil {
				return err
			}
			raw, err := json.Marshal(readContacts(ctx, plan))
			if err != nil {
				return err
			}
			finishAs(ctx, raw, func(a *api.ProjectMemberContacts) {
				for _, c := range a.Contacts {
					fmt.Fprintf(ctx.Stdout, "%s  %s\n", c.ID, msgText(c.DisplayName))
				}
			})
			return nil
		default:
			// The refusal never echoes the typed action: an unknown word must
			// not read back as if pf offered it (w93 pins that no
			// name-resolution surface is advertised).
			return fmt.Errorf("msg: unknown action (expected send|list|members|group|ack|show|analyze|prompt|contacts)")
		}
	},
}

// msgGroup runs `pf msg group create|add|leave|delete`: its creator
// creates a group, adds members and deletes it; any member leaves it.
// Every answer is the server payload (--json passthrough).
func msgGroup(ctx *Context, args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("msg group: expected create|add|leave|delete")
	}
	sub, rest := args[0], args[1:]
	switch sub {
	case "create":
		f := subFlags(ctx, "msg group create")
		name := f.String("name", "", "group name (one line, <=128 bytes)")
		var members stringList
		f.Var(&members, "member", "human user id to add (repeatable; you are always a member)")
		rest, err := parseCommandArgs(f, rest)
		if err != nil {
			return err
		}
		if len(rest) != 0 || *name == "" || len(members) == 0 {
			return fmt.Errorf("msg group create: --name and at least one --member are required")
		}
		raw, err := ctx.aihub().CreateGroup(api.CreateGroup{Name: *name, Members: members})
		if err != nil {
			return err
		}
		finishAs(ctx, raw, func(c *api.Conversation) {
			fmt.Fprintf(ctx.Stdout, "created group %s %q with %d member(s)\n", c.ID, msgText(c.Name), len(c.Members))
		})
		return nil
	case "add":
		f := subFlags(ctx, "msg group add")
		var members stringList
		f.Var(&members, "member", "human user id to add (repeatable)")
		rest, err := parseCommandArgs(f, rest)
		if err != nil {
			return err
		}
		if len(rest) != 1 || len(members) == 0 {
			return fmt.Errorf("msg group add: expected one conversation id and at least one --member")
		}
		raw, err := ctx.aihub().AddGroupMembers(rest[0], members)
		if err != nil {
			return err
		}
		finishAs(ctx, raw, func(c *api.Conversation) {
			fmt.Fprintf(ctx.Stdout, "group %s now has %d member(s)\n", c.ID, len(c.Members))
		})
		return nil
	case "leave":
		if len(rest) != 1 {
			return fmt.Errorf("msg group leave: expected exactly one conversation id")
		}
		payload, err := ctx.aihub().LeaveGroup(rest[0])
		if err != nil {
			return err
		}
		ctx.finishLine(payload, "left group %s\n", rest[0])
		return nil
	case "delete":
		if len(rest) != 1 {
			return fmt.Errorf("msg group delete: expected exactly one conversation id")
		}
		payload, err := ctx.aihub().DeleteGroup(rest[0])
		if err != nil {
			return err
		}
		ctx.finishLine(payload, "deleted group %s\n", rest[0])
		return nil
	default:
		return fmt.Errorf("msg group: unknown action (expected create|add|leave|delete)")
	}
}

func renderConversations(w interface{ Write([]byte) (int, error) }, convs []api.Conversation) {
	fmt.Fprintf(w, "%d conversation(s)\n", len(convs))
	for _, c := range convs {
		group := ""
		if c.Kind == api.ConversationKindGroup {
			group = fmt.Sprintf(" name=%q", msgText(c.Name))
		}
		fmt.Fprintf(w, "  %-20s %-6s last=%d unread=%d members=%v%s\n", c.ID, c.Kind, c.LastSeq, c.Unread, c.Members, group)
	}
}

// renderMembers prints one conversation's header, then one
// "<id>  <display name>" line per member; a group's creator is marked.
func renderMembers(w io.Writer, c *api.Conversation) {
	title := c.Kind
	if c.Kind == api.ConversationKindGroup {
		title = fmt.Sprintf("group %q", msgText(c.Name))
	}
	fmt.Fprintf(w, "%s %s: %d member(s)\n", c.ID, title, len(c.Members))
	for _, id := range c.Members {
		mark := ""
		if c.CreatedBy != "" && id == c.CreatedBy {
			mark = "  (creator)"
		}
		fmt.Fprintf(w, "  %s  %s%s\n", id, msgText(c.MemberNames[id]), mark)
	}
}

func renderMessages(w interface{ Write([]byte) (int, error) }, msgs []api.Message) {
	for _, m := range msgs {
		anchor := ""
		if m.AboutWI != "" {
			anchor = " about=" + m.AboutWI
		}
		fmt.Fprintf(w, "#%d %s %s->%s%s: %s\n", m.Seq, m.ID, m.SenderID, m.ConversationID, anchor, msgText(m.Text))
	}
}

// msgText keeps a remote message on one printable line for the human
// render (terminal escapes and embedded newlines never reach the
// operator's terminal; --json still passes the raw text through).
func msgText(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch {
		case r == '\n' || r == '\r':
			b.WriteRune(' ')
		case r < 0x20 || r == 0x7f || (r >= 0x80 && r < 0xa0):
			continue
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

// Contact-read bounds: at most contactsInFlight project reads at once,
// each bounded by contactsTimeout, never retried.
const (
	contactsInFlight = 4
	contactsTimeout  = 15 * time.Second
)

// readContacts assembles `pf msg contacts`: the union of the member faces
// of every project the routed Cell's [workspace.*] mapping names
// (profile.go's routedCellMapping — the Host file's for the default
// Cell, the routed Cell's own for a named one), read at call time, so a
// mapping edit shows on the next call with no daemon restart,
// one request per project (the mapping maps a project to one workspace),
// merged in mapping declaration order and deduplicated by user id — the
// first display name wins. A project the caller cannot read (or that
// fails) contributes zero; no mapping is an empty answer. Self and
// machine rows are dropped by aihub, not here.
func readContacts(ctx *Context, m *mapping.Plan) api.ProjectMemberContacts {
	projects := m.Projects()
	client := ctx.aihub()
	bounded := *client.HTTP // same daemon transport, the per-read bound
	bounded.Timeout = contactsTimeout
	client.HTTP = &bounded
	answers := make([][]api.ProjectMemberContact, len(projects))
	slots := make(chan struct{}, contactsInFlight)
	var wg sync.WaitGroup
	for i, project := range projects {
		wg.Add(1)
		slots <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-slots }()
			if rows, err := client.ProjectContacts(project); err == nil {
				answers[i] = rows
			}
		}()
	}
	wg.Wait()
	out := api.ProjectMemberContacts{Contacts: []api.ProjectMemberContact{}}
	seen := map[string]bool{}
	for _, rows := range answers {
		for _, c := range rows {
			if c.ID == "" || seen[c.ID] {
				continue
			}
			seen[c.ID] = true
			out.Contacts = append(out.Contacts, c)
		}
	}
	return out
}

// contactsAcrossCells is msg contacts in a directory several Cells map
// (polyforge#291): each candidate Cell's contacts through its own
// connection — a user id is one Hub's, so the same id in two Cells is
// two people — every row naming its Cell (a CELL column; `cell` on every
// --json contact).
func contactsAcrossCells(ctx *Context, cells []string) error {
	type cellContact struct {
		api.ProjectMemberContact
		Cell string `json:"cell"`
	}
	doc := struct {
		Contacts []cellContact `json:"contacts"`
	}{Contacts: []cellContact{}}
	for _, profile := range cells {
		cctx := ctx.forCell(profile)
		plan, _, err := cctx.routedCellMapping()
		if err != nil {
			return fmt.Errorf("msg contacts: Cell %s: %w", profile, err)
		}
		for _, c := range readContacts(cctx, plan).Contacts {
			doc.Contacts = append(doc.Contacts, cellContact{c, profile})
		}
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		return err
	}
	ctx.finish(raw, func() {
		rows := make([][]string, 0, len(doc.Contacts))
		for _, c := range doc.Contacts {
			rows = append(rows, []string{c.Cell, c.ID, msgText(c.DisplayName)})
		}
		printTable(ctx.Stdout, []string{"CELL", "ID", "NAME"}, rows)
	})
	return nil
}

// renderAnalysis prints the structured analysis: type, summary, suggested
// actions, model, duration, the task id and where to read the task.
func renderAnalysis(w io.Writer, r *api.AnalyzeResult) {
	fmt.Fprintf(w, "analysis of %s: %s\n", r.MessageID, r.Type)
	fmt.Fprintf(w, "summary: %s\n", r.Summary)
	actions := "none"
	if len(r.SuggestedActions) > 0 {
		actions = strings.Join(r.SuggestedActions, ", ")
	}
	fmt.Fprintf(w, "suggested actions: %s\n", actions)
	if r.ReplyDraft != "" {
		fmt.Fprintf(w, "reply draft: %s\n", r.ReplyDraft)
	}
	fmt.Fprintf(w, "model: %s  duration: %s\n", r.Model, r.Duration)
	fmt.Fprintf(w, "task: %s (pf task show %s)\n", r.TaskID, r.TaskID)
}

// renderPrompt prints the execution prompt as written, then its task's
// model, duration and id.
func renderPrompt(w io.Writer, r *api.MessagePromptResult) {
	fmt.Fprintf(w, "%s\n\n", r.Prompt)
	fmt.Fprintf(w, "model: %s  duration: %s\n", r.Model, r.Duration)
	fmt.Fprintf(w, "task: %s (pf task show %s)\n", r.TaskID, r.TaskID)
}
