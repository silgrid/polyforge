package main

// claim.go — -mode claim: what the claim's project-wide holds (core's
// claimhold.go) cost, and whether the analysis facts kept as attrs JSON
// answer every query the holds and the analysis's work-item comparison
// ask, without a components table.
//
// For each scale it seeds a throwaway AIHub with one measured project and
// a few others sharing the database (their ready and in-flight rows sit in
// the same status index), then times, with the real core code, the
// claim's eligibility read (ClaimGate: the claim transaction's reads, the
// holds last) on every ready work item in turn and the items view (which
// judges the holds for every ready row), and with json_each the queries
// below. Each query's rows are checked against the seeded model, and each
// ClaimGate outcome against the hold the queries predict, so "agrees"
// means the attrs formulation answers what the claim enforces.
//
// The in-flight work items' components are disjoint, as the first hold
// keeps them; a scale's component universe grows with it (16 per repo,
// two repos per unit of scale) so that holds at ten times the tickets
// still leave work items free to reach the foundational check.

import (
	"database/sql"
	"errors"
	"fmt"
	"log"
	"math/rand"
	"net/http/httptest"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/git"
	"github.com/silgrid/polyforge/internal/aihub/server"
	"github.com/silgrid/polyforge/internal/common/api"
)

// claimShape is one project's work items at scale 1: the polyforge
// project's size when this was written (about 460 tickets, the open ones
// bounded by the default max_running of 8).
type claimShape struct {
	total, ready, running, wrapping, paused int
	maxRunning                              int
	reposPerScale                           int
	others                                  int // other projects, a quarter of the shape each
}

var liveShape = claimShape{total: 460, ready: 30, running: 5, wrapping: 1, paused: 4, maxRunning: 8, reposPerScale: 2, others: 2}

const componentsPerRepo = 16

// recentWindow is the finished work items' window the analysis's list
// reads (the 30 days of its default).
const recentWindow = 30 * 24 * time.Hour

type seededWI struct {
	id, status   string
	components   []string // nil: no analysis facts written
	foundational bool
	bundled      bool
	closedAt     time.Time
}

type claimModel struct {
	projectID  string
	maxRunning int
	rows       []*seededWI
	byID       map[string]*seededWI
	waitsOn    map[string]map[string]bool // waiter → its blockers (blocks edges)
	since      time.Time
}

func (m *claimModel) ready() []*seededWI {
	var out []*seededWI
	for _, r := range m.rows {
		if r.status == api.StatusReady {
			out = append(out, r)
		}
	}
	return out
}

func inFlightStatus(s string) bool {
	return s == api.StatusRunning || s == api.StatusWrapping || s == api.StatusPaused
}

func terminalStatus(s string) bool {
	return s == api.StatusDone || s == api.StatusCanceled || s == api.StatusFailed
}

func shares(a, b []string) bool {
	for _, x := range a {
		for _, y := range b {
			if x == y {
				return true
			}
		}
	}
	return false
}

// claimQuery is one attrs (json_each) formulation and the answer the
// seeded model gives for it.
type claimQuery struct {
	name, use string
	sql       string
	args      func(m *claimModel, target *seededWI) []any
	want      func(m *claimModel, target *seededWI) []string
}

const targetComponents = `SELECT value FROM json_each((SELECT attrs FROM work_items WHERE id=?2), '$.components')`

