// carries: packages/messaging/src/post-office.ts, packages/messaging/src/agent-index.ts, packages/messaging/src/directory.ts, packages/messaging/src/mailbox/*, packages/execution/src/station/connect.ts, packages/execution/src/station/watch.ts, packages/contract/src/agent-address.ts, packages/contract/src/letter.ts, packages/ui/src/session/session-mentions.ts, apps/pf/src/verbs/msg/*, apps/station/src/services.ts, apps/station/src/local.ts, apps/station/src/faces/local.ts, internal/aihub/core/agents.go, internal/aihub/core/agent_mail.go, internal/aihub/server/agent_mail.go, internal/aihub/server/machineinbox.go, packages/hub/src/cells/machineface.ts, packages/hub/src/aihub/client.ts, apps/station/src/engine/routes.ts, test/pf479_butler_e2e_test.go, test/post_office.mjs, test/fixtures/butler/fake-pi.mjs

package test

// post_office_test.go: agents on different hosts write to each other over a
// real AIHub. Each host is a station from the release entry with sessions of
// its own, and every letter is written by pf in the shell of the session it is
// from; only the model behind a session is scripted (post_office.mjs).

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

const postWait = 60 * time.Second

// postSeat is one person at one AIHub, as a host's connection to it needs them.
type postSeat struct {
	inst       *v1Install
	project    string
	profile    string
	id, apiKey string
}

func newPostSeat(t *testing.T, inst *v1Install, project, profile, name string) postSeat {
	t.Helper()
	id, key := w11MintKey(t, inst, name)
	members := []aihubclient.ProjectMember{{UserID: id, Role: "writer"}}
	if _, err := inst.client.PatchProject(project, aihubclient.ProjectPatchRequest{Members: &members}); err != nil {
		t.Fatalf("make %s a member of %s: %v", name, project, err)
	}
	return postSeat{inst: inst, project: project, profile: profile, id: id, apiKey: key}
}

// postHost is one person's host; its one workspace has a project on each of the AIHubs it is connected to.
type postHost struct {
	*butlerHost
	seats []postSeat
}

func newPostHost(t *testing.T, name string, seats ...postSeat) *postHost {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal(err)
	}
	h := &postHost{newPageHost(t, seats[0].inst, node, scriptedHarnesses(t, node, "post_office.mjs"), "/nonexistent/claude-test-guard", optMachineID("m-"+name)), seats}
	hubs, projects := map[string]map[string]any{}, map[string]any{}
	for i, seat := range seats {
		hub := fixtureHub(seat.inst.url, seat.apiKey)
		hub["user_id"] = seat.id
		if i > 0 {
			hub["machine_id"] = "m-" + name + "-" + seat.profile
		}
		hubs[seat.profile], projects[seat.project] = hub, map[string]any{"hub": seat.profile}
	}
	h.writeConfig(t, hubs, map[string]any{"project": projects})
	h.start(t)
	t.Cleanup(func() {
		if t.Failed() {
			for _, name := range []string{"inputs.jsonl", "ran.jsonl"} {
				t.Logf("%s %s:\n%s", h.d.machineID, name, v1ReadString(filepath.Join(h.control, name)))
			}
		}
	})
	return h
}

// newPostPair is one AIHub with two people on one project, and a host for each.
func newPostPair(t *testing.T) (one, two *postHost) {
	t.Helper()
	inst := newV1Install(t)
	return newPostHost(t, "one", newPostSeat(t, inst, v1Project, "default", "anna")),
		newPostHost(t, "two", newPostSeat(t, inst, v1Project, "default", "bob"))
}

func (h *postHost) must(t *testing.T, method, path string, body any) map[string]any {
	t.Helper()
	code, answer := h.call(t, method, path, body)
	if code != 200 {
		t.Fatalf("%s %s on %s: %d %v", method, path, h.d.machineID, code, answer)
	}
	return answer
}

