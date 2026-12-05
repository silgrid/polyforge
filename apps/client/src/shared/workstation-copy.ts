// Every sentence about switching between and adding hosts, for the page, the launcher and the main process. The
// host preload never imports it. Each name for a host comes from TERM, so a rename changes TERM only.
import type {
  DockerInstallPhase, ExistingHost, HostInstallPhase, HostVersionComparison, SshFailureCode, WorkstationStatus,
} from './client-app-bridge.ts';
import type { LocalExportPhase } from './local-workstation-bridge.ts';

export const TERM = { host: '主机', local: '本机', remote: '远程主机' } as const;
/** A label after Chinese text: a space before one that starts with a Latin letter. */
const spaced = (label: string) => /^[A-Za-z]/.test(label) ? ` ${label}` : label;
/** Where installers and host images download from (main/channel.ts CHANNEL.origin). */
const DOWNLOAD_HOST = 'dl.polyforge.silgrid.ai';

/** Memory for people: '22.4 GiB' from 1 GiB up (one decimal, '.0' dropped), else '512 MiB'. */
export function memoryText(mib: number): string {
  return mib >= 1024 ? `${(mib / 1024).toFixed(1).replace(/\.0$/, '')} GiB` : `${mib} MiB`;
}

const rootOnly = '第一期需要用 root 登录部署。';
const dockerDocs = 'https://docs.docker.com/engine/install/';