var claimQueries = []claimQuery{
	{
		name: "component taken",
		use:  "claim hold 1: in-flight work items sharing a component with the claimed one",
		sql: `SELECT DISTINCT w.id FROM work_items w, json_each(w.attrs, '$.components') c
			WHERE w.project_id=?1 AND w.status IN ('running','wrapping','paused') AND w.id<>?2
			AND c.value IN (` + targetComponents + `)`,
		args: targetArgs,
		want: func(m *claimModel, t *seededWI) []string {
			var out []string
			for _, r := range m.rows {
				if r != t && inFlightStatus(r.status) && shares(r.components, t.components) {
					out = append(out, r.id)
				}
			}
			return out
		},
	},
	{
		name: "foundational first",
		use:  "claim hold 2: ready foundational work items sharing a component with a non-foundational claimed one (the wait-edge exception is the existing recursive query)",
		sql: `SELECT DISTINCT w.id FROM work_items w, json_each(w.attrs, '$.components') c
			WHERE w.project_id=?1 AND w.status='ready' AND COALESCE(w.bundle_name,'')<>'' AND w.id<>?2
			AND json_type(w.attrs, '$.foundational')='true'
			AND json_type((SELECT attrs FROM work_items WHERE id=?2), '$.foundational') IS NOT 'true'
			AND c.value IN (` + targetComponents + `)`,
		args: targetArgs,
		want: func(m *claimModel, t *seededWI) []string {
			var out []string
			if t.foundational {
				return nil
			}
			for _, r := range m.rows {
				if r != t && r.status == api.StatusReady && r.bundled && r.foundational && shares(r.components, t.components) {
					out = append(out, r.id)
				}
			}
			return out
		},
	},
	{
		name: "running count",
		use:  "claim hold 3: running and wrapping work items against max_running (no attrs)",
		sql:  `SELECT COUNT(*) FROM work_items WHERE project_id=?1 AND status IN ('running','wrapping') AND id<>?2`,
		args: targetArgs,
		want: func(m *claimModel, t *seededWI) []string {
			n := 0
			for _, r := range m.rows {
				if r != t && (r.status == api.StatusRunning || r.status == api.StatusWrapping) {
					n++
				}
			}
			return []string{fmt.Sprint(n)}
		},
	},
	{
		name: "component occupancy",
		use:  "which in-flight work item holds each component (the whole project at once)",
		sql: `SELECT c.value || '=' || w.id FROM work_items w, json_each(w.attrs, '$.components') c
			WHERE w.project_id=?1 AND w.status IN ('running','wrapping','paused')`,
		args: func(m *claimModel, _ *seededWI) []any { return []any{m.projectID} },
		want: func(m *claimModel, _ *seededWI) []string {
			var out []string
			for _, r := range m.rows {
				if inFlightStatus(r.status) {
					for _, c := range r.components {
						out = append(out, c+"="+r.id)
					}
				}
			}
			return out
		},
	},
	{
		name: "analysis list",
		use:  "the analysis's comparison list: unfinished work items and those done within the window, with their facts",
		sql: `SELECT w.id || ' ' || COALESCE(json_extract(w.attrs, '$.components'), 'null') || ' ' || COALESCE(json_type(w.attrs, '$.foundational'), 'null')
			FROM work_items w WHERE w.project_id=?1
			AND (w.status NOT IN ('done','canceled','failed') OR (w.status='done' AND w.closed_at>=?2))`,
		args: func(m *claimModel, _ *seededWI) []any {
			return []any{m.projectID, m.since.UTC().Format(time.RFC3339Nano)}
		},
		want: func(m *claimModel, _ *seededWI) []string {
			var out []string
			for _, r := range m.rows {
				if !m.listed(r) {
					continue
				}
				comps, found := "null", "null"
				if r.components != nil {
					comps = `["` + strings.Join(r.components, `","`) + `"]`
					found = fmt.Sprint(r.foundational)
				}
				out = append(out, r.id+" "+comps+" "+found)
			}
			return out
		},
	},
	{
		name: "analysis overlap",
		use:  "of that list, the work items sharing a component with the analysed one",
		sql: `SELECT DISTINCT w.id FROM work_items w, json_each(w.attrs, '$.components') c
			WHERE w.project_id=?1 AND w.id<>?2
			AND (w.status NOT IN ('done','canceled','failed') OR (w.status='done' AND w.closed_at>=?3))
			AND c.value IN (` + targetComponents + `)`,
		args: func(m *claimModel, t *seededWI) []any {
			return []any{m.projectID, t.id, m.since.UTC().Format(time.RFC3339Nano)}
		},
		want: func(m *claimModel, t *seededWI) []string {
			var out []string
			for _, r := range m.rows {
				if r != t && m.listed(r) && shares(r.components, t.components) {
					out = append(out, r.id)
				}
			}
			return out
		},
	},
}

func targetArgs(m *claimModel, t *seededWI) []any { return []any{m.projectID, t.id} }

func (m *claimModel) listed(r *seededWI) bool {
	return !terminalStatus(r.status) || (r.status == api.StatusDone && !r.closedAt.Before(m.since))
}

