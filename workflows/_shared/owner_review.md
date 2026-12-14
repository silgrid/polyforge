## Owner review before merge

A deliverable the owner must look at before it ships — a screenshot matrix, a proof set,
a demo, any material a human has to judge — must reach the owner through the butler before merge. Declare it with one line

    owner-review: <capsule-relative path>[, <path>...] — <one-line description>

in the deliverables-and-carriers section of the plan you write (a step that writes one), or
in your hand-off body's 给下游与未决 (a step without a plan, or when the artifact set only
becomes known while doing the work). Once the PRs are open, the butler parks the item until the owner's 「过目通过」 with `pf run decide --park --question TEXT`, its single owner message naming each artifact and PR. The artifacts are shown read-only and never edited for the review. Declare only material a human needs to judge.
