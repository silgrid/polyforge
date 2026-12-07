import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, openSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { authorizedCwd } from './config.ts';
import { relativeNames } from './files.ts';
import { HttpError } from './http.ts';
import type { Data } from './http.ts';
import { nodeCompileCacheEnv } from './compile-cache.ts';
import { miseEnv, shimmedPath } from './mise-shims.ts';
import { pfConfigEnvironment } from './station-pf.ts';
import { sessionMarker } from './preview.ts';

/** Terminals the whole workstation runs at once, for every login and page (two windows of four). */
export const maxWorkspaceShells = 8;
const maxInputBytes = 16 * 1024;
/** A terminal request body: one input chunk, JSON-escaped, and its channel. */
export const maxShellRequestBytes = 6 * maxInputBytes + 512;
const maxQueuedBytes = 256 * 1024;
/**
 * How long a terminal runs at most (owner ruling 12-02: 12 hours, for long builds). Its output has no total cap: the
 * page gets it throttled and the replay buffer keeps only the newest replayBytes.
 */
export const terminalLifetimeMs = 12 * 60 * 60 * 1000;
/**
 * How long a terminal no page holds keeps running for a page to attach it again (its stream dropped, the page reloaded, a
 * phone slept): 30 minutes, the same on a desktop and a phone (owner Q2, dev.30).
 */
export const detachedGraceMs = 30 * 60 * 1000;
/**
 * The newest output each terminal keeps for a page that attaches it: 1 MiB, the client's default scrollback (10 000
 * rows) at about 100 bytes a row. Kept for every terminal, held or not, so the workstation holds at most
 * maxWorkspaceShells × 1 MiB (8 MiB) of it; a page attaching from byte 0 gets at most 1 MiB (1.4 MiB as base64).
 */
export const replayBytes = 1024 * 1024;
const frameBytes = 8192;
const python = '/usr/bin/python3';
const bash = '/bin/bash';

/**
 * The terminal's rcfile, in place of ~/.bashrc (Bash runs with --rcfile; Debian's and Ubuntu's Bash read
 * /etc/bash.bashrc before it). Its own defaults first — a coloured prompt with the git branch, dircolors' colours for ls
 * and grep, history appended to ~/.bash_history — then the owner's ~/.bashrc, whose prompt and aliases win; last, PATH
 * and the mise variables the service set go back to the service's values (the shims first, mise-shims.ts). A hook the
 * owner's rc installs (mise activate's PROMPT_COMMAND) may still change PATH later; that is theirs.
 */
export const terminalRc = String.raw`__pf_service=$(declare -p PATH MISE_CONFIG_DIR MISE_DATA_DIR MISE_CACHE_DIR MISE_STATE_DIR MISE_TRUSTED_CONFIG_PATHS 2>/dev/null)
__pf_branch() { local b; b=$(git symbolic-ref --quiet --short HEAD 2>/dev/null); case $? in 0) ;; 1) b=$(git rev-parse --short HEAD 2>/dev/null) || return 0 ;; *) return 0 ;; esac; printf ' (%s)' "$b"; }
PS1='\[\e[1;34m\]\w\[\e[0;33m\]$(__pf_branch)\[\e[0m\] \$ '
command -v dircolors >/dev/null 2>&1 && eval "$(dircolors -b)"
alias ls='ls --color=auto' grep='grep --color=auto'
HISTFILE=~/.bash_history HISTCONTROL=ignoreboth HISTSIZE=10000 HISTFILESIZE=10000 PROMPT_COMMAND='history -a'
shopt -s histappend
[ -f ~/.bashrc ] && . ~/.bashrc
eval "$__pf_service"
unset __pf_service
exec 3<&-
`;

