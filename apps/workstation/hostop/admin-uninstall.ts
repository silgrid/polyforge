import type { Account } from './linux.ts';

export const adminDir = '/var/lib/polyforge/host-admin';
export const adminHelper = `${adminDir}/uninstall`;
export const adminLock = `${adminDir}/lock`;
export const adminJournal = `${adminDir}/uninstall.json`;

type UnitTexts = { hub: string; station: string; sudoers: string };

export function adminUninstallScript(account: Account, spec: UnitTexts, remote: boolean) {
  const binding = { uid: account.uid, name: account.name, home: account.home, remote,
    hub: spec.hub, station: spec.station, sudoers: spec.sudoers };
  return `#!/usr/bin/python3 -I\n${imports}\nROOT = ${JSON.stringify(adminDir)}\nBOUND = json.loads(${JSON.stringify(JSON.stringify(binding))})\n${program}`;
}

export async function ensureAdminHelper(account: Account, spec: UnitTexts, remote: boolean, preexistingSetup: boolean,
  io: { matches(text: string): boolean; create(text: string): Promise<void> }) {
  const text = adminUninstallScript(account, spec, remote);
  if (io.matches(text)) return true;
  if (preexistingSetup) return false;
  await io.create(text);
  return true;
}

const imports = 'import fcntl, json, os, pwd, re, stat, subprocess, sys, tempfile';
const program = String.raw`
UNITS = {'polyforge-station.service': BOUND['station'], 'polyforge-aihub.service': BOUND['hub']}
UNIT_DIR = '/etc/systemd/system'
SUDOERS = '/etc/sudoers.d/polyforge'
LOCK = ROOT + '/lock'
JOURNAL = ROOT + '/uninstall.json'
SYSTEMCTL = '/usr/bin/systemctl'
TAILSCALE = '/usr/bin/tailscale'
STEPS = ('stop', 'disable', 'unlink', 'reload', 'serve', 'sudoers', 'done')
LOCK_FD = ()

class Refused(Exception):
    pass

def require(ok, code):
    if not ok:
        raise Refused(code)

def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)

def secure_dir(path):
    while True:
        info = os.lstat(path)
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022, 'system-path')
        if path == '/':
            return
        path = os.path.dirname(path)

def secure_fd(fd, mode):
    info = os.fstat(fd)
    require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
            and stat.S_IMODE(info.st_mode) == mode, 'system-file')

def read_file(path, mode):
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return None
    require(stat.S_ISREG(info.st_mode), 'system-file')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        secure_fd(fd, mode)
        content = stream.read(16385)
    require(len(content) <= 16384, 'system-file')
    return content

def exact(path, text, mode, allow_absent=False):
    found = read_file(path, mode)
    if found is None and allow_absent:
        return False
    require(found == text.encode(), 'system-file')
    return True

def sync_record(record):
    fd, tmp = tempfile.mkstemp(prefix='.uninstall-', dir=ROOT)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(json.dumps(record, sort_keys=True).encode())
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, JOURNAL)
        sync_dir(ROOT)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)

def journal():
    raw = read_file(JOURNAL, 0o600)
    if raw is None:
        return None
    record = json.loads(raw)
    require(isinstance(record, dict) and set(record) == {'token', 'step', 'serve'}
            and isinstance(record['token'], str) and re.fullmatch(r'[0-9a-f]{32}', record['token'])
            and record['step'] in STEPS, 'journal')
    return record

def require_account():
    for account in (pwd.getpwnam(BOUND['name']), pwd.getpwuid(BOUND['uid'])):
        require((account.pw_name, account.pw_uid, account.pw_dir) == (BOUND['name'], BOUND['uid'], BOUND['home']), 'account')
    require(BOUND['uid'] > 0 and os.environ.get('SUDO_UID') == str(BOUND['uid'])
            and os.environ.get('SUDO_USER') == BOUND['name'], 'account')

def command(binary, *args, missing=False):
    secure_dir(os.path.dirname(binary))
    info = os.lstat(binary)
    require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022, 'system-tool')
    result = subprocess.run([binary, *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            cwd='/', env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'HOME': '/', 'LANG': 'C.UTF-8'},
                            pass_fds=LOCK_FD, timeout=120)
    require(result.returncode == 0 or missing and result.returncode == 1, 'system-command')
    require(len(result.stdout) <= 524288, 'system-output')
    return result.stdout.decode()

def unit_status(name, missing=False):
    keys = 'Id,Names,User,LoadState,FragmentPath,DropInPaths,ActiveState,UnitFileState,NeedDaemonReload'
    text = command(SYSTEMCTL, 'show', '--all', '--property=' + keys, name, missing=missing)
    values = {}
    for line in text.splitlines():
        key, sep, value = line.partition('=')
        require(sep and key not in values, 'unit-status')
        values[key] = value
    return values

def loaded(name):
    props = unit_status(name)
    require(props.get('Id') == name and props.get('Names') == name and props.get('User') == BOUND['name']
            and props.get('LoadState') == 'loaded' and props.get('FragmentPath') == UNIT_DIR + '/' + name
            and props.get('DropInPaths') == '' and props.get('NeedDaemonReload') == 'no'
            and props.get('UnitFileState') in ('enabled', 'disabled'), 'unit-provenance')
    return props

def removed():
    for name in UNITS:
        require(read_file(UNIT_DIR + '/' + name, 0o644) is None, 'unit-remaining')
        props = unit_status(name, missing=True)
        require(props.get('LoadState') == 'not-found' and props.get('ActiveState') == 'inactive'
                and props.get('FragmentPath') == '' and props.get('DropInPaths') == '', 'unit-remaining')

def serve_config():
    config = json.loads(command(TAILSCALE, 'serve', 'status', '--json'))
    if config is None:
        return {}
    require(isinstance(config, dict) and all(config.get(key) is None or isinstance(config[key], dict)
            for key in ('TCP', 'Web', 'AllowFunnel')), 'serve-status')
    return config

def route(config, dns, external, local):
    key, suffix = str(external), ':' + str(external)
    expected = dns + suffix
    web = {k: v for k, v in (config.get('Web') or {}).items() if k.endswith(suffix)}
    tcp = config.get('TCP') or {}
    require(not any(k.endswith(suffix) and allowed for k, allowed in (config.get('AllowFunnel') or {}).items()), 'serve-provenance')
    require(not set(config) - {'TCP', 'Web', 'AllowFunnel'}, 'serve-provenance')
    if key not in tcp and not web:
        return False
    require(type(tcp.get(key)) is dict and set(tcp[key]) == {'HTTPS'} and tcp[key]['HTTPS'] is True and web == {
        expected: {'Handlers': {'/': {'Proxy': 'http://127.0.0.1:' + str(local)}}}
    }, 'serve-provenance')
    return True

def endpoint(proof, remove=False, absent=False):
    if not BOUND['remote']:
        require(proof is None, 'serve-proof')
        return
    require(isinstance(proof, dict) and set(proof) == {'id', 'dns', 'port'}, 'serve-proof')
    dns, port = proof['dns'], proof['port']
    require(isinstance(proof['id'], str) and bool(proof['id']) and isinstance(dns, str)
            and re.fullmatch(r'(?:[a-z0-9-]+\.){2,}ts\.net', dns)
            and type(port) is int and 1024 <= port <= 65534 and port not in (8419, 8420), 'serve-proof')
    for external, local in ((443, port), (8443, port + 1)):
        status = json.loads(command(TAILSCALE, 'status', '--json'))
        identity = status['Self']
        require(status['BackendState'] == 'Running' and identity['ID'] == proof['id']
                and identity['DNSName'].removesuffix('.') == dns, 'serve-node')
        if route(serve_config(), dns, external, local):
            require(not absent, 'serve-remaining')
            if remove:
                command(TAILSCALE, 'serve', '--bg', '--https=' + str(external), 'off')
                require(not route(serve_config(), dns, external, local), 'serve-remaining')

def coordination(_token):
    # A user-writable journal cannot authorize root, and Serve read/off needs an exclusive writer or CAS.
    raise Refused('coordination-unavailable')

def apply(token, proof):
    seen = journal()
    if seen is None:
        for name, text in UNITS.items():
            exact(UNIT_DIR + '/' + name, text, 0o644)
            loaded(name)
        exact(SUDOERS, BOUND['sudoers'], 0o440)
        endpoint(proof)
        sync_record({'token': token, 'step': STEPS[0], 'serve': proof})
        cursor = 0
    else:
        require(seen['token'] == token and seen['serve'] == proof, 'operation-mismatch')
        cursor = STEPS.index(seen['step'])
    for index in range(cursor, len(STEPS) - 1):
        step = STEPS[index]
        require_account()
        exact(SUDOERS, BOUND['sudoers'], 0o440, allow_absent=step == 'sudoers')
        if step in ('stop', 'disable', 'unlink'):
            checked = []
            for name, text in UNITS.items():
                path = UNIT_DIR + '/' + name
                if not exact(path, text, 0o644, allow_absent=step == 'unlink'):
                    continue
                props = loaded(name)
                if step != 'stop':
                    require(props.get('ActiveState') == 'inactive', 'unit-running')
                if step == 'unlink':
                    require(props.get('UnitFileState') == 'disabled', 'unit-enabled')
                checked.append((name, text, path))
            for name, text, path in checked:
                exact(path, text, 0o644)
                props = loaded(name)
                if step == 'stop':
                    command(SYSTEMCTL, 'stop', name)
                    require(loaded(name).get('ActiveState') == 'inactive', 'unit-running')
                else:
                    require(props.get('ActiveState') == 'inactive', 'unit-running')
                    if step == 'disable':
                        command(SYSTEMCTL, '--no-reload', 'disable', name)
                        props = loaded(name)
                    require(props.get('UnitFileState') == 'disabled' and props.get('ActiveState') == 'inactive', 'unit-enabled')
                    if step == 'unlink':
                        os.unlink(path)
            if step == 'unlink':
                sync_dir(UNIT_DIR)
        elif step == 'reload':
            for name in UNITS:
                require(read_file(UNIT_DIR + '/' + name, 0o644) is None, 'unit-remaining')
            command(SYSTEMCTL, 'daemon-reload')
            removed()
        elif step == 'serve':
            removed()
            endpoint(proof, remove=True)
        elif step == 'sudoers':
            removed()
            if exact(SUDOERS, BOUND['sudoers'], 0o440, allow_absent=True):
                os.unlink(SUDOERS)
            sync_dir(os.path.dirname(SUDOERS))
        sync_record({'token': token, 'step': STEPS[index + 1], 'serve': proof})

def complete(token):
    require_account()
    record = journal()
    require(record is not None and record['token'] == token and record['step'] == 'done', 'not-completed')
    removed()
    require(read_file(SUDOERS, 0o440) is None, 'sudoers-remaining')
    endpoint(record['serve'], absent=True)
    sync_dir(ROOT)
    print('polyforge-root-uninstall-completed:' + token, flush=True)

def main():
    global LOCK_FD
    with open(os.devnull, 'rb') as empty:
        os.dup2(empty.fileno(), 0)
    require(os.getuid() == os.geteuid() == 0, 'root-required')
    require(len(sys.argv) == 3 and sys.argv[1] in ('apply', 'status')
            and re.fullmatch(r'[0-9a-f]{32}', sys.argv[2]), 'arguments')
    secure_dir(ROOT)
    require(stat.S_IMODE(os.lstat(ROOT).st_mode) == 0o700 and sys.argv[0] == ROOT + '/uninstall', 'system-path')
    secure_dir(UNIT_DIR)
    secure_dir(os.path.dirname(SUDOERS))
    require_account()
    fd = os.open(LOCK, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        secure_fd(fd, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # Keep the exclusion until a system child exits even if this process is killed.
        LOCK_FD = (fd,)
        token = sys.argv[2]
        record = journal()
        if sys.argv[1] == 'apply' and not (record and record['token'] == token and record['step'] == 'done'):
            proof = coordination(token)
            apply(token, proof)
        complete(token)
    finally:
        LOCK_FD = ()
        os.close(fd)

if __name__ == '__main__':
    try:
        main()
    except Refused as error:
        sys.exit('polyforge-root-uninstall: ' + str(error))
    except (Exception, KeyboardInterrupt):
        sys.exit('polyforge-root-uninstall: incomplete')
`;
