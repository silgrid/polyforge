# Recorded harness transcripts

Verbatim copies of the recordings under `pi-web/lib/__fixtures__/` that tests outside
`pi-web/` read, kept when `pi-web/` was retired (polyforge#286 dev.30). Same
subdirectory layout; only the recordings a test reads were kept. The per-version
READMEs are copied unchanged: the other recordings and the `lib/…` / `e2e/…` files
they name are in `pi-web/` as of v0.3.0-dev.29 (3287f318).

| recordings | read by |
|---|---|
| `claude-2.1.319/{steer-queued,steer-absorbed,absorbed-notification}/` | `apps/workstation/service/adapters/claude.test.ts`, `claude-fork.test.ts` |
| `claude-2.1.312/{image,compact}/` | `apps/workstation/service/adapters/claude-fork.test.ts` |
| `subagents-424/` | `packages/pf-engine/test/driver-prompt/subagentrec.test.ts` |
