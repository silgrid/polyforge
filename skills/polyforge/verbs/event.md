# event — send an automation event to this host

Execution-plane verb (local daemon UDS face). Sends one structured event into
the host's local event store for deduplication and agent listeners subscribed
to that topic.

## Triggers

- EN: send an automation event / emit an event / trigger listeners on a topic
- 中文: 发一条事件 / 发送自动化事件 / 触发监听这个 topic 的智能体

## Command

```
pf event send [--topic <name>] --id <id> --title <text> [--data <json>] [--json]
```

- `--topic` defaults to `default`. Only ASCII letters, digits, `.`, `_` and `-`
  are allowed, at most 64 characters.
- `--id` is required and deduplicates within the same `--topic`: sending the
  same `(topic, id)` again renews its 90-day deduplication window and does not
  create a second event.
- `--title` is required and holds a short human-readable summary.
- `--data` is optional valid JSON, at most 16 KB UTF-8.
- `--json` prints the station's JSON reply (`{ok, eventId?, topic, id, deduped,
  mode, noListener?}`).
- Any refusal or failure exits non-zero.

Events are persisted on this host for 30 days; deduplication keys stay for 90
days from their last appearance. Events emitted during an automation trial run
(`PF_AUTOMATION_RUN` pointing to a trial) or from a draft editing session are
recorded in trial/draft mode: they are not persisted, do not trigger listeners
and do not pollute live deduplication keys.

## Refusals

Only the local host user identity may send events (automation scripts, ordinary
interactive sessions, or a terminal on the host):

- **Workflow step, task agent, or ticket butler** (`PF_STEP_TOKEN`,
  `PF_TASK_TOKEN`, `PF_BUTLER_TOKEN`): refused `DAEMON-403`.
- **Liaison session or a session started by another session**: refused `403`
  naming the reason.
- **Event listener turn without 「允许直接派发」** (or an independent turn
  started by the harness after an event turn ends): refused `403`.

## Not this verb

- Chatting with another session or teammate: `pf msg send` (`verbs/message.md`).
- Starting a session or agent directly: `pf agent start` (`verbs/agents.md`).
