import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, openSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { authorizedCwd } from './config.ts';
import { HttpError } from './http.ts';
import type { Data } from './http.ts';
import { pfConfigEnvironment } from './pf-run.ts';

/** Terminals the whole workstation runs at once, for every login and page (two windows of four). */
export const maxWorkspaceShells = 8;
const maxInputBytes = 16 * 1024;
/** A terminal request body: one input chunk, JSON-escaped, and its channel. */
export const maxShellRequestBytes = 6 * maxInputBytes + 512;
const maxOutputBytes = 8 * 1024 * 1024;
const maxQueuedBytes = 256 * 1024;
const lifetimeMs = 60 * 60 * 1000;
const python = '/usr/bin/python3';
const bash = '/bin/bash';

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

def run(home):
    cols, rows = map(int, sys.argv[1:3])
    pid, master = pty.fork()
    if pid == 0:
        try:
            os.fchdir(3)
            os.close(3)
            resize(0, cols, rows)
            # The harness commands (pi, claude) are user installs in $HOME/.local/bin, as on the image's PATH;
            # pf's configuration variables pass through from this helper's environment.
            env = {
                'PATH': home + '/.local/bin:/usr/local/bin:/usr/bin:/bin', 'LANG': 'C.UTF-8',
                'TERM': 'xterm-256color', 'HOME': home, 'SHELL': '/bin/bash',
                'HISTFILE': '/dev/null', 'PS1': r'\w \$ ',
            }
            for key in ('XDG_CONFIG_HOME', 'POLYFORGE_DATA_DIR', 'PF_DAEMON_SOCKET'):
                if key in os.environ:
                    env[key] = os.environ[key]
            os.execve('/bin/bash', ['bash', '--noprofile', '--norc', '-i'], env)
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

sys.exit(run(sys.argv[3]))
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

type Shell = {
  token: string;
  /** The session directory it started in; undefined for HOME. */
  cwd?: string;
  child: ChildProcessByStdio<Writable, Readable, null>;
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
  /** The terminal stopped: told once, whatever stopped it. */
  end(): void;
};

/** Call only after the station's Host, Origin and owner-cookie checks. A
 * terminal starts in HOME, or in a stored session's directory when the page
 * names one. A login may run several, even for one session; the station caps
 * them per page stream (event-stream.ts) and here for the whole workstation.
 * Bash has the workstation account's
 * OS permissions, including access outside the initial cwd, and the service's
 * own HOME (on the state volume in the image), so dotfiles, git and ssh
 * configuration persist across terminals; history is never written. PATH
 * starts with ~/.local/bin, where the workstation installs pi and claude. */
export class WorkspaceShell {
  private readonly shells = new Map<string, Shell>();
  private closing = false;

  constructor(workspace: string, isActive: (token: string) => boolean) {
    this.workspace = workspace;
    this.active = isActive;
  }

  private readonly workspace: string;
  private readonly active: (token: string) => boolean;

  get busy(): boolean { return this.shells.size > 0; }

  /** The terminals running now, for every login (stopping ones not counted). */
  get running(): number {
    return [...this.shells.values()].filter(shell => !shell.stopping).length;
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

  /** Stops a terminal its page closed: no exit event. */
  stop(id: string): void {
    this.shells.get(id)?.stop();
  }

  /**
   * Starts a terminal in HOME, or in `sessionCwd` (a stored session's directory) when given; its events go to `sink`.
   * Returns the terminal's id.
   */
  open(sink: ShellSink, token: string, sessionCwd: string | undefined, dimensions: ReturnType<typeof shellSize>): string {
    this.authorize(token);
    this.revokeInactive();
    if (process.platform !== 'linux' || !existsSync(python) || !existsSync(bash)) {
      throw new HttpError(503, 'Linux terminal support is unavailable.');
    }
    if (this.shells.size >= maxWorkspaceShells) {
      throw new HttpError(429, `主机最多同时运行 ${maxWorkspaceShells} 个终端，请先关闭其他终端。`);
    }
    const home = homedir();
    const homeUnavailable = new HttpError(503, 'The workstation HOME is unavailable.');
    if (!isAbsolute(home)) throw homeUnavailable;
    const cwd = sessionCwd === undefined ? pin(home, homeUnavailable) : pinCwd(this.workspace, sessionCwd);
    const id = randomUUID();
    let child: Shell['child'];
    try {
      // A fresh allowlist for the supervisor as well as for Bash: service variables (PF_STATION_PASSWORD and the like),
      // auth tokens and agent sockets stay out. pf's own configuration comes in with the values the service's pf calls
      // use (pf-run.ts), so `pf --profile <cell>` in the terminal finds the host's Cells as the host does.
      const pfConfig = Object.fromEntries(pfConfigEnvironment.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
      child = spawn(python, ['-I', '-c', helper, String(dimensions.cols), String(dimensions.rows), home], {
        cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', ...pfConfig }, stdio: ['pipe', 'pipe', 'ignore', cwd],
      }) as Shell['child']; // The extra cwd descriptor falls outside Node's three-stream overloads.
    } finally {
      closeSync(cwd);
    }

    let outputBytes = 0;
    let force: ReturnType<typeof setTimeout> | undefined;
    let resolveDone!: () => void;
    const shell: Shell = {
      token, child, stopping: false, cwd: sessionCwd,
      done: new Promise<void>(resolve => { resolveDone = resolve; }),
      stop: (reason, code = null) => {
        if (shell.stopping) return;
        shell.stopping = true;
        clearTimeout(expiry);
        // Destroying the pipe drops queued input and delivers EOF to the helper.
        child.stdin.destroy();
        force = setTimeout(() => child.kill('SIGKILL'), 3_000);
        force.unref();
        if (reason && this.active(token)) sink.send({ type: 'exit', code, reason });
        sink.end();
      },
    };
    const expiry = setTimeout(() => shell.stop('timeout'), lifetimeMs);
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
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) return shell.stop('output-limit');
      // Bound each frame independently of Node's pipe read size.
      for (let start = 0; start < chunk.length; start += 8192) {
        if (!sink.send({ type: 'output', data: chunk.subarray(start, start + 8192).toString('base64') })) return shell.stop();
      }
      sink.throttle(child.stdout);
    });
    if (!sink.send({ type: 'ready' })) shell.stop();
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
