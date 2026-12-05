// Package task is the conformance oracle's copy of the task report record
// (internal/polyforge/task at dev.28: Task, Spec, State and the report
// store's Save). A test seeds a finished task's report into an engine's
// data dir with it — the dev.28 on-disk shape — and reads it back through
// the CLI.
package task

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/protocol"
)

// State is a task's lifecycle state. The four terminal states are
// distinct on every surface that shows a task; StateRunning is the one
// non-terminal state.
type State string

const (
	StateRunning     State = "running"
	StateCompleted   State = "completed"
	StateCapped      State = "capped"
	StateFailed      State = "failed"
	StateInterrupted State = "interrupted"
)

// Spec is one spawn request: the facts fixed at spawn time. The candidate
// list is resolved live from the workspace yaml (never a spawn-level
// override) and rotates in order inside the spec's one shared budget.
type Spec struct {
	Project    string   `json:"project"`
	Prompt     string   `json:"prompt,omitempty"`
	Candidates []string `json:"candidates,omitempty"`
	// MaxDuration is a time.Duration; the JSON name states the unit
	// (nanoseconds), which is what encoding/json emits for it.
	MaxDuration time.Duration `json:"max_duration_ns"`
	MaxTokens   int64         `json:"max_tokens"`
	// CallerID is the spawning CLI's self-asserted user id (PF_USER_ID,
	// else cli.toml user_id); empty when the caller had none.
	CallerID string `json:"caller_id,omitempty"`
	// Reporter is the spawn-time display-name snapshot of CallerID as a
	// human member of Project; empty when it did not resolve (read as
	// ReporterMachine). It is never refreshed after spawn.
	Reporter string `json:"reporter,omitempty"`
	// ReadOnlyTools narrows ONE spawn to the read/search-only tool
	// profile (ReadOnlyClaudeTools / ReadOnlyPiTools) instead of the
	// standard surface. The standard surface is the default; only the
	// daemon's message analyzer sets it, in process — it is not a wire
	// field of POST /task/spawn, so no caller can ask for it. It is
	// least-privilege narrowing, never a sandbox: the write-verb guard
	// (PF_TASK_ID) stays the one capability gate.
	ReadOnlyTools bool `json:"read_only_tools,omitempty"`
	// Synchronous marks a task its in-process caller waits on and answers
	// from (the message analyze and prompt tasks): its end is that caller's
	// answer, so the daemon's decision feed records no background-task
	// decision for it. Not a wire field of POST /task/spawn.
	Synchronous bool `json:"synchronous,omitempty"`
	// AnalysisOf is the work item a daemon-scheduled analysis task
	// analyzes (polyforge#72): the one ticket whose `## 分析` section its
	// narrow write path may touch. Like ReadOnlyTools and Synchronous it
	// is set in process only — never a wire field of POST /task/spawn, so
	// no caller can ask for it. Empty = an ordinary task, no write path.
	AnalysisOf string `json:"analysis_of,omitempty"`
	// AnalysisRetries is how often a restarted daemon has re-queued this
	// analysis (ruling 13's cap of 2): it rides the record so the count
	// survives the restarts themselves.
	AnalysisRetries int `json:"analysis_retries,omitempty"`
}

// Attempt is one candidate a task judged stuck (polyforge#72, AC9): the
// candidate, the supervision rule that fired (rule 0 harness_silent, 2
// model_hung, 3 tool_hung — the task lane's subset of the step rules)
// and the evidence line. Attempts ride the record: `pf task show` and
// the decision feed's summary make the judgement and its cause visible.
type Attempt struct {
	Candidate string `json:"candidate,omitempty"`
	Cause     string `json:"cause,omitempty"`
	Evidence  string `json:"evidence,omitempty"`
}

// Task is one task record: its spec plus the observed outcome. Report is
// the captured assistant text (up to ReportCapBytes); Truncated is true
// when the cap or a budget cut bytes off. Error carries the harness's raw
// failure wording for a failed task and is empty otherwise.
type Task struct {
	ID        string `json:"id"`
	Spec      `json:"spec"`
	State     State     `json:"state"`
	CreatedAt time.Time `json:"created_at"`
	StartedAt time.Time `json:"started_at,omitempty"`
	EndedAt   time.Time `json:"ended_at,omitempty"`
	Candidate string    `json:"candidate,omitempty"`
	// WallConsumed is a time.Duration; its JSON name states the unit
	// (nanoseconds), matching MaxDuration.
	WallConsumed   time.Duration `json:"wall_consumed_ns"`
	TokensConsumed int64         `json:"tokens_consumed"`
	Report         string        `json:"report,omitempty"`
	Truncated      bool          `json:"truncated,omitempty"`
	Error          string        `json:"error,omitempty"`
	// Attempts are the candidates the stuck detection ended (AC9), in
	// order; the run switched to the next candidate inside the same
	// budget each time.
	Attempts []Attempt `json:"attempts,omitempty"`
	// Context is the running task's context-window usage (polyforge#230):
	// the tokens its conversation fills, counted from the same transcript
	// fold the step lane uses over the attempt's own stream records, with
	// the model and the record's time, and the harness-reported window and
	// percent when there is one. It is set while the task runs and cleared
	// at its terminal transition — a finished task never carries it — and
	// it is never persisted (the record store writes it absent). Numbers,
	// a model id and a timestamp only: no transcript content.
	Context *protocol.ContextUsage `json:"context,omitempty"`
}

// ReportsDirName is the report store root under a Cell's data dir.
const ReportsDirName = "task-reports"

// Store is the task report store of one Cell data dir.
type Store struct {
	dir string
}

// NewStore answers the store under <dataDir>/task-reports.
func NewStore(dataDir string) *Store {
	return &Store{dir: filepath.Join(dataDir, ReportsDirName)}
}

// Save writes t at <dir>/<id>.json (0600) through a temp file and a
// rename, as the dev.28 store does.
func (s *Store) Save(t Task) error {
	if t.ID == "" {
		return fmt.Errorf("task report: empty id")
	}
	raw, err := json.Marshal(t)
	if err != nil {
		return fmt.Errorf("task report %s: %w", t.ID, err)
	}
	if err := os.MkdirAll(s.dir, 0o755); err != nil {
		return fmt.Errorf("task report %s: %w", t.ID, err)
	}
	tmp, err := os.CreateTemp(s.dir, "."+t.ID+".tmp-*")
	if err != nil {
		return fmt.Errorf("task report %s: %w", t.ID, err)
	}
	if _, err := tmp.Write(raw); err != nil {
		tmp.Close()
		os.Remove(tmp.Name())
		return fmt.Errorf("task report %s: %w", t.ID, err)
	}
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		os.Remove(tmp.Name())
		return fmt.Errorf("task report %s: %w", t.ID, err)
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmp.Name())
		return fmt.Errorf("task report %s: %w", t.ID, err)
	}
	return os.Rename(tmp.Name(), filepath.Join(s.dir, t.ID+".json"))
}
