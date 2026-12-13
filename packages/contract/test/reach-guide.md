# Station reach contract

Run `node --test packages/contract/test/reach.test.ts` with Node 24 and the workspace dependencies installed.

`reach-rows.ts` is the independent expectation. Each row names a face, method,
path and allowed principals. `GET|POST` declares two rows; `*` means proxy;
`UPGRADE` has its own row. Native, standard and environment-value reveal are
separate variants. Both directions are checked before testing all six columns;
the negative tests remove a binding or an expectation.

`test/ts/reach.mts` assembles the production engine without starting it and
constructs the page listeners without listening, with temporary home, state,
workspace, resource roots and unavailable adapters. It enumerates the actual
registrations, selects page operations and checks the principal policy. An
absent socket header represents the local user. Synthetic step and task claims
resolve only as themselves. A page login and a paired device are distinct;
public reach does not mean a login succeeds. Resource checks, dispatch lifetime,
HEAD framing, Origin and actual request handling also have socket and HTTP tests.

The scenario fixture uses `faces/scenario.ts` with the same bus as the page,
`pollEvents` and a real mailbox under a temporary root. No network or account
is involved. Only the two tool bindings are synthetic. `tools.paths` selects
the mounted subset of `toolOps`; each selected path needs an actual binding.
None of these operations is added to the production inventory.
