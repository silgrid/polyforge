import type { HostOpTransport } from './hostop-transport.ts';

export const setupUnits = ['polyforge-aihub.service', 'polyforge-station.service'] as const;
const systemUnitDir = '/etc/systemd/system';
const sudoers = '/etc/sudoers.d/polyforge';
const properties = ['Id', 'LoadState', 'ActiveState', 'FragmentPath', 'User', 'DropInPaths', 'UnitFileState', 'NeedDaemonReload'] as const;
type FileStatus = 'regular' | 'absent' | 'conflict' | 'unreadable';
const fileStatus = (value: unknown): value is FileStatus => value === 'regular' || value === 'absent' || value === 'conflict' || value === 'unreadable';

// Files are observed independently of systemd's cached state. Never read or return file contents.
const inspectFiles = String.raw`
import json, os, stat, sys

def inspect(path, mode):
    parent = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    try:
        parts = path.split("/")[1:]
        for part in parts[:-1]:
            current = os.fstat(parent)
            if current.st_uid != 0 or current.st_mode & 0o022:
                return "conflict"
            info = os.stat(part, dir_fd=parent, follow_symlinks=False)
            if not stat.S_ISDIR(info.st_mode):
                return "conflict"
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            os.close(parent)
            parent = child
        current = os.fstat(parent)
        if current.st_uid != 0 or current.st_mode & 0o022:
            return "conflict"
        name = parts[-1]
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != mode or not info.st_size:
            return "conflict"
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        try:
            actual = os.fstat(fd)
            def attributes(st):
                return st.st_dev, st.st_ino, st.st_mode, st.st_uid, st.st_nlink, st.st_size
            if attributes(actual) != attributes(info):
                return "conflict"
        finally:
            os.close(fd)
        return "regular"
    except FileNotFoundError:
        return "absent"
    except OSError:
        return "unreadable"
    finally:
        os.close(parent)

uid = int(sys.argv[1])
if uid <= 0 or os.getuid() != uid or os.geteuid() != uid:
    sys.exit(1)
print(json.dumps([inspect(path, mode) for path, mode in zip(sys.argv[2:], (0o644, 0o644, 0o440))]))
`;

function managerState(reply: Awaited<ReturnType<HostOpTransport['exec']>>, unit: typeof setupUnits[number], user: string) {
  const { code, stdout, stderr } = reply;
  if ((code !== 0 && code !== 1) || stderr || stdout.length > 2048) return 'unavailable';
  const fields = new Map<string, string>();
  for (const line of stdout.replace(/\n$/, '').split('\n')) {
    const match = /^([A-Za-z]+)=([^\x00-\x1f\x7f]*)$/.exec(line);
    if (!match || fields.has(match[1]!) || !properties.some(name => name === match[1])) return 'unavailable';
    fields.set(match[1]!, match[2]!);
  }
  const get = (name: typeof properties[number]) => fields.get(name);
  if (fields.size !== properties.length || get('Id') !== unit) return 'unavailable';
  if (get('LoadState') === 'not-found' && get('ActiveState') === 'inactive' && get('FragmentPath') === '' && get('User') === '' &&
      get('DropInPaths') === '' && get('UnitFileState') === '' && get('NeedDaemonReload') === 'no') return 'absent';
  if (code === 0 && get('LoadState') === 'loaded' && get('FragmentPath') === `${systemUnitDir}/${unit}` && get('User') === user &&
      get('DropInPaths') === '' && get('NeedDaemonReload') === 'no') {
    if (get('UnitFileState') !== 'enabled') return 'partial';
    if (get('ActiveState') === 'inactive') return 'inactive';
    if (get('ActiveState') === 'active') return 'active';
    return 'partial';
  }
  return 'conflict';
}

export async function observeRootSetup(transport: HostOpTransport, account: Readonly<{ uid: string; name: string }>) {
  const none = '无法核实两项单元的现状。';
  const manual = '普通 SSH 账户无法独立核验 sudoers；请由管理员核对固定片段和生效规则。';
  let files: FileStatus[] | undefined;
  try {
    const reply = await transport.exec(['/usr/bin/python3', '-I', '-S', '-c', inspectFiles, account.uid,
      ...setupUnits.map(unit => `${systemUnitDir}/${unit}`), sudoers], null);
    if (reply.code === 0 && !reply.stderr && reply.stdout.length <= 128) {
      const value: unknown = JSON.parse(reply.stdout);
      if (Array.isArray(value) && value.length === setupUnits.length + 1 && value.every(fileStatus)) files = value;
    }
  } catch { /* Observations never expose raw diagnostics. */ }
  if (!files) return `${none}${manual}`;
  const [hub, station, rules] = files;
  const sudo = rules === 'regular' ? '固定 sudoers 片段可读，但内容和生效规则未核验；请由管理员独立核对。' :
    rules === 'absent' ? '固定 sudoers 片段在观察时未见，不能证明没有授权；请由管理员独立核对。' :
      rules === 'conflict' ? '固定 sudoers 片段的路径或文件属性冲突；请由管理员独立核对。' : manual;
  const loaded = await Promise.all(setupUnits.map(async unit => {
    try {
      return managerState(await transport.exec(['/usr/bin/env', '-i', 'LC_ALL=C', '/usr/bin/systemctl', '--system', '--no-pager', 'show', '--all',
        `--property=${properties.join(',')}`, '--', unit], null), unit, account.name);
    } catch { return 'unavailable'; }
  }));
  const [h, s] = loaded;
  const units = hub === 'conflict' || station === 'conflict' || loaded.includes('conflict') ?
    '单元路径、账户、覆盖配置或加载状态冲突。' :
    hub === 'unreadable' || station === 'unreadable' || loaded.includes('unavailable') ? none :
      hub === 'absent' && station === 'absent' && h === 'absent' && s === 'absent' ? '两项单元在观察时未见，不能证明原调用未执行。' :
        hub === 'regular' && station === 'regular' && ((h === 'active' && s === 'active') || (h === 'inactive' && s === 'inactive')) ?
          `两项单元观察到文件和同账户加载信息（已启用，${h === 'active' ? '运行中' : '未运行'}），未核验定义内容或服务就绪。` :
          '两项单元部分存在或不一致。';
  return `${units}${sudo}`;
}
