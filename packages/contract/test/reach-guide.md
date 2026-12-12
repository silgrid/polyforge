# Station reach contract

Run from the repository root with Node 24 and the workspace dependencies installed:

```sh
node --test packages/contract/test/reach.test.ts
```

`reach-rows.ts` is the expected table. One row names a face, method, path and
allowed principals. Every absent principal must be refused. `GET|POST` declares
two rows; `*` is one method-independent proxy. `UPGRADE` is a separate entry.
The test compares the inventory in both directions before checking the six
columns; deleting e.g. `GET /api/alerts` fails even though no test would be
generated for the deleted row.

- **Socket**: host means the local user (no Authorization header). None,
  device and butler have no socket identity. Synthetic step and task claims
  resolve only as their own kinds. The check reads the station's assembled
  tables and evaluates the identity and guard functions plus the separate
  handler checks for restricted reads and dispatch writes. GET includes HEAD.
  `watch` means the local snapshot, not remote forwarding.
- **HTTP**: the page origin and preview origin are different faces. Host and
  device have distinct sessions. None, step, task and butler have no page
  session, so they reach only public operations. Device pairing, instruction
  access and the environment-value reveal are checked separately. A public
  login handler being reachable does not mean that login succeeds. `standard`
  and `native` select the configuration serving that route.
- **Assemblies**: production contains the mounted station operations. The
  scenario fixtures do not mount a station; the scenario inventory and expected
  table are empty. When adding a scenario assembly, bind its own mounted rows
  and authorizer, not the production inventory. Share expected rows explicitly
  only for operations actually present in both.

The adapters use local source and synthetic dependencies, not listeners or
accounts. HTTP path discovery expands the station's literal and regex forms;
`methodsFor` splits shared matchers by action. Keep it aligned with changes to
those selectors. HTTP checks exercise the common admission chain and device
exceptions, not the bodies of ordinary domain handlers. No assertion here
proves that a business request succeeds or that an origin or resource is valid.

When switching to declared operations, replace the source adapters with the
actual mounted operation lists and per-row authorization function. Keep the
independent expected table, assembly split and six-principal checks.
