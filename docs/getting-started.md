# Getting started — from the Mac app to a bound workspace

The newcomer mainline for v0.3: install the Polyforge Mac app, let the local
host start with its built-in AIHub, optionally add a Linux server as a remote
host, bind a workspace to a project, and learn what a work item is and where
it is created. The page explains; it does not walk a first work item
through to the end — [the user guide](user-guide.md) does. It assumes an
Apple silicon Mac and nothing else. The app installs the host Bundle,
which includes the station, the built-in AIHub, the workflows and `pf`.
There is no separate CLI installation. Every mechanism it touches
has one owner under `docs/`; this page links there and never restates it. A Chinese version of this page is
[docs/zh/getting-started.md](zh/getting-started.md).

The app's interface is in Simplified Chinese. This page names each control by
its English meaning (Settings › AIHub › Projects, say); the Chinese
version quotes the exact labels.

Where a command runs is always named: the install line runs **on your Mac**
(Terminal.app); every `pf` command the linked pages teach runs **in the
host's terminal** — the Terminal button at the bottom-left of the host page, which runs
inside the host as the host's account. You never install `pf` on the Mac itself.

The words this page uses: a **host** is one machine that runs Polyforge for
you — the station (its one resident process, which runs the work items),
the harnesses (Pi, Claude Code), the terminals and the workspaces. The **local host** is the one the Mac app runs on this Mac; a
**remote host** is a Linux server the app added. Each host may run its own
**built-in AIHub**, a private AIHub whose projects, work items and memories
stay on that host. A workspace is bound to an **AIHub project**: one project
on one AIHub (shown as "AIHub · project"). The full glossary is
[concepts](concepts.md).

## Platform support

- **macOS on Apple silicon (arm64) is the verified platform for the Mac
  app.** The app runs the local host natively; an Intel Mac gets no Mac app.
- **A remote host is a Linux amd64 server installed over SSH as a native
  host** — the add-remote-host flow installs the host Bundle and starts its
  supervisor process; it needs no systemd, no Docker and no sudo. Legacy
  container hosts are still Linux amd64 with Docker and Compose v2. Linux
  arm64 servers are not verified as remote hosts.