// expectedHold is the hold the queries predict for a claim of t: the
// DEPENDENCY_BLOCKED refusal comes before the holds.
func (m *claimModel) expectedHold(t *seededWI) string {
	if len(m.waitsOn[t.id]) > 0 {
		return "blocked"
	}
	if len(claimQueries[0].want(m, t)) > 0 {
		return "component"
	}
	for _, f := range claimQueries[1].want(m, t) {
		if !m.waitsOn[f][t.id] {
			return "foundational"
		}
	}
	running := 0
	for _, r := range m.rows {
		if r != t && (r.status == api.StatusRunning || r.status == api.StatusWrapping) {
			running++
		}
	}
	if running >= m.maxRunning {
		return "cap"
	}
	return "free"
}

// outcomeOf names a ClaimGate answer in expectedHold's words.
func outcomeOf(err error) string {
	if err == nil {
		return "free"
	}
	var e *api.Error
	if !errors.As(err, &e) {
		return "error: " + err.Error()
	}
	raw := string(e.Extra)
	switch {
	case strings.Contains(raw, "DEPENDENCY_BLOCKED"):
		return "blocked"
	case strings.Contains(raw, core.ReasonClaimHeld) && strings.HasPrefix(e.Detail, "component "):
		return "component"
	case strings.Contains(raw, core.ReasonClaimHeld) && strings.HasPrefix(e.Detail, "foundational "):
		return "foundational"
	case strings.Contains(raw, core.ReasonClaimHeld):
		return "cap"
	}
	return "error: " + e.Error()
}

// seedClaim fills db with shape at scale k: the measured project's model,
// and the other projects' rows (not modelled; no query reads them).
func seedClaim(db *core.DB, reporter string, rng *rand.Rand, words []string, s claimShape, k, body int, now time.Time) (*claimModel, error) {
	admin := core.NewAdminManager(db)
	wis := core.NewWIManager(db)
	var universe []string
	for r := 0; r < s.reposPerScale*k; r++ {
		for c := 0; c < componentsPerRepo; c++ {
			universe = append(universe, fmt.Sprintf("repo%02d:comp%02d", r, c))
		}
	}
	var measured *claimModel
	for p := 0; p <= s.others; p++ {
		sh := s
		if p > 0 {
			sh = claimShape{total: s.total / 4, ready: s.ready / 4, running: s.running / 4, wrapping: s.wrapping / 4, paused: s.paused / 4, maxRunning: s.maxRunning}
		}
		m, err := seedProject(db, admin, wis, reporter, fmt.Sprintf("proj%d", p), rng, words, universe, sh, k, body, now)
		if err != nil {
			return nil, err
		}
		if p == 0 {
			measured = m
		}
	}
	return measured, nil
}

