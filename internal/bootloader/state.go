package bootloader

import (
	"crypto/rand"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// Ref is R (§I1.3).
type Ref struct {
	Version string `json:"version"`
	ID      string `json:"id"`
}

func refOf(raw json.RawMessage) (*Ref, bool) {
	o, ok := asObject(raw)
	v, okV := o.str("version")
	id, okID := o.str("id")
	if !ok || !o.keysAre("version", "id") || !okV || !okID || versionParts(v) == nil || !uuidPattern.MatchString(id) {
		return nil, false
	}
	return &Ref{v, id}, true
}

func same(a, b *Ref) bool { return a != nil && b != nil && a.ID == b.ID && a.Version == b.Version }

func copyRef(r *Ref) *Ref {
	if r == nil {
		return nil
	}
	c := *r
	return &c
}

// Selection is selection.json (§I1.4): exactly these three keys.
type Selection struct {
	Current  *Ref `json:"current"`
	Previous *Ref `json:"previous"`
	Pending  *Ref `json:"pending"`
}

func parseSelection(b []byte) (*Selection, bool) {
	o, ok := parseObject(b)
	if !ok || !o.keysAre("current", "previous", "pending") {
		return nil, false
	}
	s := &Selection{}
	if s.Current, ok = refOf(o["current"]); !ok {
		return nil, false
	}
	for key, dst := range map[string]**Ref{"previous": &s.Previous, "pending": &s.Pending} {
		if isNull(o[key]) {
			continue
		}
		if *dst, ok = refOf(o[key]); !ok {
			return nil, false
		}
	}
	return s, true
}

// transition is transition.json (§I1.5). raw keeps every field as read, payload
// and unknown ones included, for the rewrites.
type transition struct {
	ID, Kind, Phase string
	From, To        *Ref
	raw             object
}

var transitionKinds = map[string]bool{"upgrade": true, "revert": true, "fallback": true}
var transitionPhases = map[string]bool{"requested": true, "trial": true, "committed": true, "rolled-back": true, "rejected": true}

func parseTransition(b []byte) *transition {
	o, ok := parseObject(b)
	if !ok {
		return nil
	}
	schema, okSchema := o.safeInt("schema")
	t := &transition{raw: o}
	t.ID, _ = o.str("id")
	t.Kind, _ = o.str("kind")
	t.Phase, _ = o.str("phase")
	var okFrom, okTo bool
	t.From, okFrom = refOf(o["from"])
	t.To, okTo = refOf(o["to"])
	reason, okReason := o.str("reason")
	_, okPayload := asObject(o["payload"])
	if !okSchema || schema != 1 || !uuidPattern.MatchString(t.ID) || !transitionKinds[t.Kind] || !okFrom || !okTo ||
		t.From.ID == t.To.ID || !transitionPhases[t.Phase] || !(isNull(o["reason"]) || okReason && codePattern.MatchString(reason)) ||
		!okPayload {
		return nil
	}
	return t
}

func (t *transition) field(key string) json.RawMessage { return t.raw[key] }

// consistent is the table of §I1.5.
func consistent(t *transition, s *Selection) bool {
	switch t.Phase {
	case "requested":
		return same(s.Current, t.From) && (s.Pending == nil || same(s.Pending, t.To))
	case "trial":
		return same(s.Current, t.From) && same(s.Pending, t.To) || same(s.Current, t.To) && s.Pending == nil
	case "committed":
		return same(s.Current, t.To) && s.Pending == nil
	}
	return same(s.Current, t.From) && s.Pending == nil
}

// Boot-state (§I1.6), only stage 0 writes it.
type running struct {
	ID         string  `json:"id"`
	Version    string  `json:"version"`
	Mode       string  `json:"mode"`
	Pid        int     `json:"pid"`
	Since      string  `json:"since"`
	Ready      bool    `json:"ready"`
	ReadyAt    *string `json:"readyAt"`
	Transition *string `json:"transition"`
}

type crashRecord struct {
	ID            string   `json:"id"`
	Failures      []string `json:"failures"`
	FallbackTried bool     `json:"fallbackTried"`
}

type lastOutcome struct {
	Transition string   `json:"transition"`
	Kind       string   `json:"kind"`
	Outcome    string   `json:"outcome"`
	From       *Ref     `json:"from"`
	To         *Ref     `json:"to"`
	Reason     *string  `json:"reason"`
	Notes      []string `json:"notes"`
	At         string   `json:"at"`
}

type installRecord struct {
	Reason   *string `json:"reason,omitempty"`
	Attempts int     `json:"attempts"`
	At       string  `json:"at,omitempty"`
}

type imageRecord struct {
	Version string `json:"version"`
	Level   int64  `json:"level"`
}

type bootState struct {
	Schema      int            `json:"schema"`
	Abi         int            `json:"abi"`
	Stage0      int            `json:"stage0"`
	Image       imageRecord    `json:"image"`
	Pid         int            `json:"pid"`
	StartedAt   string         `json:"startedAt"`
	State       string         `json:"state"`
	Running     *running       `json:"running"`
	Crash       *crashRecord   `json:"crash"`
	LastOutcome *lastOutcome   `json:"lastOutcome"`
	Install     *installRecord `json:"install"`
}

func freshState() *bootState { return &bootState{Schema: 1, Abi: 1, State: "starting"} }

// ---- durable writes (§I1.3) ----

func randomUUID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

func fsyncPath(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := f.Sync(); err != nil {
		return err
	}
	trace("fsync", path)
	return nil
}

// W writes <c>/<name>.json: O_EXCL temporary file, fsync, rename, fsync <c>. A
// failure raises state-write-failed.
func W(name string, value []byte, phase string) {
	temp := at(fmt.Sprintf(".%s-%s", name, randomUUID()))
	err := func() (err error) {
		defer func() {
			if r := recover(); r != nil {
				if r != errInjected {
					panic(r)
				}
				err = errInjected
			}
		}()
		f, err := os.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			return err
		}
		_, err = f.Write(append(value, '\n'))
		if err == nil {
			err = f.Sync()
			trace("fsync", temp)
		}
		f.Close()
		if err != nil {
			return err
		}
		step(fmt.Sprintf("before %s %s", name, phase))
		if err := os.Rename(temp, at(name+".json")); err != nil {
			return err
		}
		trace("rename", at(name+".json"))
		return fsyncPath(C)
	}()
	if err != nil {
		logEvent("state-write-failed", "file", name+".json")
		raise("state-write-failed", 70)
	}
	step(fmt.Sprintf("after %s %s", name, phase))
}

