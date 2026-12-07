package server

// fleet.go (polyforge#286 dev.31, ARCH-TELEMETRY §2.2, §4.1–4.2): the
// fleet's live table — each machine's last heartbeat live summary, kept in
// memory only (no table, no deploy/sql; an AIHub restart starts it empty and
// the next heartbeats refill it within one 60 s period) — and GET
// /api/v1/fleet/live, its read face.

import (
	"encoding/json"
	"net/http"
	"sort"
	"strconv"
	"sync"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

// liveStaleAfter marks a machine's summary stale: two heartbeat periods
// (the station beats every 60 s, earlier on a job's change).
const liveStaleAfter = 2 * time.Minute

// maxLiveBytes bounds one machine's kept summary (about 0.5 KiB a job).
const maxLiveBytes = 256 << 10

// liveEntry is one machine's kept summary: who operates the machine (the
// heartbeat's verdict), when AIHub received it, the station's own stamp on
// it, and the summary itself — never changed once kept (put replaces the
// entry whole), so a snapshot may share it.
type liveEntry struct {
	operator   string
	receivedAt time.Time
	asOf       time.Time
	live       api.MachineLive
}

// liveTable is the in-memory machine_id → summary table. Its mutex guards
// the map alone and is never held across I/O; the heartbeat writes it after
// its store transaction has committed, so the table never touches the
// store's one connection.
type liveTable struct {
	mu      sync.Mutex
	now     func() time.Time
	entries map[string]liveEntry
}

func newLiveTable() *liveTable {
	return &liveTable{now: time.Now, entries: map[string]liveEntry{}}
}

// prune forgets every summary received longer than dropAfter ago (mu held).
func (t *liveTable) prune(now time.Time, dropAfter time.Duration) {
	for id, e := range t.entries {
		if now.Sub(e.receivedAt) > dropAfter {
			delete(t.entries, id)
		}
	}
}

// put keeps live as machine's summary, unless the kept one has a later
// as_of (two beats crossed in flight: the older is dropped).
func (t *liveTable) put(machine, operator string, asOf time.Time, live api.MachineLive, dropAfter time.Duration) {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := t.now()
	t.prune(now, dropAfter)
	if old, ok := t.entries[machine]; ok && asOf.Before(old.asOf) {
		return
	}
	t.entries[machine] = liveEntry{operator: operator, receivedAt: now, asOf: asOf, live: live}
}

// snapshot answers the kept summaries (the forgotten ones pruned first) and
// the table's clock reading they are aged against.
func (t *liveTable) snapshot(dropAfter time.Duration) (map[string]liveEntry, time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := t.now()
	t.prune(now, dropAfter)
	out := make(map[string]liveEntry, len(t.entries))
	for id, e := range t.entries {
		out[id] = e
	}
	return out, now
}

// checkLive answers the as_of of a heartbeat's live summary, or the refusal
// of the whole beat: an as_of that is no RFC 3339 time (the table cannot
// order it) is CORE-400, a summary over maxLiveBytes CORE-413. Nothing else
// is checked — a state or drain value AIHub does not know passes through,
// so a newer station's summary never costs it its heartbeat.
func checkLive(live *api.MachineLive) (time.Time, error) {
	asOf, err := time.Parse(time.RFC3339, live.AsOf)
	if err != nil {
		return time.Time{}, core.Fail(api.ErrCoreBadInput, "", "live.as_of %q is not an RFC 3339 time", live.AsOf)
	}
	raw, err := json.Marshal(live)
	if err != nil {
		return time.Time{}, err
	}
	if len(raw) > maxLiveBytes {
		return time.Time{}, core.Fail(api.ErrCoreTooLarge, "", "live summary is %d bytes, over the %d-byte bound", len(raw), maxLiveBytes)
	}
	return asOf, nil
}

// hFleetLive serves GET /api/v1/fleet/live?project=&mine=&machine=: the
// machines whose summary the table keeps, in id order, each with the jobs
// the caller may see in the station's order. A job is listed only when its
// work item is on this AIHub and in the caller's readable projects (the
// work-item list's own set, readableProjects), then narrowed by project
// (name or id) and mine. The admin view — a global admin's unscoped key —
// lists every kept machine with its operator, slots and drain (with a
// project or mine filter, only the machines with a matching job); any other
// caller sees only the machines running a job it may see, and of each
// machine nothing but its id and the summary's age. Reachability: a step
// agent cannot reach it — a step process holds no aihub key and the
// station's /aihub proxy refuses a step or task agent; `pf fleet live`
// reaches it through the proxy for a human session.
func (s *Server) hFleetLive(w http.ResponseWriter, r *http.Request, idn *identity) error {
	q := r.URL.Query()
	mine, project, machine := q.Get("mine"), q.Get("project"), q.Get("machine")
	if err := core.CheckMine(mine); err != nil {
		return err
	}
	readable, err := s.readableProjects(idn)
	if err != nil {
		return err
	}
	adminView := idn.Role == "admin" && idn.KeyScope == nil
	dropAfter := s.machinesStaleAfter()
	entries, now := s.live.snapshot(dropAfter)

	ids := make([]string, 0, len(entries))
	var wis []string
	for id, e := range entries {
		if machine != "" && id != machine {
			continue
		}
		ids = append(ids, id)
		for _, j := range e.live.Jobs {
			wis = append(wis, j.WI)
		}
	}
	sort.Strings(ids)
	owners, err := s.WIs.Owners(wis)
	if err != nil {
		return err
	}
	canRead := map[string]bool{}
	for _, p := range readable {
		canRead[p] = true
	}
	jobFilter := project != "" || mine != ""

	out := api.FleetLive{
		AsOf:              now.UTC().Format(time.RFC3339Nano),
		Mine:              mine,
		StaleAfterSeconds: int64(liveStaleAfter / time.Second),
		DropAfterSeconds:  int64(dropAfter / time.Second),
		AdminView:         adminView,
		Machines:          []api.FleetLiveMachine{},
	}
	for _, id := range ids {
		e := entries[id]
		jobs := []api.FleetLiveJob{}
		for _, j := range e.live.Jobs {
			o, ok := owners[j.WI]
			if !ok || (readable != nil && !canRead[o.ProjectID]) {
				continue
			}
			if project != "" && project != o.ProjectName && project != o.ProjectID {
				continue
			}
			if !mineMatches(mine, idn.UserID, o, e.operator) {
				continue
			}
			jobs = append(jobs, api.FleetLiveJob{MachineLiveJob: j, Project: o.ProjectName,
				Slug: o.ProjectName + "#" + strconv.FormatInt(o.Seq, 10)})
		}
		if len(jobs) == 0 && (!adminView || jobFilter) {
			continue
		}
		age := now.Sub(e.receivedAt)
		m := api.FleetLiveMachine{
			MachineID:  id,
			ReceivedAt: e.receivedAt.UTC().Format(time.RFC3339Nano),
			AsOf:       e.live.AsOf,
			AgeSeconds: int64(age / time.Second),
			Stale:      age > liveStaleAfter,
			Jobs:       jobs,
		}
		if adminView {
			slots := e.live.Slots
			m.OperatorID, m.Slots, m.Drain, m.Capabilities = e.operator, &slots, e.live.Drain, e.live.Capabilities
		}
		out.Machines = append(out.Machines, m)
	}
	return reply(w, http.StatusOK, out)
}

// mineMatches applies ?mine= to one live job: its work item's reporter or
// assignee is me, or the machine that reported it is one I operate (ran).
func mineMatches(mine, me string, o core.WIOwner, operator string) bool {
	reported, assigned, ran := o.Reporter == me, o.Assignee == me, operator == me
	switch mine {
	case api.MineReported:
		return reported
	case api.MineAssigned:
		return assigned
	case api.MineRan:
		return ran
	case api.MineAny:
		return reported || assigned || ran
	}
	return true
}