// The Linux helper owns the PTY, terminal size, and child reaping. Its stdin
// closes even if Node dies. Marking it as a subreaper gives it ownership of
// orphaned foreground/background jobs, including jobs in another process group.
const helper = String.raw`
import base64, ctypes, errno, fcntl, json, os, pty, selectors, signal, struct, sys, termios, time

if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
    raise OSError(ctypes.get_errno(), 'Cannot supervise terminal children')

def resize(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))

def write(fd, data):
    while data:
        data = data[os.write(fd, data):]

def reap_children():
    children = '/proc/self/task/%d/children' % os.getpid()
    until = time.monotonic() + 1
    while True:
        with open(children) as file:
            pids = [int(pid) for pid in file.read().split()]
        for pid in pids:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        try:
            while os.waitpid(-1, os.WNOHANG)[0]:
                pass
        except ChildProcessError:
            return
        if time.monotonic() >= until:
            return
        time.sleep(0.01)

def shell_exit(pid):
    # The kernel releases the PTY slave before the exiting shell becomes
    # waitable, so EOF on the master can arrive while waitpid still reports
    # nothing. A shell that keeps running without its terminal reports 0 and
    # is reaped afterwards.
    until = time.monotonic() + 1
    while True:
        ended, status = os.waitpid(pid, os.WNOHANG)
        if ended:
            return os.waitstatus_to_exitcode(status) % 256
        if time.monotonic() >= until:
            return 0
        time.sleep(0.01)

def run(home, path, rcfile):
    cols, rows = map(int, sys.argv[1:3])
    pid, master = pty.fork()
    if pid == 0:
        try:
            os.fchdir(3)
            os.close(3)
            resize(0, cols, rows)
            # PATH (built by the service): mise's shims, then the harness commands (pi, claude), user installs in
            # $HOME/.local/bin as on the image's PATH, then the system's. pf's configuration variables, mise's
            # directories and trusted workspace root, Node's compile cache for pf, and IS_SANDBOX (set on a host that runs as root, for Claude Code's bypass-permissions root
            # check) and PF_STATION_SESSION (the ports list's marker, terminal) pass through from this helper's environment.
            env = {
                'PATH': path, 'LANG': 'C.UTF-8', 'TERM': 'xterm-256color', 'COLORTERM': 'truecolor',
                'HOME': home, 'SHELL': '/bin/bash',
            }
            for key in ('XDG_CONFIG_HOME', 'POLYFORGE_DATA_DIR', 'PF_DAEMON_SOCKET', 'IS_SANDBOX', 'MISE_CONFIG_DIR',
                        'MISE_DATA_DIR', 'MISE_CACHE_DIR', 'MISE_STATE_DIR', 'MISE_TRUSTED_CONFIG_PATHS', 'NODE_COMPILE_CACHE',
                        'PF_STATION_SESSION'):
                if key in os.environ:
                    env[key] = os.environ[key]
            # The service's rcfile reaches Bash through a pipe on descriptor 3 (Bash reads it whole, then the rcfile
            # closes it), so nothing is written to disk and the owner's ~/.bashrc stays theirs.
            read_end, write_end = os.pipe()
            write(write_end, rcfile.encode())
            os.close(write_end)
            os.dup2(read_end, 3)
            if read_end != 3:
                os.close(read_end)
            os.set_inheritable(3, True)
            os.execve('/bin/bash', ['bash', '--noprofile', '--rcfile', '/dev/fd/3', '-i'], env)
        finally:
            os._exit(126)
    os.close(3)
    pending = b''
    to_pty = b''
    os.set_blocking(master, False)
    try:
        with selectors.DefaultSelector() as events:
            events.register(0, selectors.EVENT_READ)
            events.register(master, selectors.EVENT_READ)
            while True:
                terminal_output = False
                for key, mask in events.select(0.25):
                    if key.fd == 0:
                        chunk = os.read(0, 16384)
                        if not chunk:
                            return 0
                        pending += chunk
                        while b'\n' in pending:
                            line, pending = pending.split(b'\n', 1)
                            message = json.loads(line)
                            if message['type'] == 'input':
                                to_pty += base64.b64decode(message['data'])
                                if len(to_pty) > 65536:
                                    return 125
                            else:
                                resize(master, message['cols'], message['rows'])
                        if to_pty:
                            events.modify(master, selectors.EVENT_READ | selectors.EVENT_WRITE)
                    else:
                        if mask & selectors.EVENT_READ:
                            try:
                                data = os.read(master, 8192)
                            except BlockingIOError:
                                data = None
                            except OSError as error:
                                if error.errno != errno.EIO:
                                    raise
                                data = b''
                            if data == b'':
                                return shell_exit(pid)
                            if data:
                                terminal_output = True
                                write(1, data)
                        if mask & selectors.EVENT_WRITE and to_pty:
                            try:
                                to_pty = to_pty[os.write(master, to_pty):]
                            except BlockingIOError:
                                pass
                            if not to_pty:
                                events.modify(master, selectors.EVENT_READ)
                # Drain buffered output before testing for a shell that exited
                # while a background job retains the slave.
                if not terminal_output:
                    ended, status = os.waitpid(pid, os.WNOHANG)
                    if ended:
                        return os.waitstatus_to_exitcode(status) % 256
    finally:
        os.close(master)
        reap_children()

sys.exit(run(sys.argv[3], sys.argv[4], sys.argv[5]))
`;