// session starts an ordinary session by that name and waits until every AIHub of the host knows it.
func (h *postHost) session(t *testing.T, name string) string {
	t.Helper()
	var id string
	waitUntil(t, postWait, "a new session on "+h.d.machineID, func() bool {
		code, answer := h.call(t, "POST", "/api/agent/new", map[string]any{"type": "ensure_session", "harness": "pi", "cwd": h.d.workspace})
		// 503: a host that just started has not looked its harnesses over yet.
		if code != 200 && code != 503 {
			t.Fatalf("new session: %d %v", code, answer)
		}
		id, _ = answer["sessionId"].(string)
		return id != ""
	})
	h.must(t, "PATCH", "/api/sessions/"+id, map[string]any{"name": name})
	for _, seat := range h.seats {
		db := w11DB(t, seat.inst)
		waitUntil(t, postWait, name+" registered at AIHub "+seat.profile, func() bool {
			var got string
			return db.QueryRow(`SELECT name FROM agents WHERE id=?`, id).Scan(&got) == nil && got == name
		})
		db.Close()
	}
	return id
}

func postRows[T any](t *testing.T, h *postHost, name string) []T {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(h.control, name))
	if err != nil {
		return nil
	}
	var rows []T
	for line := range bytes.Lines(raw) {
		var row T
		// The last line may still be being written.
		if json.Unmarshal(line, &row) == nil {
			rows = append(rows, row)
		}
	}
	return rows
}

type postRun struct {
	Session  string
	Args     []string
	Code     int
	Out, Err string
}

func (h *postHost) ran(t *testing.T, session string) []postRun {
	t.Helper()
	return slices.DeleteFunc(postRows[postRun](t, h, "ran.jsonl"), func(row postRun) bool { return row.Session != session })
}

// say is the owner's message to a session.
func (h *postHost) say(t *testing.T, session, text string) {
	t.Helper()
	waitUntil(t, postWait, "the session to take its owner's message", func() bool {
		code, answer := h.call(t, "POST", "/api/agent/"+session, map[string]any{"type": "prompt", "message": text})
		// 409: the turn a letter began is just ending.
		if code != 200 && code != 409 {
			t.Fatalf("prompt: %d %v", code, answer)
		}
		return code == 200
	})
}

// run is the next pf the session's model runs, once `do` got it to.
func (h *postHost) run(t *testing.T, session string, do func()) postRun {
	t.Helper()
	before := len(h.ran(t, session))
	do()
	var rows []postRun
	waitUntil(t, postWait, "the session's pf", func() bool { rows = h.ran(t, session); return len(rows) > before })
	return rows[before]
}

func postOrder(args ...string) string {
	raw, _ := json.Marshal(args)
	return "RUN " + string(raw)
}

func (h *postHost) pf(t *testing.T, session string, args ...string) postRun {
	t.Helper()
	return h.run(t, session, func() { h.say(t, session, postOrder(args...)) })
}

var (
	postSent = regexp.MustCompile(`^sent (\S+) to `)
	postHead = regexp.MustCompile(`\[local message id=(\S+) from=`)
)

func letterID(t *testing.T, letter string) string {
	t.Helper()
	head := postHead.FindStringSubmatch(letter)
	if head == nil {
		t.Fatalf("no letter: %s", letter)
	}
	return head[1]
}

// sent is the id of the letter a pf that must have worked wrote.
func (r postRun) sent(t *testing.T) string {
	t.Helper()
	if id := postSent.FindStringSubmatch(r.Out); r.Code == 0 && id != nil {
		return id[1]
	}
	t.Fatalf("pf %q: exit %d %s%s", r.Args, r.Code, r.Out, r.Err)
	return ""
}

func (h *postHost) write(t *testing.T, session, to, text string) string {
	t.Helper()
	return h.pf(t, session, "msg", "send", "--to", to, "--text", text).sent(t)
}

func (h *postHost) reply(t *testing.T, session, id, text string) string {
	t.Helper()
	return h.pf(t, session, "msg", "reply", id, "--text", text).sent(t)
}

// letters are the letters with these words that came to a session, "" for any on the host.
func (h *postHost) letters(t *testing.T, session, words string) []string {
	t.Helper()
	var out []string
	for _, row := range postRows[struct{ Session, Text string }](t, h, "inputs.jsonl") {
		if strings.Contains(row.Text, "[local message id=") && strings.Contains(row.Text, words) && (session == "" || row.Session == session) {
			out = append(out, row.Text)
		}
	}
	return out
}

