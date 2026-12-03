"""Handle one project file operation supplied by a trusted runtime adapter.

This worker is the only path policy of the restricted file tools (Pi's extension and Claude's broker): `--check`
applies it to a request without opening anything."""

import ctypes
import errno
import json
import os
import platform
import re
import secrets
import stat
import sys
from contextlib import contextmanager

LIMIT = 8192
MAX_WRITE_BYTES = 65536
PATH_LIMIT = 512
CONTROL = re.compile(r"[\x00-\x1f\x7f\\]")
RESERVED = {'.git', '.claude', '.claude.json', '.pi', '.polyforge', '.mcp.json'}
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
LIBC = ctypes.CDLL(None, use_errno=True)
READ = (1 << 2) | (1 << 3)
WRITE = sum(1 << bit for bit in (1, 4, 5, 7, 8, 13, 14))
LANDLOCK_CREATE = 444
LANDLOCK_ADD = 445
LANDLOCK_RESTRICT = 446


class Ruleset(ctypes.Structure):
    _fields_ = [('fs', ctypes.c_uint64)]


class PathBeneath(ctypes.Structure):
    _pack_ = 1
    _fields_ = [('access', ctypes.c_uint64), ('parent', ctypes.c_int32)]


class Filter(ctypes.Structure):
    _fields_ = [('code', ctypes.c_ushort), ('jt', ctypes.c_ubyte), ('jf', ctypes.c_ubyte), ('value', ctypes.c_uint32)]


class Program(ctypes.Structure):
    _fields_ = [('length', ctypes.c_ushort), ('filter', ctypes.POINTER(Filter))]


def checked(result):
    if result < 0:
        raise OSError(ctypes.get_errno(), 'sandbox syscall failed')
    return result


def restrict(rootfd, writable):
    # The caller must pass only ordinary stdio. The worker never receives a provider socket.
    architecture, blocked = {
        'x86_64': (0xc000003e, [41, 53, 59, 322, 425]),
        'aarch64': (0xc00000b7, [198, 199, 221, 281, 425]),
    }[platform.machine()]
    abi = checked(LIBC.syscall(LANDLOCK_CREATE, 0, 0, 1))
    if abi < 3:
        raise RuntimeError('Landlock ABI 3 is required.')
    filesystem = Ruleset((1 << (16 if abi >= 5 else 15)) - 1)
    fd = checked(LIBC.syscall(LANDLOCK_CREATE, ctypes.byref(filesystem), ctypes.sizeof(filesystem), 0))
    try:
        rule = PathBeneath(READ | (WRITE if writable else 0), rootfd)
        checked(LIBC.syscall(LANDLOCK_ADD, fd, 1, ctypes.byref(rule), 0))
        checked(LIBC.prctl(38, 1, 0, 0, 0))  # PR_SET_NO_NEW_PRIVS
        checked(LIBC.syscall(LANDLOCK_RESTRICT, fd, 0))
    finally:
        os.close(fd)

    # Block socket creation, exec and io_uring in the file-only worker.
    denied = Filter(0x06, 0, 0, 0x00050000 | errno.EACCES)
    code = [Filter(0x20, 0, 0, 4), Filter(0x15, 1, 0, architecture), Filter(0x06, 0, 0, 0x80000000),
            Filter(0x20, 0, 0, 0), Filter(0x45, 0, 1, 0x40000000), denied]
    for number in blocked:
        code.extend([Filter(0x15, 0, 1, number), denied])
    code.append(Filter(0x06, 0, 0, 0x7fff0000))
    array = (Filter * len(code))(*code)
    checked(LIBC.prctl(22, 2, ctypes.byref(Program(len(code), array))))  # PR_SET_SECCOMP


def components(path, allow_root=False):
    if allow_root and path == '.':
        return []
    if not isinstance(path, str) or len(path.encode()) > PATH_LIMIT or CONTROL.search(path):
        raise ValueError('Use a project-relative path.')
    parts = path.split('/')
    if any(not part or part in ('.', '..') or part in RESERVED for part in parts):
        raise ValueError('Use a project-relative path outside reserved configuration paths.')
    return parts


@contextmanager
def directory(rootfd, parts):
    handle = os.dup(rootfd)
    try:
        device = os.fstat(rootfd).st_dev
        for part in parts:
            new_handle = os.open(part, DIRECTORY_FLAGS, dir_fd=handle)
            os.close(handle)
            handle = new_handle
            if os.fstat(handle).st_dev != device:
                raise ValueError('Cross-device paths are blocked.')
        yield handle
    finally:
        os.close(handle)


def allowed_file(info, parentfd):
    return stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_dev == os.fstat(parentfd).st_dev


