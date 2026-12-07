
## v0.3.0, one owner release of a set of reds holds for the whole work item (polyforge#355, rc.2)

- **Released once, honoured after.** A red the change did not cause — the
  base already red on a check — is released by the owner once per work
  item. The step that parks for it (`blocked --park approval`) hands off on
  the owner's word with the new `pf step handoff --accepts <result file>…`
  beside `--per-owner <at>` (on `done` or `waive`); the daemon records the
  released reds (`runtime-state/accepted-reds.jsonl`). A later step red on
  exactly the same checks cites that message (`waive --per-owner <at>
  --accepts artifacts/verify/result.json`) instead of parking again; the
  develop lane's build and verification and the micro lane's evidence say
  so in their texts.
- **A different red asks again.** The daemon compares the checks and
  failure signatures the later step's result names with the released ones;
  any red added or gone is refused `DAEMON-400`, naming them, and the step
  parks to ask the owner about the new set.
- **Visible on the work item.** The done close writes every release into
  the new `attrs.released_reds` (the step, the owner's words, who wrote
  them, the message's stamp, the reds), and a waiver resting on an earlier
  release names that step in `attrs.waivers[].accepted_from`. The ledger's
  hand-off records `accepts` and `accepted_from`; an older station reads
  both as absent. No AIHub data changes.
