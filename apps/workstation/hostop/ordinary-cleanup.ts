// Both cleanup paths use the same fixed filesystem operation without needing the installed runtime.
export const ordinaryCleanup = String.raw`
import fcntl, json, os, pwd, re, shutil, stat, sys
from datetime import datetime, timezone

uid, home, *operation = sys.argv[1:]
uid = int(uid)
if uid <= 0 or os.getuid() != uid or os.geteuid() != uid or not home.startswith('/') or home == '/' or os.path.normpath(home) != home or (operation and pwd.getpwuid(uid).pw_dir != home):
    sys.exit(1)

install = home + '/.local/lib/polyforge'
entry = home + '/.local/bin/pf'
host = home + '/.local/state/polyforge/station/host'

def sync(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)

def directory(path):
    while True:
        info = os.lstat(path)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != uid or info.st_mode & 0o022:
            raise ValueError('invalid directory')
        if path == home:
            break
        path = os.path.dirname(path)

def cleanup():
    directory(home)
    if os.path.realpath(home) != home:
        raise ValueError('invalid home')
    for path in (install, os.path.dirname(entry)):
        parent = path
        while not os.path.lexists(parent):
            parent = os.path.dirname(parent)
        directory(parent)
    if os.path.lexists(entry):
        info = os.lstat(entry)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != uid or info.st_mode & 0o022 or not info.st_mode & 0o111:
            raise ValueError('invalid wrapper')
        with open(entry, 'rb') as f:
            if f.read() != ('#!/bin/sh\nexec ' + install + '/current/bin/pf "$@"\n').encode():
                raise ValueError('invalid wrapper')
    if not os.path.lexists(entry) and not os.path.lexists(install):
        return
    with open('/proc/self/mountinfo') as mounts:
        for line in mounts:
            mount = re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), line.split()[4])
            if (mount in (install, entry) or mount.startswith(install + '/') or
                (mount.startswith(home + '/') and any(p.startswith(mount + '/') for p in (install, entry)))):
                raise ValueError('mounted installation')
    if os.path.lexists(entry):
        os.unlink(entry)
        sync(os.path.dirname(entry))
    if os.path.lexists(install):
        shutil.rmtree(install)
        sync(os.path.dirname(install))

def resume_cleanup():
    (op,) = operation
    if not re.fullmatch('[a-f0-9]{32}', op):
        raise ValueError('invalid operation')
    if os.path.realpath(home) != home:
        raise ValueError('invalid home')
    directory(host + '/ops')
    # Use the same lock and active cursor as the Node transaction; this path cannot enter system teardown.
    with open(host + '/host-op.lock', 'r+') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        active = host + '/host-op.json'
        with open(active) as f:
            state = json.load(f)
        if (state['v'], state['id'], state['kind'], state['step'], state['phase'], state.get('requestsClosed')) != (1, op, 'uninstall', 'ordinary-cleanup', 'running', True):
            raise ValueError('not a cleanup operation')
        event_path = host + '/ops/' + op + '.jsonl'
        with open(event_path, 'rb') as f:
            data = f.read()
        end = data.rfind(b'\n') + 1
        last = json.loads(data[:end].splitlines()[-1])
        if last['attempt'] != state['attempt'] or last['ev'] in ('rolled-back', 'failed'):
            raise ValueError('operation already terminal or changed')
        with open('/proc/sys/kernel/random/boot_id') as f:
            boot = f.read().strip()
        if state['bootId'] == boot:
            try:
                with open(f"/proc/{int(state['pid'])}/stat") as f:
                    fields = f.read().rsplit(') ', 1)[1].split()
                if state['pidStart'] == fields[19] and fields[0] not in ('Z', 'X'):
                    raise ValueError('operation still running')
            except FileNotFoundError:
                try:
                    os.kill(int(state['pid']), 0)
                except ProcessLookupError:
                    pass
                else:
                    raise ValueError('cannot verify operation owner')
        if last['ev'] != 'committed':
            with open('/proc/self/stat') as f:
                start = f.read().rsplit(') ', 1)[1].split()[19]
            state.update(pid=os.getpid(), pidStart=start, bootId=boot)
            with open(active + '.tmp', 'w') as f:
                json.dump(state, f)
                f.flush()
                os.fsync(f.fileno())
            os.replace(active + '.tmp', active)
            sync(host)
            fcntl.flock(lock, fcntl.LOCK_UN)
            cleanup()
            fcntl.flock(lock, fcntl.LOCK_EX)
            with open(active) as f:
                if json.load(f) != state:
                    raise ValueError('operation ownership lost')
        with open(event_path, 'r+b') as f:
            if last['ev'] != 'committed':
                f.seek(end)
                f.truncate()
                f.write((json.dumps(dict(t=datetime.now(timezone.utc).isoformat(), attempt=state['attempt'],
                    step='ordinary-cleanup', ev='committed')) + '\n').encode())
            f.flush()
            os.fsync(f.fileno())
        sync(host + '/ops')
        os.replace(active, host + '/host-op.last.json')
        sync(host)

try:
    resume_cleanup() if operation else cleanup()
except (OSError, ValueError, KeyError, IndexError):
    sys.exit(1)
`;
