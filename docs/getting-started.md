# Getting started — from the Mac app to your first work item

The newcomer mainline for v0.3: install the Polyforge Mac app, let the local
host start with its built-in AIHub, optionally add a Linux server as a remote
host, bind a workspace to a project, then file a first work item and watch it
finish. It assumes an Apple silicon Mac and nothing else — the app carries
the host image, the daemon, the built-in AIHub and the workflows. Every
mechanism it touches has one owner under `docs/`; this page links there and
never restates it. A Chinese version of this page is
[docs/zh/getting-started.md](zh/getting-started.md).

The app's interface is in Simplified Chinese. This page names each control by
its English meaning (Settings › Polyforge › Workspaces, say); the Chinese
version quotes the exact labels.

Where a command runs is always named: the install line runs **on your Mac**
(Terminal.app); every `pf` command below runs **in the host's terminal** —
the Shell tab of the host page's side panel, which runs inside the host as
the host's account. You never install `pf` on the Mac itself for this path.

The words this page uses: a **host** is one machine that runs Polyforge for
you — the daemon, the harnesses (Pi, Claude Code), the terminals and the
workspaces. The **local host** is the one the Mac app runs on this Mac; a
**remote host** is a Linux server the app added. Each host may run its own
**built-in AIHub**, a private AIHub whose projects, work items and memories
stay on that host. A workspace is bound to an **AIHub project**: one project
on one AIHub (shown as "AIHub · project"). The full glossary is
[concepts](concepts.md).

## Platform support

- **macOS on Apple silicon (arm64) is the verified platform for the Mac
  app.** The app bundles its container engine (Kiri) and runs the local host
  as a linux/arm64 container; an Intel Mac gets no Mac app.
- **A remote host is Linux amd64 with Docker and Compose v2** — the
  add-remote-host wizard checks the server and can install Docker for you.
  Linux arm64 servers are not verified as remote hosts.
- **Windows is not verified**, and this page makes no Windows support
  promise.
- **A host-installed `pf` without the app** — a machine joining a team's
  AIHub from a shell, or a Mac running `pf` natively — stays supported:
  [install](install.md) and [the macOS Quickstart](quickstart-macos.md).