func seedProject(db *core.DB, admin *core.AdminManager, wis *core.WIManager, reporter, name string, rng *rand.Rand, words, universe []string, s claimShape, k, body int, now time.Time) (*claimModel, error) {
	proj, err := admin.CreateProject(core.CreateProjectRequest{Name: name}, reporter)
	if err != nil {
		return nil, err
	}
	maxRunning := s.maxRunning * k
	if maxRunning > core.MaxProjectRunning {
		maxRunning = core.MaxProjectRunning
	}
	if _, err := db.Exec(`UPDATE projects SET max_running=?1 WHERE id=?2`, maxRunning, proj.ID); err != nil {
		return nil, err
	}
	m := &claimModel{projectID: proj.ID, maxRunning: maxRunning, byID: map[string]*seededWI{},
		waitsOn: map[string]map[string]bool{}, since: now.Add(-recentWindow)}
	free := append([]string(nil), universe...)
	rng.Shuffle(len(free), func(i, j int) { free[i], free[j] = free[j], free[i] })
	pick := func() []string {
		set := map[string]bool{}
		for n := 1 + rng.Intn(3); len(set) < n; {
			set[universe[rng.Intn(len(universe))]] = true
		}
		return sortedKeys(set)
	}
	var statuses []string
	for _, c := range []struct {
		st string
		n  int
	}{{api.StatusRunning, s.running * k}, {api.StatusWrapping, s.wrapping * k}, {api.StatusPaused, s.paused * k}, {api.StatusReady, s.ready * k}} {
		for i := 0; i < c.n; i++ {
			statuses = append(statuses, c.st)
		}
	}
	for len(statuses) < s.total*k {
		if rng.Intn(20) == 0 {
			statuses = append(statuses, api.StatusCanceled)
		} else {
			statuses = append(statuses, api.StatusDone)
		}
	}
	bundle := "develop"
	for i, st := range statuses {
		content := ticket(rng, words, body)
		wi, err := wis.Create(core.CreateRequest{Project: name, Goal: fmt.Sprintf("%s ticket %d", st, i), Content: &content, Reporter: reporter, BundleName: &bundle})
		if err != nil {
			return nil, err
		}
		r := &seededWI{id: wi.ID, status: st, bundled: true, foundational: rng.Intn(10) == 0}
		switch {
		case inFlightStatus(st):
			// the first hold keeps in-flight components disjoint
			n := 1 + rng.Intn(3)
			if n > len(free) {
				n = len(free)
			}
			r.components = append([]string(nil), free[:n]...)
			sort.Strings(r.components)
			free = free[n:]
		case st == api.StatusReady && rng.Intn(10) == 0:
			// an analysis that wrote no facts
		default:
			r.components = pick()
		}
		attrs := "{}"
		if r.components != nil {
			attrs = fmt.Sprintf(`{"components":["%s"],"foundational":%t}`, strings.Join(r.components, `","`), r.foundational)
		} else {
			r.foundational = false
		}
		var closed any
		if terminalStatus(st) {
			r.closedAt = now.Add(-time.Duration(rng.Int63n(int64(180 * 24 * time.Hour))))
			closed = r.closedAt.UTC().Format(time.RFC3339Nano)
		}
		// a create files draft and refuses the analysis facts' keys; the
		// holds read status, attrs and bundle_name alone
		if _, err := db.Exec(`UPDATE work_items SET status=?1, attrs=?2, closed_at=?3 WHERE id=?4`, st, attrs, closed, wi.ID); err != nil {
			return nil, err
		}
		m.rows = append(m.rows, r)
		m.byID[r.id] = r
	}
	// a third of the ready foundational work items wait on a ready one
	// they share a component with, which the foundational hold exempts
	ready := m.ready()
	for _, f := range ready {
		if !f.foundational || rng.Intn(3) != 0 {
			continue
		}
		for _, t := range ready {
			if t == f || t.foundational || !shares(t.components, f.components) {
				continue
			}
			if _, err := db.Exec(`INSERT INTO wi_dependencies(blocking_wi_id, blocked_wi_id, kind, created_at) VALUES (?1, ?2, 'blocks', ?3)`,
				t.id, f.id, core.Now()); err != nil {
				return nil, err
			}
			if m.waitsOn[f.id] == nil {
				m.waitsOn[f.id] = map[string]bool{}
			}
			m.waitsOn[f.id][t.id] = true
			break
		}
	}
	return m, nil
}

