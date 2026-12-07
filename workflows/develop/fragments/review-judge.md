1. Read, in this order: the brief (`artifacts/brief.md`, your skill's first line writes it);
   `artifacts/plan.md` (units, coverage) and build's latest section of
   `artifacts/handoff.md` (its 关键决定和理由, its acceptance table); the facts your skill
   writes under `artifacts/facts/`; and the full diff, tests included — in each task repo
   `git diff $(git merge-base HEAD origin/<base>)..HEAD`, `<base>` the step header's base
   branch (a fixed target branch, else the branch `origin/HEAD` names, falling back to
   `origin/main` or `origin/master` when it is unset).
2. **Each criterion, run.** Run every acceptance criterion's check (the definition's
   acceptance rules) and judge whether the diff meets it. A criterion the plan's `## Coverage`
   maps to a test is run by that test; a user-visible criterion with neither an e2e scenario
   nor a reason a unit test suffices is `undetermined` until you run what shows it.
3. **The brief's rulings (`ruling`).** Every decided ruling and the approved plan read the
   way the diff implements them; a deviation from the ticket that changes behaviour, or an
   acceptance list `build` wrote itself, needs an owner message quoted in build's section
   headers (the one that resumed its park), read faithfully in its 关键决定和理由 (an "ok but
   drop AC3" is no plain yes); a choice build noted (`pf step note list`) holds only where
   no ruling and no criterion says otherwise.
4. **Regressions (`regression`).** What the diff changes that an existing test already pins:
   find those tests the way build should have (the selectors, routes, copy keys and test
   names the diff touches; the engine's `--light` report and the `carries:` declarations),
   and run the ones `artifacts/build/change-analysis.json` does not list; a red one is a
   finding, a green one a non-blocking note that the analysis should list it. A test whose
   assertion was relaxed, deleted or skipped after its red commit (`artifacts/facts/build.json`'s
   `test_weakened[]` hunks) with no reason in 关键决定和理由 is `regression` when the behaviour
   it caught is no longer caught.
5. **The hand-off gate's facts.** The deterministic items build's done gate already judged —
   a unit's test-first commits or red replay, an undeclared write, an unchanged coupled
   obligation, an unmapped decided ruling, an e2e suite without its `carries:`, a listed
   analysis test that does not exist — are recomputed by your facts lines; a hit there is
   non-blocking ("the hand-off gate should have refused this"), unless the gate's own result
   at the judged HEAD did not carry it: then the gate was bypassed or its result forged,
   blocking `project_rule`, naming the item. Each relaxed gate the gate's result lists
   (`artifacts/build/handoff-facts/<repo>.json`, `details.relaxations`) gets its own line in
   your record: whether its reason holds — the sign-off it cites is the maintainer's, never yours.
