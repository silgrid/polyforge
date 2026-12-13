# 08 — Changing the capsule base (workspace) <!-- authority -->

## 1. Background <!-- §1 -->

The station does not move capsules when a mapping changes. A workspace is
an existing writable directory registered under `[workspace."<path>"]` in
`config.toml`. Its `[workspace."<path>".project.<project>]` section names a
hub. A hub/project pair has one home. The station can run without a mapping,
but cannot claim a ticket for an unmapped project. See [workspace mapping](../../reference/config.md#workspacepath--the-repo-mapping).

## 2. The migration sequence (manual, run in order) <!-- §2 -->

### 2a. Machine/disk change: in-flight capsules are not moved <!-- §2a -->

1. Finish work on the old host first. Inspect `pf watch --host` and check for
   uncommitted or unpushed work. Do not run two hosts against the same tree.
2. Keep the old data directory intact. Make it available as a workspace,
   not as the new station's state directory. A `/workspace` symlink may
   point at the existing directory. Do not assume a remote copy contains
   local changes made since the last successful push.
3. On the new host, use Settings › AIHub to confirm the connection, then
   Settings › Workspaces to register the directory and bind its projects.
   Check the canonical path, membership, task repositories and models.
   Registration establishes layout; it is not an import of old execution
   state. There is no automatic migration or conversion command.

### 2b. Change the base without moving <!-- §2b -->

Keep the original workspace registered for projects that still need it.
Register a separate, non-nested directory for new projects. To move an
existing binding, finish its work first. Disabling retains the mapping and
history; deregistration removes the section, not the files on disk.

### 2c. Verify <!-- §2c -->

Inspect the workspace list and run `pf doctor`. Check the intended AIHub and
project from the target directory with `pf queue --project <project>`.
Resolve any placement warning before submission. If a ticket is still held,
inspect the holder before asking an authorized operator about recovery.

## 3. The `capsules/` `.gitignore` guidance <!-- §3 -->

For a workspace inside a Git checkout, the operator should ignore `capsules/`.
Do not commit the local execution directories or private host configuration.
