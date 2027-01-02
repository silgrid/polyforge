package core

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite"
)

type DB struct {
	*sql.DB
}

// Open migrates no column: a new column needs a deploy/sql version, while a new index is created by the next Open.
const DDL = `
CREATE TABLE IF NOT EXISTS users (
  id           TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  email        TEXT,
  kind         TEXT NOT NULL CHECK (kind IN ('human','machine')),
  role         TEXT NOT NULL DEFAULT 'writer' CHECK (role IN ('admin','writer')),
  created_at   TEXT NOT NULL,
  -- the one machine that claims the work items this user executes; the
  -- first machine they register, until they name another (claimhold.go)
  primary_machine_id TEXT
);

CREATE TABLE IF NOT EXISTS api_keys (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  project_id  TEXT REFERENCES projects(id),
  name        TEXT NOT NULL DEFAULT '',
  key_hash    TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  revoked_at  TEXT
);

CREATE TABLE IF NOT EXISTS machines (
  id          TEXT PRIMARY KEY,
  runtime_version TEXT,
  -- M3 heartbeat wiring (lane hb-m3, additive): the daemon's liveness
  -- payload carries its current mode and the WI ids it holds live, so the
  -- machines read face (GET /api/v1/machines) answers not just "alive?"
  -- but "alive and running what?". live_wi_ids is a JSON array string.
  mode        TEXT,
  live_wi_ids TEXT,
  last_heartbeat_at TEXT NOT NULL,
  -- machine identity: the daemon's Ed25519 public key
  -- (base64), launcher kind, negotiated role, the operator user this
  -- machine speaks for, and the supersession stamp. capability is the
  -- JSON capability card the daemon advertised. the
  -- operator is the machine's one identity — there is no machine user
  -- column (registration mints no users row).
  public_key    TEXT,
  launcher      TEXT,
  role          TEXT NOT NULL DEFAULT 'runner' CHECK (role IN ('interactive','runner')),
  operator_id   TEXT REFERENCES users(id),
  superseded_at TEXT,
  capability    TEXT
);

-- Three kinds of conversation, each with the columns of its own (the
-- CHECKs): two people's direct chat, a named group, and one round of
-- letters between two agents. deploy/sql/v0.3.0 and v0.3.18 rebuild an
-- existing database's table into this shape (Open runs no migrations).
CREATE TABLE IF NOT EXISTS conversations (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL DEFAULT 'direct' CHECK (kind IN ('direct','group','agent')),
  -- direct: the sorted user-id pair, one direct conversation per pair,
  -- forever. NULL on the other kinds (UNIQUE admits many NULLs).
  direct_key TEXT UNIQUE,
  name       TEXT,
  -- group: the creator, the one member who adds members and deletes it.
  -- agent: the person whose agent started the round.
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  -- agent: the round's other three parties. An address is agent:<session
  -- id> or butler:<work item id>, without @aihub; NULL while no session of
  -- that side has taken the round. A deleted session's address stays:
  -- whether a side can still be reached is judged when it is read.
  from_agent TEXT,
  to_user    TEXT REFERENCES users(id),
  to_agent   TEXT,
  -- agent: when the round was marked done; a new letter clears it.
  done_at    TEXT,
  CHECK ((kind = 'direct' AND direct_key IS NOT NULL AND name IS NULL AND created_by IS NULL)
      OR (kind = 'group' AND direct_key IS NULL AND name IS NOT NULL AND created_by IS NOT NULL)
      OR (kind = 'agent' AND direct_key IS NULL AND name IS NULL AND created_by IS NOT NULL AND to_user IS NOT NULL)),
  CHECK (kind = 'agent' OR (from_agent IS NULL AND to_user IS NULL AND to_agent IS NULL AND done_at IS NULL))
);

-- One row per member of a direct or group conversation (an agent round has
-- none, so no chat list, unread count or older host sees it): a direct
-- pair's two rows come with its first message; a group's rows come at its
-- creation and as its creator adds members, a member's leaving deletes its
-- row, and deleting the group deletes them all. delivered_seq is the
-- group's newest message at the member's joining: what it may see starts
-- after it.
CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  user_id         TEXT NOT NULL REFERENCES users(id),
  delivered_seq   INTEGER NOT NULL DEFAULT 0,
  read_seq        INTEGER NOT NULL DEFAULT 0,
  joined_at       TEXT NOT NULL,
  -- the newest message this member's Slack was told of, and whether they
  -- turned Slack off for this conversation
  slack_seq       INTEGER NOT NULL DEFAULT 0,
  slack_off       INTEGER NOT NULL DEFAULT 0 CHECK (slack_off IN (0,1)),
  PRIMARY KEY (conversation_id, user_id)
);

-- Who bound which Slack account: dm is the private chat with the app, ''
-- until its first message, and event_id the newest wi_events row the person
-- was told of. Unbinding deletes the row, and everything Slack holds of the
-- person with it.
CREATE TABLE IF NOT EXISTS slack_users (
  user_id  TEXT PRIMARY KEY REFERENCES users(id),
  slack_id TEXT NOT NULL UNIQUE,
  dm       TEXT NOT NULL DEFAULT '',
  event_id INTEGER NOT NULL
);
-- Which conversation a private Slack message (ts) told of; two people's ts
-- may be equal.
CREATE TABLE IF NOT EXISTS slack_posts (
  user_id         TEXT NOT NULL REFERENCES slack_users(user_id) ON DELETE CASCADE,
  ts              TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, ts)
);
-- The questions stopped work items wait on, as their machine last reported
-- them; ts is the private message, '' until sent. notice: only say that it
-- waits; gone: the machine no longer reports it, the message is still to be
-- closed. Neither the machine nor the work item is a foreign key: the row
-- goes with the report.
CREATE TABLE IF NOT EXISTS slack_questions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      TEXT NOT NULL REFERENCES slack_users(user_id) ON DELETE CASCADE,
  machine_id   TEXT NOT NULL,
  question_id  TEXT NOT NULL,
  work_item_id TEXT NOT NULL,
  text         TEXT NOT NULL,
  options      TEXT NOT NULL DEFAULT '[]',
  ts           TEXT NOT NULL DEFAULT '',
  answer       TEXT NOT NULL DEFAULT '',
  state        TEXT NOT NULL DEFAULT 'waiting'
               CHECK (state IN ('waiting','answered','refused','notice','gone')),
  UNIQUE (machine_id, question_id)
);

CREATE TABLE IF NOT EXISTS messages (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  id              TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  sender_id       TEXT NOT NULL REFERENCES users(id),
  text            TEXT NOT NULL,
  about_wi        TEXT,
  reply_to        TEXT REFERENCES messages(id),
  created_at      TEXT NOT NULL,
  -- a letter's own columns, unset on a person's message: the sending
  -- agent's address, whether the side that started the round wrote it, when
  -- the receiving host stored it, when it was given up as undelivered, and
  -- when the sending host was told so
  from_agent      TEXT,
  from_start      INTEGER NOT NULL DEFAULT 0 CHECK (from_start IN (0,1)),
  delivered_at    TEXT,
  undelivered_at  TEXT,
  bounced_at      TEXT,
  -- a person's message an AI drafted
  ai_drafted      INTEGER NOT NULL DEFAULT 0 CHECK (ai_drafted IN (0,1))
);
CREATE INDEX IF NOT EXISTS idx_messages_conv_seq ON messages(conversation_id, seq);

-- The images of people's messages (messaging_images.go): the bytes are the
-- file chat-images/<id> of the data directory, gone once deleted_at is set.
CREATE TABLE IF NOT EXISTS message_images (
  id         TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  position   INTEGER NOT NULL,
  mime       TEXT NOT NULL,
  size       INTEGER NOT NULL,
  deleted_at TEXT,
  UNIQUE (message_id, position)
);

-- The agent directory: one row per session a host registered, by its
-- session id. auto_name, the head of the first message, stands in for a
-- name nobody gave, to a teammate too when public=1; public=0 keeps the row
-- out of a teammate's directory.
-- closed_at: the session is archived or deleted. A ticket's butler has no
-- row, the work item says where it runs.
CREATE TABLE IF NOT EXISTS agents (
  id             TEXT PRIMARY KEY,
  machine_id     TEXT NOT NULL REFERENCES machines(id),
  project_ids    TEXT NOT NULL DEFAULT '[]',
  name           TEXT NOT NULL DEFAULT '',
  auto_name      TEXT NOT NULL DEFAULT '',
  public         INTEGER NOT NULL DEFAULT 0 CHECK (public IN (0,1)),
  harness        TEXT NOT NULL DEFAULT '',
  model          TEXT NOT NULL DEFAULT '',
  last_active_at TEXT NOT NULL,
  closed_at      TEXT
);

CREATE TABLE IF NOT EXISTS projects (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  -- polyforge#30: the project's global state. 'active' is the only
  -- state a database before v0.2.1 can hold; 'deactivated' makes the
  -- whole project read-only on the server (deploy/sql/v0.2.1/ adds the
  -- column to an existing database — Open runs no column migrations).
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','deactivated')),
  repos       TEXT NOT NULL DEFAULT '[]',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  -- the cap on running and wrapping work items a claim checks
  -- (deploy/sql/v0.3.13 adds the column to an existing database)
  max_running INTEGER NOT NULL DEFAULT 8 CHECK (max_running BETWEEN 1 AND 1000),
  -- the project settings JSON object and its compare-and-swap revision
  -- (the window SQL adds them to an existing database)
  settings     TEXT NOT NULL DEFAULT '{}',
  settings_rev INTEGER NOT NULL DEFAULT 0,
  deleted_at   TEXT
);

CREATE TABLE IF NOT EXISTS project_members (
  project_id TEXT NOT NULL REFERENCES projects(id),
  user_id    TEXT NOT NULL REFERENCES users(id),
  role       TEXT NOT NULL CHECK (role IN ('viewer','writer','maintainer')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id)
);

CREATE TABLE IF NOT EXISTS work_items (
  id           TEXT PRIMARY KEY,
  -- seq is the per-project display number (<project>#<seq>): unique per
  -- project, NOT globally (the legacy library numbers per project —
  -- aiterm#1 and defswitch#1 both exist). The constraint lives at the
  -- bottom of this table definition.
  seq          INTEGER NOT NULL,
  project_id   TEXT NOT NULL REFERENCES projects(id),
  goal         TEXT NOT NULL,
  content      TEXT,
  parent_id    TEXT REFERENCES work_items(id),
  status       TEXT NOT NULL DEFAULT 'draft'
               CHECK (status IN ('draft','needs_owner','ready','running','paused',
                                 'parked','wrapping','done','canceled','failed')),
  priority     TEXT NOT NULL DEFAULT 'normal'
               CHECK (priority IN ('low','normal','high','urgent')),
  milestone    TEXT,
  labels       TEXT NOT NULL DEFAULT '[]',
  attrs        TEXT NOT NULL DEFAULT '{}',
  reporter     TEXT NOT NULL REFERENCES users(id),
  assignee     TEXT REFERENCES users(id),
  waiting_on   TEXT,
  bundle_name  TEXT,
  -- who filed it, stamped at create and never changed. deploy/sql/v0.3.2
  -- adds it to older databases, deploy/sql/v0.3.15 admits butler; the
  -- schedule:<name> rows are older filings, kept as they are.
  source       TEXT NOT NULL DEFAULT 'human'
               CHECK (source IN ('human','ai','butler') OR source GLOB 'schedule:[a-z]*'),
  -- §4.6 repo inventory: JSON array of project repo names [{"name":..}]
  -- frozen at create (no UPDATE path; URLs are resolved from the project
  -- at claim); NULL = no inventory (the claim then serves every project
  -- repo). deploy/sql/v2.5.0 adds it to older databases.
  repo_inventory TEXT,
  -- polyforge#286 dev.31 (the workflow registry): the pinned lane, JSON
  -- {source, name, version, hash}; NULL when none was written. Written
  -- when the work item binds its lane, frozen at the first claim (the
  -- bundle_name rule), changed afterwards only by the explicit repin of a
  -- parked work item. deploy/sql/v0.3.1 adds it to older databases.
  lane_pin     TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  closed_at    TEXT,
  -- v1.5 session model (v1.5-session-model.md / v1.5-api-contract.md):
  -- the ownership epoch lives ON the row. session_hash is
  -- hex(sha256(session_id)) — the SECRET itself never lands here;
  -- session_fingerprint is its 16-hex public prefix (B3 split).
  -- clean_pause marks an OPERATOR pause (M3): a restart must not
  -- auto-resume it, unlike a daemon-shutdown pause (0).
  session_hash        TEXT,
  session_fingerprint TEXT,
  session_machine     TEXT,
  session_started_at  TEXT,
  clean_pause         INTEGER NOT NULL DEFAULT 0,
  -- per-project display seq (seq-fix lane owner ruling).
  UNIQUE (project_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_wi_status     ON work_items(status, priority DESC, created_at);
CREATE INDEX IF NOT EXISTS idx_wi_assignee   ON work_items(assignee) WHERE status IN ('running','paused','parked','wrapping');
CREATE INDEX IF NOT EXISTS idx_wi_waiting_on ON work_items(waiting_on) WHERE waiting_on IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_wi_parent     ON work_items(parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_wi_milestone  ON work_items(project_id, milestone) WHERE milestone IS NOT NULL;

CREATE TABLE IF NOT EXISTS wi_dependencies (
  blocking_wi_id TEXT NOT NULL REFERENCES work_items(id),
  blocked_wi_id  TEXT NOT NULL REFERENCES work_items(id),
  kind           TEXT NOT NULL CHECK (kind IN ('blocks','supersedes','related','fixes','follows_up')),
  created_at     TEXT NOT NULL,
  PRIMARY KEY (blocking_wi_id, blocked_wi_id, kind),
  CHECK (blocking_wi_id <> blocked_wi_id)
);
CREATE INDEX IF NOT EXISTS idx_dep_blocked ON wi_dependencies(blocked_wi_id, kind);

CREATE TABLE IF NOT EXISTS wi_events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  work_item_id TEXT NOT NULL REFERENCES work_items(id),
  created_at   TEXT NOT NULL,
  actor        TEXT REFERENCES users(id),
  event_type   TEXT NOT NULL,
  payload      TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_events_wi ON wi_events(work_item_id, id);

-- The automatic records of a work item, written by the workflow and the ticket
-- butler; people's comments are thread_comments. Append-only: only deleting the
-- project removes them, and reply_to names a record of the same work item.
CREATE TABLE IF NOT EXISTS wi_comments (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  id           TEXT NOT NULL UNIQUE,
  work_item_id TEXT NOT NULL REFERENCES work_items(id),
  author       TEXT NOT NULL REFERENCES users(id),
  body         TEXT NOT NULL,
  reply_to     TEXT REFERENCES wi_comments(id),
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wi_comments_wi ON wi_comments(work_item_id, seq);

CREATE TABLE IF NOT EXISTS memories (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id),
  owner_user_id TEXT NOT NULL REFERENCES users(id),
  work_item_id TEXT REFERENCES work_items(id),
  type         TEXT NOT NULL,
  title        TEXT,
  visibility   TEXT NOT NULL,
  -- memory/<project>/<id>: required, never read.
  authority_path TEXT NOT NULL,
  content_sha  TEXT NOT NULL,
  content_len  INTEGER NOT NULL,
  tags         TEXT NOT NULL DEFAULT '[]',
  related      TEXT NOT NULL DEFAULT '[]',
  idempotency_key TEXT UNIQUE,
  status       TEXT NOT NULL DEFAULT 'active',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  -- The stored document (frontmatter + body); content_sha/content_len
  -- describe it. A row without it is never served.
  content      TEXT,
  -- polyforge#107: the writer attribution every memory read face
  -- serves. writer_kind is the daemon-stamped writer class
  -- ('session' or 'step'; NULL on rows written before v0.2.3 and by
  -- callers that send none — the v0.2.2 binary keeps reading and
  -- writing the table unchanged beside the two columns); writer_details
  -- is the writer's JSON detail object (a step write: work_item /
  -- step / attempt / model). Both are server-side metadata: the stored
  -- document's frontmatter never carries them. deploy/sql/v0.2.3/
  -- adds them to an existing database, backfilling the rows a step
  -- dispatch wrote (their pf-step-memory: idempotency key).
  writer_kind    TEXT CHECK (writer_kind IN ('session','step')),
  writer_details TEXT
);

CREATE INDEX IF NOT EXISTS idx_mem_work_item ON memories(work_item_id) WHERE work_item_id IS NOT NULL;

-- What people write under a work item or a memory. The workflow's records on a
-- work item are wi_comments.
CREATE TABLE IF NOT EXISTS thread_comments (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  id           TEXT NOT NULL UNIQUE,
  work_item_id TEXT REFERENCES work_items(id) ON DELETE CASCADE,
  memory_id    TEXT REFERENCES memories(id) ON DELETE CASCADE,
  author       TEXT NOT NULL REFERENCES users(id),
  ai_drafted   INTEGER NOT NULL DEFAULT 0 CHECK (ai_drafted IN (0,1)),
  body         TEXT NOT NULL,
  reply_to     TEXT REFERENCES thread_comments(id),
  created_at   TEXT NOT NULL,
  CHECK ((work_item_id IS NULL) <> (memory_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_thread_comments_wi ON thread_comments(work_item_id, seq) WHERE work_item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_thread_comments_memory ON thread_comments(memory_id, seq) WHERE memory_id IS NOT NULL;

-- Who connected their Jira; the tokens are in the data directory's jira.json.
-- Only work items filed after since are synced; broken: Jira refuses the login.
CREATE TABLE IF NOT EXISTS jira_users (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  name    TEXT NOT NULL,
  since   TEXT NOT NULL,
  broken  INTEGER NOT NULL DEFAULT 0 CHECK (broken IN (0,1))
);
-- The Jira project a project's work items go to; done_id '' leaves the done
-- status to the first transition that reaches one.
CREATE TABLE IF NOT EXISTS jira_projects (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  cloud_id   TEXT NOT NULL,
  site_url   TEXT NOT NULL,
  jira_id    TEXT NOT NULL,
  jira_key   TEXT NOT NULL,
  jira_name  TEXT NOT NULL,
  type_id    TEXT NOT NULL,
  type_name  TEXT NOT NULL,
  done_id    TEXT NOT NULL DEFAULT '',
  done_name  TEXT NOT NULL DEFAULT '',
  since      TEXT NOT NULL
);
-- A work item's issue: jira_id is <cloud_id>/<jira project id>, issue_id is ''
-- until Jira answered; title, body and category are what was last written
-- there, seen the updated_at they were compared with.
CREATE TABLE IF NOT EXISTS jira_issues (
  work_item_id TEXT PRIMARY KEY REFERENCES work_items(id) ON DELETE CASCADE,
  jira_id      TEXT NOT NULL,
  issue_id     TEXT NOT NULL DEFAULT '',
  issue_key    TEXT NOT NULL DEFAULT '',
  url          TEXT NOT NULL DEFAULT '',
  title        TEXT NOT NULL DEFAULT '',
  body         TEXT NOT NULL DEFAULT '',
  category     TEXT NOT NULL DEFAULT '',
  seen         TEXT NOT NULL DEFAULT '',
  retry_at     TEXT NOT NULL DEFAULT '',
  error        TEXT NOT NULL DEFAULT ''
);

-- What became of a person's comment on its way to Jira; no row: not tried.
CREATE TABLE IF NOT EXISTS jira_comments (
  comment_id TEXT PRIMARY KEY REFERENCES thread_comments(id) ON DELETE CASCADE,
  sent       INTEGER NOT NULL DEFAULT 0 CHECK (sent IN (0,1)),
  retry_at   TEXT NOT NULL DEFAULT '',
  error      TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS shared_items (
  kind      TEXT NOT NULL CHECK (kind IN ('agent','skill','workflow','automation')),
  user_id   TEXT NOT NULL REFERENCES users(id),
  item      TEXT NOT NULL,
  name      TEXT NOT NULL,
  note      TEXT NOT NULL,
  version   TEXT NOT NULL,
  content   TEXT NOT NULL,
  hash      TEXT NOT NULL,
  shared_at TEXT NOT NULL,
  PRIMARY KEY (kind, user_id, item)
);

CREATE TABLE IF NOT EXISTS agent_starts (
  agent_id    TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  started_at  TEXT NOT NULL,
  starter     TEXT NOT NULL,
  agent       TEXT NOT NULL DEFAULT '',
  project_id  TEXT REFERENCES projects(id) ON DELETE SET NULL,
  recorded_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  mem_id UNINDEXED, body,
  tokenize='trigram'
);

-- The generic lease base (polyforge#245, 245-lease): one holder per
-- (kind, key) and its FIFO waiters. The key and the holder identity are
-- opaque caller strings; the landing lock is kind 'landing'. Every time
-- stamp is the server's clock in Unix nanoseconds, so no client time is
-- ever compared, and the token is stored only as its SHA-256 digest.
-- tokens never land in this table in the clear.
CREATE TABLE IF NOT EXISTS leases (
  kind        TEXT NOT NULL,
  key         TEXT NOT NULL,
  request_id  TEXT NOT NULL UNIQUE,
  machine_id  TEXT NOT NULL,
  work_item   TEXT NOT NULL,
  operator_id TEXT NOT NULL,
  token_hash  TEXT NOT NULL,
  acquired_at_ns INTEGER NOT NULL,
  expires_at_ns  INTEGER NOT NULL,
  PRIMARY KEY (kind, key)
);

-- A queued request: one row per request id, ordered by the server's own
-- first-seen sequence. The row is deleted when the request is granted or
-- withdrawn, so the queue only ever carries live waiters.
CREATE TABLE IF NOT EXISTS lease_waiters (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id      TEXT NOT NULL UNIQUE,
  kind            TEXT NOT NULL,
  key             TEXT NOT NULL,
  machine_id      TEXT NOT NULL,
  work_item       TEXT NOT NULL,
  operator_id     TEXT NOT NULL,
  requested_at_ns INTEGER NOT NULL,
  last_poll_at_ns INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lease_waiters_fifo ON lease_waiters(kind, key, seq);

-- Repository identity aliases (polyforge#245 Q2/Q4): the explicit URL
-- aliases the server normalizes a repository to. The table ships without
-- a write route in this unit; an operator fills it by hand, and an alias
-- that names more than one key is ambiguous and pauses the lock.
CREATE TABLE IF NOT EXISTS repo_aliases (
  alias    TEXT NOT NULL,
  repo_key TEXT NOT NULL,
  PRIMARY KEY (alias, repo_key)
);

CREATE TABLE IF NOT EXISTS admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- One row per performed project hard delete (DELETE
  -- /api/v1/projects/{id}): the actor (user id), the deleted project's
  -- id and name, and the deleted work-item ids as a JSON array — the
  -- durable record of the per-WI bare repos to remove from disk (the
  -- startup replay converges a delete that died between its commit
  -- and the removal). No FK to anything: the table must survive the
  -- delete cascade it records. No read route or verb exposes it;
  -- operators inspect it with sqlite directly.
  actor        TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  project_id  TEXT NOT NULL,
  project_name TEXT NOT NULL,
  wi_ids      TEXT NOT NULL DEFAULT '[]'
);

-- The workflow registry (polyforge#286 dev.31; deploy/sql/v0.3.1 adds the
-- tables to older databases). workflows: one row per published workflow —
-- its name (unique across the AIHub), the original publisher, a clone's
-- derivation record, its status ('deleted' is a tombstone: the name is
-- never reused, the versions stay readable). Every workflow is visible to
-- every key of the AIHub: project_id is no longer read or written, kept
-- only because deploy/sql/v0.3.1's probe (frozen with its release) asks
-- for the column. workflow_versions: the immutable versions
-- (core/workflows.go never updates a row): content hash (the sha256 of
-- the archive), contract, the publishing host's release, the manifest
-- (JSON [{path,size,sha256}]), the archive, the file bytes summed and
-- the publisher's opaque policy summary. workflow_installs: the version
-- of a schedule a project runs (a lane row a store carries from before
-- deploy/sql/v0.3.11 is not read: lanes install AIHub-wide).
CREATE TABLE IF NOT EXISTS workflows (
  name              TEXT PRIMARY KEY,
  publisher_user_id TEXT NOT NULL REFERENCES users(id),
  derived_from      TEXT,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','deleted')),
  project_id        TEXT REFERENCES projects(id),
  created_at        TEXT NOT NULL,
  deleted_at        TEXT,
  deleted_by        TEXT REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS workflow_versions (
  name           TEXT NOT NULL REFERENCES workflows(name),
  version        INTEGER NOT NULL CHECK (version >= 1),
  content_hash   TEXT NOT NULL,
  contract       INTEGER NOT NULL,
  built_against  TEXT NOT NULL DEFAULT '',
  manifest       TEXT NOT NULL,
  archive        BLOB NOT NULL,
  size           INTEGER NOT NULL,
  policy_summary TEXT,
  published_at   TEXT NOT NULL,
  PRIMARY KEY (name, version),
  UNIQUE (name, content_hash)
);
CREATE INDEX IF NOT EXISTS idx_workflow_versions_hash ON workflow_versions(content_hash);
CREATE TABLE IF NOT EXISTS workflow_installs (
  project_id   TEXT NOT NULL REFERENCES projects(id),
  name         TEXT NOT NULL,
  version      INTEGER NOT NULL,
  installed_by TEXT NOT NULL REFERENCES users(id),
  installed_at TEXT NOT NULL,
  PRIMARY KEY (project_id, name),
  FOREIGN KEY (name, version) REFERENCES workflow_versions(name, version)
);

-- Schedules in the registry and the idempotent create (deploy/sql/v0.3.5
-- adds them to older databases). workflow_kinds: one row per workflow that
-- is not a lane — a workflow without a row is a lane, so a store or a
-- reader that predates schedules keeps reading lanes unchanged (no
-- foreign key: v0.3.5's rollback deletes the workflows first).
-- wi_idempotency: one row per (project, key) a create carried; the row is
-- written in the create's own transaction, so a second create with the
-- key answers the first work item instead of a new one.
CREATE TABLE IF NOT EXISTS workflow_kinds (
  name TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('schedule'))
);
CREATE TABLE IF NOT EXISTS wi_idempotency (
  project_id   TEXT NOT NULL REFERENCES projects(id),
  key          TEXT NOT NULL,
  work_item_id TEXT NOT NULL REFERENCES work_items(id),
  created_at   TEXT NOT NULL,
  PRIMARY KEY (project_id, key)
);

-- Lanes installed AIHub-wide and the market's switch (deploy/sql/v0.3.11
-- adds them to older databases). lane_installs: the one version of each
-- lane every project may choose for a new work item. workflow_market: at
-- most one row; open=1 serves the active lanes on the anonymous market
-- routes, no row is closed.
CREATE TABLE IF NOT EXISTS lane_installs (
  name         TEXT PRIMARY KEY,
  version      INTEGER NOT NULL,
  installed_by TEXT NOT NULL REFERENCES users(id),
  installed_at TEXT NOT NULL,
  FOREIGN KEY (name, version) REFERENCES workflow_versions(name, version)
);
CREATE TABLE IF NOT EXISTS workflow_market (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  open       INTEGER NOT NULL CHECK (open IN (0, 1)),
  changed_by TEXT NOT NULL REFERENCES users(id),
  changed_at TEXT NOT NULL
);

-- Alert records and settings (deploy/sql/v0.3.3 adds them to older
-- databases; core/alerts.go). alerts: one row per opened condition — its
-- key (kind:subject), at most one open row per key (the partial unique
-- index), the machine's operator for a machine_lost row (who may read it
-- besides admins), the opener's one-line detail, and the clear. A cleared
-- row is deleted 30 days later. alert_settings: the one team-wide row —
-- the group conversation the team messages go to (no foreign key: a group
-- deleted later only stops the messages) and each kind's minutes (0 off).
CREATE TABLE IF NOT EXISTS alerts (
  id          TEXT PRIMARY KEY,
  key         TEXT NOT NULL,
  kind        TEXT NOT NULL,
  subject     TEXT NOT NULL,
  operator_id TEXT,
  detail      TEXT NOT NULL DEFAULT '',
  opened_at   TEXT NOT NULL,
  opened_by   TEXT NOT NULL REFERENCES users(id),
  cleared_at  TEXT,
  cleared_by  TEXT REFERENCES users(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_alerts_open_key ON alerts(key) WHERE cleared_at IS NULL;
CREATE TABLE IF NOT EXISTS alert_settings (
  id                   INTEGER PRIMARY KEY CHECK (id = 1),
  group_id             TEXT,
  machine_lost_minutes INTEGER NOT NULL,
  rate_limit_minutes   INTEGER NOT NULL,
  updated_by           TEXT NOT NULL REFERENCES users(id),
  updated_at           TEXT NOT NULL
);

-- Run notes (deploy/sql/v0.3.4 adds them to older databases, v0.3.16
-- drops a person's conclusion; core/notes.go). One row per note a work
-- item's step recorded: who wrote it (step, round, spawn, the session's
-- machine) and when (noted_at, the host's stamp of the call), and the
-- wrap's mark in state. dedup names the note within its work item, so a forwarded
-- note retried after a lost answer is stored once.
CREATE TABLE IF NOT EXISTS wi_notes (
  id                TEXT PRIMARY KEY,
  work_item_id      TEXT NOT NULL REFERENCES work_items(id),
  kind              TEXT NOT NULL CHECK (kind IN ('decision','question','notice','out_of_scope','risk')),
  title             TEXT NOT NULL,
  body              TEXT NOT NULL DEFAULT '',
  evidence          TEXT NOT NULL DEFAULT '',
  step              TEXT NOT NULL DEFAULT '',
  round             INTEGER NOT NULL DEFAULT 0,
  spawn             INTEGER NOT NULL DEFAULT 0,
  machine_id        TEXT NOT NULL,
  dedup             TEXT NOT NULL,
  noted_at          TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  state             TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','handled','follow_up','dropped')),
  mark_reason       TEXT,
  marked_at         TEXT,
  UNIQUE (work_item_id, dedup)
);
CREATE INDEX IF NOT EXISTS idx_wi_notes_state ON wi_notes(state, work_item_id);

-- The follow-up ledger (deploy/sql/v0.3.6 adds it to older databases;
-- core/followups.go). followups: one row per item and project — the
-- fingerprint is the item's identity — with its state, the work item
-- that claimed it, a dismissal's reason. followup_sources: every work
-- item that reported it (the run note, step and machine of a workflow
-- step's report); the number of sources is the item's occurrences.
-- note_id names a run note without a foreign key, so either table can
-- be rolled back on its own.
CREATE TABLE IF NOT EXISTS followups (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id),
  fp          TEXT NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL DEFAULT '',
  area        TEXT NOT NULL DEFAULT '',
  severity    TEXT NOT NULL DEFAULT 'unrated',
  state       TEXT NOT NULL DEFAULT 'unclaimed' CHECK (state IN ('unclaimed','claimed','dismissed')),
  claim_wi_id TEXT REFERENCES work_items(id),
  reason      TEXT NOT NULL DEFAULT '',
  created_by  TEXT NOT NULL REFERENCES users(id),
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  resolved_by TEXT REFERENCES users(id),
  resolved_at TEXT,
  UNIQUE (project_id, fp)
);
CREATE INDEX IF NOT EXISTS idx_followups_state ON followups(project_id, state, area);
CREATE TABLE IF NOT EXISTS followup_sources (
  followup_id  TEXT NOT NULL REFERENCES followups(id),
  work_item_id TEXT NOT NULL REFERENCES work_items(id),
  note_id      TEXT NOT NULL DEFAULT '',
  step         TEXT NOT NULL DEFAULT '',
  machine_id   TEXT NOT NULL DEFAULT '',
  created_by   TEXT NOT NULL REFERENCES users(id),
  created_at   TEXT NOT NULL,
  PRIMARY KEY (followup_id, work_item_id)
);
CREATE INDEX IF NOT EXISTS idx_followup_sources_wi ON followup_sources(work_item_id);

-- Run summaries (deploy/sql/v0.3.6; core/runsummaries.go): one row per
-- session end that left a capsule — the work item, its session and the
-- outcome are the key, so the holding host writing the same end again
-- replaces its row, and a work item parked and resumed keeps a row per
-- end. The lane and time columns are the summary's own fields, kept apart
-- for the lane queries; summary is the pf-run-summary/1 document.
CREATE TABLE IF NOT EXISTS run_summaries (
  id                  TEXT PRIMARY KEY,
  work_item_id        TEXT NOT NULL REFERENCES work_items(id),
  project_id          TEXT NOT NULL REFERENCES projects(id),
  capsule_id          TEXT NOT NULL,
  session_fingerprint TEXT NOT NULL,
  outcome             TEXT NOT NULL CHECK (outcome IN ('done','parked','failed')),
  lane_name           TEXT NOT NULL,
  lane_source         TEXT NOT NULL,
  lane_version        INTEGER,
  lane_hash           TEXT NOT NULL DEFAULT '',
  session_ended_at    TEXT NOT NULL,
  written_at          TEXT NOT NULL,
  machine_id          TEXT NOT NULL,
  summary             TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  UNIQUE (work_item_id, session_fingerprint, outcome)
);
CREATE INDEX IF NOT EXISTS idx_run_summaries_lane ON run_summaries(lane_name, session_ended_at);
CREATE INDEX IF NOT EXISTS idx_run_summaries_wi ON run_summaries(work_item_id, capsule_id);
`