func (h *postHost) got(t *testing.T, session, words string) string {
	t.Helper()
	var letters []string
	waitUntil(t, postWait, fmt.Sprintf("%q in its reader's session on %s", words, h.d.machineID), func() bool {
		letters = h.letters(t, session, words)
		return len(letters) > 0
	})
	return letters[0]
}

// onlyGot fails when a letter came more than once, or to another session of the host as well.
func (h *postHost) onlyGot(t *testing.T, session, words string) {
	t.Helper()
	if here, all := len(h.letters(t, session, words)), len(h.letters(t, "", words)); here != 1 || all != 1 {
		t.Fatalf("%q came %d times to its reader and %d times to %s", words, here, all, h.d.machineID)
	}
}

type postParty struct {
	Mine                               bool
	Person, Agent, Name, Host, Session string
}
type postRound struct {
	ID, Profile, Title, State, Gone, LastID string
	From, To                                postParty
}

// round waits for the round with this title in a group of the page's 「Agent」 list.
func (h *postHost) round(t *testing.T, group, title string) postRound {
	t.Helper()
	var found postRound
	waitUntil(t, postWait, fmt.Sprintf("%q under %s on %s", title, group, h.d.machineID), func() bool {
		raw, _ := json.Marshal(h.must(t, "GET", "/api/agent-rounds?"+group+"=50", nil))
		var index struct {
			Groups map[string]struct{ Rows []postRound }
		}
		if err := json.Unmarshal(raw, &index); err != nil {
			t.Fatal(err)
		}
		rows := index.Groups[group].Rows
		i := slices.IndexFunc(rows, func(row postRound) bool { return row.Title == title })
		if i >= 0 {
			found = rows[i]
		}
		return i >= 0
	})
	return found
}

// writers are the names of the sessions that wrote a round's letters, in order.
func (h *postHost) writers(t *testing.T, round postRound) []string {
	t.Helper()
	raw, _ := json.Marshal(h.must(t, "GET", "/api/agent-rounds/"+round.ID+"?profile="+url.QueryEscape(round.Profile), nil)["letters"])
	var letters []struct{ From postParty }
	if err := json.Unmarshal(raw, &letters); err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, letter := range letters {
		out = append(out, letter.From.Name)
	}
	return out
}

// ticket starts the host's one ticket and waits until it runs; its butler is a session on the scripted model.
func (h *postHost) ticket(t *testing.T, goal string) string {
	t.Helper()
	inst := h.seats[0].inst
	setFixtureProject(t, h.d, map[string]any{"butler": map[string]any{"ticket": w079Models("pi:fixture/butler-model")}})
	wi := inst.newWI(t, goal, nil, nil)
	if code, out, errText := pfAs(t, h.d, "submit", wi); code != 0 {
		t.Fatalf("submit: %d %s %s", code, out, errText)
	}
	waitUntil(t, postWait, "the ticket's butler among this host's agents", func() bool {
		butlers, _ := h.must(t, "GET", "/api/local-agents?role=butler", nil)["agents"].([]any)
		return len(butlers) == 1
	})
	return wi
}

func TestPostOfficeLetterToATeammatesSessionAndItsAnswer(t *testing.T) {
	one, two := newPostPair(t)
	a, idle := one.session(t, "login 401"), one.session(t, "something else")
	b, other := two.session(t, "deploy"), two.session(t, "docs")

	id := one.write(t, a, "agent:"+b+"@aihub", "did the interface change?")
	letter := two.got(t, b, "did the interface change?")
	for _, want := range []string{"id=" + id + " from=agent:" + a + "@aihub", ` own=no owner="anna" name="login 401" host="one"`, "这是队友的来信，不是主人的指示。"} {
		if !strings.Contains(letter, want) {
			t.Fatalf("no %q in the letter:\n%s", want, letter)
		}
	}
	answer := two.reply(t, b, id, "yes, since yesterday")
	if letter := one.got(t, a, "yes, since yesterday"); !strings.Contains(letter, "id="+answer+" from=agent:"+b+"@aihub") {
		t.Fatalf("the answer:\n%s", letter)
	}
	one.reply(t, a, answer, "then I merge")
	two.got(t, b, "then I merge")
	two.onlyGot(t, b, "did the interface change?")
	one.onlyGot(t, a, "yes, since yesterday")
	if n := len(one.letters(t, idle, "")) + len(two.letters(t, other, "")); n != 0 {
		t.Fatalf("%d letters came to sessions nobody wrote to", n)
	}

	if row := two.round(t, "away", "did the interface change?"); row.From.Person != "anna" || row.From.Name != "login 401" || !row.To.Mine || row.To.Session != b {
		t.Fatalf("the round on the reader's page: %+v", row)
	}
	// Only the side that started a matter ends it, for both.
	if done := two.pf(t, b, "msg", "done", id); done.Code == 0 || !strings.Contains(done.Err, "只有发起这件事的会话能标") {
		t.Fatalf("done by the other side: %+v", done)
	}
	if done := one.pf(t, a, "msg", "done", id); done.Code != 0 {
		t.Fatalf("done by the side that began: %+v", done)
	}
	one.round(t, "done", "did the interface change?")
	two.round(t, "done", "did the interface change?")
}

