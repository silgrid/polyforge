# override — inspect or change one ticket's step settings

## Triggers

- EN: inspect parameter values, change a model, skip a session step
- 中文：查看参数来源、换模型、跳过某个会话步

## Command

```
pf override <id>
pf override <id> --step <step-id> --models <h:m[:e],...>
pf override <id> --step <step-id> --clear-models
pf override <id> --step <step-id> --skip
pf override <id> --step <step-id> --unskip
pf override <id> --step <step-id> --param <name>=<value>
pf override <id> --step <step-id> --clear-param <name>
```

With no action this is a read. Show the effective candidates, final
parameter values and their sources, not just the ticket overlay. In JSON
look at `steps[].params` (`name`, `value`, `source`, and `by` for an override).
Use one action per write. Ask which step if ambiguous. Use `pf workflow show`
to check the lane's IDs. Never change the project defaults for a ticket request.

## The next dispatch on a step that ran or is running

A model override targets a session step. For a ticket-specific choice,
the overlay > `pf submit --models`: an explicit per-step list wins. A step that already ran or is
running accepts a new list for its next dispatch only. It does not replace
the current conversation or change a completed round. Report the effect
scope (`model_effect_scope=next_dispatch`). A candidate names a harness and
model with optional effort. Do not send duplicates or an empty list.
A paused item keeps its overlays. Clearing restores frozen settings, not
this host's live project settings.

## Skip rules

Only a session step is skippable through a ticket override. An unskip cannot undo a
project-level skip. The tool step `merge` uses the frozen project policy,
not the ticket skip action. Do not skip checks to work around a failure.

## Params

The parameter name must be declared in `LANE.md`. Precedence is lane
default < project < work item. Use a single-line string, not a secret.
A parameter override affects the named step only. Clear it to reveal the
project or lane value. The agent receives the effective `PF_PARAM_<NAME>`.

## Success

If the run is waiting for the owner and has no session, the station keeps
the change in a local pending record for the next claim. Report `pending`
as deferred, not as a change already published to AIHub.

Read back `pf override <id>` and report the selected step, value and source.
A write does not restart a step. Record the operator using `--by <user>`
where needed. Use `pf watch <id> --once` to confirm the active step.

## Failure branches

- `DAEMON-400`: bad action, unknown step, unsupported step type, undeclared
  parameter, or a chain that promotes an unusable model (such as Antigravity on
  a step without `access: {network: open}`) to primary or adds/swaps in a new
  unusable model (reordering other models while keeping pre-existing unusable
  fallbacks in non-primary slots is allowed). Inspect the frozen lane and
  correct the request. For a rejected Pi candidate, check that the host lists
  the model in `step-agent/models.json`.
- `DAEMON-409`: terminal ticket, running step's skip or parameter change,
  or an attempt to undo a project skip. Keep the refusal visible; a skip is no
  permission to waive a gate.
- `CORE-404`: no matching run on this host. Check placement and status.
  Read or change the override on the host with the local capsule.