export function shellSize(body: Data) {
  const { cols, rows } = body;
  if (typeof cols !== 'number' || !Number.isInteger(cols) || cols < 2 || cols > 400 ||
      typeof rows !== 'number' || !Number.isInteger(rows) || rows < 1 || rows > 200) {
    throw new HttpError(400, 'Invalid terminal dimensions.');
  }
  return { cols, rows };
}

/** A descriptor of `dir`, which must be a canonical path (no symlink anywhere) to a directory; else `refusal`. */
function pin(dir: string, refusal: HttpError): number {
  let fd: number | undefined;
  try {
    fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    if (readlinkSync(`/proc/self/fd/${fd}`) === dir) return fd;
  } catch { /* the directory may have been replaced after authorization */ }
  if (fd !== undefined) closeSync(fd);
  throw refusal;
}

/** The session's directory, inside the workspace. */
function pinCwd(workspace: string, path: string): number {
  const cwd = authorizedCwd(workspace, path);
  if (!cwd) throw new HttpError(403, 'Session directory must resolve inside the workstation workspace.');
  return pin(cwd, new HttpError(409, 'Session directory changed while opening the terminal.'));
}

/**
 * A descriptor of the folder `folder` (relative, already checked) below the held directory `fd`, which it takes over:
 * each level is opened by its held parent with O_NOFOLLOW, as the file routes walk, so no symlink is followed.
 */