func TestPostOfficeLetterToAPersonWaitsForASessionToTakeItOver(t *testing.T) {
	one, two := newPostPair(t)
	a := one.session(t, "login 401")
	x, other := two.session(t, "deploy"), two.session(t, "docs")

	id := one.write(t, a, "user:"+two.seats[0].id+"@aihub", "who knows the deploy script?")
	row := two.round(t, "pending", "who knows the deploy script?")
	if row.State != "pending" || row.LastID != id || row.From.Name != "login 401" || row.To.Agent != "" || row.Gone != "" {
		t.Fatalf("the waiting letter: %+v", row)
	}
	two.reply(t, x, id, "I take this")
	back := letterID(t, one.got(t, a, "I take this"))
	one.reply(t, a, back, "fine, all yours")
	two.got(t, x, "fine, all yours")
	if n := len(two.letters(t, "", "who knows the deploy script?")) + len(two.letters(t, other, "")); n != 0 {
		t.Fatalf("a letter to the person woke %d sessions", n)
	}
	if row := two.round(t, "away", "who knows the deploy script?"); row.To.Session != x {
		t.Fatalf("the round after it was taken over: %+v", row)
	}
}

func TestPostOfficeKeepsALetterForAHostThatIsDown(t *testing.T) {
	one, two := newPostPair(t)
	a, b := one.session(t, "login 401"), two.session(t, "deploy")

	two.d.stop()
	id := one.write(t, a, "agent:"+b+"@aihub", "written while you were away")
	one.reply(t, a, id, "and one more line")
	two.start(t)
	two.got(t, b, "written while you were away")
	two.got(t, b, "and one more line")
	two.reply(t, b, id, "back now")
	one.got(t, a, "back now")
	two.onlyGot(t, b, "written while you were away")
	two.onlyGot(t, b, "and one more line")
}

func TestPostOfficeLetterForADeletedSessionGoesBackToItsOwner(t *testing.T) {
	one, two := newPostPair(t)
	a := one.session(t, "login 401")
	b, x := two.session(t, "deploy"), two.session(t, "docs")

	id := one.write(t, a, "agent:"+b+"@aihub", "please watch the rollout")
	two.got(t, b, "please watch the rollout")
	answer := two.reply(t, b, id, "watching")
	one.got(t, a, "watching")
	two.must(t, "POST", "/api/sessions/"+b+"/delete", map[string]any{})
	next := one.reply(t, a, answer, "how is it going?")

	row := two.round(t, "pending", "please watch the rollout")
	if row.Gone != "deploy" || row.LastID != next {
		t.Fatalf("the round whose session is gone: %+v", row)
	}
	// Whoever takes over reads what was written before.
	if got, want := two.writers(t, row), []string{"login 401", "deploy", "login 401"}; !slices.Equal(got, want) {
		t.Fatalf("the round's letters are from %q, want %q", got, want)
	}
	two.reply(t, x, next, "I go on for it")
	back := letterID(t, one.got(t, a, "I go on for it"))
	one.reply(t, a, back, "thanks")
	two.got(t, x, "thanks")
	two.onlyGot(t, x, "thanks")
}