def read_file(parentfd, name):
    inspected = os.stat(name, dir_fd=parentfd, follow_symlinks=False)
    if not allowed_file(inspected, parentfd):
        raise ValueError('Only regular single-link project files can be read.')
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=parentfd)
    with os.fdopen(fd, 'rb') as file:
        info = os.fstat(file.fileno())
        if not allowed_file(info, parentfd) or info.st_ino != inspected.st_ino:
            raise ValueError('The file changed while opening.')
        data = file.read(LIMIT + 1)
    text = data[:LIMIT].decode('utf-8', errors='replace')
    return text + ('\n[truncated]' if len(data) > LIMIT else '')


def write_file(parentfd, name, text):
    try:
        info = os.stat(name, dir_fd=parentfd, follow_symlinks=False)
        if not allowed_file(info, parentfd):
            raise ValueError('Only regular single-link project files can be replaced.')
    except FileNotFoundError:
        info = None
    temporary = '.polyforge-write-' + secrets.token_hex(16)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open(temporary, flags, 0o600, dir_fd=parentfd)
    try:
        with os.fdopen(fd, 'wb') as file:
            file.write(text)
            if info:
                os.fchmod(file.fileno(), stat.S_IMODE(info.st_mode) & 0o777)
        # Replacing the name never writes through a hardlink or symlink that races the rename.
        os.replace(temporary, name, src_dir_fd=parentfd, dst_dir_fd=parentfd)
    finally:
        try:
            os.unlink(temporary, dir_fd=parentfd)
        except FileNotFoundError:
            pass
    return 'Project file written.'


def list_directory(fd):
    clean = []
    with os.scandir(fd) as items:
        for index, item in enumerate(items):
            if index >= 200:
                clean.append('[truncated]')
                break
            if item.name.startswith('.') or CONTROL.search(item.name) or item.is_symlink():
                continue
            if item.is_dir(follow_symlinks=False):
                clean.append(item.name + '/')
            elif item.is_file(follow_symlinks=False) and item.stat(follow_symlinks=False).st_nlink == 1:
                clean.append(item.name)
    return '\n'.join(clean)[:LIMIT]


def open_root(path):
    if not os.path.isabs(path):
        raise ValueError('Expected an authorized absolute project path.')
    fd = os.open(path, DIRECTORY_FLAGS)
    try:
        if os.readlink('/proc/self/fd/' + str(fd)) != path:
            raise ValueError('The project directory changed while opening.')
        return fd
    except BaseException:
        os.close(fd)
        raise


def parse_request(profile):
    if profile not in ('read-only', 'workspace'):
        raise ValueError('Invalid file worker profile.')
    raw = sys.stdin.buffer.read(512 * 1024 + 1)
    if len(raw) > 512 * 1024:
        raise ValueError('The file request exceeds the size limit.')
    request = json.loads(raw)
    if not isinstance(request, dict) or request.get('operation') not in ('read', 'write', 'list'):
        raise ValueError('Unsupported file operation.')
    operation = request['operation']
    parts = components(request.get('path'), allow_root=operation == 'list')
    if operation != 'write':
        return operation, parts, None
    if profile != 'workspace':
        raise ValueError('File writes are disabled in this profile.')
    if not isinstance(request.get('text'), str):
        raise ValueError('Expected text.')
    text = request['text'].encode()
    if len(text) > MAX_WRITE_BYTES:
        raise ValueError('The text exceeds the file-write limit.')
    return operation, parts, text


def main():
    if sys.argv[1:] == ['--probe']:
        root = open_root(os.getcwd())
        try:
            restrict(root, False)
        finally:
            os.close(root)
        return 'available'
    if sys.argv[1:2] == ['--check'] and len(sys.argv) == 3:
        parse_request(sys.argv[2])
        return 'allowed'
    root, profile = sys.argv[1:]
    operation, parts, text = parse_request(profile)
    rootfd = open_root(root)
    try:
        restrict(rootfd, operation == 'write')
        with directory(rootfd, parts if operation == 'list' else parts[:-1]) as parent:
            if operation == 'list':
                return list_directory(parent)
            if operation == 'read':
                return read_file(parent, parts[-1])
            return write_file(parent, parts[-1], text)
    finally:
        os.close(rootfd)


try:
    print(json.dumps({'ok': True, 'text': main()}, ensure_ascii=True))
except (TypeError, ValueError) as error:
    print(json.dumps({'ok': False, 'error': str(error) if not isinstance(error, json.JSONDecodeError) else 'Invalid file request.'}))
except (KeyError, RuntimeError, OSError):
    print(json.dumps({'ok': False, 'error': 'The isolated file operation was refused or unavailable.'}))