export const WORKSTATION_COPY = {
  menu: {
    localHint: '这台设备',
    offline: '离线',
    add: `添加${TERM.remote}`,
    summary: (name: string) => `切换${TERM.host}，当前为 ${name}`,
    opening: (name: string) => `正在打开 ${name}…`,
    /** A phone app's host switcher (owner 12-05 「乙」): adding happens in the app's own host list. */
    phoneAdd: `添加${TERM.host}…`,
    refused: '已拒绝',
    revoked: '已移除',
    revokedHint: `在「添加${TERM.host}…」里重新配对`,
  },
  dialog: {
    addTitle: `添加${TERM.remote}`,
    mode: '连接方式',
    modeInstall: `新建 Docker ${TERM.host}`,
    modeConnect: `连接已有${TERM.host}`,
    name: `${TERM.host}名称`,
    namePlaceholder: '办公室 Linux',
    address: `${TERM.host}地址`,
    scheme: '连接协议',
    protocol: '协议',
    port: '对外端口',
    addressHintInstall: '填域名或 IP，不带端口；端口在右边「对外端口」里填。',
    addressHintConnect: `填写${TERM.host}实际对外提供的地址和端口。`,
    /** A protocol or port typed into a new Docker host's address, moved to its own field. */
    moved: (scheme?: string, port?: string) =>
      `${[scheme && `已把协议设为 ${scheme.toUpperCase()}`, port && `${scheme ? '' : '已把'}端口 ${port} 移到「对外端口」`].filter(Boolean).join('，')}。`,
    access: '访问地址',
    httpHint: 'HTTP 会明文传输密钥，只适合内网或 VPN。',
    key: '密钥',
    keyHintInstall: '密钥只在本次添加时显示，已填进安装命令。',
    keyHintConnect: `忘记后需要在${TERM.host}上更新。`,
    showKey: '显示密钥',
    hideKey: '隐藏密钥',
    install: '在远程机器上安装',
    installIntro: '在 Linux amd64 机器上运行，需要 Docker 与 Compose v2。',
    // The owner's words: these two labels name the server's directories (宿主机), the one exception to TERM.
    dataDir: '数据目录（宿主机目录）',
    dataDirHint: '重装时沿用同一目录即可保留数据。',
    workspaceDir: '工作空间目录（宿主机目录）',
    workspaceDirHint: '整个挂到主机的 /workspace，主机以运行安装器的登录用户运行；目录不存在时由安装器新建。',
    command: '安装命令',
    commandPending: '填好以上各项后显示安装命令。',
    copy: '复制安装命令',
    copied: '已复制安装命令。',
    copyFailed: '无法访问剪贴板，请手动复制。',
    cancel: '取消',
    test: '测试',
    add: '添加并打开',
    pending: '处理中…',
    testOk: `测试通过：${TERM.host}可访问，密钥有效。`,
  },
  err: {
    address: '请输入完整的 HTTP 或 HTTPS 地址。',
    root: `${TERM.host}地址须为根地址，不含路径、参数或凭据。`,
    installHost: `新建${TERM.host}的地址须为域名或 IPv4 地址。`,
    installHostMissing: `请输入${TERM.host}的域名或 IP 地址。`,
    duplicate: '已添加这个连接地址。',
    isLocal: `这是${TERM.local}的地址。`,
    name: `请输入一个${TERM.remote}名称（不超过 60 字，不含控制字符）。`,
    nameTaken: `这个${TERM.host}名称已存在。`,
    port: '请输入 1 到 65535 之间的端口。',
    portMismatch: (port: number, scheme: 'https' | 'http') =>
      `${TERM.host}地址的端口应为 ${port}。${scheme.toUpperCase()} 的默认端口 ${scheme === 'https' ? 443 : 80} 可省略。`,
    key: `请输入${TERM.host}密钥。`,
    keyChars: '密钥不能含控制字符，且不超过 4096 字节。',
    dataDir: '数据目录须为绝对路径或以 ~/ 开头，不能是根目录，不含冒号、控制字符、// 或 . / .. 段。',
    workspaceDir: '工作空间目录须为绝对路径或以 ~/ 开头，不能是根目录，不含冒号、控制字符、// 或 . / .. 段。',
    protected: '目录不能位于 /run、/proc、/sys 或 /dev。',
    workspaceOverlap: '工作空间目录不能与数据目录相同，也不能互相包含。',
    /** A proxy mode or CA the main process refuses (never from a page of this version). */
    network: `${TERM.host}的网络设置无效。`,
  },
  fail: {
    keyRejected: (name: string) => `${name} 拒绝了密钥，请更新密钥。`,
    offline: (name: string) => `${name} 当前离线。`,
    tls: (name: string) => `无法验证 ${name} 的 HTTPS 证书，请先在这台 Mac 的系统中信任它的证书。`,
    hostMismatch: `地址与${TERM.host}安装时的地址不一致（主机名或端口不同）。`,
    notWorkstation: `这个地址不是 Polyforge ${TERM.host}。`,
    rateLimited: (seconds: number) => `登录尝试过多，请 ${seconds} 秒后重试。`,
    timeout: `${TERM.host}响应超时。`,
    loadTimeout: `${TERM.host}界面加载超时。`,
    loadFailed: `${TERM.host}界面加载失败。`,
    notFound: `找不到这个${TERM.host}，它可能已被移除。`,
    switching: `正在切换${TERM.host}，请稍候。`,
    busy: `${TERM.local}正在启动或更新，请稍候。`,
    removeCurrent: `请先切换到其他${TERM.host}，再移除它。`,
    /** Removing the shown host (removeCurrent): the switch to this Mac's host failed, so nothing was deleted. */
    removeNoSwitch: (name: string, reason: string) => `没能切换到${TERM.local}，「${name}」没有移除：${reason}`,
    switchFailed: `无法打开${TERM.local}。`,
    switchInterrupted: `已改为打开其他${TERM.host}。`,
    cancelled: '已取消。',
  },
  expired: `${TERM.host}登录已过期。`,
  expiredAction: '重新登录',
  settings: {
    nav: TERM.host,
    current: `当前${TERM.host}`,
    all: `所有${TERM.host}`,
    back: `所有${TERM.host}`,
    currentBadge: '当前',
    status: { online: '在线', offline: '离线', 'host-mismatch': '地址不符', unchecked: '未检查' } satisfies Record<WorkstationStatus, string>,
    open: `打开${TERM.host}`,
    remove: '移除',
    removeTitle: (name: string) => `移除「${name}」？`,
    removeBody: `只从这台 Mac 移除它的地址和密钥，不会停止或删除${TERM.remote}上的数据。`,
    removed: (name: string) => `已移除 ${name}。`,
    /** The shown remote host's own card (removeCurrent). */
    removeCurrentBody: [
      `只删除这台 Mac 上保存的连接记录（地址和密钥），不会停止或删除服务器上的${TERM.host}容器和数据。`,
      `窗口会先切换到${TERM.local}，再删除这条记录。以后可以用地址和密钥重新添加。`,
    ],
    removingCurrent: `正在切换到${TERM.local}…`,
    installParams: '安装参数',
    reinstall: '复制重装命令',
    reinstallHint: '运行重装命令时会提示输入密钥。',
    reinstallCopied: '已复制重装命令。',
    /** A Mac app before the bridge (dev.22–24). Compatibility code: delete when v0.3.0 is formally released. */
    oldApp: `更新 Polyforge Mac 应用后可添加和切换${TERM.remote}。`,
    address: `${TERM.host}地址`,
    /** The address and key, saved together in place. */
    link: '地址与密钥',
    connection: '连接状态',
    connected: '已连接',
    disconnected: '未连接',
    /** A remote host's network block on its card: the proxy switch and an HTTPS host's internal CA. */
    network: '网络',
    /** A remote host's proxy mode (ClientWorkstation.proxy), a switch on its card. */
    proxy: '直连（不经过系统代理）',
    proxyHint: `默认经这台 Mac 的系统代理访问这台${TERM.host}。${TERM.host}在内网或 VPN 里、经代理连不上时打开；切换后立即生效，页面会重新连接。`,
    /** An HTTPS host's internal CA (ClientWorkstation.ca), trusted by its own page only. */
    certificate: 'HTTPS 证书',
    caTrusted: (fingerprint: string) => `只在这台${TERM.host}的页面里信任它的内部证书颁发机构（SHA-256 ${fingerprint.slice(0, 23)}…），不写入系统钥匙串。`,
    caMissing: `没有保存这台${TERM.host}的内部证书；它的证书须由这台 Mac 的系统信任。`,
    caRefetch: '重新取回证书',
    caRefetching: '正在经 SSH 取回证书…',
    caFetched: `已取回证书；证书有变化时，这台${TERM.host}的页面会重新打开。`,
    /** The image layer (owner 2026-12-03): base system + stage 0; the Bundle is the rail's version. */
    version: '镜像版本',
    bundleVersion: 'Bundle 版本',
    notConnected: `未连接${TERM.host}`,
  },
  /** Settings → 主机 on this Mac's own host: both data volumes packed into one file the user keeps. */
  export: {
    action: '导出数据',
    note: '备份含登录凭据和密钥，请妥善保管。',
    phase: {
      preparing: '正在检查…', pausing: `正在暂停${TERM.local}…`, copying: '正在导出数据…', resuming: `正在恢复${TERM.local}…`, done: '已导出',
    } satisfies Record<LocalExportPhase, string>,
    done: (file: string, size: string) => `已导出到 ${file}（${size}）`,
    reveal: '在访达中显示',
    revealFailed: '无法在访达中显示备份文件，它可能已被移动或删除。',
  },
  /** 本机's host key on its own page (Settings → 主机, SettingsWorkstations.tsx LocalHostKey). */
  hostKey: {
    title: `${TERM.host}密钥`,
    note: `在浏览器或 Android 应用里登录这台 Mac 的${TERM.host}时使用。这里不能更换${TERM.host}密钥。`,
    show: `显示${TERM.host}密钥`,
    copy: `复制${TERM.host}密钥`,
    askShow: `显示${TERM.local}的${TERM.host}密钥？`,
    askCopy: `复制${TERM.local}的${TERM.host}密钥？`,
    body: [
      `${TERM.host}密钥就是这台 Mac 上${TERM.host}的登录密码。任何拿到它的人都能登录这台 Mac 的${TERM.host}页面，包括通过 Tailscale 或「对外访问」从别的设备登录，查看和操作其中的会话、终端与文件。`,
      '只在你自己的浏览器或 Android 应用里使用，不要发给别人，也不要贴到聊天或文档里。',
    ],
    showHint: (seconds: number) => `密钥会在 ${seconds} 秒后或离开此页面时自动隐藏。`,
    copyHint: (seconds: number) => `复制 ${seconds} 秒后，如果剪贴板里还是这个密钥，会自动清除。`,
    confirmShow: '显示',
    confirmCopy: '复制',
    field: `${TERM.host}密钥`,
    unmask: '显示',
    mask: '隐藏',
    copyShort: '复制',
    close: '收起',
    copied: (seconds: number) => `已复制，${seconds} 秒后清除剪贴板`,
    autoHide: (seconds: number) => `${seconds} 秒后自动隐藏。`,
    missing: '密钥文件缺失，重启本机后再试',
  },
  launcher: {
    heading: `连接${TERM.host}`,
    saved: `已保存的${TERM.host}`,
    empty: `还没有保存的${TERM.remote}。`,
    form: `连接已有${TERM.host}`,
    submit: '保存并连接',
    invalidList: (file: string) => `已保存的${TERM.host}列表无法读取，已另存为 ${file}。`,
  },
  /**
   * This Mac's host runs its previous host image (workstation/kiri/start.mjs `image`): the app's new image did not
   * become healthy and was rolled back ('reverted'), or it failed on an earlier start and is held back ('held').
   */
  localImage: {
    reverted: {
      message: '新版本无法启动，已回到上一版本',
      detail: `这个应用自带的${TERM.host}镜像没有正常启动，${TERM.local}已经换回之前的镜像运行，数据未受影响。请把这个情况反馈给我们。`,
    },
    held: {
      message: '新版本无法启动，已回到上一版本',
      detail: `这个应用自带的${TERM.host}镜像上次没能启动，${TERM.local}继续用之前的镜像运行。安装更新的 Polyforge 后会再试。请把这个情况反馈给我们。`,
    },
  },
  /** The add dialog's SSH login (新建 Docker 主机). A `fix` is commands to run on the server as root, one per line. */
  ssh: {
    section: 'SSH 登录',
    host: '服务器',
    hostHint: `默认取${TERM.host}地址里的域名或 IP，可改。`,
    port: 'SSH 端口',
    user: '用户',
    userHint: rootOnly,
    auth: '登录方式',
    authKey: '应用公钥',
    authPassword: '密码（只用这一次，不保存）',
    password: '密码',
    publicKey: '应用公钥',
    fingerprint: '指纹',
    copyKey: '复制公钥',
    copyAppend: '复制追加命令',
    appendHint: '在服务器上以 root 运行这条命令（普通账号可先 sudo -i）。',
    keyCopied: '已复制公钥。',
    appendCopied: '已复制追加命令。',
    regenerated: '应用公钥已重新生成，需要重新加到服务器。',
    connect: '登录并检查',
    connecting: '正在登录…',
    retry: '重试',
    usePassword: '改用密码',
    keyNotOnServer: '服务器还没有这把公钥：在服务器上运行追加命令后点「重试」，或改用密码。',
    passwordRejected: '用户名或密码不对，或服务器不允许 root 用密码登录（sshd 的 PermitRootLogin）。可以改用应用公钥。',
    hostUnknownTitle: (host: string, port: number) => `首次连接 ${host}:${port}`,
    verifyHint: '可在服务器上运行下面的命令核对指纹：',
    trust: '信任并继续',
    knownKey: '上次记住的指纹',
    newKey: '这次的指纹',
    verified: '我已在服务器上核对',
    trustNew: '我已核对，信任新指纹',
    manualInstall: '手动安装（复制命令）',
    /** A report script past reportWait (remote-install.ts): the login worked, the server's Docker did not answer. */
    commandTimeout: '服务器上的命令超过 60 秒没有返回，可能是 Docker 服务卡住了。请在服务器上检查 Docker 后重试。',
    fail: {
      invalid: '请检查填写的内容。',
      busy: '上一个操作还在进行，请稍候。',
      'not-found': 'SSH 会话已结束，请重新登录。',
      unreachable: '连不上服务器的 SSH 端口，请检查服务器地址、端口和防火墙。',
      timeout: 'SSH 连接超时。',
      'host-unknown': '首次连接这台服务器，请先核对指纹。',
      'host-changed': '服务器指纹和上次不同。可能是服务器重装了系统，也可能有人冒充。请先在服务器上核对。',
      'auth-rejected': '服务器拒绝了登录。',
      'password-not-allowed': '这台服务器不允许用密码登录。请在服务器上以 root 运行追加命令，再用应用公钥登录。',
      'key-not-accepted': '公钥已写入 /root/.ssh/authorized_keys，但服务器仍不接受。请检查 sshd 的 PubkeyAuthentication、PermitRootLogin 和 AuthorizedKeysFile。',
      'not-root': rootOnly,
      'docker-present': '服务器上已经有 Docker，应用不会改动它的配置。',
      'docker-unsupported': '这台服务器不能自动安装 Docker，请按说明手动安装。',
      disconnected: `连接已断开，安装可能仍在服务器上继续。重新连接后，预检会显示这台${TERM.host}的状态。`,
      cancelled: '已取消。已开始的步骤可能留在服务器上，之后可以重新运行。',
      'remote-failed': '服务器上的命令执行失败。',
      'install-failed': '安装失败。',
      'rolled-back': `新的${TERM.host}镜像没能启动，${TERM.host}已回到上一镜像继续运行，数据未受影响。`,
    } satisfies Record<SshFailureCode, string>,
    err: {
      host: '请输入服务器的域名或 IP 地址。',
      user: '请输入登录用户名（字母、数字、_ . -，不超过 32 个字符）。',
      password: '请输入密码。',
    },
  },
  /** The add dialog's SSH install steps (page only). */
  wizard: {
    steps: '安装步骤',
    step: { form: '填信息', login: '登录', precheck: '预检结果', run: '安装日志', done: '完成' },
    target: (user: string, host: string, port: number) => `${user}@${host}:${port}`,
    hostChanged: (host: string, port: number) => `${host}:${port} 的指纹和上次不同`,
    checking: '正在检查…',
    log: '安装日志',
    copied: '已复制。',
  },
  /** Precheck lines, by HostCheckId; deb / rpm fixes follow /etc/os-release's ID and ID_LIKE. */
  check: {
    title: '预检结果',
    recheck: '重新检查',
    back: '返回修改',
    start: '开始安装',
    blocked: '有未通过的检查项，修复后点「重新检查」。',
    copyFix: '复制',
    status: { pass: '通过', warn: '警告', fail: '未通过' },
    root: { pass: '以 root 登录', fail: rootOnly },
    os: {
      pass: (system: string, cpus: number, memory: string) => `Linux amd64（${system}，${cpus} 核，${memory}）`,
      fail: (os: string, arch: string) => `${TERM.remote}只支持 Linux amd64，这台机器是 ${os}/${arch}。请换一台 x86_64 的 Linux 服务器。`,
    },
    bash: { fail: '安装器需要 bash 4 以上。', fix: { deb: 'apt-get install -y bash', rpm: 'dnf install -y bash' } },
    tools: {
      fail: (list: string) => `服务器缺少这些命令：${list}。`,
      fix: {
        deb: 'apt-get install -y coreutils diffutils findutils util-linux curl tar gzip',
        rpm: 'dnf install -y coreutils diffutils findutils util-linux curl tar gzip',
      },
    },
    docker: {
      pass: (version: string) => `Docker ${version}`,
      missing: '没有安装 Docker。',
      missingAuto: '没有安装 Docker，可以由应用自动安装。',
      podman: '这是 Podman 的 docker 兼容命令，需要 Docker Engine。',
      snap: '检测到 snap 版 Docker，安装器不支持。',
      rootless: '检测到 rootless Docker，安装器只支持系统 Docker（/var/run/docker.sock）。',
      replace: `请改用 Docker 官方的 Docker Engine 和 Compose 插件：${dockerDocs}`,
    },
    dockerService: { fail: 'Docker 服务没有运行。', fix: 'systemctl enable --now docker' },
    engine: { fail: 'Docker 引擎必须是 Linux amd64。' },
    compose: {
      pass: (version: string) => `Compose ${version}`,
      fail: '需要 Docker Compose v2 以上（docker compose 插件），旧的 docker-compose 1.x 不行。',
      fix: { deb: 'apt-get install -y docker-compose-plugin', rpm: 'dnf install -y docker-compose-plugin' },
    },
    port: {
      pass: (port: number) => `端口 ${port} 空闲`,
      reuse: (port: number) => `端口 ${port} 由这个数据目录的${TERM.host}使用，将沿用`,
      taken: (port: number, owner: string) => `端口 ${port} 已被占用（${owner}），请换一个对外端口。`,
      takenHost: (port: number, dataDir: string) => `端口 ${port} 已被另一台 Polyforge ${TERM.host}使用（数据目录 ${dataDir}），请换一个对外端口。`,
      unchecked: (port: number) => `服务器没有 ss 命令，未检查端口 ${port}。`,
      fix: (port: number) => `ss -tlnp 'sport = :${port}'`,
    },
    disk: {
      pass: (free: string) => `磁盘 ${free} 可用`,
      fail: (path: string, free: string) => `${path} 所在分区只剩 ${free}，不够安装。可清理 Docker 镜像，或把目录放到更大的分区。`,
      warn: (path: string, free: string) => `${path} 所在分区只剩 ${free}，建议至少 5 GiB。`,
      fix: 'docker system df\ndocker image prune',
    },
    /** `quoted` is the directory as one shell word (shellQuote / shellPath). */
    dirs: {
      pass: '数据目录和工作空间目录可用',
      data: (dir: string) => `数据目录 ${dir} 须属 root 且权限为 0700。`,
      dataFix: (quoted: string) => `chmod 700 ${quoted}`,
      station: (dir: string) => `${dir} 须是目录，不能是文件或符号链接。`,
      workspace: (dir: string) => `工作空间目录 ${dir} 已存在，但不是目录。`,
      parent: (dir: string) => `无法创建 ${dir}：上级目录不可写。`,
    },
    /** The host runs as the user who runs the installer (install-workstation.sh): the SSH login; `uid` is its. */
    user: {
      login: (uid: string) => `容器用户：${uid === '0' ? 'root' : `UID ${uid}`}（与 SSH 登录用户一致）`,
      handOver: '；现有主机数据将改属这个用户',
    },
    download: {
      /** The installer and both images come from the same channel host: one check for all three. */
      fail: (host: string) => `服务器访问不到下载站 ${host}，下载不了安装包和${TERM.host}镜像。请检查服务器的代理和防火墙；需要代理时设置 https_proxy 后重新检查。`,
    },
    selinux: {
      warn: 'Docker 启用了 SELinux，数据目录挂载可能被拒绝。',
      fix: (data: string, workspace: string) => `chcon -Rt container_file_t ${data} ${workspace}`,
    },
    cgroup: { warn: '服务器是 cgroup v1：资源上限可用，但「内存不足」提示不可用。' },
  },
  /** Polyforge hosts precheck found on the server. */
  existing: {
    summary: (count: number) => `这台服务器上已有 ${count} 台 Polyforge ${TERM.host}`,
    compare: { same: '同版本', older: '较旧', newer: '较新', unknown: '版本未知' } satisfies Record<HostVersionComparison, string>,
    state: { running: '运行中', stopped: '已停止', restarting: '正在重启' } satisfies Record<ExistingHost['state'], string>,
    health: { healthy: '健康', unhealthy: '不健康', starting: '正在启动' } satisfies Record<NonNullable<ExistingHost['health']>, string>,
    saved: '已添加',
    /**
     * volumes and migrate: transition code of the volume to directory migration (install-workstation.sh's migration
     * block); delete with that block, after the first formal v0.3.0 tag is released and every owner machine has migrated.
     */
    volumes: '旧布局（Docker 卷）',
    connect: '直接连接',
    start: '启动并连接',
    upgrade: (version: string) => `升级到 ${version}（保留数据和密钥）`,
    migrate: '升级并迁移（保留数据和密钥）',
    newer: (host: string, app: string) => `这台${TERM.host}比本应用自带的安装包新（${host} > ${app}），请先更新 Mac 应用再重装。`,
    unknownVersion: `无法识别这台${TERM.host}的版本。`,
  },
  /** Installing Docker on a server without it (get.docker.com); a server with Docker is never touched. */
  docker: {
    title: '自动安装 Docker',
    action: '自动安装 Docker',
    intro: '用 Docker 官方安装脚本（get.docker.com）安装 Docker Engine 和 Compose 插件，并启用服务。',
    dataRoot: 'Docker 数据目录（data-root）',
    dataRootHint: '镜像和容器存放的位置。',
    /** daemon.json (shown below it) has the log limits; what it leaves out. */
    noMirror: '不配置镜像加速。',
    commands: '将在服务器上以 root 运行的命令',
    config: (path: string) => `将写入 ${path}`,
    confirm: '确认并安装',
    cancel: '取消',
    done: 'Docker 已安装，正在重新检查…',
    cancelConfirm: '中断 Docker 安装可能让软件包停在半安装状态，之后可以再次自动安装或手动处理。确定取消？',
    unsupported: (system: string) => `${system} 不在 Docker 官方安装脚本的支持范围内，请手动安装。`,
    noSystemd: '这台服务器没有 systemd，无法自动启用 Docker 服务，请手动安装。',
    manual: `按 Docker 官方文档安装 Docker Engine 和 Compose 插件：${dockerDocs}\n装好后运行 systemctl enable --now docker（没有 systemd 时按文档启动 dockerd），再点「重新检查」。`,
    err: {
      dataRoot: 'Docker 数据目录须为绝对路径，不能是根目录，不含冒号、控制字符、// 或 . / .. 段。',
      logMaxSize: '日志单个文件大小须为数字加单位 k、m 或 g，例如 10m。',
      logMaxFile: '日志文件个数须为 1 到 100 之间的整数。',
    },
  },
  /** Running the installer over SSH. */
  installer: {
    phase: { download: '下载', install: '安装', verify: '验证', open: '打开' } satisfies Record<HostInstallPhase, string>,
    dockerPhase: {
      config: '写入配置', download: '下载脚本', install: '安装 Docker', start: '启用服务', verify: '验证',
    } satisfies Record<DockerInstallPhase, string>,
    elapsed: (time: string) => `已用 ${time}`,
    cancel: '取消安装',
    cancelConfirm: `已开始的步骤可能留在服务器上，之后可以重新安装或直接连接。`,
    closeConfirm: '关闭会取消安装。',
    retry: '重试',
    back: '返回',
    reconnect: '重新连接',
    opening: '已添加，正在打开…',
    originMismatch: (printed: string, expected: string) => `安装器报告的地址 ${printed} 与填写的 ${expected} 不一致，未添加。`,
    macUnreachable: (origin: string, port: number) =>
      `${TERM.host}已在服务器上运行，但这台 Mac 连不上 ${origin}。请在服务器上放行端口 ${port}，云服务器还要改安全组。`,
    macUnreachableFix: (port: number) => `ufw allow ${port}/tcp\nfirewall-cmd --add-port=${port}/tcp --permanent && firewall-cmd --reload`,
    noResponse: `${TERM.host}没有响应。可在服务器上查看容器日志后重试。`,
    noResponseFix: (container: string) => `docker logs --tail 100 ${container}`,
    /** An HTTPS host's internal CA could not be read over SSH (remote-install.ts caScript). */
    noCa: `没能从服务器取回${TERM.host}的 HTTPS 证书（Caddy 内部证书颁发机构），未添加。请确认 Caddy 容器在运行后重试。`,
    noCaFix: 'docker ps --filter label=com.docker.compose.service=caddy',
    /** fetchHostCa for a host whose address is not https://. */
    caHttp: `这台${TERM.host}用 HTTP 访问，没有 HTTPS 证书。`,
    /** The app's own installer source (its seed's channel and version) could not be read for this install. */
    noSource: '读不到本应用自带的安装包信息，请重试；仍失败时重新安装 Mac 应用。',
    /** An image upgrade: the channel's newest installer envelope could not be read or did not verify. */
    noLatest: '读不到更新频道的安装包信息（网络不通或签名校验失败），请稍后重试。',
    /** Exit 10 (install-workstation.sh --upgrade): the new image did not become healthy and the host runs the previous one. */
    rolledBack: `新的${TERM.host}镜像没能启动，${TERM.host}已回到上一镜像继续运行，数据未受影响。可以直接连接这台${TERM.host}；请把这个情况反馈给我们。`,
    /** install-workstation.sh's progress lines (installerProgress); `label` is imageLabel's. */
    progress: {
      check: (label: string) => `正在核对安装器旁的${spaced(label)}…`,
      download: (label: string, mb: string) => `正在下载${spaced(label)}（${mb} MB）…`,
      load: (label: string) => `正在把${spaced(label)}载入 Docker…`,
      migrate: '正在迁移旧数据卷…',
      start: `正在启动${TERM.host}，等待健康检查…`,
      rollback: '新镜像没有通过健康检查，正在回到上一镜像…',
      aihub: '正在启动内置 AIHub…',
    },
    imageLabel: { 'host image': `${TERM.host}镜像`, 'HTTPS front image (Caddy)': 'HTTPS 前置镜像（Caddy）' } as Record<string, string>,
    /** install-workstation.sh's 'install-workstation: …' sentences, first match wins; each `match` must stay in the script. */
    errors: [
      // 'downloading the host image failed (…)' and the HTTPS front's (Caddy): the script writes `downloading the $label failed`.
      { match: 'downloading the ', message: `下载镜像失败，请检查服务器能否访问 ${DOWNLOAD_HOST}（需要代理时设置 https_proxy）。重试会接着已下载的部分继续。` },
      { match: 'not the pinned', message: `服务器上的${TERM.host}镜像文件与安装包记录的不一致，请删除安装器旁的镜像文件后重试。` },
      { match: 'nor did the previous image', message: `新的${TERM.host}镜像没能启动，回到上一镜像也失败了，两个目录已保留。可在服务器上查看容器日志后重试。` },
      { match: 'the host runs the previous image', message: `新的${TERM.host}镜像没能启动，${TERM.host}已回到上一镜像继续运行，数据未受影响。可以直接连接这台${TERM.host}；请把这个情况反馈给我们。` },
      { match: 'workstation startup failed', message: `${TERM.host}启动失败，两个目录已保留。可在服务器上查看容器日志后重试。` },
      { match: 'another install holds the data directory lock', message: '上一次安装还在服务器上运行，请稍后重试。' },
      { match: 'the data directory must be owned by the installer user with mode 0700', message: '数据目录须属 root 且权限为 0700。' },
      { match: 'the workstation image predates running as the installing user', message: `${TERM.host}镜像过旧，不支持以安装用户运行，请使用与安装器同版本的镜像。` },
      { match: 'cannot reach the local Docker engine', message: '连不上服务器上的 Docker 服务。', fix: 'systemctl enable --now docker' },
      { match: 'Docker Compose v2 is required', message: '需要 Docker Compose v2 以上（docker compose 插件）。' },
      { match: 'Compose configuration rejected', message: 'Docker Compose 拒绝了安装配置（需要 Compose v2）。' },
      // These two: transition code of the volume to directory migration (install-workstation.sh's migration block);
      // delete with that block, after the first formal v0.3.0 tag is released and every owner machine has migrated.
      { match: 'not enough free space', message: '磁盘空间不够迁移旧数据。' },
      { match: 'the migration stopped', message: `迁移中断：旧${TERM.host}已停止，旧数据卷未改动。重试即可继续。` },
      { match: 'the installer supports Linux amd64', message: `${TERM.remote}只支持 Linux amd64。` },
    ],
  },
  /** 「新建 Docker 主机」's built-in AIHub: install-workstation.sh --aihub and its `AIHub:` line. */
  aihub: {
    start: '同时启动内置 AIHub',
    hint: `只在${TERM.host}内部可用。管理员是这台 Mac 的账户（手动安装时是服务器上的${TERM.host}用户）。不勾选也可以以后在${TERM.host}的设置里启动。`,
    summary: (start: boolean) => start ? '内置 AIHub：安装后启动' : `内置 AIHub：不启动（以后可在${TERM.host}的设置里启动）`,
    /** A warning: the host is installed and added all the same. `reason` is bundle-update-reasons.ts aihubReason's sentence. */
    failed: (reason: string) => `${TERM.host}已安装，但内置 AIHub 未能启动：${reason}可以稍后在 设置 → AIHub 中启动。`,
    /** ⑤ after that failure: the app added the host but did not switch to it. */
    added: `${TERM.host}已添加，没有自动打开。`,
    open: `打开${TERM.host}`,
    /**
     * Asked for, but the installer never reported it: a Mac app before --aihub (dev.22–24) left it out. Compatibility
     * code: delete when v0.3.0 is formally released.
     */
    skipped: `这个版本的 Mac 应用不会随安装启动内置 AIHub，${TERM.host}已照常安装，可以在${TERM.host}的设置里启动。`,
  },
  /** Host resource limits: a remote host's container (docker update) and this Mac's Kiri engine. */
  /**
   * Settings → 主机 →「镜像版本」 (owner 2026-12-03): the image layer of the two-layer update. Its 「检查更新」 checks the
   * image only (GET /api/host/image/check); the Bundle is the rail's version (host-update.ts).
   */
  image: {
    check: '检查更新',
    checking: '正在检查镜像更新…',
    reading: '正在读取镜像版本…',
    unknown: '未知',
    /** A host whose Bundle predates GET /api/host/image (404). */
    unsupported: '这台主机的 Bundle 还不支持检查镜像更新，请先点左上角的版本号更新 Bundle。',
    /** base.json's version, base level and stage 0 version (lanes/D26-dist/SPLIT design §4.5). */
    base: (version: string, level: number, stage0: number) => `${version} · base level ${level} · 启动器 v${stage0}`,
    legacy: (version: string | null) => `旧版镜像（${version ?? '版本未知'}）`,
    none: '开发环境（无主机镜像）',
    latest: (level: number) => `镜像已是最新（base level ${level}）`,
    available: (version: string) => `有新镜像可用（${version}）`,
    availableLegacy: '有新镜像可用',
    reasons: {
      legacy: '这是 dev.22–25 的旧版镜像。更新镜像即迁移到新的更新频道，以后的更新都从新频道获取。',
      'base-level': (from: number, to: number) => `新镜像的基础系统从 base level ${from} 升到 ${to}。`,
      stage0: (from: number, to: number) => `新镜像带有新版启动器（stage 0 从 v${from} 升到 v${to}）。`,
      security: '这次镜像更新包含安全修复。',
    },
    /** The newest Bundle needs a higher base level than this image (its requires.base). */
    bundleNeeds: (bundle: string, level: number) => `Bundle ${bundle} 需要 base level ${level} 的镜像。`,
    bundleWaits: (bundle: string, level: number) => `Bundle ${bundle} 需要 base level ${level} 的镜像，新镜像尚未发布，请稍后再检查。`,
    noInstaller: '更新频道暂时没有可用的安装包，请稍后再检查。',
    upgrade: '升级镜像',
    upgrading: '正在升级镜像…',
    confirmTitle: '升级主机镜像？',
    /** Said once, in the confirm dialog: what an image update keeps and what it loses. */
    confirmBody: (version: string) => [
      `将通过 SSH 在服务器上下载新的安装包（${version}），核对 sha256 后运行 install-workstation.sh --upgrade。${TERM.host}容器会重启，进行中的会话和终端会中断；数据保留。`,
      '保留（都在数据目录里）：已安装的 Bundle 版本（继续使用最新的那个；镜像自带的版本只有更新时才会替换它）、AIHub 数据、会话、凭据、装在 $HOME/.local 下的 Harness、mise 工具链、Tailscale 登录。',
      '不保留：在容器里用 apt 等方式自行安装的软件，镜像更新后会丢失。',
      `新镜像没能通过健康检查时，安装器会自动回到上一镜像，${TERM.host}继续可用。`,
    ],
    confirm: '升级镜像',
    steps: ['下载并核对安装包', '下载并载入新镜像', '重启主机并等待健康检查'],
    /** The job's first phase: SSH login, finding the host's container, reading its key. */
    connecting: '正在连接服务器…',
    /** The upgrade is a job of the Mac app (IMGUPD2): it outlives Settings and a reload, not the app. */
    keepsRunning: '关闭设置或重新加载页面不会中断升级；退出 Polyforge 会中断它。',
    /** 「升级镜像」 while the host's upgrade was running already (another window, a page that missed it). */
    attached: '这台主机的镜像升级已在进行中，下面是它的进度。',
    /** Quitting the Mac app while an upgrade runs (the quit gives the installer Ctrl-C). */
    quitRunning: {
      message: '镜像升级进行中，退出会中断升级',
      detail: '退出 Polyforge 会向服务器上正在运行的安装器发送中断，升级不会完成，结果也不会保留。可以稍后在 设置 → 主机 重新升级。',
      cancel: '继续升级',
      confirm: '仍然退出',
    },
    /** Drops the job's outcome. */
    dismiss: '知道了',
    done: (version: string) => `镜像已升级到 ${version}。主机已重启，重新加载页面以连接新镜像。`,
    reload: '重新加载页面',
    rolledBack: `新镜像没能通过健康检查，安装器已回到上一镜像，${TERM.host}继续可用，数据未受影响。`,
    failed: '镜像升级失败。',
    shaMismatch: '服务器下载到的安装包与更新频道签名清单里的 sha256 不一致，已停止，主机没有改动。请稍后重试。',
    copyDetail: '复制详情',
    detailCopied: '已复制',
    /** No SSH target saved for this host (added by hand) or a browser: the command to run on the server. */
    manualTitle: '在服务器上运行以下命令升级镜像：',
    manualHint: '以安装主机时的用户运行；命令会提示输入主机密钥。下载的安装包先核对 sha256 再运行。',
    manualPlaceholder: '把命令里的 <安装时的数据目录> 换成安装时的 --data-dir。',
    copyCommand: '复制命令',
    commandCopied: '已复制命令。',
    /** The Mac's local host: the image ships inside the app, so its check is the app's (menu 「检查更新…」). */
    macApp: '本机镜像随 Polyforge 应用一起更新：此处的「检查更新」与菜单 Polyforge →「检查更新…」相同。',
    macLatest: (current: string) => `Polyforge 已是最新版本（${current}）`,
    macOffered: (version: string) => `已提示安装新版 Polyforge ${version}`,
    macFailed: '无法检查 Polyforge 更新。请检查网络后重试。',
    macBusy: '正在检查 Polyforge 更新…',
    /** A Mac host's page in a browser: the app updates it. */
    macBrowser: '在这台 Mac 上打开 Polyforge，用菜单 Polyforge →「检查更新…」安装新版应用即可更新镜像。',
  },
  resources: {
    title: '资源上限',
    cpus: 'CPU 上限（核）',
    memory: '内存上限（MiB）',
    placeholder: '默认 70%',
    defaults: (cpus: number, memory: string) => `资源上限：CPU ${cpus} 核、内存 ${memory}（服务器的 70%）`,
    remote: (cpus: number, memory: string, totalCpus: number, totalMemory: string) =>
      `CPU ${cpus} 核 · 内存 ${memory}（服务器 ${totalCpus} 核 / ${totalMemory}）`,
    local: (cpus: number, memory: string, totalCpus: number, totalMemory: string) =>
      `资源上限：CPU ${cpus} 核 · 内存 ${memory}（这台 Mac ${totalCpus} 核 / ${totalMemory}）`,
    unlimited: '不限',
    effective: (cpus: number, memory: string) => `当前生效：${cpus} 核 / ${memory}，重启${TERM.local}后生效。`,
    notApplied: '尚未生效',
    restarting: `正在重启${TERM.local}…`,
    /** This Mac's two limits, saved together in place. */
    limits: 'CPU 与内存',
    reset: '恢复默认',
    /**
     * A remote host's limits, edited in place and applied at once by docker update (main/remote-install.ts). The
     * question before it says what really happens: nothing restarts, unless memory goes below what the host uses now.
     */
    applyTitle: '修改资源上限？',
    applyBody: (cpus: number, memory: string) => `改为 CPU ${cpus} 核、内存 ${memory}，立即生效。`,
    applyLive: `不会重启${TERM.host}容器，进行中的会话和终端不受影响。`,
    applyLower: (memory: string) => `调低了内存上限：如果${TERM.host}当前用的内存超过 ${memory}，系统会结束${TERM.host}里的进程，` +
      `${TERM.host}容器随之重启，进行中的会话和终端会中断；没有超过时不会重启。`,
    /** Beside × while a limit is changed: Enter asks first. */
    applyHint: 'Enter 修改 · Esc 撤销',
    apply: '修改',
    applying: '正在修改资源上限…',
    applied: '新上限已生效。',
    lost: '连接在修改途中断开，不确定新上限是否已生效。请稍后回到这里查看。',
    copyDetail: '复制详情',
    detailCopied: '已复制',
    restartTitle: `需要重启${TERM.local}才生效`,
    restartBody: `重启会停止${TERM.local}正在运行的会话和终端，同一个 Kiri 里你自己的其他容器也会被停止。现在重启？`,
    later: '稍后',
    restart: `重启${TERM.local}`,
    userKiri: `Kiri 引擎由你自己安装的 Kiri 启动，资源上限请在 Kiri 的设置里调整；或退出 Kiri 后再重启${TERM.local}。`,
    /** HostMemoryNotice's toast after an OOM kill in the host's cgroup. */
    oom: `${TERM.host}内存不足，系统结束了一个进程（可能是正在运行的会话）。可在 设置 → ${TERM.host} → 资源上限 调高内存。`,
    err: {
      cpus: (max?: number) => max === undefined ? 'CPU 上限须为正整数。' : `CPU 上限须为 1 到 ${max} 之间的整数。`,
      memory: (min: number, max?: number) =>
        max === undefined ? `内存上限须为不小于 ${min} 的整数（MiB）。` : `内存上限须为 ${min} 到 ${max} 之间的整数（MiB）。`,
      memoryTooSmall: (min: number, total: string) => `内存只有 ${total}，不够设置上限（至少 ${min} MiB）。`,
    },
  },
} as const;
