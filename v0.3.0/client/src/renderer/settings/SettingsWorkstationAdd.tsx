import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { AuthMode } from '../../shared/contract.ts';
import type { SettingsViewProps, SettingsWorkstationInput } from './types.ts';
import { Button, choices, Icon, Select, useSettingsAction } from './ui.tsx';

const protocols = choices([['https', 'https://'], ['http', 'http://']]);
const authentication = choices([['cookie', '工作站密钥'], ['basic', 'HTTP Basic'], ['none', '无认证']]);

function splitAddress(fullAddress?: string) {
  const match = fullAddress?.match(/^(https?):\/\/(.*)$/i);
  return { scheme: match?.[1] ?? 'https', host: match?.[2] ?? '' };
}

function workstationAddress(scheme: string, host: string) {
  const address = new URL(`${scheme}://${host.trim()}`);
  if (!address.hostname || address.username || address.password || address.search || address.hash) {
    throw new Error('请输入有效的 HTTP(S) 工作站地址，地址内不能包含凭据、查询参数或片段。');
  }
  return address.href;
}

export function SettingsWorkstationAdd({ props, onBack }: { props: SettingsViewProps; onBack: () => void }) {
  const { workstation, onConnectWorkstation, onTestWorkstation, allowWorkstationAddressChange = true } = props;
  const address = splitAddress(props.workstationAddress ?? workstation?.address);
  const [mode, setMode] = useState<'docker' | 'existing'>(allowWorkstationAddressChange ? 'docker' : 'existing');
  const [dockerHost, setDockerHost] = useState('');
  const [dockerPort, setDockerPort] = useState('8443');
  const [dockerName, setDockerName] = useState('');
  // The Docker workstation's key: typed at the install prompt, then sent once to open the new workstation.
  const [dockerKey, setDockerKey] = useState(newKey);
  const [scheme, setScheme] = useState(address.scheme);
  const [host, setHost] = useState(address.host);
  const [name, setName] = useState(workstation?.name ?? '');
  const [auth, setAuth] = useState<AuthMode>('cookie');
  const secret = useRef<HTMLInputElement>(null);
  const action = useSettingsAction();
  const docker = mode === 'docker';
  // A browser client reaches only the workstation that serves its page, so it cannot open a new one.
  const opens = !docker || allowWorkstationAddressChange;
  // The install box explains an invalid Docker endpoint; opening waits until it is valid.
  const endpoint = docker ? dockerEndpoint(dockerHost, dockerPort) : undefined;
  const ready = opens && !(endpoint && 'error' in endpoint);

  function send(callback: typeof onConnectWorkstation, test = false) {
    if (!callback || !ready || action.pending) return;
    void action.run(async () => {
      let address: string;
      if (endpoint && !('error' in endpoint)) address = workstationAddress(scheme, `${endpoint.host}:${endpoint.port}`);
      else {
        try { address = workstationAddress(scheme, host); }
        catch { throw new Error('请输入有效的工作站地址，例如 workstation.example.com:8080。'); }
      }
      const password = docker ? dockerKey : auth === 'none' ? '' : secret.current?.value ?? '';
      const label = (docker ? dockerName : name).trim();
      const payload: SettingsWorkstationInput = { name: label || new URL(address).host, address, auth: docker ? 'cookie' : auth, password };
      if (!docker && !test && secret.current) secret.current.value = '';
      await callback(payload);
    });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    send(onConnectWorkstation);
  }

  return <form className="pf-settings-station-form" onSubmit={submit}>
    <div className="pf-settings-station-body">
      <fieldset className="pf-settings-station-modes">
        <legend>连接方式</legend>
        <div className="pf-settings-segments">
          <button type="button" aria-pressed={docker} disabled={action.pending}
            onClick={() => { setMode('docker'); action.clearError(); }}>新建 Docker 工作站</button>
          <button type="button" aria-pressed={!docker} disabled={action.pending}
            onClick={() => { setMode('existing'); action.clearError(); }}>连接已有工作站</button>
        </div>
      </fieldset>
      <label className="pf-settings-field">工作站名称<input value={docker ? dockerName : name} placeholder="例如 办公室 Linux" disabled={action.pending}
        onChange={event => (docker ? setDockerName : setName)(event.target.value)} maxLength={80} /></label>
      <div className="pf-settings-station-endpoint" data-docker={docker}>
        <div className="pf-settings-field">
          <label htmlFor="pf-settings-station-host">工作站地址</label>
          <div className="pf-settings-address-inputs">
            <Select label="协议" value={scheme} options={protocols} onChange={setScheme} disabled={(!docker && !allowWorkstationAddressChange) || action.pending} />
            <input id="pf-settings-station-host" value={docker ? dockerHost : host} onChange={event => (docker ? setDockerHost : setHost)(event.target.value)}
              placeholder={docker ? 'office.example.com' : 'workstation.example.com:8080'} readOnly={!docker && !allowWorkstationAddressChange}
              disabled={action.pending} autoComplete="off" spellCheck={false} required />
          </div>
        </div>
        {docker && <label className="pf-settings-field">对外端口<input value={dockerPort} inputMode="numeric" placeholder="8443"
          disabled={action.pending} onChange={event => setDockerPort(event.target.value)} /></label>}
      </div>
      {docker ? <DockerWorkstation scheme={scheme} host={dockerHost} port={dockerPort} stationKey={dockerKey} disabled={action.pending}
        onRegenerate={() => setDockerKey(newKey())} /> : <>
        {allowWorkstationAddressChange && <label className="pf-settings-field">认证方式<Select value={auth} options={authentication}
          onChange={value => { if (secret.current) secret.current.value = ''; setAuth(value as AuthMode); }} disabled={action.pending} /></label>}
        {auth !== 'none' && <label className="pf-settings-field">密钥<input ref={secret} type="password" autoComplete="off" disabled={action.pending} /></label>}
      </>}
      {!opens ? <p className="pf-settings-muted">当前客户端只连接此页面所在的工作站。新工作站安装完成后，请打开它的地址。</p> :
        !docker && !allowWorkstationAddressChange && <p className="pf-settings-muted">当前客户端只连接此页面所在的工作站。</p>}
      {!onConnectWorkstation && <p className="pf-settings-muted">当前入口尚未接入工作站连接服务。</p>}
      {action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
    </div>
    <footer className="pf-settings-footer pf-settings-station-footer">
      <Button onClick={onBack}>取消</Button>
      <Button icon={<Icon name="refresh" />} disabled={!onTestWorkstation || !ready || action.pending} onClick={() => send(onTestWorkstation, true)}>测试</Button>
      <Button kind="primary" type="submit" disabled={!onConnectWorkstation || !ready || action.pending}>{action.pending ? '处理中…' : '添加并打开'}</Button>
    </footer>
  </form>;
}

type Mount = { id: number; source: string; target: string; mode: 'ro' | 'rw' };

// install-workstation.sh's own checks: absolute non-root paths without ':' or '.'/'..' segments, sources clear of
// the install directory and the protected host trees, each mount one workspace directory /workspace/NAME.
const protectedSources = ['/run', '/proc', '/sys', '/dev'];
const mountTarget = /^\/workspace\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const hostnamePattern = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

function validPath(path: string) {
  return path.startsWith('/') && path !== '/' && !/[\u0000-\u001f\u007f:]/.test(path) && !path.includes('//') &&
    !`${path}/`.includes('/./') && !`${path}/`.includes('/../');
}

function overlaps(a: string, b: string) {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function quote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function newKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The Docker workstation's host name and published port, as install-workstation.sh accepts them. */
function dockerEndpoint(host: string, port: string): { host: string; port: number } | { error: string } {
  const name = host.trim().replace(/:\d*$/, '').toLowerCase().replace(/\.$/, '');
  if (!name || name.length > 253 || !hostnamePattern.test(name)) return { error: '工作站地址须为 DNS 主机名或 IPv4 地址，不含协议和端口。' };
  if (/^[0-9.]+$/.test(name) && !/^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(name)) return { error: 'IPv4 地址无效。' };
  if (!/^\d{1,5}$/.test(port.trim()) || Number(port) < 1 || Number(port) > 65535) return { error: '对外端口须为 1–65535。' };
  return { host: name, port: Number(port) };
}

/** HTTP serves only this machine: the workstation accepts a plain HTTP origin only for these names. */
const loopbackHosts = new Set(['localhost', '127.0.0.1']);

/** The install command. The key never enters it: the operator types it at the prompt, and it reaches the script on stdin. */
export function installCommand({ scheme, host, port, dataDir, mounts }: {
  scheme: string; host: string; port: string; dataDir: string; mounts: readonly Omit<Mount, 'id'>[];
}): { command?: string; error?: string } {
  const endpoint = dockerEndpoint(host, port);
  if ('error' in endpoint) return endpoint;
  if (scheme === 'http' && !loopbackHosts.has(endpoint.host)) {
    return { error: 'HTTP 只能用于 localhost 或 127.0.0.1（仅本机访问）；其他主机请选择 HTTPS。' };
  }
  const data = dataDir.trim().replace(/\/$/, '');
  if (!validPath(data)) return { error: '安装目录须为宿主机上的绝对路径，不能是根目录，不能含冒号或 . / .. 段。' };
  if (protectedSources.some(path => overlaps(data, path))) return { error: '安装目录不能位于 /run、/proc、/sys 或 /dev。' };
  const args: string[] = [];
  const targets: string[] = [];
  const sources: { path: string; mode: string }[] = [];
  for (const mount of mounts) {
    const source = mount.source.trim().replace(/\/$/, '');
    const target = mount.target.trim().replace(/\/$/, '');
    if (!source && !target) continue;
    if (!validPath(source)) return { error: '挂载的宿主机目录须为绝对路径，不能是根目录，不能含冒号或 . / .. 段。' };
    if (!mountTarget.test(target)) return { error: '容器内目录须为 /workspace/名称，名称只含字母、数字、.、_、-，最长 64 个字符。' };
    if (overlaps(source, data)) return { error: '挂载的宿主机目录不能与安装目录重叠。' };
    if (protectedSources.some(path => overlaps(source, path))) return { error: '挂载的宿主机目录不能位于 /run、/proc、/sys 或 /dev。' };
    if (targets.includes(target)) return { error: `容器内目录 ${target} 重复。` };
    if (sources.some(row => overlaps(source, row.path) && (mount.mode === 'rw' || row.mode === 'rw'))) {
      return { error: '互相重叠的宿主机目录只能都以只读方式挂载。' };
    }
    targets.push(target);
    sources.push({ path: source, mode: mount.mode });
    args.push(`--mount ${quote(`${source}:${target}:${mount.mode}`)}`);
  }
  const lines = [
    `--scheme ${scheme === 'http' ? 'http' : 'https'} --host ${quote(endpoint.host)} --port ${endpoint.port}`,
    `--data-dir ${quote(data)}`, ...args, '--key-stdin',
  ];
  return { command: ['set +x', "read -rsp 'Workstation key: ' ws_key; printf '\\n' >&2",
    `printf '%s\\n' "$ws_key" | ./install-workstation.sh \\`, ...lines.map((line, index) => `  ${line}${index < lines.length - 1 ? ' \\' : ''}`),
    'unset ws_key'].join('\n') };
}

function DockerWorkstation({ scheme, host, port, stationKey, disabled, onRegenerate }: {
  scheme: string; host: string; port: string; stationKey: string; disabled: boolean; onRegenerate: () => void;
}) {
  const [dataDir, setDataDir] = useState('/srv/polyforge/station');
  const [mounts, setMounts] = useState<Mount[]>([]);
  const [copied, setCopied] = useState('');
  const nextId = useRef(0);
  const { command, error } = installCommand({ scheme, host, port, dataDir, mounts });

  function copy(label: string, text: string) {
    navigator.clipboard?.writeText(text).then(() => setCopied(`已复制${label}。`), () => setCopied(`无法访问剪贴板，请手动复制${label}。`));
  }

  function update(id: number, patch: Partial<Mount>) {
    setMounts(rows => rows.map(row => row.id === id ? { ...row, ...patch } : row));
  }

  return <>
    <div className="pf-settings-field">
      <label htmlFor="pf-settings-station-key">密钥</label>
      <div className="pf-settings-docker-key">
        <input id="pf-settings-station-key" type="password" value={stationKey} readOnly autoComplete="off" spellCheck={false}
          aria-describedby="pf-settings-station-key-hint" />
        <Button onClick={() => copy('密钥', stationKey)}>复制密钥</Button>
        <Button icon={<Icon name="refresh" />} disabled={disabled} onClick={() => { onRegenerate(); setCopied(''); }}>重新生成</Button>
      </div>
      <small id="pf-settings-station-key-hint" className="pf-settings-muted">密钥只在本次添加时显示，不写入安装命令。运行命令时在提示符处粘贴，「添加并打开」用它连接新工作站。</small>
    </div>
    <section className="pf-settings-docker-box" aria-label="在远程机器上安装">
      <h3>在远程机器上安装</h3>
      <p className="pf-settings-muted">在 Linux amd64 主机上、含 <code>install-workstation.sh</code>、<code>compose.linux.yaml</code> 和 <code>Caddyfile.linux</code> 的目录运行。需要 Docker 与 Docker Compose v2。HTTP 只用于本机（localhost 或 127.0.0.1），其他主机使用 HTTPS。</p>
      <label className="pf-settings-field">安装目录<input value={dataDir} spellCheck={false} autoComplete="off" placeholder="/srv/polyforge/station"
        onChange={event => setDataDir(event.target.value)} /></label>
      <p className="pf-settings-muted">安装脚本在此保存安装配置和目录锁（属主为安装用户，权限 0700）。工作站数据在 Docker 卷中；重装时沿用同一目录会复用原来的卷。</p>
      <h4>挂载目录</h4>
      {mounts.map((mount, index) => <div key={mount.id} className="pf-settings-mount-row" role="group" aria-label={`挂载目录 ${index + 1}`}>
        <label className="pf-settings-field">宿主机目录<input value={mount.source} placeholder="/srv/repos" spellCheck={false}
          onChange={event => update(mount.id, { source: event.target.value })} /></label>
        <label className="pf-settings-field">容器内目录<input value={mount.target} placeholder="/workspace/repos" spellCheck={false}
          onChange={event => update(mount.id, { target: event.target.value })} /></label>
        <label className="pf-settings-field">权限<Select label="权限" value={mount.mode} options={choices([['ro', '只读'], ['rw', '读写']])}
          onChange={mode => update(mount.id, { mode: mode as Mount['mode'] })} /></label>
        <Button aria-label={`移除挂载目录 ${index + 1}`} onClick={() => setMounts(rows => rows.filter(row => row.id !== mount.id))}>移除</Button>
      </div>)}
      <Button icon={<Icon name="plus" />} onClick={() => setMounts(rows => [...rows, { id: ++nextId.current, source: '', target: '', mode: 'ro' }])}>添加挂载目录</Button>
      <p className="pf-settings-muted">每个挂载成为工作站里的一个目录 <code>/workspace/名称</code>，安装后在主页面「添加工作空间」中选中它。宿主机目录须已存在；读写挂载的目录须属 UID 1000（容器中的 node 用户），例如 <code>sudo chown -R 1000:1000 /srv/repos</code>。工作空间需要读写挂载。</p>
      {error ? <p className="pf-settings-error" role="alert">{error}</p> : <>
        <pre className="pf-settings-docker-command" aria-label="安装命令"><code>{command}</code></pre>
        <Button kind="primary" onClick={() => command && copy('安装命令', command)}>复制安装命令</Button>
      </>}
      <p className="pf-settings-muted" role="status">{copied}</p>
      <p className="pf-settings-muted">此处只生成命令，不会在任何机器上执行。安装完成后点「添加并打开」。</p>
    </section>
  </>;
}