- **Windows has an app, not a host.** The app connects to hosts and can
  install one on a Linux server over SSH, but a host does not run on Windows.
  [The Windows app](install.md#the-windows-app) has the download and what to
  expect; this page follows the Mac app.
- **There is no host-installed `pf` any more** (dev.29): no install
  one-liner and no `pf` running natively on a Mac — every host is the
  local host or a Linux remote host the app adds, and `pf` runs inside
  it. [Install](install.md) is the hosts' install and upgrade page.
- **The v0.2.x single-container workstation image is retired**: no release
  from v0.3.0 on publishes it, and this page no longer teaches it. Its data
  (and a native v0.2.x `pf`'s) moves to v0.3 through the app's data
  migration page: export on the old machine, then import from a workspace's
  `⋯` menu.

## 1. Install the Mac app

On your Mac, in Terminal.app:

```sh
curl -fsSL https://polyforge.silgrid.ai/install-mac.sh | sh
```

The script checks that the Mac is Apple silicon, downloads the signed app
from the download site, verifies its size and sha256, moves it into
`/Applications` (set `PF_APP_DIR=~/Applications` before `sh` for another
place; it never needs sudo) and opens it. To read it first, download it with
`curl -fsSLo install-mac.sh https://polyforge.silgrid.ai/install-mac.sh`,
read it, then run `sh install-mac.sh`. The home page,
<https://polyforge.silgrid.ai>, offers the same app as a zip to download by
hand, with the sha256 and the verification steps beside it. A rerun of the
same line upgrades an installed app in place; afterwards the app's own
**Check for Updates…** menu item reads the same download site.

## 2. The local host and its built-in AIHub

The first open starts the **local host** on this Mac and signs you in —
no key to type. The
host page opens once it answers; the top bar's host menu shows it as the
local host (this Mac) and is where every other host joins later.

The built-in AIHub is **on by default on the Mac**: it starts with the local
host, you are its administrator, and its data lives in the local host's data
volume (the app's data export backs it up with everything else). A first-use
prompt — "Built-in AIHub is ready" — appears on Settings › AIHub until a
workspace is bound to it, and its next step is step 4 below. Settings ›
AIHub › Connections shows the built-in AIHub's state, address and data
location, and stops or starts it; a stop keeps the data. Its projects never
mix with a team AIHub's — a team AIHub is an extra (step 6).

The first-use steps (Settings › Interface › Preferences › Getting started)
list the three things a session needs, each with a button that goes there: a
host, a model connection for Pi or Claude Code (Settings › Harness), and a
first chat session. The model
connection is a real prerequisite of running a work item (step 5) — every
workflow step is a harness session on the host.

Claude Code can keep several of your own subscription accounts beside one
gateway: under Settings › Harness, add an account, sign it in, then enable
it. A running turn ends on the account it began on; each session goes on
with the same conversation on the new one from its next message. History,
skills, plugins and settings are shared by all accounts, only the sign-in is
each one's own.

Pi and Claude Code are installed with the host's own Node.js — the `node` and
`npm` its PATH finds, not the one Polyforge runs on. A new host has none: when
Settings › Harness says so, **Install Node.js** puts nodejs.org's current LTS
into `~/.local` (on the state volume) as the default; to use another version,
install it yourself (nvm or another manager) and link it as
`~/.local/bin/node`.

## 3. Optional: add a Linux remote host

Skip this step to keep everything on the Mac. To run work on a Linux server
instead, open the top bar's host menu and choose **Add remote host** (the
app's launch page has it too). The dialog opens on its **Over SSH** tab:

1. **Login** — enter the server's SSH address, port and account (root or an
   ordinary account), and authorize the client's public key on that account
   or sign in with a password once. Compare the server's fingerprint on a
   first login.
2. **Precheck and version** — the flow checks the Linux architecture, the
   account, the tools (`curl`, `tar`, `sha256sum`, `setsid`, `nohup`,
   `openssl`) and the ports, then lists channel and
   development host bundles. Fill in the host's **external address** (an
   IPv4 address or a DNS name) and optionally the page port. No systemd, no
   Docker and no sudo is needed.
3. **Install** — the install signs the host's own certificate, installs the
   bundle and starts its supervisor process over SSH. Watch the operation
   until `committed`, then save and open `https://<external address>:<port>`;
   the desktop pins the certificate so the page opens with no other setup.
4. **Later** — upgrades, rollback, address changes and uninstall are in the
   host's management dialog over SSH; an upgrade can also start from the
   update card on the host's page. After a server reboot the host does
   not start by itself: open **Check** on its row and choose **Start**.

The dialog's other tab, **Connect existing host**, adds a host that already
runs, by its name, address and key. Every host works the same from here on:
the workspace and work-item steps below apply to whichever host the host menu
shows, and a host's own settings — its key, a remote host's resource limits,
its updates — live on Settings › Host › This host.

## 4. Bind a workspace to an AIHub project

In the side panel, choose **+** (**Add workspace**). The **Add workspace** dialog browses directories on the selected host through `GET /api/workspaces/browse`, `POST /api/workspaces/folder`, `POST /api/workspaces/folder/rename` and `POST /api/workspaces/folder/delete`. The tree lists only directories, with `.` (current directory) and `..` (parent) rows at the top: `.` and each directory row have four buttons — rename, new child folder, delete and pin (register) — while `..` has none. Registered directories show **Fixed**; protected, registered and nested rows are disabled with their reason; symlink rows have no rename or delete. Delete confirms with the full path and removes empty folders only, and rename refuses an existing target.

For a remote host this is the server's filesystem, not your Mac's. The dialog opens at the parent of the last registered workspace or the host account's home directory; entries opened from a specific directory go straight to that directory and register it with the `.` row's pin button. On a macOS native host only folders under that home can be chosen. Registration initializes the workspace layout (`scratch/` and `www/`) without changing existing files; it does not bind projects. If initialization fails, correct the reported problem and retry initialization in Settings › Workspaces.

Scan the directory with the owner and select only the projects they want
to bind. Registration does not sync local folders to AIHub. If a project
already exists there, select it rather than creating a duplicate. The
[configuration reference](reference/config.md#project-settings) describes
how the binding and model choices are stored.

Then open Settings › Workspaces (the first-use prompt's
**Go bind a workspace** button lands there) and select the workspace. Under
**Built-in AIHub**, the one-click **Create project `<folder>` and bind**
makes a project named after the folder in the built-in AIHub — you become
its maintainer — and binds it to this workspace; **Create with another
name** takes a name of your own (lower-case letters, digits, `-` and `_`).
A project binds to one workspace per AIHub; ticking an existing project
binds it instead. The workspace now shows the pair, built-in AIHub · your
project, and every work item of that project runs in this folder.

Once it is bound, say "onboard this project" in a session there: the AI
reads the repository's CI and scripts, writes which checks its work items
run, tries them, and shows you the result before it commits anything.

## 5. Work items

A **work item** is one ticket in an AIHub project: a title, a goal and,
for work the system runs, a lane — `develop`, say — whose steps (build,
review, sync, verify, publish, merge) run one by one on the host, in the
workspace the project is bound to: build, review and verify are harness
sessions, the host does sync, publish and merge itself. Its page shows its
status, the current step and, when a step parks it on a decision that is
yours, the question and its recommendation.

Work items are created in the app: **Work items** in the top bar, then
**New work item**, with the workspace's AIHub · project pair, a title and
the goal. This page stops at explaining them; what running one takes is
taught in full elsewhere. In short, execution needs a project whose
repositories are registered (a project created in one click lists none
yet), a model connection (step 2) and the host's GitHub login (Settings ›
Host › GitHub), and the work item has to be submitted before the
host's station claims it — filing alone runs nothing.

[The user guide](user-guide.md#the-flow-of-a-work-item) walks the whole
flow — filing, the acceptance a lane requires, submitting, watching,
answering and the lane's own finish — with
[a worked example on the develop lane](user-guide.md#a-worked-example-on-the-develop-lane);
the command shapes are [commands](reference/commands.md), and the lanes
and their steps are [concepts](concepts.md).

## 6. Workflows

The **Workflows** page in the top bar lists every workflow of this host with a search field, beside the selected workflow's details on a desktop; a phone shows one column with a back button and cannot edit. Built-in workflows come with the host and change when you upgrade it. Which workflow a project uses, and the models of its steps, are project settings of this host (Settings › AIHub, the project's workflow tab); another host sets its own. Once connected to a team AIHub, you can also publish local workflow versions to it and install workflows shared by teammates from the shared AIHub tab (on phones too).

**New**, **Copy** and **Edit** open the lane's edit copy: a persistent workflow session on the left, the editor on the right, with a divider you can drag (when both do not fit, the session sits above the editor; at 900 px or less the page is read-only). A new copy has no steps yet; tell the session what you want, as saving needs at least one step. Custom workflows and copies live in the host's data directory, not in a workspace. The session edits only that copy, with network off; the copy's `LANE.md` header names the lane. Built-in workflows can be edited directly as local versions (keeping their name, with no delete); saving opens a menu to choose **Overwrite** or **New version** (`YYYYMMDD.N`, host timezone) and writes directly (diffs are viewed in version history) — while using the official version, only **New version** is offered, and creating a new workflow or changing only `trial.yaml` on a local version skips the menu and saves directly. A lane's history lists the official version and all local versions, compares them, puts any version straight into use (or returns to official without losing local versions), and starts an edit from an older version. When a host upgrade changes an edited built-in workflow, an official-update notice lets you inspect the diff and choose to switch to official or keep yours. Unsaved copies are listed separately and can be discarded; autosave writes only the copy, and only saving changes the lane. Custom workflows cannot take a built-in name, and deleting one asks for confirmation. Analysis suggestions prefill the workflow session input directly on that workflow (including built-ins) without sending it.

**Trial run** shows in a few seconds whether a workflow holds together. It walks four cases: the normal one, work sent back, a step that fails, and nothing to do. The flow chart shows how far each case got, where it stopped and why. The agent prepares the data when it writes the workflow; you do not have to do anything. A trial run uses no model and touches no real repository or ticket. It checks files, evidence, handoffs, and the checks before a merge and at the end. It does not check the wording, sync conflicts, or whether your project's own tests pass, so a pass is not a promise.

After a host upgrade every open page of that host, on any device, refreshes to the new version once it is connected again; unsaved file-panel edits, unsaved workflow-copy edits, a workflow session still replying, a new key or text not saved in Settings, or an unsent message stop automatic refresh and offer a manual refresh instead, which first says what would be lost and refreshes once confirmed. The host update card sits at the bottom of the left sidebar (while the sidebar is closed, as on a phone, the button that opens it has a dot); its update button updates a remote Linux host from a computer or a phone alike. The app's **Check for Updates...** item still updates the client.

## 7. Optional extras

- **A team AIHub.** Settings › AIHub › **Add AIHub** connects
  the host to a team's AIHub with a name, the server address and your
  personal key (`pf_k1_…`, from its admin); its projects then bind to workspaces exactly
  as in step 4, beside the built-in AIHub's. One host serves several AIHubs,
  one Cell per AIHub ([concepts](concepts.md)).
- **Remote access.** A Mac local host puts itself on your own tailnet
  with its built-in Tailscale node — Settings › Host › Remote access ›
  Phones logs it in and the phones reach `https://…ts.net`; a container
  host joins the same way from its own settings page. A native Linux
  remote host needs none of this: it serves its page directly on its
  external address and port ([install](install.md)).
- **Developer tools.** The host installs no language toolchain: install Go,
  other Node.js versions, Rust, Java and the like into `~/.local` yourself, or
  let an AI agent do it with the prompt Settings › Host › Development
  environment › Developer tools copies. `~/.local` lives on the host's state
  volume and `~/.local/bin` comes first on the `PATH` of the host's
  terminals, sessions and work-item steps.
- **The Android app (dev channel).** The Android app (arm64, Android 8.0
  and later) is published on the dev channel at
  [channels/dev/android/latest](https://dl.polyforge.silgrid.ai/channels/dev/android/latest);
  the home page does not offer it. Pair it from
  Settings › Host › Remote access › Phones by scanning the QR code in the
  app: a remote host's code carries its certificate's fingerprint, which
  the app checks and then trusts for that host alone; a Mac local host is
  reached over Tailscale. An iPhone uses Safari instead: install the
  host's certificate from the same page first (a remote host), then scan
  and add the page to the home screen. When the host's address
  changes, rotate the certificate too and install the new one on the
  iPhone again.
- **Updates.** The Mac app updates itself through **Check for Updates…** (or
  the install line again); a host's updates show on Settings › Host › This host
  and the host update card (at the bottom of the left sidebar; a dot on the
  button that opens a closed sidebar tells of it). A remote Linux host and a
  Mac local host are both updated from that card, on a computer or a phone;
  the Mac app's menu bar item can still update the local host for now. The
  per-version history is [upgrade](upgrade.md).

## Where to read next

- [Concepts and glossary](concepts.md) — every term, defined once.
- [The user guide](user-guide.md) — daily use: filing, submitting, watching,
  answering, closing.
- [Commands](reference/commands.md) — every `pf` command shape.