func sortedKeys(set map[string]bool) []string {
	out := make([]string, 0, len(set))
	for k := range set {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// queryRows runs one query and answers its rows as sorted strings.
func queryRows(db *core.DB, q string, args []any) ([]string, error) {
	rows, err := db.Query(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var v sql.NullString
		if err := rows.Scan(&v); err != nil {
			return nil, err
		}
		out = append(out, v.String)
	}
	sort.Strings(out)
	return out, rows.Err()
}

func sameRows(got, want []string) bool {
	want = append([]string(nil), want...)
	sort.Strings(want)
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if got[i] != want[i] {
			return false
		}
	}
	return true
}

// claimLine is one measured row of a scale's report.
type claimLine struct {
	name, use  string
	rows       float64 // mean rows answered; negative: not a row count
	p50, p95   time.Duration
	mismatches int
	samples    int
}

type claimReport struct {
	scale    int
	seeded   int // rows of all projects
	seedTime time.Duration
	ready    int
	outcomes map[string]int
	lines    []claimLine
}

// p95 is the worst latency among the report's attrs queries and the
// claim's own read: the figure the table threshold is judged on.
func (r *claimReport) p95() time.Duration {
	var worst time.Duration
	for _, l := range r.lines {
		if l.name != "items view" && l.p95 > worst {
			worst = l.p95
		}
	}
	return worst
}

func (r *claimReport) mismatches() int {
	n := 0
	for _, l := range r.lines {
		n += l.mismatches
	}
	return n
}

// claimOptions are a run's switches beside its scale.
type claimOptions struct {
	view bool // also time the items view over HTTP
	// index adds an index on (project_id, status) to the throwaway
	// database before measuring: a candidate cure weighed against a table.
	index   bool
	explain bool   // print each query's plan
	keep    string // keep each scale's database under keep/scale-<k> for other probes
}

// projectStatusIndex is the index -index weighs; it is not in the schema.
const projectStatusIndex = `CREATE INDEX measure_wi_project_status ON work_items(project_id, status)`

// measureClaim seeds a database under dir at scale k and measures it; n
// is the samples per line (each target ready work item in turn).
func measureClaim(dir string, s claimShape, k, body, n int, opt claimOptions) (*claimReport, error) {
	db, err := core.Open(dir)
	if err != nil {
		return nil, err
	}
	defer db.Close()
	admin := core.NewAdminManager(db)
	u, err := admin.CreateUser("measure", "measure@example.com", "admin", "human")
	if err != nil {
		return nil, err
	}
	rng := rand.New(rand.NewSource(int64(436 + k)))
	words := vocabulary(rng, 4000)
	start := time.Now()
	m, err := seedClaim(db, u.ID, rng, words, s, k, body, time.Now())
	if err != nil {
		return nil, err
	}
	rep := &claimReport{scale: k, seedTime: time.Since(start), outcomes: map[string]int{}}
	if err := db.QueryRow(`SELECT COUNT(*) FROM work_items`).Scan(&rep.seeded); err != nil {
		return nil, err
	}
	targets := m.ready()
	rep.ready = len(targets)
	if len(targets) == 0 {
		return nil, fmt.Errorf("scale %d seeds no ready work item", k)
	}
	if opt.index {
		if _, err := db.Exec(projectStatusIndex); err != nil {
			return nil, err
		}
	}
	if opt.explain {
		for _, q := range claimQueries {
			plan, err := planOf(db, q.sql, q.args(m, targets[0]))
			if err != nil {
				return nil, fmt.Errorf("%s: %w", q.name, err)
			}
			fmt.Printf("plan of %s (scale ×%d):\n%s\n", q.name, k, plan)
		}
	}

	sessions := core.NewSessionManager(db)
	gate := claimLine{name: "claim read (ClaimGate)", use: "the claim transaction's eligibility reads, holds included, on the real code", rows: -1}
	var lat []time.Duration
	for i := 0; i < n; i++ {
		t := targets[i%len(targets)]
		t0 := time.Now()
		err := sessions.ClaimGate(t.id, fmt.Sprintf("measure-session-%d", i), "")
		lat = append(lat, time.Since(t0))
		got := outcomeOf(err)
		if i < len(targets) {
			rep.outcomes[got]++
		}
		if want := m.expectedHold(t); got != want {
			gate.mismatches++
			if gate.mismatches <= 3 {
				log.Printf("scale %d: claim of %s answered %s, the queries predict %s", k, t.id, got, want)
			}
		}
	}
	gate.p50, gate.p95, gate.samples = percentiles(lat)
	rep.lines = append(rep.lines, gate)

	for _, q := range claimQueries {
		line := claimLine{name: q.name, use: q.use}
		var lat []time.Duration
		total := 0
		for i := 0; i < n; i++ {
			t := targets[i%len(targets)]
			t0 := time.Now()
			got, err := queryRows(db, q.sql, q.args(m, t))
			lat = append(lat, time.Since(t0))
			if err != nil {
				return nil, fmt.Errorf("%s: %w", q.name, err)
			}
			total += len(got)
			if !sameRows(got, q.want(m, t)) {
				line.mismatches++
				if line.mismatches <= 3 {
					log.Printf("scale %d: %s for %s answered %d rows, the model %d", k, q.name, t.id, len(got), len(q.want(m, t)))
				}
			}
		}
		line.p50, line.p95, line.samples = percentiles(lat)
		line.rows = float64(total) / float64(n)
		rep.lines = append(rep.lines, line)
	}

	if opt.view {
		gitMgr, err := git.NewManager(dir, core.NewOwnerManager(db))
		if err != nil {
			return nil, err
		}
		key, err := admin.CreateAPIKey(u.ID, "measure", "")
		if err != nil {
			return nil, err
		}
		ts := httptest.NewServer(server.New(db, dir, gitMgr))
		defer ts.Close()
		v := measure(ts.URL+"/api/v1/projects/proj0/ready-queue?view=items", key.Plain, n)
		rep.lines = append(rep.lines, claimLine{name: "items view", use: "a host's poll: GET ready-queue?view=items, the holds judged for every ready row (HTTP, gzip)",
			rows: float64(len(targets)), p50: v.p50, p95: v.p95, samples: n})
	}
	return rep, nil
}

func planOf(db *core.DB, q string, args []any) (string, error) {
	rows, err := db.Query("EXPLAIN QUERY PLAN "+q, args...)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	var b strings.Builder
	for rows.Next() {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			return "", err
		}
		fmt.Fprintf(&b, "  %s\n", detail)
	}
	return b.String(), rows.Err()
}

