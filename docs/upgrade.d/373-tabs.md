
## v0.3.0, 数据迁移 and 重建环境 open as tabs that keep their progress (polyforge#373, rc.2)

A workspace's 「⋯ → 导入」 and 「⋯ → 重建环境」 now open a tab in the
selected pane, `数据迁移 · <workspace>` or `重建环境 · <workspace>`,
instead of a page that covered the sessions. There is one of each per
workspace: opening it again brings the tab forward and keeps what it was
choosing (the old page started over each time). Switching to a session
and back keeps the chosen source, container, package and progress. The
page's 「重新开始」 (it was 「新的迁移」) starts over, and it shows as soon
as a source is chosen. The import step's 「打开对话」 opens the conversation
in another pane when the layout is split, else in a new tab right after
the migration tab, which stays open. The client never splits the
layout for it.

The tabs are saved with the panes in the host's interface state, as
`migration:<path>` and `rebuild:<path>` entries, so a reload or a
restart brings them back. A transfer under way is picked up from the
target host's job as before, but choices made before a transfer started
are not kept. The key `migrationPanel` (the side panel the old page
kept) is no longer written or read. On a phone these tabs show in the
tab bar, but only a computer can open them.

The package list now shows one row per sha256, with every place it was
found in the row's tooltip. Each row says where the package was exported
(workspace, environment, export time) and marks the ones this host
imported. Test packages are folded under 「另有 N 个测试数据包」 and
nothing is chosen until the owner picks a package.

Rolling back to rc.1: rc.1's page skips the saved `migration:`/`rebuild:`
entries like a session that is gone and keeps the other tabs; it opens
the old full page again.