// D deletes <c>/<name>.json and fsyncs <c>.
func D(name string) {
	step("before delete " + name)
	os.Remove(at(name + ".json"))
	fsyncPath(C)
	step("after delete " + name)
}

// readState reads <c>/<name>.json: nil, nil when absent; an error when unreadable
// or over max bytes.
func readState(name string, max int64) ([]byte, error) {
	f, err := os.Open(at(name + ".json"))
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, failure(name + "-invalid")
	}
	defer f.Close()
	b := make([]byte, max+1)
	n, _ := readFull(f, b)
	if int64(n) > max {
		return nil, failure(name + "-invalid")
	}
	return b[:n], nil
}

func readFull(f *os.File, b []byte) (int, error) {
	total := 0
	for total < len(b) {
		n, err := f.Read(b[total:])
		total += n
		if err != nil {
			return total, err
		}
	}
	return total, nil
}

// ---- the three state files of this process ----

var (
	bs  *bootState
	sel *Selection
)

// readSelection: nil, true when absent; nil, false when invalid.
func readSelection() (*Selection, bool) {
	b, err := readState("selection", 4096)
	if err != nil {
		return nil, false
	}
	if b == nil {
		return nil, true
	}
	return parseSelection(b)
}

func readBootState() (*bootState, error) {
	b, err := readState("boot-state", 64<<10)
	if err != nil || b == nil {
		return nil, err
	}
	o, ok := parseObject(b)
	schema, _ := o.safeInt("schema")
	var state bootState
	if !ok || schema != 1 || json.Unmarshal(b, &state) != nil {
		return nil, failure("boot-state-invalid")
	}
	if c := state.Crash; c != nil {
		if !uuidPattern.MatchString(c.ID) || c.Failures == nil {
			return nil, failure("boot-state-invalid")
		}
		for _, f := range c.Failures {
			if _, err := time.Parse(time.RFC3339Nano, f); err != nil {
				return nil, failure("boot-state-invalid")
			}
		}
	}
	return &state, nil
}

func saveState(patch func(*bootState)) {
	if patch != nil {
		patch(bs)
	}
	bs.Schema, bs.Abi, bs.Stage0 = 1, 1, Stage0
	bs.Image = imageRecord{img.version, img.level}
	W("boot-state", marshal(bs), "")
}

func saveSelection(s *Selection) {
	W("selection", marshal(s), "")
	sel = s
}

// readTransition is the transition when valid and consistent with s; otherwise
// it is moved aside as stale (write) or ignored.
func readTransition(s *Selection, write bool) *transition {
	b, err := readState("transition", 64<<10)
	if err == nil && b == nil {
		return nil
	}
	var t *transition
	if err == nil {
		t = parseTransition(b)
	}
	if t != nil && s != nil && consistent(t, s) {
		return t
	}
	if write {
		os.Rename(at("transition.json"), at("transition.stale.json"))
		fsyncPath(C)
		id := ""
		if o, ok := parseObject(b); ok {
			id, _ = o.str("id")
		}
		logEvent("transition-stale", "id", id)
	}
	return nil
}

// writeTransition rewrites t with fields changed, keeping every other field.
func writeTransition(t *transition, fields map[string]any) *transition {
	next := object{}
	for k, v := range t.raw {
		next[k] = v
	}
	for k, v := range fields {
		next[k] = rawOf(v)
	}
	next["updatedAt"] = rawOf(iso())
	b := marshal(next)
	phase, _ := next.str("phase")
	W("transition", b, phase)
	return parseTransition(b)
}

func newTransition(kind string, from, to *Ref, reason any) *transition {
	now := iso()
	o := object{"schema": rawOf(1), "id": rawOf(randomUUID()), "kind": rawOf(kind), "from": rawOf(from), "to": rawOf(to),
		"phase": rawOf("trial"), "reason": rawOf(reason), "createdAt": rawOf(now), "updatedAt": rawOf(now),
		"trialStartedAt": rawOf(now), "payload": json.RawMessage("{}")}
	b := marshal(o)
	W("transition", b, "trial")
	return parseTransition(b)
}

func outcomeOf(t *transition, kind string, reason *string) *lastOutcome {
	return &lastOutcome{Transition: t.ID, Kind: t.Kind, Outcome: kind, From: copyRef(t.From), To: copyRef(t.To),
		Reason: reason, Notes: []string{}, At: iso()}
}

func strPtr(s string) *string { return &s }

func removeRelease(id string) {
	t := readTransition(sel, false)
	for _, r := range []*Ref{sel.Current, sel.Previous, sel.Pending, refOrNil(t, true), refOrNil(t, false)} {
		if r != nil && r.ID == id {
			return
		}
	}
	os.RemoveAll(filepath.Join(releases, id))
	logEvent("prune", "id", id)
}

func refOrNil(t *transition, from bool) *Ref {
	if t == nil {
		return nil
	}
	if from {
		return t.From
	}
	return t.To
}