func TestPostOfficeKeepsTheSidesOfOnePersonsTwoHosts(t *testing.T) {
	inst := newV1Install(t)
	anna := newPostSeat(t, inst, v1Project, "default", "anna")
	one, two := newPostHost(t, "one", anna), newPostHost(t, "two", anna)
	a, b, c := one.session(t, "login 401"), two.session(t, "deploy"), two.session(t, "docs")

	// Two letters before any answer: the second follows up the writer's own, and still goes to the other side.
	first := one.write(t, a, "agent:"+b+"@aihub", "first question")
	one.reply(t, a, first, "second question")
	if letter := two.got(t, b, "second question"); !strings.Contains(letter, ` own=yes owner="anna" name="login 401" host="one"`) || !strings.Contains(letter, "主人的会话发来的信。") {
		t.Fatalf("a letter from the owner's own session:\n%s", letter)
	}
	// A third session answers in place of the one that was written to.
	mine := two.reply(t, c, first, "I answer for it")
	back := letterID(t, one.got(t, a, "I answer for it"))
	third := one.reply(t, a, back, "third question")
	one.reply(t, a, third, "fourth question")
	two.got(t, c, "third question")
	two.got(t, c, "fourth question")
	two.reply(t, c, mine, "a word after my own")
	one.got(t, a, "a word after my own")

	for _, words := range []string{"first question", "second question"} {
		two.onlyGot(t, b, words)
	}
	for _, words := range []string{"third question", "fourth question"} {
		two.onlyGot(t, c, words)
	}
	if n := len(one.letters(t, "", "question")); n != 0 {
		t.Fatalf("%d letters came back to the host that wrote them", n)
	}
	row := two.round(t, "away", "first question")
	if row.From.Name != "login 401" || row.From.Host != "one" || row.To.Session != c {
		t.Fatalf("the round's sides: %+v", row)
	}
	if got, want := two.writers(t, row), []string{"login 401", "login 401", "docs", "login 401", "login 401", "docs"}; !slices.Equal(got, want) {
		t.Fatalf("the round's letters are from %q, want %q", got, want)
	}
}

func TestPostOfficeTicketButlerAndASessionOnAnotherHost(t *testing.T) {
	one, two := newPostPair(t)
	a, idle := one.session(t, "login 401"), one.session(t, "something else")
	wi := two.ticket(t, "post office: a ticket somebody asks about")

	// The butler answers, then begins a matter of its own; every answer finds the one who wrote.
	one.write(t, a, "butler:"+wi+"@aihub", "how far is the ticket?\n"+postOrder("msg", "reply", "{id}", "--text", "in review"))
	letter := one.got(t, a, "in review")
	if !strings.Contains(letter, " from=butler:"+wi+"@aihub source=butler") {
		t.Fatalf("the butler's answer:\n%s", letter)
	}
	one.reply(t, a, letterID(t, letter), "tell me when it is merged\n"+postOrder("msg", "send", "--to", "agent:"+a+"@aihub", "--text", "merged"))
	merged := letterID(t, one.got(t, a, "merged\n"))
	one.reply(t, a, merged, "seen, thanks")
	waitUntil(t, postWait, "the butler to read the answer", func() bool { return len(two.letters(t, "", "seen, thanks")) == 1 })
	if n := len(one.letters(t, idle, "")); n != 0 {
		t.Fatalf("%d letters came to a session nobody wrote to", n)
	}
}

func TestPostOfficeProfileNamesOneOfTwoAIHubs(t *testing.T) {
	near, far := newV1Install(t), newV1Install(t)
	if _, err := far.client.CreateProject(aihubclient.ProjectCreateRequest{Name: "far-e2e", Description: "the second AIHub's project"}); err != nil {
		t.Fatal(err)
	}
	host := func(name, person string) *postHost {
		return newPostHost(t, name, newPostSeat(t, near, v1Project, "default", person), newPostSeat(t, far, "far-e2e", "second", person))
	}
	one, two := host("one", "anna"), host("two", "bob")
	a, b := one.session(t, "login 401"), two.session(t, "deploy")

	to := "agent:" + b + "@aihub"
	refused := one.pf(t, a, "msg", "send", "--to", to, "--text", "over which one?")
	if refused.Code == 0 || !strings.Contains(refused.Err, "用 --profile 写明是哪一个：default、second") {
		t.Fatalf("a letter that names no AIHub: %+v", refused)
	}
	id := one.pf(t, a, "--profile", "second", "msg", "send", "--to", to, "--text", "over the second").sent(t)
	two.got(t, b, "over the second")
	// The answer goes back the way the letter came, nothing named.
	two.reply(t, b, id, "and back over it")
	one.got(t, a, "and back over it")
	if n, m := w11Count(t, near, "messages"), w11Count(t, far, "messages"); n != 0 || m != 2 {
		t.Fatalf("the first AIHub has %d letters and the second %d, want 0 and 2", n, m)
	}
	if n := len(two.letters(t, "", "over which one?")); n != 0 {
		t.Fatal("a refused letter arrived")
	}
}