- **The v0.2.x single-container workstation image is retired**: no release
  from v0.3.0 on publishes it, and this page no longer teaches it. A machine
  still on a published v0.2.x image keeps running from it —
  [running a published image](workstation.md#running-a-published-image).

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

The first open starts the **local host** on this Mac: the app imports the
host image it carries, starts it and signs you in — no key to type. The
host page opens once it answers; the top bar's host menu shows it as the
local host (this Mac) and is where every other host joins later.

The built-in AIHub is **on by default on the Mac**: it starts with the local
host, you are its administrator, and its data lives in the local host's data
volume (the app's data export backs it up with everything else). A first-use
prompt — "Built-in AIHub is ready" — appears on Settings › Polyforge until a
workspace is bound to it, and its next step is step 4 below. Settings ›
Polyforge › AIHub shows the built-in AIHub's state, address and data
location, and stops or starts it; a stop keeps the data. Its projects never
mix with a team AIHub's — a team AIHub is an extra (step 6).

The first-use guide (Settings › General › Getting started, **Open guide**)
walks the three things a session needs: a host, a model connection for Pi or
Claude Code (Settings › Harness), and a first chat session. The model
connection is a real prerequisite of step 5 — every workflow step is a
harness session on the host.

## 3. Optional: add a Linux remote host

Skip this step to keep everything on the Mac. To run work on a Linux server
instead, open the top bar's host menu and choose **Add remote host**. The
**New Docker host** mode is a five-step wizard:

1. **Details** — the host's name, address and public port, the data and
   workspace directories on the server, optional CPU and memory limits, and
   whether to start the host's own built-in AIHub (off by default on a
   remote host). The host key is generated here and shown only now.
2. **Login** — the app signs in over SSH as root (password once, or the
   app's public key appended on the server) and shows the server's
   fingerprint to compare on a first login.
3. **Precheck** — Linux amd64, Docker, Compose v2 and the tools the
   installer needs, each with its fix; a missing Docker can be installed by
   the app. A host already installed there offers connect or upgrade.
4. **Install log** — the installer downloads from the download site,
   verifies the sha256 and starts the host.
5. **Done** — the app saves the host and opens it.

The **Connect existing host** mode adds a host that already runs, by its
address and key. Every host works the same from here on: steps 4 and 5 run
on whichever host the host menu shows, and a host's own settings — its
key, a remote host's resource limits, its updates — live on Settings ›
General › Host.

## 4. Bind a workspace to an AIHub project

A workspace is a first-level folder of the host's `/workspace`; the work
items of the projects bound to it run there. In the side panel's workspace
list, press **+** (**Add workspace**): create a new folder or pick an
existing one, then **Add**. The dialog's optional "link AIHub projects" list
is empty on a fresh built-in AIHub — there is no project yet.

Then open Settings › Polyforge › Workspaces (the first-use prompt's
**Go bind a workspace** button lands there) and select the workspace. Under
**Built-in AIHub**, the one-click **Create project `<folder>` and bind**
makes a project named after the folder in the built-in AIHub — you become
its maintainer — and binds it to this workspace; **Create with another
name** takes a name of your own (lower-case letters, digits, `-` and `_`).
A project binds to one workspace per AIHub; ticking an existing project
binds it instead. The workspace now shows the pair, built-in AIHub · your
project, and every work item of that project runs in this folder.

## 5. Your first work item

The prerequisites are real, and each is set once per host:

- **A model connection** for the harness the lane's steps run on
  (Settings › Harness, step 2).
- **A GitHub login on the host** (Settings › General › GitHub): the develop
  lane's publish and merge steps push a branch and open and merge a pull
  request with it.
- **The project's repository.** The develop lane works on the repositories
  the project lists, and a project created in one click lists none. In the
  host's terminal, register the GitHub repository the work should land in
  (the list is replaced as a whole; `pf help projects`):
  `pf projects patch <project> --repos <name>=<https-clone-url>`.

Then the flow is the one [the user guide](user-guide.md) teaches in full:

1. **File it.** Open **Work items** in the top bar and press **New work
   item**. The AIHub · project field is the workspace's pair; the title is
   the one-line goal; the goal text is the ticket body. Type `develop` into
   the lane field and press **Queue**; an empty lane only registers the
   ticket, which runs nothing. The list shows the new item and its
   reference, `<project>#<n>`.
   The develop lane requires acceptance: the body needs an `## Acceptance`
   section with at least one list item, and an `## Analysis` section with
   content, or `pf submit` refuses the ticket. Write the analysis yourself,
   or leave it out: filing asks the daemon to draft it, and once you have
   read the draft (`pf file show <ref>`) `pf file analysis confirm <ref>`
   makes it the ticket's analysis.
2. **Submit it.** In the host's terminal, inside the workspace folder
   (`/workspace/<folder>`), run `pf submit <ref>`: the host's daemon claims
   the work item, and the lane's steps run in its capsule.
3. **Watch it.** The work item's page shows its status, current step and
   the execution steps as they run; in the terminal, `pf watch <ref> --once`
   shows one snapshot.
4. **Answer it.** A step that needs you — build's plan question, a red it
   cannot place — sets the status to awaiting reply; the question shows on
   the work item's page and, with a reply box, in the side panel's Work
   items tab. Type your own words there, or run
   `pf answer <ref> --text "<your words>"` in the terminal.
5. **Watch it finish.** The lane runs build, review, sync, verification,
   publish and merge: publish opens the pull request and merge lands it, and
   the work item ends **completed**. No human close verb runs — `pf wrap` is
   the close verb for a ticket without a lane, not the workflow's completion
   step.

The command shapes are [commands](reference/commands.md) and
`pf help <verb>`; the lanes and their steps are [concepts](concepts.md).

## 6. Optional extras

- **A team AIHub.** Settings › Polyforge › AIHub › **Add AIHub** connects
  the host to a team's AIHub with a name, the server address and your
  personal key (`pf_k1_…`, from its admin); its projects then bind to workspaces exactly
  as in step 4, beside the built-in AIHub's. One host serves several AIHubs,
  one Cell per AIHub ([concepts](concepts.md)).
- **Remote access (Tailscale).** Settings › General › Remote access puts the
  shown host on your own tailnet with an HTTPS address — no domain or server
  needed; the page installs Tailscale inside the host and walks the login.
  Each host joins on its own.
- **Development environment (mise).** Settings › General › Development
  environment installs Python, Node.js, Go, Java and Rust on the shown host
  through mise; the host's terminals, sessions and work-item steps use them.
- **The Android app (dev channel).** The home page's dev-channel section
  offers the Android app (arm64, Android 8.0 and later). It reaches a host
  over its built-in Tailscale: pair it from Settings › General › Remote
  access › Phone by scanning the QR code in the app.
- **Updates.** The Mac app updates through **Check for Updates…** (or the
  install line again); a host's updates show on Settings › General › Host. The per-version history is
  [upgrade](upgrade.md).

## Where to read next

- [Concepts and glossary](concepts.md) — every term, defined once.
- [The user guide](user-guide.md) — daily use: filing, submitting, watching,
  answering, closing.
- [Commands](reference/commands.md) — every `pf` command shape.
- [The install page](install.md) — the host-installed `pf` for a machine
  joining an existing team without the app.
