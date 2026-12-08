// Package observe is the conformance oracle's copy of the daemon event
// kinds (internal/polyforge/observe/events.go at dev.28): the durable
// events log's closed "kind" vocabulary a black-box test matches.
package observe

// Event kinds emitted by the supervisor. Driver events (step_started,
// step_done, owner_message, delivered, interrupted, rewind, terminal,
// step_dead, step_failed, blocked, ...)
// land in the same log through the
// daemon binding — a supervisor verdict is recorded there, by the driver
// that consumes it. A closed set per emitter: job lifecycle, recovery
// and the push bookkeeping.
const (
	EvJobStarted       = "job_started"
	EvAgentRecovered   = "wi_agent_rederived"
	EvNeedsRecovery    = "needs_recovery"
	EvPublished        = "published"
	EvPushFailed       = "push_failed"
	EvPushBackpressure = "push_backpressure"
	// EvPushPoisonedLocal is the V8-repair classification of the LOCAL
	// gitlink precheck refusal (gitops' typed GIT-412
	// LOCAL_GITLINK_DETECTED — the poison never entered local history).
	// Deliberately a SEPARATE kind from push_failed: the M8 read-through
	// counts push_failed/published/wrap_blocked only, and a local
	// precheck refusal is not "an already-occurred boundary sync request
	// that failed" — it is the daemon declining to CREATE a commit that
	// never legally existed, so it belongs in neither M8's numerator nor
	// its denominator. A server-side pre-receive rejection of an
	// already-committed gitlink (should one ever occur again) stays an
	// ordinary push_failed and is counted, unchanged.
	EvPushPoisonedLocal = "push_poisoned_local"
	// EvTranscriptMissing is the F3 typed warning: a commit-boundary
	// transcript sync could not locate the derivation's live harness
	// transcript (the harness wrote nothing under its session store).
	// Advisory only — the commit/push proceed without the transcript;
	// one event per attempt, never a spam loop.
	EvTranscriptMissing = "transcript_missing"
	EvJobStopped        = "job_stopped"
	// EvJobFinished is the runtime's release of a work item (RTFinished)
	// with the reason it actually ended with (code review):
	// wrapped / failed / blocked / paused / superseded — a wrap whose
	// final push failed or whose hand-off record is unreadable ends
	// blocked, a bounded-fail ends blocked, a supersede releases it — or,
	// for a record dropped at restart because the session is no longer
	// ours, the hub's status (wrapped / failed / canceled / blocked /
	// queued); `unconfirmed: true` marks a local seal the hub never
	// confirmed. The daemon's decision feed records from it.
	EvJobFinished = "job_finished"
	// EvSupervisorPaused is the supervisor's own observation gap:
	// no tick for far longer than the poll interval — a host or daemon
	// freeze. The unobserved span is removed from every judged duration
	// (no tool_hung/model_hung/step_timeout from it); the body names how
	// long the supervisor was paused (paused_ms) and the declared cadence.
	EvSupervisorPaused = "supervisor_paused"
	// EvQueueFetchDenied names the signal it actually carries: a
	// project's ready-queue fetch was AUTHORIZATION-DENIED (typed aihub
	// error with HTTP 401/403/404 — e.g. the machine key revoked
	// mid-run), raised by the auto-pull wave (daemon/daemon.go
	// fetchAutoWave).
	// Daemon-scope: appended with wi="" (the fetch owns no job) and
	// kept in the durable events log only. Edge-triggered once per
	// healthy→denied episode; the episode clears on the next successful
	// fetch. Denial MUST surface as this event, never as silent idling; transport-class
	// losses (network/5xx) stay silent idle, unchanged.
	EvQueueFetchDenied = "queue_fetch_denied"
	// EvRetiredEnvIgnored (machine-level, no work item; decision
	// 2026-10-16 G2): a retired POLYFORGE_* variable is set in the
	// daemon's environment with a value that differs from what the daemon
	// resolved — it is no longer read, so harness state would otherwise
	// move without a word.
	EvRetiredEnvIgnored = "retired_env_ignored"
	// EvSessionSuperseded is the v1.5 M4 verdict record: the periodic
	// session revalidation learned another daemon holds this work item
	// (matches=false). Payload carries the CURRENT holder's public
	// fingerprint — never a secret. The monitor stops supervising and
	// the runtime kills/quarantines/releases; no hub transition happens
	// (superseded is not terminal).
	EvSessionSuperseded = "session_superseded"
	// EvSessionVerifyFailed is the M4 transport-class record: a periodic
	// session-verify could not reach aihub. Log-only by contract — no
	// action is ever taken on a transport error; the retry is bounded.
	EvSessionVerifyFailed = "session_verify_failed"
	// EvSubmitRejected (v2 §5): a submit's runtime Start failed at
	// dispatch — every dispatch refusal is recorded, written before a
	// waiting submit hears it (the caller may also have
	// heard it on the spot); body carries the error, intent and the
	// entry's submitted_at/origin. This durable event is how watchers
	// and the decision feed learn the work item did not start.
	EvSubmitRejected = "submit_rejected"
	// EvSubmitDropped (v2 §5): a persisted submit was NOT replayed after a
	// restart (resume intent, or aihub no longer shows the WI
	// queued, or the claiming journal already owns it); body names why.
	EvSubmitDropped = "submit_dropped"
	// EvDaemonRestarted (v2 §6): written into every WI the daemon
	// recovered or parked after restart reconciliation; body carries the
	// job's state.
	EvDaemonRestarted = "daemon_restarted"
	// EvModelUnhealthy is the model-health tracker's edge-triggered
	// episode event: daemon-scope (wi=""), one per
	// model+effort episode, body = modelhealth.Alert (never a secret).
	EvModelUnhealthy = "model_unhealthy"
	// EvConfigReload is the successful cli.toml reload record:
	// daemon-scope, body = applied/pending/overridden key
	// names only (never a value).
	EvConfigReload = "config_reload"
	// EvConfigReloadFailed is the refused reload record: the daemon
	// applied nothing and stays up; the body carries the affected key
	// names only.
	EvConfigReloadFailed = "config_reload_failed"
	// EvUserLaneRefused is a workspace's user lane the one lane loader
	// refuses (workflow contract, "User lanes"), judged at the daemon's
	// start and at every change of the workspace mapping: daemon-scope
	// (wi=""), one per lane and distinct defect set; body = workspace,
	// lane, dir and errors (each WFC-* defect rendered). Only that lane is
	// unavailable — a claim of a work item on it is refused — and the
	// daemon runs on.
	EvUserLaneRefused = "user_lane_refused"
)