function pinBelow(fd: number, folder: string): number {
  let current = fd;
  try {
    for (const name of folder.split('/')) {
      const next = openSync(`/proc/self/fd/${current}/${name}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      closeSync(current);
      current = next;
    }
    return current;
  } catch (error) {
    closeSync(current);
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') throw new HttpError(403, 'Cannot open the terminal in this folder.');
    throw new HttpError(404, 'Terminal folder not found.');
  }
}

/**
 * A terminal's newest output, at most `limit` bytes, and `total`, every byte it ever wrote: byte offsets count from the
 * terminal's start, so a page that knows how many bytes it has gets exactly what follows them.
 */
class OutputBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  total = 0;
  private readonly limit: number;
  constructor(limit: number) { this.limit = limit; }

  /** The offset of the oldest byte kept. */
  get start(): number { return this.total - this.size; }

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    this.total += chunk.length;
    while (this.size > this.limit) {
      const head = this.chunks[0];
      const excess = this.size - this.limit;
      if (head.length <= excess) {
        this.chunks.shift();
        this.size -= head.length;
        continue;
      }
      // A copy, so the cut chunk's memory goes; a replay starting at a line boundary within 4 KiB reads cleaner.
      const line = head.indexOf(0x0a, excess);
      const cut = line >= 0 && line - excess < 4096 ? line + 1 : excess;
      this.chunks[0] = Buffer.from(head.subarray(cut));
      this.size -= cut;
      if (!this.chunks[0].length) this.chunks.shift();
    }
  }

  /** The bytes kept from offset `from` (at least `start`) on. */
  from(from: number): Buffer {
    const all = Buffer.concat(this.chunks, this.size);
    return all.subarray(Math.max(0, from - this.start));
  }
}

type Shell = {
  token: string;
  /** The session directory it started in; undefined for the workspace root (openIn counts session directories only). */
  cwd?: string;
  child: ChildProcessByStdio<Writable, Readable, null>;
  /** The channel that holds it; undefined while detached. */
  sink?: ShellSink;
  /** Set while detached: stops it when no page attached it in time. */
  grace?: ReturnType<typeof setTimeout>;
  output: OutputBuffer;
  stop(reason?: string, code?: number | null): void;
  done: Promise<void>;
  stopping: boolean;
};

/** Where a terminal's events go: its channel on a page's event stream (event-stream.ts). */
export type ShellSink = {
  /** Writes one event; false once the stream is gone. */
  send(event: Data): boolean;
  /** Pauses `output` while the stream has too much unsent, until it drains. */
  throttle(output: Readable): void;
  /** The terminal left this channel: it stopped (told once, whatever stopped it) or another channel attached it. */
  end(): void;
};

/** Sends `data` as output events of at most `frameBytes` each, bounded independently of Node's pipe read size. */
function deliver(sink: ShellSink, data: Buffer): boolean {
  for (let start = 0; start < data.length; start += frameBytes) {
    if (!sink.send({ type: 'output', data: data.subarray(start, start + frameBytes).toString('base64') })) return false;
  }
  return true;
}

/** Call only after the station's Host, Origin and owner-cookie checks. A
 * terminal starts in the workspace root (PF_STATION_WORKSPACE, where every
 * workspace is), or in a stored session's directory when the page names one. A login may run several, even for one session; the station caps
 * them per page stream (event-stream.ts) and here for the whole workstation.
 * One channel holds a terminal at a time. When its stream drops the terminal
 * is detached: it keeps running and buffering its newest output for
 * `detachedGraceMs`, and a page of the same login may attach it again (the
 * last attach wins; the channel it leaves gets exit reason `moved`). A
 * terminal nobody attached in time is stopped; closing its channel, or naming
 * it in a close, stops it at once.
 * Bash has the workstation account's
 * OS permissions, including access outside the initial cwd, and the service's
 * own HOME (on the state volume in the image), so dotfiles, git and ssh
 * configuration persist across terminals, and so does history (~/.bash_history, terminalRc). PATH
 * starts with mise's shims (the owner's toolchains, mise-shims.ts), then
 * ~/.local/bin, where the workstation installs pi and claude. */
export class WorkspaceShell {
  private readonly shells = new Map<string, Shell>();
  private closing = false;

  constructor(workspace: string, isActive: (token: string) => boolean,
    limits: { detachedMs?: number; replayBytes?: number; lifetimeMs?: number } = {}) {
    this.workspace = workspace;
    this.active = isActive;
    this.detachedMs = limits.detachedMs ?? detachedGraceMs;
    this.replayBytes = limits.replayBytes ?? replayBytes;
    this.lifetimeMs = limits.lifetimeMs ?? terminalLifetimeMs;
  }

  private readonly workspace: string;
  private readonly active: (token: string) => boolean;
  private readonly detachedMs: number;
  private readonly replayBytes: number;
  private readonly lifetimeMs: number;

  get busy(): boolean { return this.shells.size > 0; }

  /** The terminals running now, for every login (stopping ones not counted). */
  get running(): number {
    return [...this.shells.values()].filter(shell => !shell.stopping).length;
  }

  /** The terminals running now that no page holds (their stream dropped): each stops unless one attaches it in time. */
  get detached(): number {
    return [...this.shells.values()].filter(shell => !shell.stopping && !shell.sink).length;
  }

  /** The terminals running now that started in `path` or below it (a workspace's delete waits for them). */
  openIn(path: string): number {
    return [...this.shells.values()].filter(shell => !shell.stopping && shell.cwd !== undefined &&
      (shell.cwd === path || shell.cwd.startsWith(`${path}/`))).length;
  }

  private authorize(token: string): void {
    if (!this.active(token)) throw new HttpError(401, 'Workstation login required.');
    if (this.closing) throw new HttpError(503, 'Workstation is shutting down.');
  }

  /** Terminal input (`{type:'input', data}`) or a new size (`{type:'resize', cols, rows}`). */
  write(id: string, token: string, body: Data): void {
    this.authorize(token);
    const shell = this.shells.get(id);
    if (!shell || shell.stopping || shell.token !== token) throw new HttpError(404, 'Terminal not found.');
    let message: Data;
    if (body.type === 'input' && typeof body.data === 'string' && body.data) {
      if (Buffer.byteLength(body.data) > maxInputBytes) throw new HttpError(413, 'Terminal input is too large.');
      message = { type: 'input', data: Buffer.from(body.data).toString('base64') };
    } else if (body.type === 'resize') {
      message = { type: 'resize', ...shellSize(body) };
    } else {
      throw new HttpError(400, 'Expected terminal input or resize.');
    }
    const frame = `${JSON.stringify(message)}\n`;
    if (shell.child.stdin.writableLength + Buffer.byteLength(frame) > maxQueuedBytes) {
      throw new HttpError(429, 'Terminal input is backed up.');
    }
    shell.child.stdin.write(frame);
  }

  /** Stops a terminal its page closed: no exit event. With `token`, only that login's terminal. */
  stop(id: string, token?: string): void {
    const shell = this.shells.get(id);
    if (shell && (token === undefined || shell.token === token)) shell.stop();
  }

  /** The stream of `sink` dropped: the terminal keeps running without a channel until one attaches it or the grace ends. */
  detach(id: string, sink: ShellSink): void {
    const shell = this.shells.get(id);
    if (shell && shell.sink === sink) this.release(shell);
  }

  private release(shell: Shell): void {
    if (shell.stopping) return;
    shell.sink = undefined;
    // Output a dropped stream paused would wait for a drain that never comes; the buffer takes it now.
    if (shell.child.stdout.isPaused()) shell.child.stdout.resume();
    clearTimeout(shell.grace);
    shell.grace = setTimeout(() => shell.stop('detached'), this.detachedMs);
    shell.grace.unref();
  }

  /**
   * Attaches terminal `id` of this login to `sink`, taking it from the channel that held it, if any (exit reason
   * `moved` there). `ready` names the offset of the first byte that follows: `since`, or the oldest byte still kept when
   * `since` is older, then the kept output from there and the live output.
   */
  attach(sink: ShellSink, token: string, id: string, since: unknown): void {
    this.authorize(token);
    const shell = this.shells.get(id);
    // The code tells a page that the terminal is gone (reaped, stopped, a restarted host) from a stream it lost.
    if (!shell || shell.stopping || shell.token !== token) throw new HttpError(404, 'Terminal not found.', { code: 'terminal-gone' });
    if (typeof since !== 'number' || !Number.isSafeInteger(since) || since < 0 || since > shell.output.total) {
      throw new HttpError(400, 'Invalid terminal output offset.');
    }
    const previous = shell.sink;
    shell.sink = undefined;
    if (previous) {
      previous.send({ type: 'exit', code: null, reason: 'moved' });
      previous.end();
    }
    clearTimeout(shell.grace);
    shell.grace = undefined;
    shell.sink = sink;
    const from = Math.max(since, shell.output.start);
    if (!sink.send({ type: 'ready', terminal: id, offset: from }) || !deliver(sink, shell.output.from(from))) return this.release(shell);
    sink.throttle(shell.child.stdout);
  }

  /**
   * Starts a terminal in the workspace root, or in `sessionCwd` (a stored session's directory) when given, or in its
   * folder `folder` (relative to it) when that is given too; its events go to `sink`. Returns the terminal's id. A root that is gone (or replaced) refuses it with 503, and the page's 「重新启动」
   * tries again; HOME stays the service's own either way.
   */
  open(sink: ShellSink, token: string, sessionCwd: string | undefined, dimensions: ReturnType<typeof shellSize>, folder?: string): string {
    this.authorize(token);
    if (folder !== undefined && (sessionCwd === undefined || !relativeNames(folder))) {
      throw new HttpError(400, 'Expected a folder relative to the session directory.');
    }
    this.revokeInactive();
    if (process.platform !== 'linux' || !existsSync(python) || !existsSync(bash)) {
      throw new HttpError(503, 'Linux terminal support is unavailable.');
    }
    if (this.shells.size >= maxWorkspaceShells) {
      const detached = [...this.shells.values()].filter(shell => !shell.stopping && !shell.sink).length;
      throw new HttpError(429, `主机最多同时运行 ${maxWorkspaceShells} 个终端，请先关闭其他终端。` +
        (detached ? `其中 ${detached} 个已断开连接，${this.detachedMs / 60_000} 分钟内没有页面接回会自动结束。` : ''));
    }
    const home = homedir();
    if (!isAbsolute(home)) throw new HttpError(503, 'The workstation HOME is unavailable.');
    const pinned = sessionCwd === undefined ? pin(this.workspace, new HttpError(503, '工作空间根目录不可用，终端未启动。'))
      : pinCwd(this.workspace, sessionCwd);
    const cwd = folder === undefined ? pinned : pinBelow(pinned, folder);
    const id = randomUUID();
    let child: Shell['child'];
    try {
      // A fresh allowlist for the supervisor as well as for Bash: service variables (PF_STATION_PASSWORD and the like),
      // auth tokens and agent sockets stay out. pf's own configuration comes in with the values the service's pf calls
      // use (station-pf.ts), so `pf --profile <cell>` in the terminal finds the host's Cells as the host does. A host that runs
      // as root has IS_SANDBOX=1 in its container environment; the terminal keeps it, as Claude Code's root check needs it.
      // mise's shims lead the PATH, its directories named so that pf's XDG_CONFIG_HOME does not move them, and the
      // workspace root is trusted so a workspace's .mise.toml applies (mise-shims.ts).
      const passed = Object.fromEntries([...pfConfigEnvironment, 'IS_SANDBOX'].flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
      const mise = miseEnv(process.env, home, this.workspace);
      const path = shimmedPath(`${home}/.local/bin:/usr/local/bin:/usr/bin:/bin`, join(mise.MISE_DATA_DIR, 'shims'));
      // `pf` in the terminal starts from Node's compile cache, the one the station's step agents use (compile-cache.ts).
      // PF_STATION_SESSION=terminal (preview.ts sessionMarker): 端口 names the terminal for a server started there.
      child = spawn(python, ['-I', '-c', helper, String(dimensions.cols), String(dimensions.rows), home, path, terminalRc], {
        cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', ...passed, ...mise, ...nodeCompileCacheEnv(), [sessionMarker]: 'terminal' },
        stdio: ['pipe', 'pipe', 'ignore', cwd],
      }) as Shell['child']; // The extra cwd descriptor falls outside Node's three-stream overloads.
    } finally {
      closeSync(cwd);
    }

    let force: ReturnType<typeof setTimeout> | undefined;
    let resolveDone!: () => void;
    const shell: Shell = {
      token, child, sink, stopping: false, cwd: sessionCwd && folder ? join(sessionCwd, folder) : sessionCwd, output: new OutputBuffer(this.replayBytes),
      done: new Promise<void>(resolve => { resolveDone = resolve; }),
      stop: (reason, code = null) => {
        if (shell.stopping) return;
        shell.stopping = true;
        clearTimeout(expiry);
        clearTimeout(shell.grace);
        // Destroying the pipe drops queued input and delivers EOF to the helper.
        child.stdin.destroy();
        force = setTimeout(() => child.kill('SIGKILL'), 3_000);
        force.unref();
        const holder = shell.sink;
        shell.sink = undefined;
        if (reason && holder && this.active(token)) holder.send({ type: 'exit', code, reason });
        holder?.end();
      },
    };
    const expiry = setTimeout(() => shell.stop('timeout'), this.lifetimeMs);
    expiry.unref();
    this.shells.set(id, shell);
    child.stdin.on('error', () => shell.stop('failed'));
    child.stdout.on('error', () => shell.stop('failed'));
    child.on('error', () => shell.stop('failed'));
    child.once('close', (code, signal) => {
      shell.stop(code === 125 || code === 126 || signal ? 'failed' : 'exited', code);
      clearTimeout(force);
      this.shells.delete(id);
      resolveDone();
    });
    child.stdout.on('data', (chunk: Buffer) => {
      if (shell.stopping) return;
      shell.output.push(chunk);
      const holder = shell.sink;
      if (!holder) return;
      // A stream that cannot take it is gone or about to be cut: the terminal waits for a page to attach it again.
      if (!deliver(holder, chunk)) return this.release(shell);
      holder.throttle(child.stdout);
    });
    if (!sink.send({ type: 'ready', terminal: id, offset: 0 })) this.release(shell);
    return id;
  }

  revokeInactive(): void {
    for (const shell of this.shells.values()) if (!this.active(shell.token)) shell.stop();
  }

  /**
   * Stops every terminal before a workstation update (exit reason `update`) and resolves once their processes are
   * gone, so the update's maintenance lease no longer finds one. Returns how many were running.
   */
  async closeAll(): Promise<number> {
    const current = [...this.shells.values()];
    const running = current.filter(shell => !shell.stopping).length;
    for (const shell of current) shell.stop('update');
    await Promise.all(current.map(shell => shell.done));
    return running;
  }

  async close(): Promise<void> {
    this.closing = true;
    const current = [...this.shells.values()];
    for (const shell of current) shell.stop('shutdown');
    await Promise.all(current.map(shell => shell.done));
  }
}