func percentiles(lat []time.Duration) (p50, p95 time.Duration, n int) {
	sort.Slice(lat, func(i, j int) bool { return lat[i] < lat[j] })
	return lat[len(lat)/2], lat[len(lat)*95/100], len(lat)
}

// runClaim measures every scale and prints the report; the exit status is
// 1 when a query disagrees with the model or the claim.
func runClaim(scales []int, body, n int, threshold time.Duration, opt claimOptions) {
	fmt.Printf("claim mode: per unit of scale %d work items (%d ready, %d running, %d wrapping, %d paused, the rest done or canceled), "+
		"%d components (%d repos × %d), max_running %d, %d other projects at a quarter; %d B bodies; %d samples per line\n",
		liveShape.total, liveShape.ready, liveShape.running, liveShape.wrapping, liveShape.paused,
		liveShape.reposPerScale*componentsPerRepo, liveShape.reposPerScale, componentsPerRepo, liveShape.maxRunning, liveShape.others, body, n)
	if opt.index {
		fmt.Printf("with the candidate index: %s\n", projectStatusIndex)
	}
	fmt.Printf("load average at start: %s\n", loadavg())
	bad := 0
	var last *claimReport
	for _, k := range scales {
		dir, err := os.MkdirTemp("", "measure-ready-queue-claim-")
		if opt.keep != "" {
			dir = fmt.Sprintf("%s/scale-%d", opt.keep, k)
			err = os.MkdirAll(dir, 0o755)
		}
		if err != nil {
			log.Fatal(err)
		}
		rep, err := measureClaim(dir, liveShape, k, body, n, opt)
		if opt.keep == "" {
			os.RemoveAll(dir)
		}
		if err != nil {
			log.Fatal(err)
		}
		printClaim(rep)
		bad += rep.mismatches()
		last = rep
	}
	fmt.Printf("\nload average at end: %s\n", loadavg())
	if last != nil {
		verdict := "under"
		if last.p95() > threshold {
			verdict = "OVER"
		}
		fmt.Printf("largest scale (×%d): worst p95 of the claim read and the attrs queries %.2f ms, %s the %s threshold; rows disagreeing: %d\n",
			last.scale, ms(last.p95()), verdict, threshold, bad)
	}
	if bad > 0 {
		os.Exit(1)
	}
}

func printClaim(r *claimReport) {
	fmt.Printf("\n### scale ×%d: %d work items in the database, %d ready in the measured project (seeded in %s)\n\n",
		r.scale, r.seeded, r.ready, r.seedTime.Round(time.Millisecond))
	keys := sortedKeys(func() map[string]bool {
		s := map[string]bool{}
		for k := range r.outcomes {
			s[k] = true
		}
		return s
	}())
	var parts []string
	for _, k := range keys {
		parts = append(parts, fmt.Sprintf("%s %d", k, r.outcomes[k]))
	}
	fmt.Printf("claims of each ready work item: %s\n\n", strings.Join(parts, ", "))
	fmt.Println("| line | what | rows (mean) | p50 / p95 | agrees |")
	fmt.Println("|---|---|---|---|---|")
	for _, l := range r.lines {
		agree := "yes"
		if l.mismatches > 0 {
			agree = fmt.Sprintf("NO (%d of %d)", l.mismatches, l.samples)
		}
		if l.name == "items view" {
			agree = "-"
		}
		rows := fmt.Sprintf("%.1f", l.rows)
		if l.rows < 0 {
			rows = "-"
		}
		fmt.Printf("| %s | %s | %s | %.2f / %.2f ms | %s |\n", l.name, l.use, rows, ms(l.p50), ms(l.p95), agree)
	}
}
