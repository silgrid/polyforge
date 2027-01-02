# Session

`@polyforge/session/host` supplies `sessions({ state, workspace, adapters, publish? })`.
Use a single owner for a state root. The station authorizes the operation before
calling the service; the launch profile and environment come from trusted assembly,
not a request. No new network operation is mounted here. Session refusals are
`PfError` values; the entry point chooses the transport status.

`src/service/turns.ts` holds a turn from its opening to its end and the session processes;
`pages.ts` (the page's operations) and `workflow-sessions.ts` reach them only through its functions.

- `await start(principal, { harness, cwd, requested?, profile? }, signal?)` returns
  the session including `id` after the adapter starts. A step uses
  `{kind:'step', env, access?, capsuleDir?, secrets?}`. Supply the dispatch
  environment and optional exclusions per launch. Keep these out of events and
  records. Ordinary sessions default to interactive. One-shot tasks use `tasks.run`,
  not `start` or `resume`.
- `await deliver(principal, { id, text, mode?, images?, sendId? }, signal?)`
  starts a turn, or hands a running one the message before its next model call
  (`mode: 'followUp'`, Pi only: once the turn ends). Delivery is
  acceptance, not completion. Subscribe before sending. `publish` receives
  `(session/<id>, 'session.row', frame)`, which the station hands to the mailbox and keeps
  off the event bus, and `step.ended` for a step turn end, including aborted and interrupted turns. The caller decides whether it got a handoff.
- `turn(principal, {id,text}, signal?)` waits for the whole turn and rejects on prompt error, abort or exit. `deliver` only admits a prompt or queues a busy delivery.
- `start` with `butler: {cell,project,wi,generation}` persists the generation, not its launch variables. Resume with a freshly issued interactive `profile.env`. Rotate by stopping the old id and starting a new generation.
- Workflow editing sessions are stored sessions of kind `workflow` bound to `{id}`,
  the host's edit copy `wf_<16hex>`; they have no workspace. `ensureWorkflowSession(principal,
  {id, harness?})` opens or continues the one host session for a copy, a new one without `harness` on the
  first that is ready and can stay off the network, with cwd
  `<host data dir>/custom-workflows/_drafts/<id>/`, rechecks the binding before and after
  waiting for the harness and refuses an archived binding. Workflow sessions are host-only:
  `workflowSessions` lists them separately (default unarchived), `workflowBindings` exposes
  unarchived bindings for reconciliation, and `archiveWorkflowSession` closes and archives
  one with the sessions it started. They are locked to `files: 'workspace'` and `network: 'off'`,
  refuse permission changes and forks, are excluded from ordinary session rows, the directory
  and paired-device pages and event streams, write letters, read the answers and start agents
  as other sessions do (`childAtWork` says that one of these works), and receive the
  workflow rules appended to the system prompt after the session rules. `busyHolds` counts
  them and `stopInside` closes them when their directory is deregistered, and a rename keeps
  the binding while a deleted copy archives it.
- What a session cannot do and why is one sentence for asking and for trying (`src/refusals.ts`): changing its
  harness (`switchRefused` of the harness options), its permissions (`reason` of a snapshot without `presets`),
  and starting agents (`agentsToName(session)`, else every agent but the liaison). A `prompt` with another
  `harness` moves any other session, the three kinds of editing session too, to a new one that keeps its
  directory, permissions, agent and workflow binding.
- `agents` (`src/agent-drafts.ts`) reads and changes the saved agents together with their drafts and scheduled timers (`src/agent-timers.ts`), a draft being the
  directory `<state>/agent-drafts/<agent id>/`, or `<state>/builtin-drafts/<agent id>/` of a built-in one, with `prompt.md`,
  `agent.json` and `base.json`, what it began with. Saving another text adds a new local version or, with `overwrite: true`
  when the version in use is still the unpublished local one the draft began with, replaces that version in place keeping its date and name
  (`src/versions.ts`, read with `agents.versions(id)`); a version marked `shared` can never be overwritten. A changed draft of a saved agent carries `save: {next, overwrite?}`,
  and the official text of a built-in or AIHub-installed one is kept apart. `agents.shares` (`take`, `mark`, `install`,
  `compare`, `adopt`, `keep`, `origin`) publishes local versions (note, prompt and default opening only, never the liaison)
  and installs shared agents into `own` with `origin` and `official` text (reusing the remote item id when ASCII
  alphanumeric/hyphen and free, refusing name collisions with 409 `reason: 'taken'`, switching back to official on `use`
  without version, and preserving `origin` on `put`). `ensure(principal, {draft})` opens or
  continues the draft's one editing session in that directory: an ordinary session whose agent is `authoring` (`editsDraft`),
  covered together with tryout sessions by `isInternalSession` (`src/internal-session.ts`) so they stay out of `rows`, the dashboard, sharing, handover and the station's directory. Saving archives the editing session, and so does
  dropping the draft of a saved agent; the next draft goes on with the last one something was said in, or with a new one when
  its harness does not start on it. Dropping a draft never saved erases it, deleting the agent erases all of them. `ensure(principal, {tryout: {kind: 'agent' | 'skill', id}, cwd, project?, harness?})` (`src/service/tryout.ts`) starts a tryout session from an unsaved draft (refusing the liaison and unreadable drafts), tagged with `tryout` and `agent.id = 'tryout'` so it never mixes into the agent's runs or on-duty records: agent tryout uses the draft's prompt, opening, models and access without `onDuty` or `public`, while skill tryout injects the draft body via `skillTryoutPrompt` across all four harnesses. Tryout sessions refuse `pf agent start` (`startRefusal`), do not block workspace deregistration (`busyHolds`) and are erased on close, re-tryout, save, drop, delete, workspace deregistration (`stopInside`), graceful shutdown (`closeTryouts`) and startup (`cleanupTryouts`, stopping surviving Pi background process groups via `stopAllPiBackground` and env-marked processes first).
- `src/timer-times.ts` computes the next fire time and the latest due time for a daily, weekday or fixed-hour interval schedule in an IANA time zone using `Intl`, shifting missing DST times forward by the gap and firing repeated times once.
- `src/agent-timers.ts` stores each agent's scheduled timers in `<state>/agent-timers.json`, validates edits, runs the 10-second check on startup (`stopTimers` halts it first on shutdown), skips late or unfinished runs with their reasons, and delivers on-duty timers ahead of letters across handover and restart.
- `src/dashboard/` (`project.ts`, `records.ts`, `runs.ts`, `turns.ts`, `timers.ts`, `quota.ts`, `usage.ts`) aggregates session runs, handover chains, turn timelines, timer runs, account quotas, token usage buckets and session-to-project attribution on demand from `SessionStore`, live hosts and `<state>/turns/*.jsonl`.
- `skills` (`src/skills.ts`) serves the six bundled skills — five editable and one fixed
  (`polyforge`) — plus custom skills created by the owner, with `<state>/skills.json`
  holding each one's `using`, `versions[]` (`text`, plus `name` and `when` for custom skills), `official`
  and `seen` versions (any key outside the bundled catalog is a custom skill). For a local version of a
  built-in skill, `<state>/skills/<id>/SKILL.md` carries the current official front matter and that body;
  for a custom skill, front matter from its slug and versioned `when` followed by `text`. Saving supports
  both new versions and `overwrite: true` through the same `src/versions.ts` check (refusing official and `shared`-marked
  versions); a built-in skill never changed follows the next release, while a changed one keeps its body, takes the new
  header and reports `news` until answered (a header change alone is no news). `skills.shares` (`take`, `mark`, `install`,
  `compare`, `adopt`, `keep`, `origin`) runs through the same `serial` queue to publish local versions (refusing fixed skills)
  and manage AIHub-installed skills with `origin` and `official` text through the custom-skill file and link pipeline
  (refusing slug collisions with 409 `reason: 'taken'`, switching back to official on `use` without version). `src/skill-drafts.ts` keeps editing drafts under
  `<state>/skill-drafts/<id>/` (`skill.md` for body, `skill.json` for `name`/`when` and a new skill's `slug`,
  `base.json` for an existing skill; a new skill uses a random UUID directory until saved), and
  `ensure(principal, {skill})` opens the draft's editing session with `SKILL_DRAFT_RULES`, off the session
  lists and archived on save or drop (erased when a new draft is saved or dropped). `src/session-skills.ts` checks all
  three harness directories before saving a new custom skill (refusing any existing entry or dangling link
  without writing anything), links the three directories to the release for an unchanged built-in skill or to
  `<state>/skills/<id>` for a local version or custom skill (custom skills never replace a dangling link;
  links into the state directory count as the workstation's own, and deleting a custom skill unlinks only
  those pointing at `<state>/skills/<id>` before removing its files and entry), reports operator entries in
  `places` and failed links in `unlinked`, and feeds the health check from the latest link result. Session
  options `skill` and `home` point at the release's skill bundle and the user home.
- Page handlers share `store`, `hosts` and `hostFor` with the service. `stepAdapters` selects step binaries independently. Step Pi loads the shared subagents and policy extensions explicitly, never the operator extension tree.
- `await stop(principal, {id})` waits for the harness to exit, including an already requested stop. Explicit shutdown does not publish a step outcome or delete the session's rows.
- `step.ended` reports `ended_without_result` for a settled step without a handoff only when nobody can wake it any more: a current step whose reply ends first asks `stayRound` and stays while it has its own background task, running `pf step run` command, child wait or undelivered notice, another live same-ticket member or the ticket butler is replying, quota-held, or running a background task / child wait / `pf step run` command, a still-live same-ticket member owes a reply to a letter sent in the current round, or a same-ticket member letter is still undelivered. A woken member stays while it has its own background task, running `pf step run` command, child wait or pending mailbox work, and otherwise settles and exits after its reply. Background-task end, step-command end, member stop, delivery failure and butler reply end re-evaluate that decision; waiting is not treated as idle output and counts only against the step budget. `exit_other` is an unclassified process loss, or the provider failure class. Only the class, not native stderr, goes to subscribers.
  `await resume(principal, {id, profile}, signal?)` reopens it; supply fresh
  dispatch inputs for restricted profiles. Send the continuation separately.
- `history(principal, {id, tail?, before?})` yields a `RecordPage` from
  `@polyforge/session/model`. Page cursors describe raw entries, not rendered
  row counts. `list(principal)` and `contextUsage(principal, {id})` also work
  when the harness is down. A Step session's record view is the session panel's
  record mode.
- `tasks.run(principal, { harness, cwd, text, env, requested?, maxTokens? }, signal?)`
  shares one attempt driver with the analysis task manager. The prompt is the
  whole stdin; the harness does not persist a session. Process exit (including
  abnormal exit), not a resident turn's settlement frame, ends the attempt.
  It returns text, fresh token count, `tokenCapped` and the prompt/report rows.
  Cancellation closes the process group. The analysis manager owns dispatch
  token lifetimes, retries and report retention. `probe(principal, {harness})`
  checks adapter availability. The harnesses' accounts are a
  service of their own (below).
- A step or ticket butler whose Claude account has used up its allowance, and was told when it resets, keeps
  its turn: `step.quota_wait` carries `until` when it begins to wait and no `until` when it goes on. A minute past the
  reset the session itself is told to go on, on the account in use then. Refused with a new reset it waits for that
  one; with none the turn ends as any other 429 does. The owner's message, or `retryQuota()` after another account
  was put in use, tries at once; other input stays deferred, and the wait counts against no limit (`heldMs(id)`).
  `quotaUntil(id)` is when it goes on, `endQuotaWait(id)` ends the held turn normally, and closing the session drops it.
  Nothing here picks an account. Ordinary sessions and tasks do not wait.
- `limits.stallWindowMs` sets the silence reminder (negative disables);
  `limits.stepTimeoutMs` sets the cumulative limit for this turn. `stepCommand(id, true)`
  exempts an active `pf step run` from silence, tool and stall triggers while keeping the
  step budget intact. Unexplained `model_hung` and `tool_hung` silences notify
  `step.stalled` with their cause once per silent interval without closing the session
  (keeping `stepTimeoutMs` and `deadlineCause` intact), whereas `harness_silent` and
  `model_error` still close immediately. `step.stalled`, `step.overtime` and
  `step.model_wait` are notifications, not workflow decisions. Execution associates the
  session ID with its run and decides on a continuation.

Harness accounts (`src/harness/account/`, entered through `createHarnessAccounts`
alone) list a harness's accounts, sign in and, where the harness can, sign out.
`sign-in.ts` holds the rules every harness shares: a sign-in belongs to the host
login that started it, one runs at a time for each harness, it ends after ten
minutes, on cancel, with that login or with the host, and never runs beside a
sign-out. An `AccountProvider` is one harness's side: its product name, reading
its accounts, starting a sign-in that reports the link to open, the code to type
there or the wish for a pasted text, and an optional sign-out. It need not start
a process; `command-sign-in.ts` serves the ones that do. With `several` a harness
keeps further accounts beside its own, by name and with one picked (`saved.ts`);
what the picked one means to a launch is `src/claude-account.ts`,
`src/agy-account.ts` and `src/codex-account.ts`,
read at every start. A new harness is a
provider, its row in `providers.ts` and `account` in the contract's
`harnessFacts`.

Their quota (`src/harness/quota/`, entered through `createHarnessQuota` alone) is
a provider's optional `quota`: how one account's meters are read, the default
interval and a note. `index.ts` holds the rules every harness shares: one query
at a time for each harness, 30 seconds for an account, the next one an interval
after the last, the last result kept over a restart and dropped with its login.
`command.ts` serves the ones that ask a command.

Pi steps load the same Agent extension with built-in types only. Supply `PF_STEP`
with the step environment and a private `PI_CODING_AGENT_DIR` when configured.
The step compiler supplies the write roots and command policy. Interactive profiles
retain their own launch settings. Neither the step nor task profile reads shell startup files.