// On columns deploy/sql/v0.3.18 adds: an older store opens without them.
const mailIndexes = `
CREATE INDEX IF NOT EXISTS idx_conversations_created_by ON conversations(created_by);
CREATE INDEX IF NOT EXISTS idx_conversations_to_user ON conversations(to_user);
-- the letters a host has still to take, or to hear back about
CREATE INDEX IF NOT EXISTS idx_messages_mail_pending ON messages(seq)
  WHERE from_agent IS NOT NULL AND delivered_at IS NULL AND bounced_at IS NULL;
`

func Open(dataDir string) (*DB, error) {
	if err := os.MkdirAll(dataDir, 0o750); err != nil {
		return nil, fmt.Errorf("core: create data dir: %w", err)
	}
	path := filepath.Join(dataDir, "aihub.db")
	dsn := "file:" + path + "?_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=synchronous(FULL)"
	sqlDB, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("core: open: %w", err)
	}
	// One connection serializes every write: the transactions rely on it.
	sqlDB.SetMaxOpenConns(1)
	if _, err := sqlDB.Exec(DDL); err != nil {
		sqlDB.Close()
		return nil, fmt.Errorf("core: schema: %w", err)
	}
	var mail bool
	err = sqlDB.QueryRow(`SELECT COUNT(*) > 0 FROM pragma_table_info('conversations') WHERE name='to_agent'`).Scan(&mail)
	if err == nil && mail {
		_, err = sqlDB.Exec(mailIndexes)
	}
	if err != nil {
		sqlDB.Close()
		return nil, fmt.Errorf("core: schema: %w", err)
	}
	return &DB{DB: sqlDB}, nil
}

func Now() string { return time.Now().UTC().Format(time.RFC3339Nano) }

func NewID(prefix string) (string, error) {
	var b [12]byte
	const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
	if _, err := rand.Read(b[:]); err != nil {
		return "", fmt.Errorf("core: rand: %w", err)
	}
	out := make([]byte, 12)
	for i, v := range b {
		out[i] = alphabet[int(v)%len(alphabet)]
	}
	return prefix + string(out), nil
}

func NewSecret(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("core: rand: %w", err)
	}
	return hex.EncodeToString(b), nil
}
