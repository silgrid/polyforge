// Every sentence about switching between and adding hosts, for the page, the launcher and the main process. The
// host preload never imports it. Each name for a host comes from TERM, so a rename changes TERM only. The install and
// busy step and kind keys stay aligned with packages/host's HOST_OP_STEPS and HostOpKind, which packages/ui may not
// import: a missing kind fails the pages' typecheck, a missing step apps/hostop/test/step-names.test.mjs.
import type { SshFailureCode, WorkstationStatus } from './page-bridge.ts';


export const TERM = { host: '主机', local: '本机', remote: '远程主机' } as const;
/** A label after Chinese text: a space before one that starts with a Latin letter. */
const spaced = (label: string) => /^[A-Za-z]/.test(label) ? ` ${label}` : label;

/** Memory for people: '22.4 GiB' from 1 GiB up (one decimal, '.0' dropped), else '512 MiB'. */
export function memoryText(mib: number): string {
  return mib >= 1024 ? `${(mib / 1024).toFixed(1).replace(/\.0$/, '')} GiB` : `${mib} MiB`;
}

const rootOnly = '第一期需要用 root 登录部署。';

export const WORKSTATION_COPY = {
  menu: {
    localHint: '这台设备',
    offline: '离线',
    /** A saved host answering as another host (WorkstationStatus 'host-mismatch'). */
    hostMismatch: '地址不符',
    /** The end of a Mac app's row : that host's page in 设置. */
    manage: '管理…',
    manageRow: (name: string) => `管理 ${name}…`,
    add: `添加${TERM.remote}`,
    summary: (name: string) => `切换${TERM.host}，当前为 ${name}`,
    opening: (name: string) => `正在打开 ${name}…`,
    /** A phone app's host switcher : adding happens in the app's own host list. */
    phoneAdd: `添加${TERM.host}…`,
    refused: '已拒绝',
    revoked: '已移除',
    revokedHint: `在「添加${TERM.host}…」里重新配对`,
    /** The app's switchHost threw (outside its contract, which answers a failure with its own sentence). */
    switchFailed: (reason: string) => `切换${TERM.host}失败：${reason}`,
  },
  dialog: {
    addTitle: `添加${TERM.remote}`,
    tabs: { ssh: '通过 SSH', existing: '连接已有主机' },
    name: `${TERM.host}名称`,
    namePlaceholder: '办公室 Linux',
    address: `${TERM.host}地址`,
    scheme: '连接协议',
    addressHintConnect: `填写${TERM.host}实际对外提供的地址和端口。`,
    httpHint: 'HTTP 会明文传输主机密钥，只适合内网或 VPN。',
    key: '主机密钥',
    keyHintConnect: '忘记后需要在主机上更新。',
    hostKeyFindHint: '主机密钥在主机上的路径：/var/lib/polyforge/station/host/host-key（root 安装；sudo cat 查看）或 ~/.local/state/polyforge/station/host/host-key（普通账户）。',
    copyFailed: '无法访问剪贴板，请手动复制。',
    cancel: '取消',
    test: '测试',
    testing: '正在检查服务器…',
    add: '添加并打开',
    saving: '正在保存…',
    pending: '处理中…',
    testOk: '测试通过：主机可访问，主机密钥有效。',
  },
  /** 「连接已有主机」表单：自签证书核对与进行中文案。 */
  manual: {
    certTitle: (host: string) => `无法验证 ${host} 的 HTTPS 证书`,
    certFingerprint: '证书 SHA-256 指纹',
    certExpiry: (month: string) => `${month} 到期`,
    certVerifyHint: '在服务器上运行下面的命令核对指纹：',
    certCommandRoot: 'openssl x509 -in /var/lib/polyforge/station/host/tls/server.crt -noout -fingerprint -sha256',
    certCommandOrdinary: 'openssl x509 -in ~/.local/state/polyforge/station/host/tls/server.crt -noout -fingerprint -sha256',
    certCommandLabelRoot: '服务器核对命令（root 安装）',
    certCommandLabelOrdinary: '服务器核对命令（普通账户）',
    certVerified: '我已核对，指纹一致',
    certRetry: '信任证书并连接',
    certRetryHint: '请先勾选已核对指纹一致。',
    pendingInspect: '正在读取证书…',
  },
  err: {
    address: '请输入完整的 HTTP 或 HTTPS 地址。',
    root: `${TERM.host}地址须为根地址，不含路径、参数或凭据。`,
    duplicate: '已添加这个连接地址。',
    isLocal: `这是${TERM.local}的地址。`,
    name: `请输入一个${TERM.remote}名称（不超过 60 字，不含控制字符）。`,
    nameTaken: `这个${TERM.host}名称已存在。`,
    port: '请输入 1 到 65535 之间的端口。',
    key: '请输入主机密钥。',
    keyChars: '主机密钥不能含控制字符，且不超过 4096 字节。',
    /** A proxy mode the main process refuses (never from a page of this version). */
    network: `${TERM.host}的网络设置无效。`,
  },
  fail: {
    keyRejected: (name: string) => `${name} 的主机密钥已更换或不正确，请更新主机密钥。`,
    offline: (name: string) => `${name} 当前离线。`,
    /** An HTTPS certificate the system's trust does not verify. */
    tls: (name: string) => `无法验证 ${name} 的 HTTPS 证书。`,
    /** A plain HTTP address whose port answers TLS: tell the user to use https://. */
    httpsOnly: '这个地址是 HTTPS，请改用 https://',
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
    switchFailed: `无法打开${TERM.local}。`,
    cancelled: '已取消。',
  },
  expired: `${TERM.host}登录已过期。`,
  expiredAction: '重新登录',
  settings: {
    /** 设置 › 主机 › 此主机: the host this window shows. */
    nav: `此${TERM.host}`,
    /** Back from another saved host's page (the host menu's 「管理…」) to 此主机. */
    status: { online: '在线', offline: '离线', 'host-mismatch': '地址不符', unchecked: '未检查' } satisfies Record<WorkstationStatus, string>,
    open: `打开${TERM.host}`,
    /** Only this Mac's record of a host goes (K3, K4): the entry says so. */
    remove: '从这台 Mac 移除',
    removeTitle: (name: string) => `从这台 Mac 移除「${name}」？`,
    removeBody: ['只删这台 Mac 上的地址和主机密钥。', `服务器上的${TERM.host}和数据不动。`],
    removeConfirm: '移除',
    removed: (name: string) => `已移除 ${name}。`,
    /**
     * A host's page names its rows 名称 and 地址: the page says whose already. The add dialog and the
     * launcher, which name no host yet, say dialog.name and dialog.address.
     */
    name: '名称',
    address: '地址',
    /** The address and key, saved together in place. */
    link: '地址与主机密钥',
    /** The section of a remote host's name, address and key: this Mac's record of it. */
    record: '连接',
    connected: '已连接',
    disconnected: '未连接',
    refreshing: '正在刷新…',
    opening: `正在打开${TERM.host}…`,
    removing: '正在移除…',
    /** A remote host's network block on its card: the proxy switch. */
    /** A remote host's proxy mode (ClientWorkstation.proxy), a switch on its card. */
    proxy: '直连（不经过系统代理）',
    proxyHint: '内网或 VPN 里经代理连不上时打开；切换后页面会重连。',
    bundleVersion: 'Bundle 版本',
    /** The section of the version and its 「刷新」. */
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
    signOutHelp: '退出后需再输入主机密钥才能打开。',
    signOutTitle: '退出此浏览器？',
    signOutBody: '此浏览器会退出此主机，再打开时需输入主机密钥。',
    signOutConfirm: '退出',
    certificate: '证书',
    certFingerprint: '证书指纹',
    certExpiry: (month: string) => `${month} 到期`,
    certUnpinned: '未钉住证书；使用系统信任。',
    repin: '通过 SSH 重新钉证书',
    repinDone: '已重新钉证书。',
    repinPending: '正在重新钉证书…',
  },
  launcher: {
    heading: `连接${TERM.host}`,
    saved: `已保存的${TERM.host}`,
    empty: `还没有保存的${TERM.remote}。`,
    form: `连接已有${TERM.host}`,
    submit: '保存并连接',
    reading: `正在读取已保存的${TERM.host}…`,
    installing: `正在安装${TERM.host}…`,
    starting: `正在启动${TERM.host}…`,
    removing: (name: string) => `正在移除 ${name}…`,
    managing: `正在打开原生${TERM.host}管理…`,
    invalidList: (file: string) => `已保存的${TERM.host}列表无法读取，已另存为 ${file}。`,
    /** The local row's own operation (the menu bar item's install among them): the step line while it runs, its ends. */
    localOp: {
      starting: '正在准备…',
      running: (step: string, elapsed: string) => `${step}，已用 ${elapsed}`,
      /** The version the row is installing, from its offer. */
      installing: (version: string) => `正在安装 ${version}`,
      /** The log excerpt under a failed operation's reason (the engine's verdict line and the tail). */
      logTitle: '主机日志（末尾）：',
      /** The host package's own download, before the operation's steps: the bytes so far, out of the total when known. */
      download: (received: string, total?: string) => `正在下载主机包（${total !== undefined ? `${received} / ${total}` : received}）`,
      committed: '已完成。',
      rolledBack: '没有完成，已回到原版本。',
      /** A failed operation names the reason; 重试 runs the same install again. */
      failed: (reason: string) => `没有完成：${reason}`,
      retry: '重试',
      /** Why a hostop failure code ends a local operation; a code without a line shows itself. */
      fail: {
        'hostop-readiness-timeout': '主机启动后迟迟没有就绪',
        'hostop-app-start-timeout': '主机迟迟没有启动',
        'hostop-app-stop-timeout': '主机迟迟没有停止',
        'hostop-pause-failed': '等待主机空闲失败',
        'hostop-io': '读写主机文件出错',
        'hostop-exited-early': '主机操作进程启动后立刻退出了',
        busy: '上一次操作尚未结束',
        'resumes-exhausted': '操作连续中断，已停止自动重跑',
      },
      unknownFail: '未知原因',
    },
  },
  /** Polyforge Dev's one-time first-start import card in the launcher (main/import-polyforge.ts). */
  importHosts: {
    prompt: '检测到 Polyforge 的已保存数据；可以一次性从 Polyforge 导入已保存的主机与 SSH 信任（只读复制，不改原数据）。',
    import: '从 Polyforge 导入已保存的主机与 SSH 信任',
    skip: '暂不导入',
    done: (count: number) => `已导入 ${count} 台已保存主机与 SSH 信任。`,
    sshSkipped: 'Polyforge Dev 已有自己的 SSH 密钥，已跳过 SSH 相关文件；已保存主机下次管理时需重新建立 SSH 登录。',
    failed: (reason: string) => `导入失败：${reason}`,
    pending: '正在导入中…',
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
  /** The add dialog's SSH login (新建 Docker 主机). A `fix` is commands to run on the server as root, one per line. */
  ssh: {
    section: 'SSH 登录',
    host: '服务器',
    hostHint: `默认取${TERM.host}地址里的域名或 IP，可改。`,
    port: 'SSH 端口',
    user: '用户',
    userHint: rootOnly,
    auth: '登录方式',
    authKey: 'SSH 公钥（本应用）',
    authPassword: '密码（只用这一次，不保存）',
    password: '密码',
    publicKey: 'SSH 公钥（本应用）',
    fingerprint: '指纹',
    copyKey: '复制 SSH 公钥（本应用）',
    copyAppend: '复制追加命令',
    appendHint: '在服务器上以 root 运行这条命令（普通账号可先 sudo -i）。',
    keyCopied: '已复制公钥。',
    appendCopied: '已复制追加命令。',
    regenerated: 'SSH 公钥（本应用）已重新生成，需要重新加到服务器。',
    connecting: '正在登录…',
    keyNotOnServer: '服务器还没有这把 SSH 公钥（本应用）：在服务器上运行追加命令后点「重试」，或改用密码。',
    passwordRejected: '用户名或密码不对，或服务器禁止 root 密码登录（sshd 的 PermitRootLogin）；可改用 SSH 公钥（本应用）。',
    hostKeyPathHint: '服务器上的主机密钥在 /var/lib/polyforge/station/host/host-key（root 安装，用 sudo cat 查看）或 ~/.local/state/polyforge/station/host/host-key（普通账户）。',
    hostUnknownTitle: (host: string, port: number) => `首次连接 ${host}:${port}`,
    verifyHint: '可在服务器上运行下面的命令核对指纹：',
    verifyPortHint: '经端口映射时请用服务器上 sshd 的端口。',
    trust: '信任并继续',
    knownKey: '上次记住的指纹',
    newKey: '这次的指纹',
    verified: '我已在服务器上核对',
    trustNew: '我已核对，信任新指纹',
    /** A server command past its wait (aihub-upgrade.ts): the login worked, the command did not answer. */
    commandTimeout: '服务器命令 60 秒无响应，请稍后重试。',
    fail: {
      invalid: '请检查填写的内容。',
      busy: '上一个操作还在进行，请稍候。',
      'not-found': 'SSH 会话已结束，请重新登录。',
      unreachable: '连不上服务器的 SSH 端口，请检查服务器地址、端口和防火墙。',
      timeout: 'SSH 连接超时。',
      'host-unknown': '首次连接这台服务器，请先核对指纹。',
      'host-changed': '服务器指纹变了（重装或被冒充），请先在服务器上核对。',
      'auth-rejected': '服务器拒绝了登录。',
      'password-not-allowed': '服务器禁止密码登录：先以 root 运行追加命令，再用 SSH 公钥（本应用）。',
      'key-not-accepted': '公钥已写入但未被接受，请检查 sshd 的公钥登录设置（PubkeyAuthentication、PermitRootLogin、AuthorizedKeysFile）。',
      'not-root': rootOnly,
      disconnected: '连接已断开，操作可能仍在服务器上继续。',
      cancelled: '已取消。已开始的步骤可能留在服务器上，之后可以重新运行。',
      'remote-failed': '服务器上的命令执行失败。',
      'install-failed': '安装失败。',
      'rolled-back': '新版本没起来，已回到上一版本，数据无损。',
    } satisfies Record<SshFailureCode, string>,
    err: {
      host: '请输入服务器的域名或 IP 地址。',
      user: '请输入登录用户名（字母、数字、_ . -，不超过 32 个字符）。',
      password: '请输入密码。',
    },
  },
  /** The SSH login's steps (page only). */
  wizard: {
    target: (user: string, host: string, port: number) => `${user}@${host}:${port}`,
    hostChanged: (host: string, port: number) => `${host}:${port} 的指纹和上次不同`,
    copied: '已复制。',
    /** The four-step add-host wizard's own sentences; the login fields' labels and every screen's buttons. */
    title: '添加远程 Linux 主机',
    connectHint: '关闭窗口不会中断服务器上已开始的操作。',
    address: '服务器地址',
    port: 'SSH 端口',
    user: '登录账户',
    userHint: '建议 root；普通账户也可安装，不需要 sudo。',
    authLabel: '认证方式',
    authPassword: '密码',
    /** The folded app key block: what a server still without it needs done. */
    publicKeySummary: '还没授权？把 SSH 公钥（本应用）加到服务器的 ~/.ssh/authorized_keys',
    appendTitle: '追加到 authorized_keys',
    clientUpdate: (need: string, dev: boolean) => dev ? `请用开发版重新构建应用（需要 ${need} 或更新版本）。` : `请先更新应用（需要 ${need} 或更新版本）。`,
    connect: '登录服务器',
    connectBlocked: '请先填写有效的服务器地址和端口。',
    connecting: '正在通过 SSH 连接…',
    checking: '正在检查服务器…',
    connectingHost: '正在连接主机…',
    startingInstall: '正在启动安装…',
    requesting: '正在发送请求…',
    pendingUpgrade: '正在升级主机…',
    pendingAbandon: '正在放弃…',
    connectedTitle: '已连接到主机',
    existingVersion: '已安装版本',
    existingAddress: '主机地址',
    existingCert: '证书',
    existingHostname: '主机名称',
    certUnpinned: '未发现主机证书',
    rootInstallBlocked: '这台主机由 root 安装，请用 root 登录',
    connectExistingBlocked: '检查未通过，无法连接。',
    upgradeHost: '升级主机',
    abandonRecord: '放弃这条记录',
    staleRemoved: '已清除旧的操作记录。',
    versionTimeout: (origin: string, port: number) =>
      `主机版本接口超时：${origin} 无响应。请确认防火墙已放行 ${port} 和 ${port + 1}，并确认服务已运行。`,
    versionRefused: (origin: string, port: number) =>
      `连接被拒绝：${origin} 没有接受连接。请确认防火墙已放行 ${port} 和 ${port + 1}，并确认服务已运行。`,
    versionUnreachable: (origin: string, port: number) =>
      `连不上主机版本接口 ${origin}。请确认防火墙已放行 ${port} 和 ${port + 1}，并确认服务已运行。`,
    versionTls: 'HTTPS 证书校验失败或收到重定向；未发送主机密钥。',
    verified: '我已核对，指纹一致',
    trust: '信任并连接',
    back: '返回',
    cancel: '取消',
    /** ② 检查。 */
    externalTitle: '对外访问',
    externalAddress: '对外地址',
    externalAddressHint: '手机和电脑用它连接主机，可以填 IP 或域名。',
    externalPort: '端口',
    versionTitle: '版本',
    recheck: '重新检查',
    install: '安装',
    connectExisting: '连接这台主机',
    installBlocked: '检查未通过，无法安装。',
    /** The grayed install's reason when the external address is not a DNS name or an IPv4 literal. */
    addressBlocked: '对外地址需为合法的域名或 IP。',
    portRange: '端口需为 1024–65534 之间的整数。',
    noVersions: '未发现适用于此机器的原生版本。',
    installedLine: (version: string) => `服务器上已安装 ${version}，可直接连接。`,
    installedIncompatibleLine: (version: string) => `主机版本 ${version} 与当前 Polyforge 不兼容，请先升级主机。`,
    needsReinstall: (version: string) => `主机 ${version} 不是开发版本，需要重装开发版主机。`,
    reinstallHost: '重新安装主机',
    /** ③ 安装。 */
    backgroundHint: '可以关闭窗口，安装会在服务器上继续。',
    background: '在后台继续',
    cancelInstall: '取消安装',
    installing: (version: string) => `正在安装 ${version}`,
    elapsed: (seconds: number) => `已用 ${seconds >= 60 ? `${Math.floor(seconds / 60)} 分${seconds % 60 ? ` ${seconds % 60} 秒` : ''}` : `${seconds} 秒`}`,
    engineIntro: '引擎拒绝启动，原因：',
    rolledBackNote: '服务已停止并取消开机启动，服务器上的其它东西没有改动。',
    copyDiagnostic: '复制诊断信息',
    backToCheck: '返回检查',
    retry: '重试',
    /** ④/失败卡: hand this dialog's SSH session to the manage window. */
    manage: '管理主机',
    /** ④ 完成。 */
    doneTitle: '主机已装好',
    rowName: '名称',
    rowAddress: '地址',
    rowCert: '证书',
    rowVersion: '版本',
    certPinned: '已钉住 · SHA256',
    certExpiry: (month: string) => `${month} 到期`,
    certTBD: '打开主机时自动钉住。',
    nextStep: '下一步可以在主机页面「设置 › 主机 › 对外访问 › 手机」添加手机。',
    open: '打开主机',
    openedNote: '主机页面已打开。',
    close: '关闭',
  },
  /** The native host install's progress: the StepBar's stages and every hostop step's Chinese name. */
  install: {
    /** StepBar ①–④。 */
    stage: { connect: '连接', precheck: '检查', install: '安装', done: '完成' } as const,
    /** 连接已有主机的步骤条（不显示安装段）。 */
    stageConnect: { connect: '连接', precheck: '检查', done: '完成' } as const,
    expired: '上次操作记录已失效，已清除。',
    /** hostop 每个 step 名的中文；键与 packages/host 的 HOST_OP_STEPS 一一对应（对齐由测试断言）。 */
    step: { claim: '领取操作', preflight: '预检', 'host-files': '传输主机文件', pause: '等待主机空闲',
      stop: '停止主机', snapshot: '保存数据快照', select: '切换版本', migrate: '迁移数据', start: '启动主机',
      verify: '就绪检查', commit: '提交', cancel: '正在取消', 'undo-stop': '回退：停止主机',
      'undo-select': '回退：切回版本', 'undo-data': '回退：恢复数据', 'undo-start': '回退：启动主机',
      'undo-verify': '回退：就绪检查', 'undo-commit': '回退：提交', 'aihub-check': '检查 AIHub',
      'aihub-pause': '等待 AIHub 空闲', 'aihub-stop': '停止 AIHub', 'aihub-apply': '应用 AIHub 变更',
      'aihub-start': '启动 AIHub', 'aihub-ready': '等待 AIHub 就绪', 'aihub-commit': '恢复运行',
      'readdress-apply': '改写对外地址', 'readdress-restart': '重启主机', 'readdress-ready': '等待主机就绪',
      'uninstall-pause': '等待主机空闲', 'uninstall-stop': '停止主机', 'uninstall-files': '删除安装文件', 'uninstall-cancel': '正在取消卸载' },
    /** The failure codes the clients know; an unknown code shows as-is. */
    fail: {
      'hostop-aihub-port-invalid': 'AIHub 端口与页面/预览端口冲突或已变更；请重新检查。',
      'hostop-address-invalid': '对外地址不是合法的域名或 IP，或端口与主机当前端口不一致；请核对后重试。',
      'hostop-openssl-missing': '服务器上没有 openssl，无法生成主机的自签证书；请先安装 openssl。',
      'hostop-cert-failed': '无法生成或读取主机的自签证书；请查看服务器的 openssl 配置后重试。',
      'hostop-readiness-timeout': '主机界面在等待期内没有就绪；步骤列表里 pf daemon: 开头的一行是引擎给出的原因。',
      'hostop-legacy-units-present': '发现旧的 systemd 单元，请先移除后重试。',
      'hostop-start-timeout': '主机在等待期内没有启动；请查看主机日志。',
      'hostop-supervisor-stop-timeout': '看管进程在等待期内没有停止；请查看主机日志。',
    } as Record<string, string>,
    /** 安装准备的四步：向导安装页在 hostop 步骤之前显示。 */
    prepareStep: { recheck: '复核预检', download: '下载主机包', verify: '校验', unpack: '解包' } as const,
    preparing: '正在准备安装…',
    /** 原生主机操作失败时按原因给出的句子。 */
    nativeError: {
      fetch: '下载主机包失败：服务器连不上下载地址，请检查服务器网络后重试。',
      digest: '主机包校验不符（SHA-256 不一致），下载可能不完整；请重试。',
      layout: '主机包结构、版本元数据或来源不正确，无法使用；请重试下载或清理已有同名版本。',
      'prepare-exit': '服务器上的主机包准备脚本异常退出或意外中止；请重试或查看服务器磁盘空间。',
      'launch-exit': '启动主机操作的命令异常退出；请查看主机操作日志。',
      'ssh-closed': 'SSH 连接已断开；请重新连接后重试。',
      'ssh-timeout': 'SSH 命令超时；请稍后重试。',
    } as Record<string, string>,
    /** 步骤列表的标题。 */
    stepsTitle: '安装步骤',
    /** What a polled operation's own line says of its status, when it has no more specific reason. */
    status: { waiting: '正在等待主机写入操作记录', running: '主机操作进行中', committed: '操作已完成',
      'rolled-back': '操作已回退', failed: '操作失败', stuck: '操作停住，需检查日志', blocked: '暂不能继续查询操作',
      expired: '操作记录已失效' } as Record<string, string>,
    /** The step list's markers and the elapsed time beside the running one. */
    running: '进行中',
    doneMark: '✓',
    failMark: '✗',
    elapsed: (seconds: number) => `已用 ${seconds} 秒`,
    /** 「查看日志」: the raw events, folded; the host log's tail when an install failed. */
    logToggle: '查看详细日志',
    stationLogTitle: '主机日志（最后 20 行）：',
    stationLogEmpty: '主机日志读不到（普通账户可能无权读）；可用下方命令查看。',
  },
  /** A host busy with another client's operation (busy) or left by a dead owner (interrupted). */
  busy: {
    /** kind 的中文名；键 = HostOpKind（页面按它取，缺键过不了类型检查）。 */
    kind: { install: '安装', upgrade: '升级', rollback: '回退', uninstall: '卸载', 'aihub-restore': 'AIHub 恢复',
      'aihub-delete': 'AIHub 删除', 'aihub-clear': '清空隔离区', readdress: '改地址' },
    /** 属主活着：另一项操作正在进行。 */
    heading: '主机上有一项操作正在进行',
    /** 属主已死：上次操作中断，未完成；详情在下面的行里。 */
    interruptedTitle: '上次操作中断，没有完成',
    oldInterruptedTitle: '上次操作中断（旧版本，不能续跑）',
    interruptionCheckingTitle: '上次操作中断，正在确认版本…',
    clientLabel: '发起方',
    startedLabel: '开始时间',
    /** busy 卡「种类」行的标签。 */
    kindLabel: '操作',
    /** 「结束这个操作」与它的二次确认。 */
    stopRequest: '结束这个操作',
    stopConfirmTitle: '结束别的发起方的操作？',
    stopConfirmBody: (kind: string, client: string) =>
      `将向${TERM.host}请求取消那项${kind}操作（由 ${client} 发起）；正在运行的工作可能中断。`,
    /** busy 卡常备命令：先 cat 核对，再（需要时）kill 属主。不自动杀进程。 */
    commandsTitle: '无法结束时，可以在服务器上以安装账户运行（先 cat 核对，再决定）：',
    /** 中断卡清理命令的提示与原因。 */
    stale: '这是旧版本安装留下的未完成记录，不能续跑；把记录挪开后可重新安装。',
    resume: '续跑',
    /** own 操作自动续跑时。 */
    resumed: '上次操作中断，可以续跑。',
    blocked: '本次操作未开始；请先处理上面的操作。',
    /** busy 卡内展开的事件清单；中断卡清理后的重新检查。 */
    viewProgress: '查看它的进度',
    cleaned: '我已清理，重新检查',
    /** 「结束这个操作」的回执（请求与拒绝）。 */
    requested: '主机已记录请求；处理结果以操作进度为准。',
    requestRefused: '主机未接受请求；请查看最新进度。',
    /** 开始于行的尾部：属主进程已不在，只留下记录。 */
    deadOwner: '进程已不在',
  },
  check: {
    copyFix: '复制',
    notInstalled: '主机尚未安装或当前版本无效。',
    startingHost: '主机未运行，正在启动…',
    portUnreachable: (origin: string, port: number) =>
      `${origin} 连不上：主机在服务器上运行正常。请检查端口映射、防火墙（放行 ${port} 和 ${port + 1}）或对外地址。`,
    hostRestarting: '主机服务正在重启或启动失败。',
    viewLog: '查看日志',
    checking: '检查中',
    unfinished: '未完成',
    linuxPass: (arch: string) => `Linux ${arch} 已支持。`,
    /** The warn row of a preflight that found the account already running its own pf beside the host's directories. */
    otherPf: '这个账户里另有一个 pf 在运行；新主机使用自己的目录，互不影响。',
    /** The amber banner under the external address: both ports and what the second one is for. */
    firewall: (port: number) => `请先在云防火墙 / 安全组放行 TCP ${port} 和 ${port + 1}（${port + 1} 是网页预览）。`,
    /** A version card's source tag: a development build or a channel's signed bundle. */
    devTag: '开发版',
    channelTag: (channel: string) => channel === 'dev' ? '开发频道' : `${channel} 频道`,
    devSource: '来自开发频道',
    /** Why a candidate below this client's minimum host version is grayed out. */
    needNewerHost: (need: string) => `低于本应用需要的最低主机版本 ${need}，暂不能安装`,
  },
  resources: {
    /** HostMemoryNotice's toast after an OOM kill in the host's cgroup. */
    oom: `${TERM.host}内存不足，结束了一个进程。`,
  },
  rowMenu: {
    more: (name: string) => `${name} 的更多操作`,
    edit: '编辑名称/地址',
    repin: '重新钉证书并更新主机密钥（SSH）',
    manage: '管理（SSH）',
    remove: '移除',
    save: '保存',
    repinSubmit: '通过 SSH 连接并更新',
    pendingRepin: '正在重新钉证书…',
  },
  localHost: {
    /** By `localPhase`: the mark in the host menu and on this host's page, then the button on that page and the launcher. */
    phase: { absent: '未安装', unfinished: '安装没有完成', stopped: '未启动' },
    action: { absent: '安装', unfinished: '重新安装', stopped: '启动', running: '打开' },
    actionFailed: '无法操作本机主机，请重试。',
    notRunning: '本机主机未在运行',
    startInterrupted: '上次本机主机操作中断；请选择续跑或清理记录。',
    interruptedTitle: '上次操作中断，没有完成',
    /** Beside 「安装没有完成」: the last failure, whose own words may already end in a full stop. */
    unfinishedReason: (reason: string) => `原因：${reason.replace(/。$/, '')}。`,
    resume: '续跑',
    clean: '清理记录',
    cannotResume: '这条中断记录不能续跑；请清理记录后重试。',
    cleanDone: '已清理中断记录。',
    notReady: '本机主机还没有就绪，请稍后再试。',
    /** Nothing answers at the host's address while the app supervises it. */
    notStarted: '本机主机没有启动成功。刚打开应用的话，请等几秒再试。',
    pendingResume: '正在续跑…',
    pendingClean: '正在清理记录…',
  },
  /**
   * Why a saved remote host is offline (the reason line under an offline row, and the open attempt's own words): the
   * classifications the existing probes and sign-ins make, never a new request.
   */
  offline: {
    /** `port` is the row's own port (443 without one); the preview port is the one after it. */
    unreachable: (port: number) => `连不上${TERM.host}；请检查网络，并在防火墙放行 ${port} 与 ${port + 1}（预览端口）。`,
    'cert-untrusted': `这台${TERM.host}的 HTTPS 证书不受系统信任；请通过 SSH 重新钉证书。`,
    'cert-mismatch': `证书与保存的指纹不符；用「重新钉证书」经 SSH 更新。`,
    incompatible: `版本不兼容；需先升级${TERM.host}或更新 Polyforge。`,
    'auth-expired': `主机密钥已更换或不正确；重新连接或更新主机密钥。`,
    'host-mismatch': `地址与${TERM.host}安装时的地址不一致（主机名或端口不同）；请编辑地址或重新钉证书。`,
    'https-required': '这个地址是 HTTPS，请改用 https://。',
    disconnected: '与主机的实时连接已中断；请检查网络和主机状态。',
    check: '检查',
    reconnect: '重新连接',
    manage: '管理（SSH）',
    repin: '重新钉证书',
    edit: '编辑地址',
    updateKey: '更新主机密钥',
    badge: { unreachable: '离线', 'cert-untrusted': '证书不受信', 'cert-mismatch': '证书不符', incompatible: '版本不兼容',
      'auth-expired': '主机密钥被拒', 'host-mismatch': '地址不符', disconnected: '连接中断' },
    /** The open attempt's words when the version declaration is not a shape this client can work with. */
    version: {
      invalid: `无法确认${TERM.host}的版本声明。`,
      host: (need: string) => `版本不兼容：请先升级${TERM.host}（需要 ${need} 或更新版本）。`,
      client: (need: string) => `版本不兼容：请先更新 Polyforge（需要 ${need} 或更新版本）。`,
    },
  },
  /**
   * The host check window (renderer/settings/HostCheckWindow.tsx) and its entries in the launcher and host page:
   * the status rows, logs, the start button and the guidance when an operation or pause holds the host.
   */
  hostCheck: {
    title: (name: string) => `检查 ${name}`,
    checking: '正在检查主机…',
    connect: '登录并检查',
    connecting: '正在通过 SSH 连接…',
    trust: '信任并连接',
    cancel: '取消',
    recheck: '重新检查',
    checked: (ago: string) => ago === '刚刚' ? '刚刚检查过' : `${ago}检查`,
    copyDiagnostic: '复制诊断信息',
    copied: '已复制。',
    copyFailed: '无法访问剪贴板，请手动复制。',
    start: '启动',
    startTimeout: '等待主机启动超时（60 秒）；请查看主机日志。',
    manage: '管理主机',
    /** The verdict atop the window: its title and the line under it. `at` is the account and address, when known. */
    verdict: {
      connecting: (at: string) => `正在通过 SSH 连接 ${at}`,
      login: '需要登录服务器才能检查',
      loginBody: '这台主机没有保存 SSH 登录方式。',
      notInstalled: '这台服务器上没有安装主机',
      notInstalledBody: (at: string) => `${at && `${at} 上`}没有找到可用的主机版本。`,
      rootInstall: '这台主机由 root 安装',
      rootInstallBody: '请用 root 登录后再检查。',
      busy: (kind: string) => `主机正在执行${kind}`,
      busyBody: (step: string, client: string) => `进行到「${step}」这一步，由 ${client} 发起。完成之前不能启动。`,
      interrupted: (kind: string) => `上次${kind}没有完成`,
      interruptedBody: (step: string) => `停在「${step}」这一步。处理完之前不能启动。`,
      held: '主机已暂停',
      heldBody: '暂停期间不能启动，请到「管理主机」处理。',
      stopped: '主机没有运行',
      stoppedBody: '可能是服务器重启过。点「启动」，大约半分钟。',
      starting: '正在启动…',
      startingBody: '等主机的服务都起来，大约半分钟。',
      failed: '主机服务起不来',
      failedBody: '原因见下面的日志。',
      unreachable: '主机正常，但从这里连不上',
      unreachableBody: (port: number) => `请检查网络，并在服务器的防火墙放行 ${port} 和 ${port + 1} 端口。`,
      ok: '主机运行正常',
      okBody: (version: string, uptime?: string) => `版本 ${version}${uptime === undefined ? '' : ` · 已运行 ${uptime}`}`,
    },
    /** The four rows under it and the tabs of the log. */
    row: {
      supervisor: '看管进程', station: '主机服务', aihub: 'AIHub', ports: '端口', page: '页面', preview: '预览',
      checking: '正在检查…', stopped: '没有运行', closed: '没有打开',
    },
    logsTitle: '最近日志',
    /** From here to logEmpty: the copied diagnostics' own words (`running` is a row's too). */
    supervisor: '看管进程',
    station: 'Station',
    aihub: 'AIHub',
    pagePort: '页面端口',
    previewPort: '预览端口',
    aihubPort: 'AIHub 端口',
    hold: '暂停（hold）',
    holdOn: '已暂停（hold）',
    holdOff: '未暂停',
    hostOp: '主机操作',
    none: '无',
    running: '运行中',
    stopped: '未运行',
    interrupted: '已中断',
    holdBody: '主机已暂停；「启动」不会解除暂停，请到「管理主机」处理。',
    opBody: (kind: string, step: string, client: string) => `正在执行${kind}（${step}，发起方：${client}）。请到「管理主机」查看进度。`,
    opInterruptedBody: '上次主机操作中断，没有完成。请到「管理主机」续跑或处理。',
    startedAt: (time: string) => `启动于 ${time}`,
    pid: (pid: number) => `pid ${pid}`,
    version: (version: string) => `版本 ${version}`,
    portLine: (port: number, listening: boolean) => `${port} · ${listening ? '正在监听' : '未监听'}`,
    stationIssue: '引擎原因',
    logSupervisor: '看管日志',
    logStation: 'Station 日志',
    logAihub: 'AIHub 日志',
    logEmpty: '（无日志）',
    startReasons: {
      'already-running': '主机已在运行，正在重新检查…',
      hold: '主机处于暂停状态；请到「管理主机」处理。',
      operation: '主机上有一项操作正在进行或已中断；请到「管理主机」处理。',
      'not-installed': '主机尚未安装，请先安装。',
      'launch-failed': '主机没有启动成功，请查看主机日志。',
    },
    failed: '操作失败，请重试。',
    openFailed: '无法打开主机检查，请重试。',
  },
  /**
   * The manage window of an installed native host (renderer/settings/NativeManageWindow.tsx): the left nav's five
   * sections, every section's labels and gates, and the operation progress strip's sentences.
   */
  manage: {
    title: (name: string) => `管理 ${name}`,
    nav: { overview: '概览', version: '版本', access: '对外访问', aihub: 'AIHub 数据', uninstall: '卸载' } as const,
    /** 连接失败/动作失败时的回退句。 */
    failed: '操作失败，请重试。',
    /** 概览's rows. */
    statusLabel: '状态',
    versionLabel: '版本',
    sshLabel: 'SSH',
    sshLine: (user: string, host: string, port: string) => `${user}@${host}:${port}`,
    running: '运行中',
    offline: '离线',
    /** `manage.version` is null: no current native install on this machine. */
    notInstalled: '未发现当前原生安装。',
    /** The launcher's stand-in for the missing main action: the install wizard. */
    installEntry: '打开安装向导',
    /** 连接半屏：地址/端口/账户 + 指纹核对，公钥认证。 */
    connectHost: 'SSH 地址',
    connectPort: 'SSH 端口',
    connectUser: 'SSH 账户',
    connect: '通过 SSH 连接',
    connecting: '正在通过 SSH 连接…',
    checking: '正在检查主机…',
    requesting: '正在发送请求…',
    starting: '正在执行操作…',
    saving: '正在保存…',
    trust: '信任指纹并连接',
    verifiedCheck: '我已在服务器上核对指纹',
    invalidTarget: '请输入有效的 SSH 地址和端口。',
    /** 版本区：高于已装版本的候选与回退。 */
    newer: (version: string) => `有新版本 ${version}`,
    upgrade: '升级',
    rollback: (version: string) => `回到上一版 ${version}`,
    noNewer: '没有高于当前版本的新版本。',
    /** 对外访问区。 */
    addressLabel: '对外地址（可含端口）',
    rotateLabel: '同时更换证书（桌面和安卓会自动重新钉住，iPhone 需要重新安装证书）',
    saveAddress: '保存地址',
    iphoneHint: '不轮换证书时证书仍只含旧地址：iPhone 需要勾选轮换并重新安装证书。',
    /** AIHub 数据区。 */
    snapshotLabel: 'AIHub 快照',
    restore: '从快照恢复',
    deleteAihub: '删除 AIHub 数据',
    clearQuarantine: '清空隔离区',
    noSnapshots: '没有 AIHub 快照。',
    /** 卸载区。 */
    uninstallKeep: '卸载，保留数据',
    uninstallRemove: '卸载并删除数据…',
    /** The「删除数据」variant's note: what goes, what stays. */
    dataNote: '删除数据会清掉主机状态与 AIHub；工作空间保留。',
    /** The danger gate of 删除/清空/删除数据：重输主机名。 */
    typeHost: (hostname: string) => `输入主机名 ${hostname} 以启用删除操作`,
    /** 进度区的手动按钮；状态句共用 install 段的列表。 */
    pollNow: '查询操作进度',
    refresh: '刷新',
    force: '强制继续',
    cancelOp: '取消主机操作',
    /** 对外访问区：主机证书的到期年月。 */
    certExpiry: (month: string) => `证书 ${month} 到期`,
  },
  /** The brand's version popover (renderer/settings/SettingsVersionPopover.tsx): the version rows and their copy. */
  version: {
    client: '应用版本',
    host: '当前主机版本',
    unknown: '未知',
    copy: '复制',
    copied: '已复制',
    copyFailed: '复制失败',
  },
} as const;
