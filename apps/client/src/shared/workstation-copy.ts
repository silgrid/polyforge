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
    /** A saved host answering as another host (WorkstationStatus 'host-mismatch'). */
    hostMismatch: '地址不符',
    /** The end of a Mac app's row (owner 12-06, polyforge#314): that host's page in 设置. */
    manage: '管理…',
    manageRow: (name: string) => `管理 ${name}…`,
    add: `添加${TERM.remote}`,
    summary: (name: string) => `切换${TERM.host}，当前为 ${name}`,
    opening: (name: string) => `正在打开 ${name}…`,
    /** A phone app's host switcher (owner 12-05 「乙」): adding happens in the app's own host list. */
    phoneAdd: `添加${TERM.host}…`,
    refused: '已拒绝',
    revoked: '已移除',
    revokedHint: `在「添加${TERM.host}…」里重新配对`,
    /** The app's switchHost threw (outside its contract, which answers a failure with its own sentence). */
    switchFailed: (reason: string) => `切换${TERM.host}失败：${reason}`,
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
    // The server's own directories, not the host's (owner Q13, dev.30: no exception to TERM any more).
    dataDir: '数据目录（服务器上）',
    /** A new Docker host's directories follow its name until edited (shared/workstation-install.ts defaultDataDir). */
    dataDirHint: '默认随名称变为 ~/polyforge/<名称>/data，每台主机用自己的目录；重装时沿用同一目录即可保留数据。',
    dataDirPlaceholder: '~/polyforge/<名称>/data',
    workspaceDirPlaceholder: '~/polyforge/<名称>/workspace',
    workspaceDir: '工作空间目录（服务器上）',
    workspaceDirHint: '挂到主机的 /workspace；不存在时由安装器新建。',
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
    installHost: `新建${TERM.host}的地址须为域名或 IP 地址。`,
    /** install-workstation.sh serves a host published on a non-loopback address over HTTPS only (dev.31). */
    httpRemote: `远程${TERM.host}只能用 HTTPS；HTTP 只用于 localhost、127.0.0.0/8 或 ::1。`,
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
    dataDir: '数据目录须为绝对路径或 ~/ 开头，不能是根目录，不含冒号或 ..。',
    workspaceDir: '工作空间目录须为绝对路径或 ~/ 开头，不能是根目录，不含冒号或 ..。',
    protected: '目录不能位于 /run、/proc、/sys 或 /dev。',
    workspaceOverlap: '工作空间目录不能与数据目录相同，也不能互相包含。',
    /** A proxy mode or CA the main process refuses (never from a page of this version). */
    network: `${TERM.host}的网络设置无效。`,
  },
  fail: {
    keyRejected: (name: string) => `${name} 拒绝了密钥，请更新密钥。`,
    offline: (name: string) => `${name} 当前离线。`,
    /**
     * An HTTPS certificate this Mac cannot verify, with a way to the internal CA only that host's page trusts
     * (main/remote-auth.ts tlsMessage): `saved`, the saved host at that address, reads it again over its saved SSH
     * target (`ssh`, 「重新取回证书」 in its 网络 block); else the add dialog's SSH login reads it (「直接连接」), whose form
     * takes no name or address saved already, so a host saved by hand is removed first.
     */
    tls: (name: string, saved?: { name: string; ssh: boolean }) => {
      // That host's page (owner 12-06, polyforge#314): 「管理…」 at its row of the host menu.
      const where = (host: string) => `顶栏${TERM.host}菜单「${host}」一行的「管理…」`;
      const login = `用「添加${TERM.remote} › 新建 Docker ${TERM.host}」登录这台服务器，在已有${TERM.host}里选「直接连接」，会经 SSH 取回证书（不重装）`;
      const system = '在这台 Mac 的系统中信任它的证书';
      if (!saved) return `无法验证 ${name} 的 HTTPS 证书：${login}；或${system}。`;
      if (saved.ssh) return `无法验证 ${name} 的 HTTPS 证书：点${where(saved.name)}，在「网络」点「重新取回证书」。`;
      return `无法验证 ${name} 的 HTTPS 证书：${system}；或点${where(saved.name)}，从这台 Mac 移除它，再${login}。`;
    },
    /**
     * A saved HTTP address whose port now answers TLS (main/remote-auth.ts): the installer moved the host to HTTPS on the
     * same host and port (dev.31). The add dialog's SSH login reads its CA and moves the saved one (「直接连接」).
     */
    movedToHttps: (name: string) =>
      `${name} 已改用 HTTPS（远程${TERM.host}升级镜像后只走 HTTPS）：用「添加${TERM.remote} › 新建 Docker ${TERM.host}」登录这台服务器，在已有${TERM.host}里选「直接连接」，会经 SSH 取回证书并改好保存的地址（不重装）。`,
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
    /** 设置 › 主机 › 此主机: the host this window shows. */
    nav: `此${TERM.host}`,
    /** Back from another saved host's page (the host menu's 「管理…」) to 此主机. */
    back: `返回此${TERM.host}`,
    status: { online: '在线', offline: '离线', 'host-mismatch': '地址不符', unchecked: '未检查' } satisfies Record<WorkstationStatus, string>,
    open: `打开${TERM.host}`,
    /** Only this Mac's record of a host goes (K3, K4): the entry says so. */
    remove: '从这台 Mac 移除',
    removeHelp: `只删这台 Mac 上的地址和密钥，服务器上的${TERM.host}不动。`,
    removeTitle: (name: string) => `从这台 Mac 移除「${name}」？`,
    removeBody: [`只删这台 Mac 上的地址和密钥。`, `服务器上的${TERM.host}和数据不动。`],
    removeConfirm: '移除',
    removed: (name: string) => `已移除 ${name}。`,
    /** The shown remote host's own page (removeCurrent). */
    removeCurrentBody: [
      `只删这台 Mac 上的地址和密钥，服务器数据不动。`,
      `会先切到${TERM.local}再删，以后可重新添加。`,
    ],
    removingCurrent: `正在切换到${TERM.local}…`,
    installParams: '安装参数',
    reinstall: '复制重装命令',
    reinstallHint: '运行时会提示输入密钥。',
    reinstallCopied: '已复制重装命令。',
    /** A Mac app before the bridge (dev.22–24). Compatibility code: delete when v0.3.0 is formally released. */
    oldApp: `更新 Polyforge Mac 应用后可添加和切换${TERM.remote}。`,
    /**
     * A host's page names its rows 名称 and 地址 (UI-COPY A25): the page says whose already. The add dialog and the
     * launcher, which name no host yet, say dialog.name and dialog.address.
     */
    name: '名称',
    address: '地址',
    /** The address and key, saved together in place. */
    link: '地址与密钥',
    /** The section of a remote host's name, address and key: this Mac's record of it. */
    record: '连接',
    connection: '连接状态',
    connected: '已连接',
    disconnected: '未连接',
    /** A remote host's network block on its card: the proxy switch and an HTTPS host's internal CA. */
    network: '网络',
    /** A remote host's proxy mode (ClientWorkstation.proxy), a switch on its card. */
    proxy: '直连（不经过系统代理）',
    proxyHint: '内网或 VPN 里经代理连不上时打开；切换后页面会重连。',
    /** An HTTPS host's internal CA (ClientWorkstation.ca), trusted by its own page only. */
    certificate: 'HTTPS 证书',
    caTrusted: (fingerprint: string) => `已信任它的内部证书（SHA-256 ${fingerprint.slice(0, 23)}…），只用于此${TERM.host}页面。`,
    caMissing: `没有保存它的内部证书，须由这台 Mac 的系统信任。`,
    caRefetch: '重新取回证书',
    caRefetching: '正在经 SSH 取回证书…',
    caFetched: `已取回证书；有变化时此${TERM.host}页面会重新打开。`,
    /** The image layer (owner 2026-12-03): base system + stage 0; the Bundle is the rail's version. */
    version: '镜像版本',
    bundleVersion: 'Bundle 版本',
    /** The section of both layers and its 「刷新」. */
    versions: '版本',
    notConnected: `未连接${TERM.host}`,
    /** The Harness block gave way to a pointer (S4): install states and models are the Harness page's. */
    harness: 'Harness',
    harnessHelp: '安装状态、更新与模型都在 Harness 页。',
    toHarness: '前往 Harness',
    /** A browser's sign-out (K7, K10): this browser's login to the host, at the page's end, asked first. */
    signIn: '登录',
    signOutLabel: '此浏览器',
    signOut: '退出此浏览器',
    signOutHelp: `退出后需再输入${TERM.host}密钥才能打开。`,
    signOutTitle: '退出此浏览器？',
    signOutBody: `此浏览器会退出此${TERM.host}，再打开时需输入${TERM.host}密钥。`,
    signOutConfirm: '退出',
  },
  /** Settings → 主机 on this Mac's own host: both data volumes packed into one file the user keeps. */
  export: {
    title: '数据',
    action: '导出数据',
    /** Beside the button (BH24): the host pauses while it exports. */
    note: `导出期间${TERM.local}暂停；备份含凭据，请妥善保管。`,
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
    note: `在浏览器或安卓 App 里登录${TERM.local}时使用。`,
    show: `显示${TERM.host}密钥`,
    copy: `复制${TERM.host}密钥`,
    askShow: `显示${TERM.local}的${TERM.host}密钥？`,
    askCopy: `复制${TERM.local}的${TERM.host}密钥？`,
    body: [
      `拿到它的人能登录这台 Mac 的${TERM.host}。`,
      '只在自己的设备上用，不要发给别人。',
    ],
    showHint: (seconds: number) => `${seconds} 秒后或离开此页时自动隐藏。`,
    copyHint: (seconds: number) => `${seconds} 秒后自动清除剪贴板。`,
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
   * Quitting the Mac app (main/app-quit.ts, the launcher's quit view): this Mac's host stops, kept and not removed; a
   * remote host's page only disconnects, and nothing here may read as if that host stopped too.
   */
  quit: {
    title: `正在保存${TERM.local}现场…`,
    waited: (seconds: number) => `已等待 ${seconds} 秒`,
    kept: `${TERM.local}只停止、不删除，数据都保留。`,
    remote: `${TERM.remote}只断开连接，不会停止。`,
    slow: `停止${TERM.local}比平常慢。可以继续等待，也可以强制退出。`,
    failedTitle: `没能停止${TERM.local}`,
    after: `强制退出后${TERM.local}可能仍在运行，下次打开 Polyforge 时会接管它。`,
    force: '强制退出',
  },
  /**
   * This Mac's host runs its previous host image (workstation/kiri/start.mjs `image`): the app's new image did not
   * become healthy and was rolled back ('reverted'), or it failed on an earlier start and is held back ('held').
   */
  /** This Mac's host image did not start (start.mjs reverted or held it back); the image comes from the channel (MACSPLIT). */
  localImage: {
    reverted: {
      message: '新镜像无法启动，已回到上一镜像',
      detail: `从分发频道下载的${TERM.host}镜像没有正常启动，${TERM.local}已经换回之前的镜像运行，数据未受影响。请把这个情况反馈给我们。`,
    },
    held: {
      message: '新镜像无法启动，已回到上一镜像',
      detail: `从分发频道下载的${TERM.host}镜像上次没能启动，${TERM.local}继续用之前的镜像运行。频道有更新的镜像后，可在 设置 › ${TERM.host} › 此${TERM.host}「升级镜像」再试。请把这个情况反馈给我们。`,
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
    passwordRejected: '用户名或密码不对，或服务器禁止 root 密码登录（sshd 的 PermitRootLogin）；可改用公钥。',
    hostUnknownTitle: (host: string, port: number) => `首次连接 ${host}:${port}`,
    verifyHint: '可在服务器上运行下面的命令核对指纹：',
    trust: '信任并继续',
    knownKey: '上次记住的指纹',
    newKey: '这次的指纹',
    verified: '我已在服务器上核对',
    trustNew: '我已核对，信任新指纹',
    manualInstall: '手动安装（复制命令）',
    /** A report script past reportWait (remote-install.ts): the login worked, the server's Docker did not answer. */
    commandTimeout: '服务器命令 60 秒无响应，请检查 Docker 后重试。',
    fail: {
      invalid: '请检查填写的内容。',
      busy: '上一个操作还在进行，请稍候。',
      'not-found': 'SSH 会话已结束，请重新登录。',
      unreachable: '连不上服务器的 SSH 端口，请检查服务器地址、端口和防火墙。',
      timeout: 'SSH 连接超时。',
      'host-unknown': '首次连接这台服务器，请先核对指纹。',
      'host-changed': '服务器指纹变了（重装或被冒充），请先在服务器上核对。',
      'auth-rejected': '服务器拒绝了登录。',
      'password-not-allowed': '服务器禁止密码登录：先以 root 运行追加命令，再用公钥。',
      'key-not-accepted': '公钥已写入但未被接受，请检查 sshd 的公钥登录设置（PubkeyAuthentication、PermitRootLogin、AuthorizedKeysFile）。',
      'not-root': rootOnly,
      'docker-present': '服务器上已经有 Docker，应用不会改动它的配置。',
      'docker-unsupported': '这台服务器不能自动安装 Docker，请按说明手动安装。',
      disconnected: `连接已断开，安装可能仍在服务器上继续。重新连接后，预检会显示这台${TERM.host}的状态。`,
      cancelled: '已取消。已开始的步骤可能留在服务器上，之后可以重新运行。',
      'remote-failed': '服务器上的命令执行失败。',
      'install-failed': '安装失败。',
      'rolled-back': '新镜像没起来，已回到上一镜像，数据无损。',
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
    step: { form: '填信息', login: '登录', precheck: '预检结果', run: '安装日志', hosts: '选择主机', done: '完成' },
    target: (user: string, host: string, port: number) => `${user}@${host}:${port}`,
    hostChanged: (host: string, port: number) => `${host}:${port} 的指纹和上次不同`,
    checking: '正在检查…',
    log: '安装日志',
    copied: '已复制。',
  },
  /** 连接已有主机 › 通过 SSH: log in to the server, pick one of its hosts, and the app reads its address and key. */
  attach: {
    via: '连接方法',
    key: '地址 + 密钥',
    ssh: '通过 SSH',
    intro: `用 SSH 登录服务器，从上面已有的${TERM.host}里选一台连接，不用手填地址和密钥。`,
    steps: '连接步骤',
    hostHint: '服务器的域名或 IP。',
    connect: `登录并查找${TERM.host}`,
    finding: `正在查找${TERM.host}…`,
    none: `这台机器上没有${TERM.host}，可改用新建 Docker ${TERM.host}。`,
    toInstall: `改用新建 Docker ${TERM.host}`,
    refind: '重新查找',
    opening: `正在打开${TERM.host}…`,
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
      fail: (os: string, arch: string) => `只支持 Linux amd64，这台是 ${os}/${arch}。`,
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
      rootless: '不支持 rootless Docker，请用系统 Docker。',
      replace: `请改用 Docker 官方的 Docker Engine 和 Compose 插件：${dockerDocs}`,
    },
    dockerService: { fail: 'Docker 服务没有运行。', fix: 'systemctl enable --now docker' },
    engine: { fail: 'Docker 引擎必须是 Linux amd64。' },
    compose: {
      pass: (version: string) => `Compose ${version}`,
      fail: '需要 Docker Compose v2（docker compose 插件）。',
      fix: { deb: 'apt-get install -y docker-compose-plugin', rpm: 'dnf install -y docker-compose-plugin' },
    },
    port: {
      pass: (port: number) => `端口 ${port} 空闲`,
      reuse: (port: number) => `端口 ${port} 由这个数据目录的${TERM.host}使用，将沿用`,
      taken: (port: number, owner: string) => `端口 ${port} 已被占用（${owner}），请换一个对外端口。`,
      takenHost: (port: number, dataDir: string) =>
        `端口 ${port} 已被另一台 Polyforge ${TERM.host}使用（数据目录 ${dataDir}）。要连接它，用下面这台${TERM.host}的「直接连接」；要另装一台，换一个对外端口。`,
      /** 「改用 N」: the first free port above the taken one. */
      suggest: (port: number) => `改用 ${port}`,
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
      /** One of this install's directories inside one of another host's (or the other way round). */
      overlap: (kind: '数据目录' | '工作空间目录', dir: string, origin: string) =>
        `${kind} ${dir} 和已有${TERM.host} ${origin} 的目录重叠（一个在另一个里面）。每台${TERM.host}要用自己的两个目录：换一个名称或目录。`,
    },
    /** The host runs as the user who runs the installer (install-workstation.sh): the SSH login; `uid` is its. */
    user: {
      login: (uid: string) => `容器用户：${uid === '0' ? 'root' : `UID ${uid}`}（与 SSH 登录用户一致）`,
      handOver: '；现有主机数据将改属这个用户',
    },
    download: {
      /** The installer and both images come from the same channel host: one check for all three. */
      fail: (host: string) => `服务器连不上下载站 ${host}，请检查代理和防火墙后重新检查（代理设 https_proxy）。`,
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
    savedAs: (name: string) => `已添加为「${name}」`,
    /** The host in the data directory this install names (PrecheckResult.target): connect (the default) or reinstall. */
    target: {
      title: `这个数据目录里已有${TERM.host}`,
      intro: (dataDir: string, origin: string, saved?: string) =>
        `数据目录 ${dataDir} 里已有一台${TERM.host}（${origin}${saved ? `，这台 Mac 上叫「${saved}」` : ''}）。`,
      choice: '怎么处理',
      connect: '直接连接（不重装）',
      start: '启动并连接（不重装）',
      reinstall: '重装',
      warning: `重装会换密钥，其他设备要重新登录或配对；数据目录和工作空间里的内容保留。`,
      confirm: `我确认重装这台${TERM.host}`,
      /** install() refusing a plan on an existing host that was not confirmed (an older page, say). */
      unconfirmed: `这个数据目录里已有一台${TERM.host}：在预检里选「重装」并勾选确认后才能安装，或者直接连接它。`,
    },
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
    intro: '用 Docker 官方脚本安装 Docker 和 Compose 并启用。',
    dataRoot: 'Docker 数据目录（data-root）',
    dataRootHint: '镜像和容器存放的位置。',
    /** daemon.json (shown below it) has the log limits; what it leaves out. */
    noMirror: '不配置镜像加速。',
    commands: '将在服务器上以 root 运行的命令',
    config: (path: string) => `将写入 ${path}`,
    confirm: '确认并安装',
    cancel: '取消',
    done: 'Docker 已安装，正在重新检查…',
    cancelConfirm: '中断可能留下装了一半的软件包，之后可再装。确定取消？',
    unsupported: (system: string) => `${system} 不在 Docker 官方安装脚本的支持范围内，请手动安装。`,
    noSystemd: '这台服务器没有 systemd，无法自动启用 Docker 服务，请手动安装。',
    manual: `按 Docker 文档安装并启用 docker，然后点「重新检查」：${dockerDocs}`,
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
      `${TERM.host}已运行但连不上 ${origin}：请放行端口 ${port}（云服务器含安全组）。`,
    macUnreachableFix: (port: number) => `ufw allow ${port}/tcp\nfirewall-cmd --add-port=${port}/tcp --permanent && firewall-cmd --reload`,
    /** Connecting over SSH to a host published on its server's loopback only: this login's tunnel is the way in. */
    loopbackOnly: (origin: string) => `${TERM.host}只在服务器本机可达（${origin}）：在这台 Mac 上运行下面的命令打开 SSH 隧道（保持终端开着）后点「重试」；` +
      `长期使用请在${TERM.host}的 设置 › 对外访问 打开 Tailscale。`,
    /** After macUnreachable when connecting to a host that is there: 对外访问 avoids opening the port. */
    remoteAccess: `也可以在${TERM.host}的 设置 › 对外访问 打开 Tailscale，经 Tailscale 连接。`,
    noResponse: `${TERM.host}没有响应。可在服务器上查看容器日志后重试。`,
    noResponseFix: (container: string) => `docker logs --tail 100 ${container}`,
    /** An HTTPS host's internal CA could not be read over SSH (remote-install.ts caScript). */
    noCa: `没取回${TERM.host}的 HTTPS 证书，未添加；确认 Caddy 在运行后重试。`,
    noCaFix: 'docker ps --filter label=com.docker.compose.service=caddy',
    /** fetchHostCa for a host whose address is not https://. */
    caHttp: `这台${TERM.host}用 HTTP 访问，没有 HTTPS 证书。`,
    /** The app's own installer source (its seed's channel and version) could not be read for this install. */
    noSource: '读不到本应用自带的安装包信息，请重试；仍失败时重新安装 Mac 应用。',
    /** An image upgrade: the channel's newest installer envelope could not be read or did not verify. */
    noLatest: '读不到更新频道的安装包信息（网络不通或签名校验失败），请稍后重试。',
    /** Exit 10 (install-workstation.sh --upgrade): the new image did not become healthy and the host runs the previous one. */
    rolledBack: '新镜像没起来，已回到上一镜像，数据无损，可直接连接。',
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
    /** install-workstation.sh's 'install-workstation: …' sentences, first match wins; each `match` must stay in the script.
     * `fix` is a command to copy, or a function of the installer's sentence that picks one out of it. */
    errors: [
      // 'downloading the host image failed (…)' and the HTTPS front's (Caddy): the script writes `downloading the $label failed`.
      { match: 'downloading the ', message: `镜像下载失败：检查服务器能否访问 ${DOWNLOAD_HOST}（代理设 https_proxy）；重试会续传。` },
      { match: 'not the pinned', message: `服务器上的${TERM.host}镜像文件与安装包记录的不一致，请删除安装器旁的镜像文件后重试。` },
      { match: 'nor did the previous image', message: '新镜像和回退都失败，目录已保留；查看容器日志后重试。' },
      { match: 'the host runs the previous image', message: '新镜像没起来，已回到上一镜像，数据无损，可直接连接。' },
      // A new host whose HTTPS front did not start after the port check is removed again (README 检查之后仍失败): no
      // container logs are left. Removing it failing too: its last line ends with the command to run by hand.
      { match: 'the new host was removed', message: `新装的${TERM.host}没起来（HTTPS 前置 Caddy 起不来，多半是端口刚被别的程序占用），已撤掉它的容器，两个目录已保留；排除原因后重试即可。` },
      { match: 'removing the new host failed too', message: `新装的${TERM.host}没起来，撤掉它的容器也失败了；请在服务器上运行下面的命令手工删除，再重试。`,
        fix: (text: string) => text.includes('remove it with: ') ? text.slice(text.indexOf('remove it with: ') + 'remove it with: '.length).trim() : undefined },
      // The first start could not download the latest Bundle (the channel unreachable, or a proxy refusing it, which
      // fails the health gate at once): the server's network or proxy, not the container logs.
      { match: 'first-start-needs-network', message: `${TERM.host}第一次启动要联网下载最新的 Bundle，没能下载下来，两个目录已保留。请检查服务器的网络；经代理上网时检查安装所用 shell 里的代理变量（或代理的用户名密码），再重试。` },
      { match: 'workstation startup failed', message: `${TERM.host}启动失败，两个目录已保留。可在服务器上查看容器日志后重试。` },
      { match: 'another install holds the data directory lock', message: '上一次安装还在服务器上运行，请稍后重试。' },
      { match: 'the data directory must be owned by the installer user with mode 0700', message: '数据目录须属 root 且权限为 0700。' },
      { match: 'the workstation image has no enter-station.sh entrypoint', message: `${TERM.host}镜像过旧，请使用与安装器同版本的镜像。` },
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
    hint: `仅${TERM.host}内部可用，管理员是这台 Mac 的账户；也可以以后再启动。`,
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
    skipped: `此版本应用不随安装启动 AIHub，可在${TERM.host}设置里启动。`,
  },
  /** Host resource limits: a remote host's container (docker update) and this Mac's Kiri engine. */
  /**
   * Settings → 主机 →「镜像版本」 (owner 2026-12-03): the image layer of the two-layer update. Its 「检查更新」 checks the
   * image only (GET /api/host/image/check); the Bundle is the rail's version (host-update.ts).
   */
  image: {
    /** K9: the image's check, named apart from the Bundle's. */
    check: '检查镜像更新',
    checking: '正在检查镜像更新…',
    reading: '正在读取镜像版本…',
    unknown: '未知',
    /** A host whose Bundle predates GET /api/host/image (404). */
    unsupported: `此${TERM.host}的 Bundle 过旧，先更新 Bundle 再查镜像。`,
    /** base.json's version, base level and stage 0 version (lanes/D26-dist/SPLIT design §4.5). */
    base: (version: string, level: number, stage0: number) => `${version} · base level ${level} · 启动器 v${stage0}`,
    legacy: (version: string | null) => `旧版镜像（${version ?? '版本未知'}）`,
    none: '源码运行（无主机镜像）',
    latest: (level: number) => `镜像已是最新（base level ${level}）`,
    available: (version: string) => `有新镜像可用（${version}）`,
    availableLegacy: '有新镜像可用',
    reasons: {
      legacy: '旧版镜像（dev.22–25），更新即迁到新频道。',
      'base-level': (from: number, to: number) => `新镜像的基础系统从 base level ${from} 升到 ${to}。`,
      stage0: (from: number, to: number) => `新镜像带有新版启动器（stage 0 从 v${from} 升到 v${to}）。`,
      security: '这次镜像更新包含安全修复。',
    },
    /** The newest Bundle needs a higher base level than this image (its requires.base). */
    bundleNeeds: (bundle: string, level: number) => `Bundle ${bundle} 需要 base level ${level} 的镜像。`,
    bundleWaits: (bundle: string, level: number) => `Bundle ${bundle} 需 base level ${level} 的镜像，尚未发布，稍后再查。`,
    noInstaller: '更新频道暂时没有可用的安装包，请稍后再检查。',
    /** The chosen channel's newest is not newer than the host's image: an upgrade never goes back. */
    notNewer: (latest: string, current: string) => `更新频道最新的是 ${latest}，不比此${TERM.host}的 ${current} 新；等频道发布更新的版本再升级。`,
    upgrade: '升级镜像',
    upgrading: '正在升级镜像…',
    confirmTitle: '升级主机镜像？',
    /** Said once, in the confirm dialog (§2.2 rule 3): what an image update loses, then its steps under 「了解更多」. */
    confirmBody: [
      `${TERM.host}容器会重启，会话和终端会中断。`,
      '数据保留；失败会自动回到上一镜像。',
      '容器里自行用 apt 装的软件会丢失。',
    ],
    confirmMore: (version: string) => [
      `经 SSH 在服务器上下载安装包 ${version}，核对 sha256 后运行 install-workstation.sh --upgrade。`,
      '保留（都在数据目录里）：已装的 Bundle、AIHub 数据、会话、凭据、$HOME/.local 下的 Harness 和自己装的开发工具、Tailscale 登录。',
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
      detail: `退出 Polyforge 会向服务器上正在运行的安装器发送中断，升级不会完成，结果也不会保留。可以稍后在 设置 › ${TERM.host} › 此${TERM.host} 重新升级。`,
      cancel: '继续升级',
      confirm: '仍然退出',
    },
    /** Drops the job's outcome. */
    dismiss: '知道了',
    done: (version: string) => `镜像已升级到 ${version}。主机已重启，重新加载页面以连接新镜像。`,
    reload: '重新加载页面',
    rolledBack: `新镜像没能通过健康检查，安装器已回到上一镜像，${TERM.host}继续可用，数据未受影响。`,
    /** The installer moved this HTTP host to HTTPS (dev.31) and the app followed it over SSH (ImageUpgradeJob.moved). */
    moved: (origin: string) => `${TERM.host}已改用 HTTPS：应用已经 SSH 取回它的证书，保存的地址改为 ${origin}。`,
    /** …and could not follow it: the way that does. */
    movedFailed: (origin: string, reason: string) =>
      `${TERM.host}已改用 HTTPS（${origin}），应用没能自动跟上：${reason} 请用「添加${TERM.remote} › 新建 Docker ${TERM.host}」登录这台服务器，在已有${TERM.host}里选「直接连接」（不重装）。`,
    failed: '镜像升级失败。',
    shaMismatch: `安装包校验不符，已停止，${TERM.host}未改动。请稍后重试。`,
    copyDetail: '复制详情',
    detailCopied: '已复制',
    /** No SSH target saved for this host (added by hand) or a browser: the command to run on the server. */
    manualTitle: '在服务器上运行以下命令升级镜像：',
    manualHint: `用安装时的账户运行，按提示输入${TERM.host}密钥。`,
    manualPlaceholder: '把命令里的 <安装时的数据目录> 换成安装时的 --data-dir。',
    /** The manual upgrade of a host reached over plain HTTP on a non-loopback address: the installer moves it to HTTPS. */
    manualMoves: (origin: string) =>
      `这台${TERM.host}现在用 HTTP 访问：升级后改用 HTTPS（${origin}），现在的 http:// 地址不再可用。Polyforge 应用里经 SSH 连接一次即可跟上（「添加${TERM.remote} › 新建 Docker ${TERM.host}」登录这台服务器，在已有${TERM.host}里选「直接连接」，不重装）；浏览器要先信任它的证书。`,
    copyCommand: '复制命令',
    commandCopied: '已复制命令。',
    /**
     * The Mac's local host in an app before MACSPLIT (dev.30 and older: the image ships inside the app), whose bridge has
     * no upgradeImage: only the app menu's 「检查更新…」 updates it.
     */
    macApp: '随 Polyforge 应用更新，用菜单「检查更新…」。',
    /** A Mac host's page in a browser: the Mac app upgrades its own host's image (an app before dev.31 updates itself first). */
    macBrowser: `在这台 Mac 上打开 Polyforge 应用，到 设置 › ${TERM.host} › 此${TERM.host} 点「升级镜像」（旧版应用先用菜单「检查更新…」更新应用）。`,
    /** This Mac's own host since MACSPLIT (dev.31): the image comes from the channel, the app downloads and loads it. */
    localConfirmMore: (version: string) => [
      `从分发频道下载主机镜像 ${version}（arm64），按签名清单核对 sha256 后载入本机的 Kiri，再用它重启${TERM.local}。`,
      '保留（都在数据卷里）：已装的 Bundle、AIHub 数据、会话、凭据、$HOME/.local 下的 Harness 和自己装的开发工具、Tailscale 登录。',
    ],
    /** The main process took the upgrade: its steps show in the page's update strip, its outcome as a toast. */
    localStarted: `正在升级${TERM.local}镜像，进度显示在页面顶部；${TERM.local}重启后页面会自动刷新。`,
    localDone: (version: string) => `${TERM.local}镜像已升级到 ${version}，${TERM.local}已重启。`,
    localRolledBack: `新镜像没能通过健康检查，已回到上一镜像，${TERM.local}继续可用，数据未受影响。`,
  },
  resources: {
    title: '资源上限',
    cpus: 'CPU 上限（核）',
    memory: '内存上限（MiB）',
    placeholder: '默认 70%',
    defaults: (cpus: number, memory: string) => `资源上限：CPU ${cpus} 核、内存 ${memory}（服务器的 70%）`,
    remote: (cpus: number, memory: string, totalCpus: number, totalMemory: string) =>
      `CPU ${cpus} 核 · 内存 ${memory}（服务器 ${totalCpus} 核 / ${totalMemory}）`,
    /** The row of the limits a host has now. */
    now: '当前上限',
    localNow: (cpus: number, memory: string, totalCpus: number, totalMemory: string) =>
      `CPU ${cpus} 核 · 内存 ${memory}（这台 Mac ${totalCpus} 核 / ${totalMemory}）`,
    unlimited: '不限',
    effective: (cpus: number, memory: string) => `当前生效：${cpus} 核 / ${memory}，重启${TERM.local}后生效。`,
    notApplied: '尚未生效',
    restarting: `正在重启${TERM.local}…`,
    /** This Mac's two limits, saved together in place. */
    limits: 'CPU 与内存',
    /**
     * A remote host's limits, edited in place and applied at once by docker update (main/remote-install.ts). The
     * question before it says what really happens: nothing restarts, unless memory goes below what the host uses now.
     */
    applyTitle: '修改资源上限？',
    applyBody: (cpus: number, memory: string) => `改为 CPU ${cpus} 核、内存 ${memory}，立即生效。`,
    applyLive: `不会重启${TERM.host}容器，会话和终端不受影响。`,
    applyLower: (memory: string) => `用量超过 ${memory} 时容器会重启，会话中断。`,
    /** Beside × while a limit is changed: Enter asks first. */
    applyHint: 'Enter 修改 · Esc 撤销',
    apply: '修改',
    applying: '正在修改资源上限…',
    applied: '新上限已生效。',
    lost: '连接在修改途中断开，不确定新上限是否已生效。请稍后回到这里查看。',
    copyDetail: '复制详情',
    detailCopied: '已复制',
    restartTitle: `需要重启${TERM.local}才生效`,
    restartBody: `会停止${TERM.local}的会话、终端和同一 Kiri 里的其他容器。现在重启？`,
    later: '稍后',
    restart: `重启${TERM.local}`,
    userKiri: 'Kiri 由你自己的 Kiri 应用启动，请在 Kiri 设置里调上限。',
    /** HostMemoryNotice's toast after an OOM kill in the host's cgroup. */
    oom: `${TERM.host}内存不足，结束了一个进程；可在 设置 › ${TERM.host} › 此${TERM.host} 调高。`,
    err: {
      cpus: (max?: number) => max === undefined ? 'CPU 上限须为正整数。' : `CPU 上限须为 1 到 ${max} 之间的整数。`,
      memory: (min: number, max?: number) =>
        max === undefined ? `内存上限须为不小于 ${min} 的整数（MiB）。` : `内存上限须为 ${min} 到 ${max} 之间的整数（MiB）。`,
      memoryTooSmall: (min: number, total: string) => `内存只有 ${total}，不够设置上限（至少 ${min} MiB）。`,
    },
  },
  /** 设置 › 主机 › 此主机 ›「运行方式」 on this Mac (main/host-mode.ts). */
  hostMode: {
    title: '运行方式',
    foreground: '前台（默认）',
    foregroundHelp: `关闭窗口即退出 Polyforge 并停止${TERM.local}。`,
    background: '后台持续运行',
    backgroundHelp: `关闭窗口后 Polyforge 留在菜单栏，${TERM.local}继续运行，手机和其他设备仍可连接；退出 Polyforge 也不停止${TERM.local}。`,
    openAtLogin: `登录 Mac 时自动打开 Polyforge 并启动${TERM.local}`,
    loginApproval: '请在 系统设置 › 通用 › 登录项 里允许 Polyforge。',
    restartNote: `改运行方式要重启${TERM.local}才生效，重启期间会话和终端会中断。`,
    notApplied: '尚未生效',
    limits: `后台持续运行时${TERM.local}也不超过「资源上限」。`,
    sleep: `Mac 睡眠或合上盖子时${TERM.local}暂停、连不上，唤醒后自动恢复；要一直可连接，可在 系统设置 › 电池 › 选项 里打开「接通电源时防止自动睡眠」。`,
    restartTitle: `需要重启${TERM.local}才生效`,
    restartBody: `会停止${TERM.local}的会话和终端，数据都保留。现在重启？`,
    restart: '立即重启',
    later: '稍后',
    restarting: `正在重启${TERM.local}…`,
    saveFailed: '无法保存运行方式。',
  },
  /** The menu bar's item while this Mac's host runs in the background mode (main/menu-bar.ts). */
  menuBar: {
    state: {
      starting: `${TERM.local}：正在启动…`,
      running: `${TERM.local}：运行中`,
      updating: `${TERM.local}：正在更新…`,
      restarting: `${TERM.local}：正在重启…`,
      stopping: `${TERM.local}：正在停止…`,
      stopped: `${TERM.local}：已停止`,
      unreachable: `${TERM.local}：无法连接本地运行环境`,
    },
    open: '打开 Polyforge',
    stopAndQuit: `停止${TERM.local}并退出`,
    quit: `退出 Polyforge（${TERM.local}继续运行）`,
  },
} as const;