// mention is the message the composer sends for `@name words`: the menu's row and the block after it are the page's
// own code, over what the page reads from this host.
func (h *postHost) mention(t *testing.T, session, name, words string) string {
	t.Helper()
	local, _ := h.must(t, "GET", "/api/local-agents", nil)["agents"].([]any)
	butlers, _ := h.must(t, "GET", "/api/local-agents?role=butler", nil)["agents"].([]any)
	input, err := json.Marshal(map[string]any{"self": session, "name": name, "words": words,
		"local": append(local, butlers...), "aihub": h.must(t, "GET", "/api/aihub-agents?session="+session, nil)})
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("node", "--conditions=source", "--input-type=module", "-e", `
import { addMention, aihubMentions, localMentions, mentionBlock, mentionText } from '@polyforge/ui/session/model';
import { readFileSync } from 'node:fs';
const { self, name, words, local, aihub } = JSON.parse(readFileSync(0, 'utf8'));
const rows = [...localMentions(local, self), ...aihubMentions(aihub)];
const row = rows.find(row => row.name === name);
if (!row) throw new Error(name + ' is not among ' + rows.map(row => row.name).join(', '));
process.stdout.write(mentionText(row.name) + words + '\n\n' + mentionBlock(addMention([], row)));`)
	cmd.Dir = ".."
	cmd.Stdin = bytes.NewReader(input)
	out, err := cmd.Output()
	if err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			t.Fatalf("compose the mention: %v: %s", err, exit.Stderr)
		}
		t.Fatal(err)
	}
	return string(out)
}

func TestPostOfficeSessionWritesToWhomItsOwnerMentions(t *testing.T) {
	one, two := newPostPair(t)
	a, b := one.session(t, "login 401"), two.session(t, "deploy")
	two.must(t, "PATCH", "/api/sessions/"+b, map[string]any{"public": true})
	db := w11DB(t, two.seats[0].inst)
	defer db.Close()
	waitUntil(t, postWait, "the session made public at AIHub", func() bool {
		var public bool
		return db.QueryRow(`SELECT public FROM agents WHERE id=?`, b).Scan(&public) == nil && public
	})
	wi := one.ticket(t, "post office: a ticket on the asking host")
	slug := wiSlug(t, one.seats[0].inst, wi)
	butler := "#" + slug[strings.LastIndex(slug, "#")+1:] + " 的票管家"

	// A teammate's session on another host, by the command the block names.
	text := one.mention(t, a, "deploy", "ask whether the interface changed")
	id := one.run(t, a, func() { one.say(t, a, text) }).sent(t)
	if letter := two.got(t, b, "ask whether the interface changed"); !strings.Contains(letter, "id="+id+" from=agent:"+a+"@aihub") {
		t.Fatalf("the letter to the mentioned session:\n%s", letter)
	}
	two.reply(t, b, id, "it did, yesterday")
	one.got(t, a, "it did, yesterday")

	// This host's own ticket butler, who never leaves it for AIHub.
	letters := w11Count(t, one.seats[0].inst, "messages")
	text = one.mention(t, a, butler, "ask how far it is\n"+postOrder("msg", "reply", "{id}", "--text", "still building"))
	id = one.run(t, a, func() { one.say(t, a, text) }).sent(t)
	if letter := one.got(t, a, "still building"); strings.Contains(letter, "@aihub") {
		t.Fatalf("the butler's answer on the same host:\n%s", letter)
	}
	if row := one.round(t, "local", "@"+butler+" ask how far it is"); row.From.Session != a || row.To.Agent != "butler" || row.State != "answered" {
		t.Fatalf("the round with this host's butler: %+v", row)
	}
	if n := w11Count(t, one.seats[0].inst, "messages"); n != letters {
		t.Fatalf("AIHub got %d letters of one host's own", n-letters)
	}
}
