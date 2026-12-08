"use strict";
Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
const electron = require("electron");
const node_crypto = require("node:crypto");
const node_fs = require("node:fs");
const fsPromises = require("node:fs/promises");
const node_path = require("node:path");
const node_url = require("node:url");
const promises = require("node:timers/promises");
const node_net = require("node:net");
const node_child_process = require("node:child_process");
const node_events = require("node:events");
const node_util = require("node:util");
const promises$1 = require("node:stream/promises");
const node_os = require("node:os");
const node_http = require("node:http");
const node_zlib = require("node:zlib");
function _interopNamespaceDefault(e) {
  const n = Object.create(null, { [Symbol.toStringTag]: { value: "Module" } });
  if (e) {
    for (const k in e) {
      if (k !== "default") {
        const d = Object.getOwnPropertyDescriptor(e, k);
        Object.defineProperty(n, k, d.get ? d : {
          enumerable: true,
          get: () => e[k]
        });
      }
    }
  }
  n.default = e;
  return Object.freeze(n);
}
const fsPromises__namespace = /* @__PURE__ */ _interopNamespaceDefault(fsPromises);
const START_LOCAL = "launcher:start-local";
const LOCAL_AVAILABILITY = "launcher:local-availability";
const CANCEL = "launcher:cancel";
const STATUS = "launcher:status";
const WORKSTATIONS = "launcher:workstations";
const WORKSTATIONS_CHANGED = "launcher:workstations-changed";
const OPEN_WORKSTATION = "launcher:open-workstation";
const ADD_WORKSTATION = "launcher:add-workstation";
const THEME = "launcher:theme";
const LOCAL_STARTING = "正在启动本机，首次启动可能需要几分钟…";
const LOCAL_LAUNCHER_SEARCH = "?view=local";
const QUIT_LAUNCHER_SEARCH = "?view=quit";
const QUIT_STATUS = "launcher:quit-status";
const FORCE_QUIT = "launcher:force-quit";
const releasesUrl = "https://github.com/silgrid/polyforge/releases";
const githubDeviceUrl = "https://github.com/login/device";
const androidDownloadUrl = "https://polyforge.silgrid.ai/#android";
const tailscaleLoginHost = "login.tailscale.com";
const CLIENT_APP_UPDATE = {
  state: "client-app-update:state",
  check: "client-app-update:check",
  changed: "client-app-update:changed"
};
const CLIENT_WORKSTATIONS = {
  list: "client-workstations:list",
  refresh: "client-workstations:refresh",
  changed: "client-workstations:changed",
  generateKey: "client-workstations:generate-key",
  test: "client-workstations:test",
  add: "client-workstations:add",
  open: "client-workstations:open",
  update: "client-workstations:update",
  remove: "client-workstations:remove",
  removeCurrent: "client-workstations:remove-current",
  signInAgain: "client-workstations:sign-in-again",
  installerSource: "client-workstations:installer-source",
  abort: "client-workstations:abort"
};
const CLIENT_HOST_UPDATE = {
  ready: "client-host-update:ready",
  request: "client-host-update:request"
};
const CLIENT_SETTINGS = {
  ready: "client-settings:ready",
  request: "client-settings:request"
};
const CLIENT_REMOTE_INSTALL = {
  identity: "client-remote-install:identity",
  targets: "client-remote-install:targets",
  connect: "client-remote-install:connect",
  precheck: "client-remote-install:precheck",
  hosts: "client-remote-install:hosts",
  installDocker: "client-remote-install:install-docker",
  connectExisting: "client-remote-install:connect-existing",
  startExisting: "client-remote-install:start-existing",
  install: "client-remote-install:install",
  cancel: "client-remote-install:cancel",
  updateResources: "client-remote-install:update-resources",
  startImageUpgrade: "client-remote-install:start-image-upgrade",
  imageUpgradeJob: "client-remote-install:image-upgrade-job",
  dismissImageUpgrade: "client-remote-install:dismiss-image-upgrade",
  fetchHostCa: "client-remote-install:fetch-host-ca",
  aihubTargets: "client-remote-install:aihub-targets",
  saveAihubTarget: "client-remote-install:save-aihub-target",
  forgetAihubTarget: "client-remote-install:forget-aihub-target",
  checkAihubUpgrade: "client-remote-install:check-aihub-upgrade",
  startAihubUpgrade: "client-remote-install:start-aihub-upgrade",
  aihubUpgradeJob: "client-remote-install:aihub-upgrade-job",
  dismissAihubUpgrade: "client-remote-install:dismiss-aihub-upgrade",
  /** Main → page: RemoteInstallEvent, to the page that started the run only. */
  event: "client-remote-install:event",
  /** Main → every host page that used this bridge: (host, ImageUpgradeJob | null) on each change of a job. */
  imageUpgradeEvent: "client-remote-install:image-upgrade",
  /** Main → every host page that used this bridge: (AIHub address, AihubUpgradeJob | null) on each change of a job. */
  aihubUpgradeEvent: "client-remote-install:aihub-upgrade",
  close: "client-remote-install:close"
};
const CLIENT_MIGRATION = {
  relay: "client-migration:relay",
  connectSaved: "client-migration:connect-saved",
  removeKey: "client-migration:remove-key",
  saveKit: "client-migration:save-kit",
  localEngines: "client-migration:local-engines",
  localContainers: "client-migration:local-containers",
  localPackages: "client-migration:local-packages",
  pumpLocal: "client-migration:pump-local",
  cancelLocal: "client-migration:cancel-local",
  installKit: "client-migration:install-kit"
};
const LOCAL_ORIGIN = "http://127.0.0.1:30143";
const UPDATE_LOCAL_WORKSTATION = "local-workstation:update";
function isLocalWorkstationEntry(address) {
  return address.split(/[?#]/, 1)[0] === `${LOCAL_ORIGIN}/app/`;
}
const REVEAL_LOCAL_WORKSPACE = "local-workstation:reveal-workspace";
const EXPORT_LOCAL_DATA = "local-workstation:export-data";
const LOCAL_EXPORT_PROGRESS = "local-workstation:export-progress";
const REVEAL_LOCAL_EXPORT = "local-workstation:reveal-export";
const LOCAL_RESOURCES = "local-workstation:resources";
const SET_LOCAL_RESOURCES = "local-workstation:set-resources";
const RESTART_LOCAL = "local-workstation:restart";
const LOCAL_HOST_KEY = "local-workstation:host-key";
const COPY_LOCAL_HOST_KEY = "local-workstation:copy-host-key";
const CHECK_APP_UPDATE = "local-workstation:check-app-update";
const UPGRADE_LOCAL_IMAGE = "local-workstation:upgrade-image";
const LOCAL_HOST_KEY_CLEAR_SECONDS = 60;
const LOCAL_HOST_MODE = "local-workstation:host-mode";
const SET_LOCAL_HOST_MODE = "local-workstation:set-host-mode";
const TERM = { host: "主机", local: "本机", remote: "远程主机" };
const spaced = (label) => /^[A-Za-z]/.test(label) ? ` ${label}` : label;
const DOWNLOAD_HOST = "dl.polyforge.silgrid.ai";
function memoryText(mib) {
  return mib >= 1024 ? `${(mib / 1024).toFixed(1).replace(/\.0$/, "")} GiB` : `${mib} MiB`;
}
const rootOnly = "第一期需要用 root 登录部署。";
const dockerDocs = "https://docs.docker.com/engine/install/";
const WORKSTATION_COPY = {
  menu: {
    localHint: "这台设备",
    offline: "离线",
    /** A saved host answering as another host (WorkstationStatus 'host-mismatch'). */
    hostMismatch: "地址不符",
    /** The end of a Mac app's row (owner 12-06, polyforge#314): that host's page in 设置. */
    manage: "管理…",
    manageRow: (name) => `管理 ${name}…`,
    add: `添加${TERM.remote}`,
    summary: (name) => `切换${TERM.host}，当前为 ${name}`,
    opening: (name) => `正在打开 ${name}…`,
    /** A phone app's host switcher (owner 12-05 「乙」): adding happens in the app's own host list. */
    phoneAdd: `添加${TERM.host}…`,
    refused: "已拒绝",
    revoked: "已移除",
    revokedHint: `在「添加${TERM.host}…」里重新配对`,
    /** The app's switchHost threw (outside its contract, which answers a failure with its own sentence). */
    switchFailed: (reason) => `切换${TERM.host}失败：${reason}`
  },
  dialog: {
    addTitle: `添加${TERM.remote}`,
    mode: "连接方式",
    modeInstall: `新建 Docker ${TERM.host}`,
    modeConnect: `连接已有${TERM.host}`,
    name: `${TERM.host}名称`,
    namePlaceholder: "办公室 Linux",
    address: `${TERM.host}地址`,
    scheme: "连接协议",
    protocol: "协议",
    port: "对外端口",
    addressHintInstall: "填域名或 IP，不带端口；端口在右边「对外端口」里填。",
    addressHintConnect: `填写${TERM.host}实际对外提供的地址和端口。`,
    /** A protocol or port typed into a new Docker host's address, moved to its own field. */
    moved: (scheme, port) => `${[scheme && `已把协议设为 ${scheme.toUpperCase()}`, port && `${scheme ? "" : "已把"}端口 ${port} 移到「对外端口」`].filter(Boolean).join("，")}。`,
    access: "访问地址",
    httpHint: "HTTP 会明文传输密钥，只适合内网或 VPN。",
    key: "密钥",
    keyHintInstall: "密钥只在本次添加时显示，已填进安装命令。",
    keyHintConnect: `忘记后需要在${TERM.host}上更新。`,
    showKey: "显示密钥",
    hideKey: "隐藏密钥",
    install: "在远程机器上安装",
    installIntro: "在 Linux amd64 机器上运行，需要 Docker 与 Compose v2。",
    // The server's own directories, not the host's (owner Q13, dev.30: no exception to TERM any more).
    dataDir: "数据目录（服务器上）",
    /** A new Docker host's directories follow its name until edited (shared/workstation-install.ts defaultDataDir). */
    dataDirHint: "默认随名称变为 ~/polyforge/<名称>/data，每台主机用自己的目录；重装时沿用同一目录即可保留数据。",
    dataDirPlaceholder: "~/polyforge/<名称>/data",
    workspaceDirPlaceholder: "~/polyforge/<名称>/workspace",
    workspaceDir: "工作空间目录（服务器上）",
    workspaceDirHint: "挂到主机的 /workspace；不存在时由安装器新建。",
    command: "安装命令",
    commandPending: "填好以上各项后显示安装命令。",
    copy: "复制安装命令",
    copied: "已复制安装命令。",
    copyFailed: "无法访问剪贴板，请手动复制。",
    cancel: "取消",
    test: "测试",
    add: "添加并打开",
    pending: "处理中…",
    testOk: `测试通过：${TERM.host}可访问，密钥有效。`
  },
  err: {
    address: "请输入完整的 HTTP 或 HTTPS 地址。",
    root: `${TERM.host}地址须为根地址，不含路径、参数或凭据。`,
    installHost: `新建${TERM.host}的地址须为域名或 IP 地址。`,
    /** install-workstation.sh serves a host published on a non-loopback address over HTTPS only (dev.31). */
    httpRemote: `远程${TERM.host}只能用 HTTPS；HTTP 只用于 localhost、127.0.0.0/8 或 ::1。`,
    installHostMissing: `请输入${TERM.host}的域名或 IP 地址。`,
    duplicate: "已添加这个连接地址。",
    isLocal: `这是${TERM.local}的地址。`,
    name: `请输入一个${TERM.remote}名称（不超过 60 字，不含控制字符）。`,
    nameTaken: `这个${TERM.host}名称已存在。`,
    port: "请输入 1 到 65535 之间的端口。",
    portMismatch: (port, scheme) => `${TERM.host}地址的端口应为 ${port}。${scheme.toUpperCase()} 的默认端口 ${scheme === "https" ? 443 : 80} 可省略。`,
    key: `请输入${TERM.host}密钥。`,
    keyChars: "密钥不能含控制字符，且不超过 4096 字节。",
    dataDir: "数据目录须为绝对路径或 ~/ 开头，不能是根目录，不含冒号或 ..。",
    workspaceDir: "工作空间目录须为绝对路径或 ~/ 开头，不能是根目录，不含冒号或 ..。",
    protected: "目录不能位于 /run、/proc、/sys 或 /dev。",
    workspaceOverlap: "工作空间目录不能与数据目录相同，也不能互相包含。",
    /** A proxy mode or CA the main process refuses (never from a page of this version). */
    network: `${TERM.host}的网络设置无效。`
  },
  fail: {
    keyRejected: (name) => `${name} 拒绝了密钥，请更新密钥。`,
    offline: (name) => `${name} 当前离线。`,
    /**
     * An HTTPS certificate this Mac cannot verify, with a way to the internal CA only that host's page trusts
     * (main/remote-auth.ts tlsMessage): `saved`, the saved host at that address, reads it again over its saved SSH
     * target (`ssh`, 「重新取回证书」 in its 网络 block); else the add dialog's SSH login reads it (「直接连接」), whose form
     * takes no name or address saved already, so a host saved by hand is removed first.
     */
    tls: (name, saved) => {
      const where = (host) => `顶栏${TERM.host}菜单「${host}」一行的「管理…」`;
      const login = `用「添加${TERM.remote} › 新建 Docker ${TERM.host}」登录这台服务器，在已有${TERM.host}里选「直接连接」，会经 SSH 取回证书（不重装）`;
      const system = "在这台 Mac 的系统中信任它的证书";
      if (!saved) return `无法验证 ${name} 的 HTTPS 证书：${login}；或${system}。`;
      if (saved.ssh) return `无法验证 ${name} 的 HTTPS 证书：点${where(saved.name)}，在「网络」点「重新取回证书」。`;
      return `无法验证 ${name} 的 HTTPS 证书：${system}；或点${where(saved.name)}，从这台 Mac 移除它，再${login}。`;
    },
    /**
     * A saved HTTP address whose port now answers TLS (main/remote-auth.ts): the installer moved the host to HTTPS on the
     * same host and port (dev.31). The add dialog's SSH login reads its CA and moves the saved one (「直接连接」).
     */
    movedToHttps: (name) => `${name} 已改用 HTTPS（远程${TERM.host}升级镜像后只走 HTTPS）：用「添加${TERM.remote} › 新建 Docker ${TERM.host}」登录这台服务器，在已有${TERM.host}里选「直接连接」，会经 SSH 取回证书并改好保存的地址（不重装）。`,
    hostMismatch: `地址与${TERM.host}安装时的地址不一致（主机名或端口不同）。`,
    notWorkstation: `这个地址不是 Polyforge ${TERM.host}。`,
    rateLimited: (seconds) => `登录尝试过多，请 ${seconds} 秒后重试。`,
    timeout: `${TERM.host}响应超时。`,
    loadTimeout: `${TERM.host}界面加载超时。`,
    loadFailed: `${TERM.host}界面加载失败。`,
    notFound: `找不到这个${TERM.host}，它可能已被移除。`,
    switching: `正在切换${TERM.host}，请稍候。`,
    busy: `${TERM.local}正在启动或更新，请稍候。`,
    removeCurrent: `请先切换到其他${TERM.host}，再移除它。`,
    /** Removing the shown host (removeCurrent): the switch to this Mac's host failed, so nothing was deleted. */
    removeNoSwitch: (name, reason) => `没能切换到${TERM.local}，「${name}」没有移除：${reason}`,
    switchFailed: `无法打开${TERM.local}。`,
    switchInterrupted: `已改为打开其他${TERM.host}。`,
    cancelled: "已取消。"
  },
  expired: `${TERM.host}登录已过期。`,
  expiredAction: "重新登录",
  settings: {
    /** 设置 › 主机 › 此主机: the host this window shows. */
    nav: `此${TERM.host}`,
    /** Back from another saved host's page (the host menu's 「管理…」) to 此主机. */
    back: `返回此${TERM.host}`,
    status: { online: "在线", offline: "离线", "host-mismatch": "地址不符", unchecked: "未检查" },
    open: `打开${TERM.host}`,
    /** Only this Mac's record of a host goes (K3, K4): the entry says so. */
    remove: "从这台 Mac 移除",
    removeHelp: `只删这台 Mac 上的地址和密钥，服务器上的${TERM.host}不动。`,
    removeTitle: (name) => `从这台 Mac 移除「${name}」？`,
    removeBody: [`只删这台 Mac 上的地址和密钥。`, `服务器上的${TERM.host}和数据不动。`],
    removeConfirm: "移除",
    removed: (name) => `已移除 ${name}。`,
    /** The shown remote host's own page (removeCurrent). */
    removeCurrentBody: [
      `只删这台 Mac 上的地址和密钥，服务器数据不动。`,
      `会先切到${TERM.local}再删，以后可重新添加。`
    ],
    removingCurrent: `正在切换到${TERM.local}…`,
    installParams: "安装参数",
    reinstall: "复制重装命令",
    reinstallHint: "运行时会提示输入密钥。",
    reinstallCopied: "已复制重装命令。",
    /** A Mac app before the bridge (dev.22–24). Compatibility code: delete when v0.3.0 is formally released. */
    oldApp: `更新 Polyforge Mac 应用后可添加和切换${TERM.remote}。`,
    /**
     * A host's page names its rows 名称 and 地址 (UI-COPY A25): the page says whose already. The add dialog and the
     * launcher, which name no host yet, say dialog.name and dialog.address.
     */
    name: "名称",
    address: "地址",
    /** The address and key, saved together in place. */
    link: "地址与密钥",
    /** The section of a remote host's name, address and key: this Mac's record of it. */
    record: "连接",
    connection: "连接状态",
    connected: "已连接",
    disconnected: "未连接",
    /** A remote host's network block on its card: the proxy switch and an HTTPS host's internal CA. */
    network: "网络",
    /** A remote host's proxy mode (ClientWorkstation.proxy), a switch on its card. */
    proxy: "直连（不经过系统代理）",
    proxyHint: "内网或 VPN 里经代理连不上时打开；切换后页面会重连。",
    /** An HTTPS host's internal CA (ClientWorkstation.ca), trusted by its own page only. */
    certificate: "HTTPS 证书",
    caTrusted: (fingerprint) => `已信任它的内部证书（SHA-256 ${fingerprint.slice(0, 23)}…），只用于此${TERM.host}页面。`,
    caMissing: `没有保存它的内部证书，须由这台 Mac 的系统信任。`,
    caRefetch: "重新取回证书",
    caRefetching: "正在经 SSH 取回证书…",
    caFetched: `已取回证书；有变化时此${TERM.host}页面会重新打开。`,
    /** The image layer (owner 2026-12-03): base system + stage 0; the Bundle is the rail's version. */
    version: "镜像版本",
    bundleVersion: "Bundle 版本",
    /** The section of both layers and its 「刷新」. */
    versions: "版本",
    notConnected: `未连接${TERM.host}`,
    /** The Harness block gave way to a pointer (S4): install states and models are the Harness page's. */
    harness: "Harness",
    harnessHelp: "安装状态、更新与模型都在 Harness 页。",
    toHarness: "前往 Harness",
    /** A browser's sign-out (K7, K10): this browser's login to the host, at the page's end, asked first. */
    signIn: "登录",
    signOutLabel: "此浏览器",
    signOut: "退出此浏览器",
    signOutHelp: `退出后需再输入${TERM.host}密钥才能打开。`,
    signOutTitle: "退出此浏览器？",
    signOutBody: `此浏览器会退出此${TERM.host}，再打开时需输入${TERM.host}密钥。`,
    signOutConfirm: "退出"
  },
  /** Settings → 主机 on this Mac's own host: both data volumes packed into one file the user keeps. */
  export: {
    title: "数据",
    action: "导出数据",
    /** Beside the button (BH24): the host pauses while it exports. */
    note: `导出期间${TERM.local}暂停；备份含凭据，请妥善保管。`,
    phase: {
      preparing: "正在检查…",
      pausing: `正在暂停${TERM.local}…`,
      copying: "正在导出数据…",
      resuming: `正在恢复${TERM.local}…`,
      done: "已导出"
    },
    done: (file, size) => `已导出到 ${file}（${size}）`,
    reveal: "在访达中显示",
    revealFailed: "无法在访达中显示备份文件，它可能已被移动或删除。"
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
      "只在自己的设备上用，不要发给别人。"
    ],
    showHint: (seconds) => `${seconds} 秒后或离开此页时自动隐藏。`,
    copyHint: (seconds) => `${seconds} 秒后自动清除剪贴板。`,
    confirmShow: "显示",
    confirmCopy: "复制",
    field: `${TERM.host}密钥`,
    unmask: "显示",
    mask: "隐藏",
    copyShort: "复制",
    close: "收起",
    copied: (seconds) => `已复制，${seconds} 秒后清除剪贴板`,
    autoHide: (seconds) => `${seconds} 秒后自动隐藏。`,
    missing: "密钥文件缺失，重启本机后再试"
  },
  launcher: {
    heading: `连接${TERM.host}`,
    saved: `已保存的${TERM.host}`,
    empty: `还没有保存的${TERM.remote}。`,
    form: `连接已有${TERM.host}`,
    submit: "保存并连接",
    invalidList: (file) => `已保存的${TERM.host}列表无法读取，已另存为 ${file}。`
  },
  /**
   * Quitting the Mac app (main/app-quit.ts, the launcher's quit view): this Mac's host stops, kept and not removed; a
   * remote host's page only disconnects, and nothing here may read as if that host stopped too.
   */
  quit: {
    title: `正在保存${TERM.local}现场…`,
    waited: (seconds) => `已等待 ${seconds} 秒`,
    kept: `${TERM.local}只停止、不删除，数据都保留。`,
    remote: `${TERM.remote}只断开连接，不会停止。`,
    slow: `停止${TERM.local}比平常慢。可以继续等待，也可以强制退出。`,
    failedTitle: `没能停止${TERM.local}`,
    after: `强制退出后${TERM.local}可能仍在运行，下次打开 Polyforge 时会接管它。`,
    force: "强制退出"
  },
  /**
   * This Mac's host runs its previous host image (workstation/kiri/start.mjs `image`): the app's new image did not
   * become healthy and was rolled back ('reverted'), or it failed on an earlier start and is held back ('held').
   */
  /** This Mac's host image did not start (start.mjs reverted or held it back); the image comes from the channel (MACSPLIT). */
  localImage: {
    reverted: {
      message: "新镜像无法启动，已回到上一镜像",
      detail: `从分发频道下载的${TERM.host}镜像没有正常启动，${TERM.local}已经换回之前的镜像运行，数据未受影响。请把这个情况反馈给我们。`
    },
    held: {
      message: "新镜像无法启动，已回到上一镜像",
      detail: `从分发频道下载的${TERM.host}镜像上次没能启动，${TERM.local}继续用之前的镜像运行。频道有更新的镜像后，可在 设置 › ${TERM.host} › 此${TERM.host}「升级镜像」再试。请把这个情况反馈给我们。`
    }
  },
  /** The add dialog's SSH login (新建 Docker 主机). A `fix` is commands to run on the server as root, one per line. */
  ssh: {
    section: "SSH 登录",
    host: "服务器",
    hostHint: `默认取${TERM.host}地址里的域名或 IP，可改。`,
    port: "SSH 端口",
    user: "用户",
    userHint: rootOnly,
    auth: "登录方式",
    authKey: "应用公钥",
    authPassword: "密码（只用这一次，不保存）",
    password: "密码",
    publicKey: "应用公钥",
    fingerprint: "指纹",
    copyKey: "复制公钥",
    copyAppend: "复制追加命令",
    appendHint: "在服务器上以 root 运行这条命令（普通账号可先 sudo -i）。",
    keyCopied: "已复制公钥。",
    appendCopied: "已复制追加命令。",
    regenerated: "应用公钥已重新生成，需要重新加到服务器。",
    connect: "登录并检查",
    connecting: "正在登录…",
    retry: "重试",
    usePassword: "改用密码",
    keyNotOnServer: "服务器还没有这把公钥：在服务器上运行追加命令后点「重试」，或改用密码。",
    passwordRejected: "用户名或密码不对，或服务器禁止 root 密码登录（sshd 的 PermitRootLogin）；可改用公钥。",
    hostUnknownTitle: (host, port) => `首次连接 ${host}:${port}`,
    verifyHint: "可在服务器上运行下面的命令核对指纹：",
    trust: "信任并继续",
    knownKey: "上次记住的指纹",
    newKey: "这次的指纹",
    verified: "我已在服务器上核对",
    trustNew: "我已核对，信任新指纹",
    manualInstall: "手动安装（复制命令）",
    /** A report script past reportWait (remote-install.ts): the login worked, the server's Docker did not answer. */
    commandTimeout: "服务器命令 60 秒无响应，请检查 Docker 后重试。",
    fail: {
      invalid: "请检查填写的内容。",
      busy: "上一个操作还在进行，请稍候。",
      "not-found": "SSH 会话已结束，请重新登录。",
      unreachable: "连不上服务器的 SSH 端口，请检查服务器地址、端口和防火墙。",
      timeout: "SSH 连接超时。",
      "host-unknown": "首次连接这台服务器，请先核对指纹。",
      "host-changed": "服务器指纹变了（重装或被冒充），请先在服务器上核对。",
      "auth-rejected": "服务器拒绝了登录。",
      "password-not-allowed": "服务器禁止密码登录：先以 root 运行追加命令，再用公钥。",
      "key-not-accepted": "公钥已写入但未被接受，请检查 sshd 的公钥登录设置（PubkeyAuthentication、PermitRootLogin、AuthorizedKeysFile）。",
      "not-root": rootOnly,
      "docker-present": "服务器上已经有 Docker，应用不会改动它的配置。",
      "docker-unsupported": "这台服务器不能自动安装 Docker，请按说明手动安装。",
      disconnected: `连接已断开，安装可能仍在服务器上继续。重新连接后，预检会显示这台${TERM.host}的状态。`,
      cancelled: "已取消。已开始的步骤可能留在服务器上，之后可以重新运行。",
      "remote-failed": "服务器上的命令执行失败。",
      "install-failed": "安装失败。",
      "rolled-back": "新镜像没起来，已回到上一镜像，数据无损。"
    },
    err: {
      host: "请输入服务器的域名或 IP 地址。",
      user: "请输入登录用户名（字母、数字、_ . -，不超过 32 个字符）。",
      password: "请输入密码。"
    }
  },
  /** The add dialog's SSH install steps (page only). */
  wizard: {
    steps: "安装步骤",
    step: { form: "填信息", login: "登录", precheck: "预检结果", run: "安装日志", hosts: "选择主机", done: "完成" },
    target: (user, host, port) => `${user}@${host}:${port}`,
    hostChanged: (host, port) => `${host}:${port} 的指纹和上次不同`,
    checking: "正在检查…",
    log: "安装日志",
    copied: "已复制。"
  },
  /** 连接已有主机 › 通过 SSH: log in to the server, pick one of its hosts, and the app reads its address and key. */
  attach: {
    via: "连接方法",
    key: "地址 + 密钥",
    ssh: "通过 SSH",
    intro: `用 SSH 登录服务器，从上面已有的${TERM.host}里选一台连接，不用手填地址和密钥。`,
    steps: "连接步骤",
    hostHint: "服务器的域名或 IP。",
    connect: `登录并查找${TERM.host}`,
    finding: `正在查找${TERM.host}…`,
    none: `这台机器上没有${TERM.host}，可改用新建 Docker ${TERM.host}。`,
    toInstall: `改用新建 Docker ${TERM.host}`,
    refind: "重新查找",
    opening: `正在打开${TERM.host}…`
  },
  /** Precheck lines, by HostCheckId; deb / rpm fixes follow /etc/os-release's ID and ID_LIKE. */
  check: {
    title: "预检结果",
    recheck: "重新检查",
    back: "返回修改",
    start: "开始安装",
    blocked: "有未通过的检查项，修复后点「重新检查」。",
    copyFix: "复制",
    status: { pass: "通过", warn: "警告", fail: "未通过" },
    root: { pass: "以 root 登录", fail: rootOnly },
    os: {
      pass: (system, cpus, memory) => `Linux amd64（${system}，${cpus} 核，${memory}）`,
      fail: (os2, arch) => `只支持 Linux amd64，这台是 ${os2}/${arch}。`
    },
    bash: { fail: "安装器需要 bash 4 以上。", fix: { deb: "apt-get install -y bash", rpm: "dnf install -y bash" } },
    tools: {
      fail: (list) => `服务器缺少这些命令：${list}。`,
      fix: {
        deb: "apt-get install -y coreutils diffutils findutils util-linux curl tar gzip",
        rpm: "dnf install -y coreutils diffutils findutils util-linux curl tar gzip"
      }
    },
    docker: {
      pass: (version) => `Docker ${version}`,
      missing: "没有安装 Docker。",
      missingAuto: "没有安装 Docker，可以由应用自动安装。",
      podman: "这是 Podman 的 docker 兼容命令，需要 Docker Engine。",
      snap: "检测到 snap 版 Docker，安装器不支持。",
      rootless: "不支持 rootless Docker，请用系统 Docker。",
      replace: `请改用 Docker 官方的 Docker Engine 和 Compose 插件：${dockerDocs}`
    },
    dockerService: { fail: "Docker 服务没有运行。", fix: "systemctl enable --now docker" },
    engine: { fail: "Docker 引擎必须是 Linux amd64。" },
    compose: {
      pass: (version) => `Compose ${version}`,
      fail: "需要 Docker Compose v2（docker compose 插件）。",
      fix: { deb: "apt-get install -y docker-compose-plugin", rpm: "dnf install -y docker-compose-plugin" }
    },
    port: {
      pass: (port) => `端口 ${port} 空闲`,
      reuse: (port) => `端口 ${port} 由这个数据目录的${TERM.host}使用，将沿用`,
      taken: (port, owner) => `端口 ${port} 已被占用（${owner}），请换一个对外端口。`,
      takenHost: (port, dataDir) => `端口 ${port} 已被另一台 Polyforge ${TERM.host}使用（数据目录 ${dataDir}）。要连接它，用下面这台${TERM.host}的「直接连接」；要另装一台，换一个对外端口。`,
      /** 「改用 N」: the first free port above the taken one. */
      suggest: (port) => `改用 ${port}`,
      unchecked: (port) => `服务器没有 ss 命令，未检查端口 ${port}。`,
      fix: (port) => `ss -tlnp 'sport = :${port}'`
    },
    disk: {
      pass: (free) => `磁盘 ${free} 可用`,
      fail: (path, free) => `${path} 所在分区只剩 ${free}，不够安装。可清理 Docker 镜像，或把目录放到更大的分区。`,
      warn: (path, free) => `${path} 所在分区只剩 ${free}，建议至少 5 GiB。`,
      fix: "docker system df\ndocker image prune"
    },
    /** `quoted` is the directory as one shell word (shellQuote / shellPath). */
    dirs: {
      pass: "数据目录和工作空间目录可用",
      data: (dir) => `数据目录 ${dir} 须属 root 且权限为 0700。`,
      dataFix: (quoted) => `chmod 700 ${quoted}`,
      station: (dir) => `${dir} 须是目录，不能是文件或符号链接。`,
      workspace: (dir) => `工作空间目录 ${dir} 已存在，但不是目录。`,
      parent: (dir) => `无法创建 ${dir}：上级目录不可写。`,
      /** One of this install's directories inside one of another host's (or the other way round). */
      overlap: (kind, dir, origin) => `${kind} ${dir} 和已有${TERM.host} ${origin} 的目录重叠（一个在另一个里面）。每台${TERM.host}要用自己的两个目录：换一个名称或目录。`
    },
    /** The host runs as the user who runs the installer (install-workstation.sh): the SSH login; `uid` is its. */
    user: {
      login: (uid2) => `容器用户：${uid2 === "0" ? "root" : `UID ${uid2}`}（与 SSH 登录用户一致）`,
      handOver: "；现有主机数据将改属这个用户"
    },
    download: {
      /** The installer and both images come from the same channel host: one check for all three. */
      fail: (host) => `服务器连不上下载站 ${host}，请检查代理和防火墙后重新检查（代理设 https_proxy）。`
    },
    selinux: {
      warn: "Docker 启用了 SELinux，数据目录挂载可能被拒绝。",
      fix: (data, workspace) => `chcon -Rt container_file_t ${data} ${workspace}`
    },
    cgroup: { warn: "服务器是 cgroup v1：资源上限可用，但「内存不足」提示不可用。" }
  },
  /** Polyforge hosts precheck found on the server. */
  existing: {
    summary: (count2) => `这台服务器上已有 ${count2} 台 Polyforge ${TERM.host}`,
    compare: { same: "同版本", older: "较旧", newer: "较新", unknown: "版本未知" },
    state: { running: "运行中", stopped: "已停止", restarting: "正在重启" },
    health: { healthy: "健康", unhealthy: "不健康", starting: "正在启动" },
    saved: "已添加",
    savedAs: (name) => `已添加为「${name}」`,
    /** The host in the data directory this install names (PrecheckResult.target): connect (the default) or reinstall. */
    target: {
      title: `这个数据目录里已有${TERM.host}`,
      intro: (dataDir, origin, saved) => `数据目录 ${dataDir} 里已有一台${TERM.host}（${origin}${saved ? `，这台 Mac 上叫「${saved}」` : ""}）。`,
      choice: "怎么处理",
      connect: "直接连接（不重装）",
      start: "启动并连接（不重装）",
      reinstall: "重装",
      warning: `重装会换密钥，其他设备要重新登录或配对；数据目录和工作空间里的内容保留。`,
      confirm: `我确认重装这台${TERM.host}`,
      /** install() refusing a plan on an existing host that was not confirmed (an older page, say). */
      unconfirmed: `这个数据目录里已有一台${TERM.host}：在预检里选「重装」并勾选确认后才能安装，或者直接连接它。`
    },
    /**
     * volumes and migrate: transition code of the volume to directory migration (install-workstation.sh's migration
     * block); delete with that block, after the first formal v0.3.0 tag is released and every owner machine has migrated.
     */
    volumes: "旧布局（Docker 卷）",
    connect: "直接连接",
    start: "启动并连接",
    upgrade: (version) => `升级到 ${version}（保留数据和密钥）`,
    migrate: "升级并迁移（保留数据和密钥）",
    newer: (host, app) => `这台${TERM.host}比本应用自带的安装包新（${host} > ${app}），请先更新 Mac 应用再重装。`,
    unknownVersion: `无法识别这台${TERM.host}的版本。`
  },
  /** Installing Docker on a server without it (get.docker.com); a server with Docker is never touched. */
  docker: {
    title: "自动安装 Docker",
    action: "自动安装 Docker",
    intro: "用 Docker 官方脚本安装 Docker 和 Compose 并启用。",
    dataRoot: "Docker 数据目录（data-root）",
    dataRootHint: "镜像和容器存放的位置。",
    /** daemon.json (shown below it) has the log limits; what it leaves out. */
    noMirror: "不配置镜像加速。",
    commands: "将在服务器上以 root 运行的命令",
    config: (path) => `将写入 ${path}`,
    confirm: "确认并安装",
    cancel: "取消",
    done: "Docker 已安装，正在重新检查…",
    cancelConfirm: "中断可能留下装了一半的软件包，之后可再装。确定取消？",
    unsupported: (system) => `${system} 不在 Docker 官方安装脚本的支持范围内，请手动安装。`,
    noSystemd: "这台服务器没有 systemd，无法自动启用 Docker 服务，请手动安装。",
    manual: `按 Docker 文档安装并启用 docker，然后点「重新检查」：${dockerDocs}`,
    err: {
      dataRoot: "Docker 数据目录须为绝对路径，不能是根目录，不含冒号、控制字符、// 或 . / .. 段。",
      logMaxSize: "日志单个文件大小须为数字加单位 k、m 或 g，例如 10m。",
      logMaxFile: "日志文件个数须为 1 到 100 之间的整数。"
    }
  },
  /** Running the installer over SSH. */
  installer: {
    phase: { download: "下载", install: "安装", verify: "验证", open: "打开" },
    dockerPhase: {
      config: "写入配置",
      download: "下载脚本",
      install: "安装 Docker",
      start: "启用服务",
      verify: "验证"
    },
    elapsed: (time) => `已用 ${time}`,
    cancel: "取消安装",
    cancelConfirm: `已开始的步骤可能留在服务器上，之后可以重新安装或直接连接。`,
    closeConfirm: "关闭会取消安装。",
    retry: "重试",
    back: "返回",
    reconnect: "重新连接",
    opening: "已添加，正在打开…",
    originMismatch: (printed, expected) => `安装器报告的地址 ${printed} 与填写的 ${expected} 不一致，未添加。`,
    macUnreachable: (origin, port) => `${TERM.host}已运行但连不上 ${origin}：请放行端口 ${port}（云服务器含安全组）。`,
    macUnreachableFix: (port) => `ufw allow ${port}/tcp
firewall-cmd --add-port=${port}/tcp --permanent && firewall-cmd --reload`,
    /** Connecting over SSH to a host published on its server's loopback only: this login's tunnel is the way in. */
    loopbackOnly: (origin) => `${TERM.host}只在服务器本机可达（${origin}）：在这台 Mac 上运行下面的命令打开 SSH 隧道（保持终端开着）后点「重试」；长期使用请在${TERM.host}的 设置 › 对外访问 打开 Tailscale。`,
    /** After macUnreachable when connecting to a host that is there: 对外访问 avoids opening the port. */
    remoteAccess: `也可以在${TERM.host}的 设置 › 对外访问 打开 Tailscale，经 Tailscale 连接。`,
    noResponse: `${TERM.host}没有响应。可在服务器上查看容器日志后重试。`,
    noResponseFix: (container2) => `docker logs --tail 100 ${container2}`,
    /** An HTTPS host's internal CA could not be read over SSH (remote-install.ts caScript). */
    noCa: `没取回${TERM.host}的 HTTPS 证书，未添加；确认 Caddy 在运行后重试。`,
    noCaFix: "docker ps --filter label=com.docker.compose.service=caddy",
    /** fetchHostCa for a host whose address is not https://. */
    caHttp: `这台${TERM.host}用 HTTP 访问，没有 HTTPS 证书。`,
    /** The app's own installer source (its seed's channel and version) could not be read for this install. */
    noSource: "读不到本应用自带的安装包信息，请重试；仍失败时重新安装 Mac 应用。",
    /** An image upgrade: the channel's newest installer envelope could not be read or did not verify. */
    noLatest: "读不到更新频道的安装包信息（网络不通或签名校验失败），请稍后重试。",
    /** Exit 10 (install-workstation.sh --upgrade): the new image did not become healthy and the host runs the previous one. */
    rolledBack: "新镜像没起来，已回到上一镜像，数据无损，可直接连接。",
    /** install-workstation.sh's progress lines (installerProgress); `label` is imageLabel's. */
    progress: {
      check: (label) => `正在核对安装器旁的${spaced(label)}…`,
      download: (label, mb2) => `正在下载${spaced(label)}（${mb2} MB）…`,
      load: (label) => `正在把${spaced(label)}载入 Docker…`,
      migrate: "正在迁移旧数据卷…",
      start: `正在启动${TERM.host}，等待健康检查…`,
      rollback: "新镜像没有通过健康检查，正在回到上一镜像…",
      aihub: "正在启动内置 AIHub…"
    },
    imageLabel: { "host image": `${TERM.host}镜像`, "HTTPS front image (Caddy)": "HTTPS 前置镜像（Caddy）" },
    /** install-workstation.sh's 'install-workstation: …' sentences, first match wins; each `match` must stay in the script.
     * `fix` is a command to copy, or a function of the installer's sentence that picks one out of it. */
    errors: [
      // 'downloading the host image failed (…)' and the HTTPS front's (Caddy): the script writes `downloading the $label failed`.
      { match: "downloading the ", message: `镜像下载失败：检查服务器能否访问 ${DOWNLOAD_HOST}（代理设 https_proxy）；重试会续传。` },
      { match: "not the pinned", message: `服务器上的${TERM.host}镜像文件与安装包记录的不一致，请删除安装器旁的镜像文件后重试。` },
      { match: "nor did the previous image", message: "新镜像和回退都失败，目录已保留；查看容器日志后重试。" },
      { match: "the host runs the previous image", message: "新镜像没起来，已回到上一镜像，数据无损，可直接连接。" },
      // A new host whose HTTPS front did not start after the port check is removed again (README 检查之后仍失败): no
      // container logs are left. Removing it failing too: its last line ends with the command to run by hand.
      { match: "the new host was removed", message: `新装的${TERM.host}没起来（HTTPS 前置 Caddy 起不来，多半是端口刚被别的程序占用），已撤掉它的容器，两个目录已保留；排除原因后重试即可。` },
      {
        match: "removing the new host failed too",
        message: `新装的${TERM.host}没起来，撤掉它的容器也失败了；请在服务器上运行下面的命令手工删除，再重试。`,
        fix: (text2) => text2.includes("remove it with: ") ? text2.slice(text2.indexOf("remove it with: ") + "remove it with: ".length).trim() : void 0
      },
      // The first start could not download the latest Bundle (the channel unreachable, or a proxy refusing it, which
      // fails the health gate at once): the server's network or proxy, not the container logs.
      { match: "first-start-needs-network", message: `${TERM.host}第一次启动要联网下载最新的 Bundle，没能下载下来，两个目录已保留。请检查服务器的网络；经代理上网时检查安装所用 shell 里的代理变量（或代理的用户名密码），再重试。` },
      { match: "workstation startup failed", message: `${TERM.host}启动失败，两个目录已保留。可在服务器上查看容器日志后重试。` },
      { match: "another install holds the data directory lock", message: "上一次安装还在服务器上运行，请稍后重试。" },
      { match: "the data directory must be owned by the installer user with mode 0700", message: "数据目录须属 root 且权限为 0700。" },
      { match: "the workstation image has no enter-station.sh entrypoint", message: `${TERM.host}镜像过旧，请使用与安装器同版本的镜像。` },
      { match: "cannot reach the local Docker engine", message: "连不上服务器上的 Docker 服务。", fix: "systemctl enable --now docker" },
      { match: "Docker Compose v2 is required", message: "需要 Docker Compose v2 以上（docker compose 插件）。" },
      { match: "Compose configuration rejected", message: "Docker Compose 拒绝了安装配置（需要 Compose v2）。" },
      // These two: transition code of the volume to directory migration (install-workstation.sh's migration block);
      // delete with that block, after the first formal v0.3.0 tag is released and every owner machine has migrated.
      { match: "not enough free space", message: "磁盘空间不够迁移旧数据。" },
      { match: "the migration stopped", message: `迁移中断：旧${TERM.host}已停止，旧数据卷未改动。重试即可继续。` },
      { match: "the installer supports Linux amd64", message: `${TERM.remote}只支持 Linux amd64。` }
    ]
  },
  /** 「新建 Docker 主机」's built-in AIHub: install-workstation.sh --aihub and its `AIHub:` line. */
  aihub: {
    start: "同时启动内置 AIHub",
    hint: `仅${TERM.host}内部可用，管理员是这台 Mac 的账户；也可以以后再启动。`,
    summary: (start) => start ? "内置 AIHub：安装后启动" : `内置 AIHub：不启动（以后可在${TERM.host}的设置里启动）`,
    /** A warning: the host is installed and added all the same. `reason` is bundle-update-reasons.ts aihubReason's sentence. */
    failed: (reason) => `${TERM.host}已安装，但内置 AIHub 未能启动：${reason}可以稍后在 设置 → AIHub 中启动。`,
    /** ⑤ after that failure: the app added the host but did not switch to it. */
    added: `${TERM.host}已添加，没有自动打开。`,
    open: `打开${TERM.host}`,
    /**
     * Asked for, but the installer never reported it: a Mac app before --aihub (dev.22–24) left it out. Compatibility
     * code: delete when v0.3.0 is formally released.
     */
    skipped: `此版本应用不随安装启动 AIHub，可在${TERM.host}设置里启动。`
  },
  /** Host resource limits: a remote host's container (docker update) and this Mac's Kiri engine. */
  /**
   * Settings → 主机 →「镜像版本」 (owner 2026-12-03): the image layer of the two-layer update. Its 「检查更新」 checks the
   * image only (GET /api/host/image/check); the Bundle is the rail's version (host-update.ts).
   */
  image: {
    /** K9: the image's check, named apart from the Bundle's. */
    check: "检查镜像更新",
    checking: "正在检查镜像更新…",
    reading: "正在读取镜像版本…",
    unknown: "未知",
    /** A host whose Bundle predates GET /api/host/image (404). */
    unsupported: `此${TERM.host}的 Bundle 过旧，先更新 Bundle 再查镜像。`,
    /** base.json's version, base level and stage 0 version (lanes/D26-dist/SPLIT design §4.5). */
    base: (version, level, stage0) => `${version} · base level ${level} · 启动器 v${stage0}`,
    legacy: (version) => `旧版镜像（${version ?? "版本未知"}）`,
    none: "源码运行（无主机镜像）",
    latest: (level) => `镜像已是最新（base level ${level}）`,
    available: (version) => `有新镜像可用（${version}）`,
    availableLegacy: "有新镜像可用",
    reasons: {
      legacy: "旧版镜像（dev.22–25），更新即迁到新频道。",
      "base-level": (from, to) => `新镜像的基础系统从 base level ${from} 升到 ${to}。`,
      stage0: (from, to) => `新镜像带有新版启动器（stage 0 从 v${from} 升到 v${to}）。`,
      security: "这次镜像更新包含安全修复。"
    },
    /** The newest Bundle needs a higher base level than this image (its requires.base). */
    bundleNeeds: (bundle, level) => `Bundle ${bundle} 需要 base level ${level} 的镜像。`,
    bundleWaits: (bundle, level) => `Bundle ${bundle} 需 base level ${level} 的镜像，尚未发布，稍后再查。`,
    noInstaller: "更新频道暂时没有可用的安装包，请稍后再检查。",
    upgrade: "升级镜像",
    upgrading: "正在升级镜像…",
    confirmTitle: "升级主机镜像？",
    /** Said once, in the confirm dialog (§2.2 rule 3): what an image update loses, then its steps under 「了解更多」. */
    confirmBody: [
      `${TERM.host}容器会重启，会话和终端会中断。`,
      "数据保留；失败会自动回到上一镜像。",
      "容器里自行用 apt 装的软件会丢失。"
    ],
    confirmMore: (version) => [
      `经 SSH 在服务器上下载安装包 ${version}，核对 sha256 后运行 install-workstation.sh --upgrade。`,
      "保留（都在数据目录里）：已装的 Bundle、AIHub 数据、会话、凭据、$HOME/.local 下的 Harness、mise 工具链、Tailscale 登录。"
    ],
    confirm: "升级镜像",
    steps: ["下载并核对安装包", "下载并载入新镜像", "重启主机并等待健康检查"],
    /** The job's first phase: SSH login, finding the host's container, reading its key. */
    connecting: "正在连接服务器…",
    /** The upgrade is a job of the Mac app (IMGUPD2): it outlives Settings and a reload, not the app. */
    keepsRunning: "关闭设置或重新加载页面不会中断升级；退出 Polyforge 会中断它。",
    /** 「升级镜像」 while the host's upgrade was running already (another window, a page that missed it). */
    attached: "这台主机的镜像升级已在进行中，下面是它的进度。",
    /** Quitting the Mac app while an upgrade runs (the quit gives the installer Ctrl-C). */
    quitRunning: {
      message: "镜像升级进行中，退出会中断升级",
      detail: `退出 Polyforge 会向服务器上正在运行的安装器发送中断，升级不会完成，结果也不会保留。可以稍后在 设置 › ${TERM.host} › 此${TERM.host} 重新升级。`,
      cancel: "继续升级",
      confirm: "仍然退出"
    },
    /** Drops the job's outcome. */
    dismiss: "知道了",
    done: (version) => `镜像已升级到 ${version}。主机已重启，重新加载页面以连接新镜像。`,
    reload: "重新加载页面",
    rolledBack: `新镜像没能通过健康检查，安装器已回到上一镜像，${TERM.host}继续可用，数据未受影响。`,
    /** The installer moved this HTTP host to HTTPS (dev.31) and the app followed it over SSH (ImageUpgradeJob.moved). */
    moved: (origin) => `${TERM.host}已改用 HTTPS：应用已经 SSH 取回它的证书，保存的地址改为 ${origin}。`,
    /** …and could not follow it: the way that does. */
    movedFailed: (origin, reason) => `${TERM.host}已改用 HTTPS（${origin}），应用没能自动跟上：${reason} 请用「添加${TERM.remote} › 新建 Docker ${TERM.host}」登录这台服务器，在已有${TERM.host}里选「直接连接」（不重装）。`,
    failed: "镜像升级失败。",
    shaMismatch: `安装包校验不符，已停止，${TERM.host}未改动。请稍后重试。`,
    copyDetail: "复制详情",
    detailCopied: "已复制",
    /** No SSH target saved for this host (added by hand) or a browser: the command to run on the server. */
    manualTitle: "在服务器上运行以下命令升级镜像：",
    manualHint: `用安装时的账户运行，按提示输入${TERM.host}密钥。`,
    manualPlaceholder: "把命令里的 <安装时的数据目录> 换成安装时的 --data-dir。",
    /** The manual upgrade of a host reached over plain HTTP on a non-loopback address: the installer moves it to HTTPS. */
    manualMoves: (origin) => `这台${TERM.host}现在用 HTTP 访问：升级后改用 HTTPS（${origin}），现在的 http:// 地址不再可用。Polyforge 应用里经 SSH 连接一次即可跟上（「添加${TERM.remote} › 新建 Docker ${TERM.host}」登录这台服务器，在已有${TERM.host}里选「直接连接」，不重装）；浏览器要先信任它的证书。`,
    copyCommand: "复制命令",
    commandCopied: "已复制命令。",
    /**
     * The Mac's local host in an app before MACSPLIT (dev.30 and older: the image ships inside the app), whose bridge has
     * no upgradeImage: only the app menu's 「检查更新…」 updates it.
     */
    macApp: "随 Polyforge 应用更新，用菜单「检查更新…」。",
    /** A Mac host's page in a browser: the Mac app upgrades its own host's image (an app before dev.31 updates itself first). */
    macBrowser: `在这台 Mac 上打开 Polyforge 应用，到 设置 › ${TERM.host} › 此${TERM.host} 点「升级镜像」（旧版应用先用菜单「检查更新…」更新应用）。`,
    /** This Mac's own host since MACSPLIT (dev.31): the image comes from the channel, the app downloads and loads it. */
    localConfirmMore: (version) => [
      `从分发频道下载主机镜像 ${version}（arm64），按签名清单核对 sha256 后载入本机的 Kiri，再用它重启${TERM.local}。`,
      "保留（都在数据卷里）：已装的 Bundle、AIHub 数据、会话、凭据、$HOME/.local 下的 Harness、mise 工具链、Tailscale 登录。"
    ],
    /** The main process took the upgrade: its steps show in the page's update strip, its outcome as a toast. */
    localStarted: `正在升级${TERM.local}镜像，进度显示在页面顶部；${TERM.local}重启后页面会自动刷新。`,
    localDone: (version) => `${TERM.local}镜像已升级到 ${version}，${TERM.local}已重启。`,
    localRolledBack: `新镜像没能通过健康检查，已回到上一镜像，${TERM.local}继续可用，数据未受影响。`
  },
  resources: {
    title: "资源上限",
    cpus: "CPU 上限（核）",
    memory: "内存上限（MiB）",
    placeholder: "默认 70%",
    defaults: (cpus, memory) => `资源上限：CPU ${cpus} 核、内存 ${memory}（服务器的 70%）`,
    remote: (cpus, memory, totalCpus, totalMemory) => `CPU ${cpus} 核 · 内存 ${memory}（服务器 ${totalCpus} 核 / ${totalMemory}）`,
    /** The row of the limits a host has now. */
    now: "当前上限",
    localNow: (cpus, memory, totalCpus, totalMemory) => `CPU ${cpus} 核 · 内存 ${memory}（这台 Mac ${totalCpus} 核 / ${totalMemory}）`,
    unlimited: "不限",
    effective: (cpus, memory) => `当前生效：${cpus} 核 / ${memory}，重启${TERM.local}后生效。`,
    notApplied: "尚未生效",
    restarting: `正在重启${TERM.local}…`,
    /** This Mac's two limits, saved together in place. */
    limits: "CPU 与内存",
    /**
     * A remote host's limits, edited in place and applied at once by docker update (main/remote-install.ts). The
     * question before it says what really happens: nothing restarts, unless memory goes below what the host uses now.
     */
    applyTitle: "修改资源上限？",
    applyBody: (cpus, memory) => `改为 CPU ${cpus} 核、内存 ${memory}，立即生效。`,
    applyLive: `不会重启${TERM.host}容器，会话和终端不受影响。`,
    applyLower: (memory) => `用量超过 ${memory} 时容器会重启，会话中断。`,
    /** Beside × while a limit is changed: Enter asks first. */
    applyHint: "Enter 修改 · Esc 撤销",
    apply: "修改",
    applying: "正在修改资源上限…",
    applied: "新上限已生效。",
    lost: "连接在修改途中断开，不确定新上限是否已生效。请稍后回到这里查看。",
    copyDetail: "复制详情",
    detailCopied: "已复制",
    restartTitle: `需要重启${TERM.local}才生效`,
    restartBody: `会停止${TERM.local}的会话、终端和同一 Kiri 里的其他容器。现在重启？`,
    later: "稍后",
    restart: `重启${TERM.local}`,
    userKiri: "Kiri 由你自己的 Kiri 应用启动，请在 Kiri 设置里调上限。",
    /** HostMemoryNotice's toast after an OOM kill in the host's cgroup. */
    oom: `${TERM.host}内存不足，结束了一个进程；可在 设置 › ${TERM.host} › 此${TERM.host} 调高。`,
    err: {
      cpus: (max) => max === void 0 ? "CPU 上限须为正整数。" : `CPU 上限须为 1 到 ${max} 之间的整数。`,
      memory: (min, max) => max === void 0 ? `内存上限须为不小于 ${min} 的整数（MiB）。` : `内存上限须为 ${min} 到 ${max} 之间的整数（MiB）。`,
      memoryTooSmall: (min, total) => `内存只有 ${total}，不够设置上限（至少 ${min} MiB）。`
    }
  },
  /** 设置 › 主机 › 此主机 ›「运行方式」 on this Mac (main/host-mode.ts). */
  hostMode: {
    title: "运行方式",
    foreground: "前台（默认）",
    foregroundHelp: `关闭窗口即退出 Polyforge 并停止${TERM.local}。`,
    background: "后台持续运行",
    backgroundHelp: `关闭窗口后 Polyforge 留在菜单栏，${TERM.local}继续运行，手机和其他设备仍可连接；退出 Polyforge 也不停止${TERM.local}。`,
    openAtLogin: `登录 Mac 时自动打开 Polyforge 并启动${TERM.local}`,
    loginApproval: "请在 系统设置 › 通用 › 登录项 里允许 Polyforge。",
    restartNote: `改运行方式要重启${TERM.local}才生效，重启期间会话和终端会中断。`,
    notApplied: "尚未生效",
    limits: `后台持续运行时${TERM.local}也不超过「资源上限」。`,
    sleep: `Mac 睡眠或合上盖子时${TERM.local}暂停、连不上，唤醒后自动恢复；要一直可连接，可在 系统设置 › 电池 › 选项 里打开「接通电源时防止自动睡眠」。`,
    restartTitle: `需要重启${TERM.local}才生效`,
    restartBody: `会停止${TERM.local}的会话和终端，数据都保留。现在重启？`,
    restart: "立即重启",
    later: "稍后",
    restarting: `正在重启${TERM.local}…`,
    saveFailed: "无法保存运行方式。"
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
      unreachable: `${TERM.local}：无法连接本地运行环境`
    },
    open: "打开 Polyforge",
    stopAndQuit: `停止${TERM.local}并退出`,
    quit: `退出 Polyforge（${TERM.local}继续运行）`
  }
};
const { err } = WORKSTATION_COPY;
const INSTALLER_DIR = "polyforge-host-installer";
const PROTECTED_DIRS = ["/run", "/proc", "/sys", "/dev"];
const MAX_KEY_BYTES = 4096;
const MAX_NAME_LENGTH = 60;
const maxOriginLength = 2048;
function issue(field, message, code = "invalid") {
  return { ok: false, code, field, message };
}
const failureFields = {
  name: "name",
  address: "origin",
  port: "install",
  dataDir: "install",
  workspaceDir: "install",
  key: "key",
  cpus: "install",
  memoryMiB: "install"
};
function issueFailure({ code, field, message }) {
  return { ok: false, code, message, field: failureFields[field] };
}
function parseOrigin(value) {
  if (typeof value !== "string" || value.length > maxOriginLength) return issue("address", err.address);
  const match = /^(https?):\/\/(.*)$/is.exec(value.trim());
  if (!match || !match[2] || /[\s\p{Cc}]/u.test(match[2])) return issue("address", err.address);
  const scheme = match[1].toLowerCase();
  if (!/^[^/?#@\\]+\/?$/.test(match[2])) return issue("address", err.root);
  const url = URL.parse(`${scheme}://${match[2]}`);
  if (!url || url.href !== `${url.origin}/`) return issue("address", err.address);
  const host = url.hostname.replace(/\.$/, "");
  if (!host) return issue("address", err.address);
  const port = url.port ? Number(url.port) : defaultPort(scheme);
  return { ok: true, origin: `${scheme}://${host}${url.port ? `:${url.port}` : ""}`, scheme, host, port };
}
function defaultPort(scheme) {
  return scheme === "https" ? 443 : 80;
}
function nameIssue(name, taken) {
  const text2 = typeof name === "string" ? name.trim() : "";
  if (!text2 || [...text2].length > MAX_NAME_LENGTH || new RegExp("\\p{Cc}", "u").test(text2)) return issue("name", err.name);
  if (text2 === TERM.local || taken.includes(text2)) return issue("name", err.nameTaken, "duplicate");
}
function keyIssue(key) {
  if (typeof key !== "string" || !/[^ \t\n\v\f\r]/.test(key)) return issue("key", err.key);
  if (new RegExp("\\p{Cc}", "u").test(key) || new TextEncoder().encode(key).length > MAX_KEY_BYTES) return issue("key", err.keyChars);
}
const hostName = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const ipv4 = /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
function installHost(host) {
  if (host.startsWith("[")) return /^\[[0-9a-f:]+\]$/.test(host) && URL.parse(`http://${host}/`)?.hostname === host && host !== "[::]";
  return host.length <= 253 && hostName.test(host) && (!/^[0-9.]+$/.test(host) || ipv4.test(host));
}
function loopbackHost(host) {
  return host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || ipv4.test(host) && host.startsWith("127.");
}
function httpsMove(from, to) {
  const before = parseOrigin(from);
  const after = parseOrigin(to);
  return before.ok && after.ok && before.scheme === "http" && after.scheme === "https" && before.host === after.host && before.port === after.port;
}
function validPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}
function installAddressIssue(address, port) {
  if (!validPort(port)) return issue("port", err.port);
  if (!installHost(address.host)) return issue("address", err.installHost);
  if (address.scheme === "http" && !loopbackHost(address.host)) return issue("address", err.httpRemote);
  if (address.port !== port) return issue("address", err.portMismatch(port, address.scheme));
}
function normalizeInstallPath(path) {
  return path.trim().replace(/\/+$/, "");
}
function installPath(value) {
  if (typeof value !== "string") return void 0;
  const text2 = normalizeInstallPath(value);
  const home = text2.startsWith("~/");
  const path = home ? text2.slice(1) : text2;
  const valid = path.startsWith("/") && !/[\p{Cc}:]/u.test(path) && !path.includes("//") && !`${path}/`.includes("/./") && !`${path}/`.includes("/../");
  return valid ? { home, path } : void 0;
}
function overlaps(a, b) {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}
function installPathIssue(dataDir, workspaceDir) {
  const data = installPath(dataDir);
  if (!data) return issue("dataDir", err.dataDir);
  if (!data.home && PROTECTED_DIRS.some((dir) => overlaps(data.path, dir))) return issue("dataDir", err.protected);
  const workspace = installPath(workspaceDir);
  if (!workspace) return issue("workspaceDir", err.workspaceDir);
  if (!workspace.home && PROTECTED_DIRS.some((dir) => overlaps(workspace.path, dir))) return issue("workspaceDir", err.protected);
  if (data.home === workspace.home && overlaps(data.path, workspace.path)) return issue("workspaceDir", err.workspaceOverlap);
}
function draftIssue(draft, taken) {
  const named = nameIssue(draft.name, taken.names);
  if (named) return named;
  const address = parseOrigin(draft.origin);
  if (!address.ok) return address;
  if (address.origin === LOCAL_ORIGIN) return issue("address", err.isLocal, "duplicate");
  if (taken.origins.includes(address.origin)) return issue("address", err.duplicate, "duplicate");
  if (draft.install) {
    const { scheme, host, port, dataDir, workspaceDir } = draft.install;
    if (scheme !== address.scheme || host !== address.host) return issue("address", err.address);
    const install = installAddressIssue(address, port) ?? installPathIssue(dataDir, workspaceDir);
    if (install) return install;
  }
  return keyIssue(draft.key);
}
function shellQuote(value) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
function shellPath(path) {
  return path.startsWith("~/") ? `"$HOME"${shellQuote(path.slice(1))}` : shellQuote(path);
}
function installPlanIssue(input) {
  if (input.scheme !== "https" && input.scheme !== "http") return issue("address", err.address);
  if (typeof input.host !== "string" || !installHost(input.host)) return issue("address", err.installHost);
  if (input.scheme === "http" && !loopbackHost(input.host)) return issue("address", err.httpRemote);
  if (!validPort(input.port)) return issue("port", err.port);
  return installPathIssue(input.dataDir, input.workspaceDir) ?? resourceIssue(input);
}
function validAihubOwner(name) {
  return typeof name === "string" && /\S/.test(name) && !new RegExp("\\p{Cc}", "u").test(name) && !name.startsWith("--") && new TextEncoder().encode(name).length <= 256;
}
function installArguments(input) {
  const { url, sha256: sha2562 } = input.installer ?? {};
  if (typeof url !== "string" || !url) throw new TypeError("installCommand: installer.url must be a nonempty string");
  if (typeof sha2562 !== "string" || !/^[0-9a-f]{64}$/.test(sha2562)) throw new TypeError("installCommand: installer.sha256 must be 64 hex");
  if (input.aihubOwner !== void 0 && !validAihubOwner(input.aihubOwner)) throw new TypeError("installCommand: invalid aihubOwner");
  return [
    `--scheme ${input.scheme}`,
    `--host ${shellQuote(input.host)}`,
    `--port ${input.port}`,
    `--data-dir ${shellPath(normalizeInstallPath(input.dataDir))}`,
    `--workspace-dir ${shellPath(normalizeInstallPath(input.workspaceDir))}`,
    // Absent: the installer keeps the station container's current limits, else takes 70 % of the server.
    ...input.cpus === void 0 ? [] : [`--cpus ${input.cpus}`],
    ...input.memoryMiB === void 0 ? [] : [`--memory ${input.memoryMiB}`],
    // Absent: the built-in AIHub stays started or stopped as it is.
    ...input.aihub === true ? ["--aihub"] : [],
    ...input.aihubOwner === void 0 ? [] : [`--aihub-owner ${shellQuote(input.aihubOwner)}`],
    "--key-stdin"
  ].join(" ");
}
const checkSum = (sha2562, file) => `printf '%s  %s\\n' ${sha2562} ${file} | sha256sum -c --quiet`;
function upgradeDataDirIssue(dataDir) {
  return typeof dataDir !== "string" || !/^\/[^\0-\x1f\x7f]{0,4095}$/.test(dataDir) || dataDir === "/";
}
function remoteIssueFailure({ field, message }) {
  return { ok: false, code: "invalid", message, field };
}
const MIN_MEMORY_MIB = 2048;
function resourceIssue(value, max) {
  const copy2 = WORKSTATION_COPY.resources.err;
  const { cpus, memoryMiB } = value;
  if (cpus !== void 0 && !(Number.isSafeInteger(cpus) && cpus >= 1 && (!max || cpus <= max.cpus))) {
    return issue("cpus", copy2.cpus(max?.cpus));
  }
  if (memoryMiB === void 0) return void 0;
  if (max && max.memoryMiB < MIN_MEMORY_MIB) return issue("memoryMiB", copy2.memoryTooSmall(MIN_MEMORY_MIB, memoryText(max.memoryMiB)));
  if (!(Number.isSafeInteger(memoryMiB) && memoryMiB >= MIN_MEMORY_MIB && (!max || memoryMiB <= max.memoryMiB))) {
    return issue("memoryMiB", copy2.memory(MIN_MEMORY_MIB, max?.memoryMiB));
  }
}
const ROOT_AUTHORIZED_KEYS = "/root/.ssh/authorized_keys";
const sshUser = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}$/;
function sshHost(value) {
  if (typeof value !== "string") return void 0;
  let text2 = value.trim().toLowerCase();
  if (text2.startsWith("[") && text2.endsWith("]")) text2 = text2.slice(1, -1);
  if (text2.includes(":")) {
    const url = /^[0-9a-f:.]+$/.test(text2) ? URL.parse(`http://[${text2}]/`) : null;
    return url ? url.hostname.slice(1, -1) : void 0;
  }
  text2 = text2.replace(/\.$/, "");
  return installHost(text2) ? text2 : void 0;
}
function parseSshTarget(input) {
  const host = sshHost(input.host);
  if (!host) return issue("sshHost", WORKSTATION_COPY.ssh.err.host);
  if (!validPort(input.port)) return issue("sshPort", err.port);
  const user = typeof input.user === "string" ? input.user.trim() : "";
  if (!sshUser.test(user)) return issue("sshUser", WORKSTATION_COPY.ssh.err.user);
  return { ok: true, host, port: input.port, user };
}
function sshAuthIssue(auth) {
  const value = auth;
  if (value?.method === "key") return void 0;
  if (value?.method === "password" && typeof value.password === "string" && value.password.length <= 4096 && /\S/.test(value.password)) return void 0;
  return issue("password", WORKSTATION_COPY.ssh.err.password);
}
const publicKeyLine = /^(?:ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) ([A-Za-z0-9+/]+={0,2})(?: [A-Za-z0-9._@-]{1,64})?$/;
function authorizedKeyCommand(publicKey) {
  const match = publicKeyLine.exec(publicKey);
  if (!match) throw new TypeError("authorizedKeyCommand: not an OpenSSH public key line");
  const dir = ROOT_AUTHORIZED_KEYS.slice(0, ROOT_AUTHORIZED_KEYS.lastIndexOf("/"));
  const file = ROOT_AUTHORIZED_KEYS;
  return `mkdir -p ${dir} && chmod 700 ${dir} && touch ${file} && chmod 600 ${file} && grep -qF '${match[1]}' ${file} || printf '\\n%s\\n' '${publicKey}' >> ${file}`;
}
const HOST_VERSION = /^v(\d+)\.(\d+)\.(\d+)(?:-(dev|rc|gmi)\.(\d+))?$/;
const LINE_WORDS = ["dev", "rc"];
function compareHostVersions(host, app) {
  const a = host === void 0 ? null : HOST_VERSION.exec(host);
  const b = HOST_VERSION.exec(app);
  if (!a || !b || a[4] && b[4] && a[4] !== b[4] && (a[4] === "gmi" || b[4] === "gmi")) return "unknown";
  const order = (x, y) => x < y ? "older" : x > y ? "newer" : void 0;
  for (const index of [1, 2, 3]) {
    const found = order(BigInt(a[index]), BigInt(b[index]));
    if (found) return found;
  }
  if (!a[4] || !b[4]) return !a[4] && !b[4] ? "same" : a[4] ? "older" : "newer";
  return order(BigInt(LINE_WORDS.indexOf(a[4])), BigInt(LINE_WORDS.indexOf(b[4]))) ?? order(BigInt(a[5]), BigInt(b[5])) ?? "same";
}
const REMOTE_MARKER = "@pf	";
const markerPhases = ["download", "install", "verify", "open", "config", "start"];
function parseRemoteMarker(line) {
  if (!line.startsWith(REMOTE_MARKER)) return void 0;
  const [kind, value, ...rest] = line.slice(REMOTE_MARKER.length).replace(/\r$/, "").split("	");
  if (rest.length > 0 || value === void 0) return void 0;
  if (kind === "pgid" && /^[1-9]\d{0,9}$/.test(value)) return { type: "pgid", pgid: Number(value) };
  if (kind === "phase" && markerPhases.includes(value)) return { type: "phase", phase: value };
  if (kind === "error" && (value === "not-root" || value === "docker-present")) return { type: "error", code: value };
  return void 0;
}
const marker = (kind, word2) => `printf '@pf\\t${kind}\\t%s\\n' ${word2}`;
const rootGuard = `[ "$(id -u)" = 0 ] || { ${marker("error", "not-root")}; exit 3; }`;
const pgidLine = marker("pgid", `"$(cut -d' ' -f5 /proc/$$/stat)"`);
const scriptHead = ["set -eu", "export LC_ALL=C", rootGuard];
function sshInstallScript(input) {
  const found = installPlanIssue(input);
  if (found) return found;
  const args = installArguments(input);
  return {
    ok: true,
    script: [
      ...scriptHead,
      pgidLine,
      'base="${XDG_CACHE_HOME:-$HOME/.cache}/polyforge"',
      'mkdir -p "$base"',
      'dir=$(mktemp -d "$base/installer.XXXXXXXX")',
      `trap 'rm -rf "$dir"' EXIT`,
      `trap 'exit 130' INT TERM HUP`,
      marker("phase", "download"),
      `curl -fsSL --proto '=https' --max-time 300 ${shellQuote(input.installer.url)} -o "$dir/installer.tar.gz" </dev/null`,
      // sha256sum reads the pipe, never the key.
      checkSum(input.installer.sha256, '"$dir/installer.tar.gz"'),
      'tar -xzf "$dir/installer.tar.gz" -C "$dir" </dev/null',
      marker("phase", "install"),
      `bash "$dir/${INSTALLER_DIR}/install-workstation.sh" ${args}`,
      ""
    ].join("\n")
  };
}
function sshImageUpgradeScript({ installer: installer2, dataDir }) {
  if (upgradeDataDirIssue(dataDir) || typeof installer2?.url !== "string" || !/^https:\/\//.test(installer2.url) || typeof installer2.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(installer2.sha256)) return { ok: false };
  return {
    ok: true,
    script: [
      ...scriptHead,
      pgidLine,
      'base="${XDG_CACHE_HOME:-$HOME/.cache}/polyforge"',
      'mkdir -p "$base"',
      'dir=$(mktemp -d "$base/installer.XXXXXXXX")',
      `trap 'rm -rf "$dir"' EXIT`,
      `trap 'exit 130' INT TERM HUP`,
      marker("phase", "download"),
      `curl -fsSL --proto '=https' --max-time 300 ${shellQuote(installer2.url)} -o "$dir/installer.tar.gz" </dev/null`,
      checkSum(installer2.sha256, '"$dir/installer.tar.gz"'),
      'tar -xzf "$dir/installer.tar.gz" -C "$dir" </dev/null',
      marker("phase", "install"),
      `bash "$dir/${INSTALLER_DIR}/install-workstation.sh" --upgrade --data-dir ${shellQuote(dataDir)} --key-stdin`,
      ""
    ].join("\n")
  };
}
const DOCKER_INSTALL_URL = "https://get.docker.com";
const DOCKER_DAEMON_JSON = "/etc/docker/daemon.json";
const DOCKER_AUTO_SYSTEMS = ["ubuntu", "debian", "centos", "rhel", "rocky", "almalinux", "ol", "fedora"];
function parseOsRelease(text2) {
  const values = /* @__PURE__ */ new Map();
  for (const line of text2.split("\n")) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (!match) continue;
    const raw = match[2];
    const value = /^"(.*)"$/.exec(raw)?.[1].replace(/\\([\\"$`])/g, "$1") ?? /^'(.*)'$/.exec(raw)?.[1] ?? raw;
    values.set(match[1], value);
  }
  const id = (values.get("ID") ?? "").toLowerCase();
  const fallback = [values.get("NAME"), values.get("VERSION_ID")].filter(Boolean).join(" ");
  return {
    id,
    idLike: (values.get("ID_LIKE") ?? "").toLowerCase().split(/\s+/).filter(Boolean),
    name: values.get("PRETTY_NAME") || fallback || id || "Linux"
  };
}
function osFamily(os2) {
  const ids = [os2.id, ...os2.idLike];
  if (ids.some((id) => id === "debian" || id === "ubuntu")) return "deb";
  if (ids.some((id) => ["rhel", "centos", "rocky", "almalinux", "ol", "fedora", "amzn"].includes(id))) return "rpm";
  return "other";
}
function dockerInstallOffer(os2, systemd) {
  if (!DOCKER_AUTO_SYSTEMS.includes(os2.id)) return { auto: false, reason: "system" };
  return systemd ? { auto: true } : { auto: false, reason: "systemd" };
}
function dockerOptionsIssue(options) {
  const copy2 = WORKSTATION_COPY.docker.err;
  const root = installPath(options.dataRoot);
  if (!root || root.home) return issue("dataRoot", copy2.dataRoot);
  if (PROTECTED_DIRS.some((dir) => overlaps(root.path, dir))) return issue("dataRoot", err.protected);
  if (typeof options.logMaxSize !== "string" || !/^[1-9]\d{0,4}[kmg]$/.test(options.logMaxSize)) return issue("logMaxSize", copy2.logMaxSize);
  const files = options.logMaxFile;
  if (!Number.isSafeInteger(files) || files < 1 || files > 100) return issue("logMaxFile", copy2.logMaxFile);
}
function dockerDaemonConfig(options) {
  return `${JSON.stringify({
    "data-root": normalizeInstallPath(options.dataRoot),
    "log-driver": "json-file",
    "log-opts": { "max-size": options.logMaxSize, "max-file": String(options.logMaxFile) }
  }, null, 2)}
`;
}
function dockerSteps(options) {
  const file = DOCKER_DAEMON_JSON;
  const backup = `"${file}.bak-$(date -u +%Y%m%dT%H%M%SZ)"`;
  return [
    {
      phase: "config",
      commands: [
        `mkdir -p ${file.slice(0, file.lastIndexOf("/"))}`,
        // Docker is not there, so a daemon.json is a leftover: keep it aside rather than lose it.
        `[ ! -e ${file} ] || mv ${file} ${backup}`,
        `printf '%s' ${shellQuote(dockerDaemonConfig(options))} > ${file}`
      ]
    },
    { phase: "download", commands: ["dir=$(mktemp -d)", `curl -fsSL --proto '=https' --max-time 300 ${DOCKER_INSTALL_URL} -o "$dir/get-docker.sh" </dev/null`] },
    { phase: "install", commands: ['sh "$dir/get-docker.sh" </dev/null'] },
    { phase: "start", commands: ["systemctl enable --now docker"] },
    { phase: "verify", commands: ["docker version", "docker compose version"] }
  ];
}
function dockerInstallScript(options) {
  const found = dockerOptionsIssue(options);
  if (found) return found;
  return {
    ok: true,
    script: [
      ...scriptHead,
      `if command -v docker >/dev/null 2>&1; then ${marker("error", "docker-present")}; exit 3; fi`,
      pgidLine,
      `trap '[ -z "\${dir:-}" ] || rm -rf "$dir"' EXIT`,
      `trap 'exit 130' INT TERM HUP`,
      ...dockerSteps(options).flatMap((step) => [marker("phase", step.phase), ...step.commands]),
      ""
    ].join("\n")
  };
}
const installerPrefix = "install-workstation: ";
function installerError(lines) {
  const line = lines.findLast((text22) => text22.startsWith(installerPrefix));
  if (line === void 0) return void 0;
  const text2 = line.slice(installerPrefix.length).trim();
  const known = WORKSTATION_COPY.installer.errors.find((entry) => text2.includes(entry.match));
  if (!known) return { message: text2 };
  const fix = "fix" in known ? typeof known.fix === "function" ? known.fix(text2) : known.fix : void 0;
  return fix ? { message: known.message, fix } : { message: known.message };
}
function installerOutcome(lines) {
  const finished = lines.some((line) => /^Resources: /.test(line));
  const match = lines.map((line) => /^AIHub: (?:(running)|failed ([a-z0-9-]{1,64}))$/.exec(line.trimEnd())).findLast(Boolean);
  if (!match) return { finished };
  return { finished, aihub: match[1] ? { running: true } : { running: false, code: match[2] } };
}
const APP_NAME = "Polyforge";
function nameApp(app) {
  const userData2 = app.getPath("userData");
  app.setName(APP_NAME);
  app.setPath("userData", userData2);
  return userData2;
}
function applicationMenu(platform2, actions) {
  const mac = platform2 === "darwin";
  const settings = { id: "open-settings", label: "设置…", accelerator: "CmdOrCtrl+,", click: actions.openSettings };
  return [
    ...mac ? [{ label: APP_NAME, submenu: [
      { role: "about", label: `关于 ${APP_NAME}` },
      // refreshUpdateMenu in index.ts relabels it while a check runs.
      ...actions.checkClientUpdate ? [{ id: "update-mac-client", label: "检查更新…", click: actions.checkClientUpdate }] : [],
      { type: "separator" },
      settings,
      { type: "separator" },
      { role: "hide", label: `隐藏 ${APP_NAME}` },
      { role: "hideOthers", label: "隐藏其他" },
      { role: "unhide", label: "全部显示" },
      { type: "separator" },
      { role: "quit", label: `退出 ${APP_NAME}` }
    ] }] : [],
    { label: "编辑", submenu: [
      { role: "undo", label: "撤销" },
      { role: "redo", label: "重做" },
      { type: "separator" },
      { role: "cut", label: "剪切" },
      { role: "copy", label: "复制" },
      { role: "paste", label: "粘贴" },
      { role: "selectAll", label: "全选" }
    ] },
    { label: "主机", submenu: [
      ...mac ? [] : [settings],
      { id: "connection-settings", label: "切换主机", click: actions.connectionSettings },
      { id: "reload-workstation", label: "刷新主机界面", accelerator: "CmdOrCtrl+R", click: actions.reloadWorkstation },
      {
        id: "update-workstation",
        label: "检查主机更新…",
        enabled: false,
        accelerator: "CommandOrControl+Shift+U",
        click: actions.updateWorkstation
      },
      { id: "cancel-local-update", label: "取消本机更新", enabled: false, click: actions.cancelLocalUpdate },
      { type: "separator" },
      // ⌘W closes the window as the red button does: the app quits (app-quit.ts).
      { role: "close", label: "关闭窗口" },
      { role: "quit", label: `退出 ${APP_NAME}` }
    ] }
  ];
}
function closeAction(mode) {
  switch (mode) {
    case "foreground":
      return "quit";
    case "background":
      return "hide";
  }
}
const QUIT_PATIENCE_MS = 3e4;
const CLEANUP_MS = 2e3;
const TICK_MS = 1e3;
const systemClock = {
  now: () => Date.now(),
  every(ms, tick) {
    const timer = setInterval(tick, ms);
    return () => clearInterval(timer);
  }
};
function quitFlow(deps) {
  const clock = deps.clock ?? systemClock;
  let phase = "idle";
  let stopTicking = () => {
  };
  let stopping = false;
  const waiting = () => phase === "stopping" || phase === "slow";
  function start(event) {
    const { stop, remote } = deps.begin(!stopping && deps.mode() === "background");
    if (!stop) {
      phase = "done";
      return;
    }
    event.preventDefault();
    phase = "stopping";
    const started = clock.now();
    deps.show({ phase, seconds: 0, remote });
    stopTicking = clock.every(TICK_MS, () => {
      if (!waiting()) return;
      const elapsed = clock.now() - started;
      if (elapsed >= QUIT_PATIENCE_MS) phase = "slow";
      deps.show({ phase, seconds: Math.floor(elapsed / 1e3), remote });
    });
    stop.then(() => {
      stopTicking();
      if (!waiting()) return;
      phase = "done";
      deps.quit();
    }, (error) => {
      stopTicking();
      if (!waiting()) return;
      phase = "failed";
      deps.show({ phase, reason: error instanceof Error && error.message || "无法停止本机。", remote });
    });
  }
  return {
    get quitting() {
      return phase !== "idle";
    },
    /** The app's before-quit (⌘Q, the menu's 退出, the Dock's, the menu bar's, a system logout, and closeWindow's quit). */
    beforeQuit(event) {
      if (deps.held()) return;
      if (phase === "idle") start(event);
      else if (waiting()) event.preventDefault();
      else if (phase === "failed") phase = "done";
    },
    /** The window's 'close' (the red button, ⌘W). */
    closeWindow(event) {
      if (phase === "done") return;
      if (phase === "idle" && closeAction(deps.mode()) === "hide") {
        deps.hide();
        return;
      }
      event.preventDefault();
      if (waiting()) return;
      deps.quit();
    },
    /**
     * The menu bar's 「停止本机并退出」, and a system shutdown or logout in the background mode: the quit that stops this
     * Mac's host. After a failed stop it quits, as quitting again does.
     */
    stopAndQuit() {
      if (waiting()) return;
      stopping = true;
      deps.quit();
    },
    /** The box's 「强制退出」: only once it is offered (a slow or failed stop); the cleanup first, then the exit. */
    forceQuit() {
      if (phase !== "slow" && phase !== "failed") return;
      stopTicking();
      phase = "done";
      let timer;
      const limit = new Promise((resolve) => {
        timer = setTimeout(resolve, CLEANUP_MS);
      });
      let cleaning;
      try {
        cleaning = deps.cleanup().catch(() => {
        });
      } catch {
        cleaning = Promise.resolve();
      }
      void Promise.race([cleaning, limit]).finally(() => {
        clearTimeout(timer);
        deps.exit();
      });
    }
  };
}
const uid = () => process.getuid?.();
class PrivateFileError extends Error {
}
function serialQueue() {
  let queue = Promise.resolve();
  return (task) => {
    const run = queue.then(task, task);
    queue = run.catch(() => {
    });
    return run;
  };
}
async function syncDirectory(fs, path) {
  const dir = await fs.open(path, node_fs.constants.O_RDONLY);
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}
async function privateDirectory(fs, path, create, message = "Invalid private directory.") {
  const st = await fs.lstat(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!st) {
    if (!create) return false;
    await fs.mkdir(path, { mode: 448 });
    await syncDirectory(fs, node_path.dirname(path));
    return true;
  }
  if (!st.isDirectory() || (st.mode & 511) !== 448 || st.uid !== uid()) throw new PrivateFileError(message);
  return true;
}
async function writePrivateAtomic(fs, path, bytes, directory = node_path.dirname(path)) {
  const pending = `${path}.${node_crypto.randomBytes(8).toString("hex")}`;
  try {
    await fs.writeFile(pending, bytes, { mode: 384, flag: "wx", flush: true });
    await fs.rename(pending, path);
  } finally {
    await fs.rm(pending, { force: true });
  }
  await syncDirectory(fs, directory);
}
async function readPrivateFile(fs, path, maxBytes, message = "Invalid private file.") {
  const file = await fs.open(path, node_fs.constants.O_RDONLY | node_fs.constants.O_NOFOLLOW | node_fs.constants.O_NONBLOCK).catch((error) => {
    throw error.code === "ENOENT" ? error : new PrivateFileError(message);
  });
  try {
    const st = await file.stat();
    if (!st.isFile() || (st.mode & 511) !== 384 || st.uid !== uid() || st.nlink !== 1 || st.size > maxBytes) {
      throw new PrivateFileError(message);
    }
    return await file.readFile();
  } finally {
    await file.close();
  }
}
const HOST_MODE_FILE = "local-mode.json";
async function readHostMode(userData2) {
  try {
    const value = JSON.parse((await readPrivateFile(fsPromises__namespace, node_path.join(userData2, HOST_MODE_FILE), 1024)).toString("utf8"));
    return value && typeof value === "object" && Object.keys(value).sort().join() === "mode,schema" && value.schema === 1 && value.mode === "background" ? "background" : "foreground";
  } catch {
    return "foreground";
  }
}
async function saveHostMode(userData2, mode) {
  const path = node_path.join(userData2, HOST_MODE_FILE);
  if (mode === "foreground") {
    await fsPromises.rm(path, { force: true });
    return;
  }
  await writePrivateAtomic(fsPromises__namespace, path, Buffer.from(`${JSON.stringify({ schema: 1, mode })}
`, "utf8"));
}
function hostModeIssue(value) {
  const change = value;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(change).sort().join() !== "mode,openAtLogin" || change.mode !== "foreground" && change.mode !== "background" || typeof change.openAtLogin !== "boolean") {
    return "运行方式的格式不对。";
  }
  if (change.mode === "foreground" && change.openAtLogin) return "只有后台持续运行时才能登录时自动打开。";
  return void 0;
}
function readLoginItem(app, platform2 = process.platform) {
  if (platform2 !== "darwin" || typeof app.getLoginItemSettings !== "function") return void 0;
  try {
    return app.getLoginItemSettings();
  } catch {
    return void 0;
  }
}
function writeLoginItem(app, openAtLogin, platform2 = process.platform) {
  if (platform2 !== "darwin" || typeof app.setLoginItemSettings !== "function") return;
  app.setLoginItemSettings({ openAtLogin });
}
function describeHostMode(saved, effective, login) {
  return { saved, effective, openAtLogin: !!login?.openAtLogin, loginApproval: login?.status === "requires-approval" };
}
const copy$2 = WORKSTATION_COPY.menuBar;
const MENU_BAR_CHECK_MS = 3e4;
function menuBarItems(phase, actions) {
  return [
    { label: copy$2.state[phase], enabled: false },
    { label: copy$2.open, click: () => actions.open() },
    { type: "separator" },
    { label: copy$2.stopAndQuit, click: () => actions.stopAndQuit() },
    { label: copy$2.quit, click: () => actions.quit() }
  ];
}
function menuBarIcon(scale) {
  const size = 16 * scale;
  const bitmap = Buffer.alloc(size * size * 4);
  const centre = 8;
  const inRing = (d) => d <= 7 && d >= 5.3;
  const samples = 4;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let covered = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const d = Math.hypot((x + (sx + 0.5) / samples) / scale - centre, (y + (sy + 0.5) / samples) / scale - centre);
          if (inRing(d) || d <= 2.4) covered++;
        }
      }
      bitmap[(y * size + x) * 4 + 3] = Math.round(covered / (samples * samples) * 255);
    }
  }
  return { width: size, height: size, bitmap };
}
const systemEvery = (ms, tick) => {
  const timer = setInterval(tick, ms);
  return () => clearInterval(timer);
};
function menuBar(deps) {
  const every = deps.every ?? systemEvery;
  let tray;
  let stopChecks = () => {
  };
  let found;
  let shown;
  function render() {
    if (!tray) return;
    const own = deps.phase();
    if (own !== "running") found = void 0;
    const phase = found ?? own;
    if (phase === shown) return;
    shown = phase;
    tray.setMenu(menuBarItems(phase, deps));
    tray.setToolTip(`Polyforge · ${copy$2.state[phase]}`);
  }
  function check() {
    const current2 = tray;
    if (!current2 || deps.phase() !== "running") return render();
    void deps.probe().then((running) => {
      if (tray !== current2) return;
      found = running === true ? void 0 : running === false ? "stopped" : "unreachable";
      render();
    });
  }
  return {
    /** Shows the item while `show` (the host runs in the background mode), else removes it; re-reads the state. */
    sync(show) {
      if (!show) {
        stopChecks();
        stopChecks = () => {
        };
        tray?.destroy();
        tray = found = shown = void 0;
        return;
      }
      if (tray) return render();
      tray = deps.createTray();
      stopChecks = every(MENU_BAR_CHECK_MS, check);
      render();
      check();
    },
    /** The Mac woke: the VM slept with it, so the container is checked at once. */
    wake() {
      check();
    }
  };
}
const sessionHolds = [
  "turn",
  "awaitingInput",
  "runtimeBusy",
  "starting",
  "retiring",
  "dispatching",
  "delivering",
  "controlling",
  "forking"
];
const hostHolds = [
  "writes",
  "harnesses",
  "terminals",
  "claudeAccount",
  "github",
  "remote",
  "hostEnv",
  "containers",
  "systemPackages",
  "rebuild"
];
const releaseVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
function compareVersions(a, b) {
  const parse2 = (value) => {
    const [core, pre] = value.split(/-(.*)/s);
    return { core: core.split(".").map(Number), pre: pre === void 0 ? void 0 : pre.split(".") };
  };
  const x = parse2(a);
  const y = parse2(b);
  for (let i = 0; i < Math.max(x.core.length, y.core.length); i++) {
    const difference = (x.core[i] || 0) - (y.core[i] || 0);
    if (difference) return difference;
  }
  if (!x.pre || !y.pre) return x.pre ? -1 : y.pre ? 1 : 0;
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === q) continue;
    const m = /^\d+$/.test(p);
    const n = /^\d+$/.test(q);
    if (m && n) return Number(p) - Number(q);
    if (m !== n) return m ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return x.pre.length - y.pre.length;
}
const maxEnvelopeBytes = 64 * 1024;
class EnvelopeError extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const word$1 = /^[a-z][a-z0-9-]{0,31}$/;
const published = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const invalid = (message) => new EnvelopeError("manifest-invalid", message);
function jsonObject(bytes) {
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
  } catch {
    return void 0;
  }
}
function base64(value, what) {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) throw invalid(`Envelope ${what} is not base64.`);
  const binary = atob(value);
  if (btoa(binary) !== value) throw invalid(`Envelope ${what} is not canonical base64.`);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
function openEnvelope$1(bytes, expect, verify) {
  if (bytes.length > maxEnvelopeBytes) throw invalid("Envelope too large.");
  const envelope = jsonObject(bytes);
  if (!envelope) throw invalid("Envelope is not a JSON object.");
  if (Object.keys(envelope).sort().join(",") !== "key,payload,signature") throw invalid("Envelope must have key, payload and signature.");
  if (envelope.key !== expect.keyId) throw new EnvelopeError("signature-invalid", "Envelope is signed with another key.");
  const payloadBytes = base64(envelope.payload, "payload");
  const signature = base64(envelope.signature, "signature");
  let good = false;
  try {
    good = signature.length === 64 && verify(payloadBytes, signature);
  } catch {
  }
  if (!good) throw new EnvelopeError("signature-invalid", "Envelope signature does not verify.");
  const payload = jsonObject(payloadBytes);
  if (!payload || !Number.isSafeInteger(payload.schema) || payload.schema < 1 || typeof payload.kind !== "string" || !word$1.test(payload.kind) || typeof payload.version !== "string" || !releaseVersion.test(payload.version) || typeof payload.published !== "string" || !published.test(payload.published)) throw invalid("Payload is not a channel payload.");
  if (payload.channel !== expect.channel || payload.kind !== expect.kind || expect.version !== void 0 && payload.version !== expect.version) {
    throw invalid("Payload is not the one asked for.");
  }
  return payload;
}
new Map(Object.entries({ off: "关闭", minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高" }));
const INSTALL_KIT_SCRIPT = `# Installs the export kit (a plain tar on stdin: export-v02/SKILL.md, export-v02/export-v02.mjs) into Pi's and
# Claude Code's skills directories as export-v02. Each copy is unpacked into a temporary directory beside its
# target, checked, then renamed over the old export-v02; a failure puts back what was there and leaves no
# temporary directory. Prints each installed directory. Exits 31 (the tar), 32 (a file missing), 33 (a directory
# not writable), 34 (a rename).
umask 022
p="\${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/skills"
c="$HOME/.claude/skills"
n=".export-v02.new.$$"
trap 'rm -rf "$p/$n" "$c/$n"' EXIT
mkdir -p "$p" "$c" || exit 33
set -- "$p"
[ "$(cd "$p" && pwd -P)" = "$(cd "$c" && pwd -P)" ] || set -- "$p" "$c"
for d; do mkdir "$d/$n" || exit 33; done
tar -xf - -C "$p/$n" || { echo '导出工具解不开（容器里要有 tar）' >&2; exit 31; }
whole() { [ -s "$1/$n/export-v02/SKILL.md" ] && [ -s "$1/$n/export-v02/export-v02.mjs" ]; }
whole "$p" || { echo '导出工具不完整' >&2; exit 32; }
if [ $# -gt 1 ]; then cp -R "$p/$n/export-v02" "$c/$n/" && whole "$c" || exit 33; fi
had() { [ -e "$1" ] || [ -L "$1" ]; }
swap() {
  if had "$1/export-v02"; then mv "$1/export-v02" "$1/$n/old" || return 1; fi
  mv "$1/$n/export-v02" "$1/export-v02" && return 0
  if had "$1/$n/old"; then mv "$1/$n/old" "$1/export-v02"; fi
  return 1
}
undo() {
  mv "$1/export-v02" "$1/$n/export-v02" || return 1
  if had "$1/$n/old"; then mv "$1/$n/old" "$1/export-v02"; fi
}
swap "$p" || exit 34
if [ $# -gt 1 ]; then swap "$c" || { undo "$p"; exit 34; }; fi
for d; do printf '%s\\n' "$d/export-v02"; done
`;
const PACKAGE_FIND = String.raw`-maxdepth 10 \( -name node_modules -o -name .git -o -name .cache \) -prune -o -type f -name 'pf-v02-export-*.tar.gz' -print`;
const TEST_MARK = /^[a-z0-9][a-z0-9-]{0,31}$/;
function manifestSummary(manifest) {
  const fieldsOf = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : void 0;
  const doc = fieldsOf(manifest);
  if (doc?.format !== "pf-v02-export/1" && doc?.format !== "pf-v02-export/2") return void 0;
  const source = fieldsOf(doc.source);
  const totals = fieldsOf(doc.totals);
  const text2 = (value) => typeof value === "string" ? value.slice(0, 4096) : void 0;
  const number = (value) => Number.isSafeInteger(value) ? value : void 0;
  const fields = {
    exportId: text2(doc.exportId),
    createdAt: text2(doc.createdAt),
    environment: text2(source?.environment),
    workspace: text2(source?.workspace),
    entries: number(totals?.entries),
    bytes: number(totals?.bytes),
    ...typeof doc.test === "string" && TEST_MARK.test(doc.test) && { test: doc.test }
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== void 0));
}
const workItemStatuses = [
  { value: "draft", label: "草稿" },
  { value: "needs_owner", label: "待人回答" },
  { value: "ready", label: "就绪" },
  { value: "running", label: "运行中" },
  { value: "paused", label: "已暂停" },
  { value: "parked", label: "搁置" },
  { value: "wrapping", label: "收尾中" },
  { value: "done", label: "已完成" },
  { value: "canceled", label: "已取消" },
  { value: "failed", label: "失败" }
];
const terminalWorkItemStatuses = ["done", "canceled", "failed"];
workItemStatuses.map((s) => s.value).filter((s) => !terminalWorkItemStatuses.includes(s));
const CHANNEL = {
  name: "dev",
  origin: "https://dl.polyforge.silgrid.ai",
  root: "/channels/dev",
  home: "https://polyforge.silgrid.ai",
  keyId: "dev-1a312310322d2bf5",
  publicKeyPem: "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAMeU+v9J1JDrrLaf8wxqYqyK61NycOcQ6MymhNv8KeHo=\n-----END PUBLIC KEY-----\n"
};
function openEnvelope(bytes, expect, channel = CHANNEL) {
  return openEnvelope$1(
    bytes,
    { keyId: channel.keyId, channel: channel.name, ...expect },
    (payload, signature) => node_crypto.verify(null, payload, node_crypto.createPublicKey(channel.publicKeyPem), signature)
  );
}
function webFetch(fetch) {
  return async (url) => {
    const response = await fetch(url, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15e3) });
    const parts = [];
    let size = 0;
    const reader = response.body?.getReader();
    while (reader && size <= maxEnvelopeBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(Buffer.from(value));
      size += value.length;
    }
    await reader?.cancel().catch(() => {
    });
    return { status: response.status, body: Buffer.concat(parts).subarray(0, maxEnvelopeBytes + 1) };
  };
}
const channelUrl = (path, channel = CHANNEL) => `${channel.origin}${channel.root}/${path}`;
async function fetchEnvelope(fetch, path, expect, channel = CHANNEL) {
  const { status, body } = await fetch(channelUrl(path, channel));
  if (status === 404) return null;
  if (status !== 200) throw new Error(`The channel answered HTTP ${status}.`);
  return openEnvelope(body, expect, channel);
}
function appRelease(resources) {
  try {
    const path = node_path.join(resources, "kiri", "release.json");
    const info = node_fs.lstatSync(path, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > 4096) return void 0;
    const version = JSON.parse(node_fs.readFileSync(path, "utf8"))?.version;
    return typeof version === "string" && releaseVersion.test(version) ? version : void 0;
  } catch {
    return void 0;
  }
}
const failed = "无法检查 Polyforge 更新。请检查网络后重试。";
const shellWord = (text2) => `'${text2.replaceAll("'", "'\\''")}'`;
function installCommand(appDir, channel = CHANNEL) {
  const where = appDir === "/Applications" ? "" : `PF_APP_DIR=${shellWord(appDir)} `;
  return `curl -fsSL ${channel.home}/install-mac.sh | ${where}sh`;
}
function installScript(command) {
  return `#!/bin/sh
# Polyforge 新版本安装
${command}
status=$?
printf '\\n按回车键关闭窗口。'
read -r _
exit $status
`;
}
function createAppUpdate(release2, appDir, host, channel = CHANNEL) {
  let busy2 = false;
  return {
    get available() {
      return release2 !== void 0;
    },
    get busy() {
      return busy2;
    },
    /**
     * The check without a dialog, a notice or the menu's relabelling (the background watch, watchAppUpdate): the newer
     * release, null when the channel's is not newer, undefined when it cannot tell (offline, a bad manifest, no release).
     */
    async peek() {
      if (release2 === void 0) return void 0;
      try {
        const payload = await fetchEnvelope(host.fetch, "mac/manifest.json", { kind: "mac-app" }, channel);
        if (!payload || payload.arch !== "arm64") return void 0;
        return compareVersions(payload.version, release2) > 0 ? payload.version : null;
      } catch {
        return void 0;
      }
    },
    async check() {
      if (release2 === void 0) return { status: "unavailable" };
      if (busy2) return { status: "busy" };
      busy2 = true;
      host.changed();
      let offer;
      try {
        const payload = await fetchEnvelope(host.fetch, "mac/manifest.json", { kind: "mac-app" }, channel);
        if (!payload || payload.arch !== "arm64") throw new Error("No mac app for this Mac on the channel.");
        if (compareVersions(payload.version, release2) <= 0) {
          host.notice(`已是最新版本（${release2}）`);
          return { status: "latest", current: release2 };
        }
        offer = { version: payload.version, current: release2, home: channel.home, command: installCommand(appDir, channel) };
      } catch {
        host.notice(failed);
        return { status: "failed" };
      } finally {
        if (!offer) {
          busy2 = false;
          host.changed();
        }
      }
      try {
        const choice = await host.ask(offer);
        if (choice === "install") await host.runInstall(installScript(offer.command));
        else if (choice === "copy") host.copy(offer.command);
        else if (choice === "home") host.openExternal(offer.home);
      } catch {
        host.notice("无法打开终端运行安装命令。可以在主页复制安装命令自己运行。");
      } finally {
        busy2 = false;
        host.changed();
      }
      return { status: "offered", current: release2, version: offer.version };
    }
  };
}
const APP_UPDATE_PERIOD_MS = 6 * 60 * 60 * 1e3;
const APP_UPDATE_RETRY_MS = 30 * 60 * 1e3;
const APP_UPDATE_FIRST_MS = 6e4;
function watchAppUpdate(peek, publish, timers = { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: (timer) => clearTimeout(timer) }) {
  let known = null;
  let stopped = false;
  let timer;
  const set = (version) => {
    if (stopped || version === known) return;
    known = version;
    publish(version);
  };
  const schedule = (ms) => {
    timer = timers.setTimeout(() => void look(), ms);
  };
  async function look() {
    const found = await peek();
    if (stopped) return;
    set(found ?? null);
    schedule(found === void 0 ? APP_UPDATE_RETRY_MS : APP_UPDATE_PERIOD_MS);
  }
  schedule(APP_UPDATE_FIRST_MS);
  return {
    get version() {
      return known;
    },
    set,
    stop() {
      stopped = true;
      timers.clearTimeout(timer);
    }
  };
}
function workstationOrigin(address) {
  const parsed = parseOrigin(address);
  if (!parsed.ok) throw new Error(parsed.message);
  if (parsed.origin === LOCAL_ORIGIN) throw new Error(WORKSTATION_COPY.err.isLocal);
  return parsed.origin;
}
function allowsAppNavigation(origin, address) {
  const url = URL.parse(address);
  if (!url || url.origin !== origin || url.username || url.password) return false;
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  return url.pathname.startsWith("/app/") && !/%(?:2f|5c)/i.test(url.pathname);
}
function onHostName(origin, url) {
  const home = URL.parse(origin);
  return !!home && url.protocol === home.protocol && url.hostname === home.hostname && !url.username && !url.password && (url.protocol === "https:" || url.protocol === "http:");
}
const previewPath = (url) => /^\/preview\/[1-9][0-9]{0,4}\//.test(url.pathname) && Number(url.pathname.split("/")[2]) <= 65535 && !/%(?:2f|5c)/i.test(url.pathname);
function isPreviewPage(origin, address) {
  const url = URL.parse(address);
  return !!url && onHostName(origin, url) && previewPath(url);
}
function isWebTabFrame(origin, address) {
  const url = URL.parse(address);
  return !!url && url.origin !== origin && onHostName(origin, url) && (url.pathname === "/frame/" || previewPath(url));
}
function isExternalWebPage(origin, address) {
  const url = URL.parse(address);
  if (!url || url.username || url.password || url.protocol !== "https:" && url.protocol !== "http:") return false;
  return url.origin !== origin;
}
function previewExit(origin, address, how) {
  if (isPreviewPage(origin, address)) return "preview";
  if (allowsAppNavigation(origin, address)) return "host";
  return how === "window" && isExternalWebPage(origin, address) ? "browser" : "refuse";
}
function isTailscaleLoginPage(address) {
  const url = URL.parse(address);
  return Boolean(url && url.protocol === "https:" && url.hostname === tailscaleLoginHost && !url.port && !url.username && !url.password);
}
function isPageBlob(origin, address) {
  if (!address.startsWith("blob:")) return false;
  const inner = URL.parse(address.slice(5));
  return Boolean(inner && inner.origin === origin && !inner.username && !inner.password);
}
const HOST_PAGE_PERMISSIONS = ["clipboard-sanitized-write", "clipboard-read"];
function allowsPermission(origin, permission, requesting, embedding) {
  if (!HOST_PAGE_PERMISSIONS.includes(permission)) return false;
  if (embedding && URL.parse(embedding)?.origin !== origin) return false;
  return URL.parse(requesting ?? "")?.origin === origin;
}
const hostDownloadPath = /^\/api\/sessions\/[A-Za-z0-9_-]{1,128}\/file-download$/;
const imageTypes = /* @__PURE__ */ new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml"]);
function allowsHostDownload(origin, urls, mime) {
  let host;
  try {
    host = new URL(origin).origin;
  } catch {
    return false;
  }
  const type = mime?.split(";")[0].trim().toLowerCase();
  if (urls.length === 1 && isPageBlob(host, urls[0]) && type !== void 0 && imageTypes.has(type)) return true;
  return urls.length > 0 && urls.every((url) => {
    try {
      const target = new URL(url);
      return target.origin === host && !target.username && !target.password && hostDownloadPath.test(target.pathname);
    } catch {
      return false;
    }
  });
}
function createHostDownloads({ downloads, progress, finished, failed: failed2 }) {
  const running = /* @__PURE__ */ new Set();
  const report = () => {
    let received = 0;
    let total = 0;
    for (const item of running) {
      received += item.getReceivedBytes();
      total += item.getTotalBytes();
    }
    progress(!running.size ? -1 : total > 0 ? Math.min(1, received / total) : 2);
  };
  return {
    save(item) {
      const name = item.getFilename();
      item.setSaveDialogOptions({ title: "下载文件", defaultPath: node_path.join(downloads(), name) });
      running.add(item);
      item.on("updated", report);
      item.once("done", (_event, state) => {
        running.delete(item);
        report();
        if (state === "completed") finished(item.getSavePath());
        else if (state === "interrupted") failed2(`「${name}」没有下载完：连接中断或主机拒绝了下载。请在文件栏重新下载。`);
      });
    }
  };
}
const KIRI_VERSION = "0.3.0";
const KIRI_ARCHIVE = `Kiri-${KIRI_VERSION}-arm64.tar.gz`;
const MIN_BASE_LEVEL = 1;
const BASE_SERIES = "base/arm64";
const maxArchive$1 = 2 * 1024 ** 3;
const maxRaw = 8 * 1024 ** 3;
const imageId = /^sha256:[a-f0-9]{64}$/;
const sha256Hex = /^[a-f0-9]{64}$/;
class HostBaseError extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const mb = (bytes) => `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
const sentences = {
  offline: (size) => `无法连接分发频道下载主机镜像${size ? `（约 ${mb(size)}）` : ""}。首次启动需要联网（之后主机还要下载最新的 Bundle）：请连接网络后点「重试」，已下载的部分会接着下载；使用代理时请检查系统代理设置。`,
  missing: "分发频道暂时没有这台 Mac 可用的主机镜像，请稍后重试。",
  invalid: "分发频道的主机镜像签名或清单校验失败，已停止，没有使用它。",
  tooOld: (level, min) => `分发频道上的主机镜像是 base level ${level}，这个版本的 Polyforge 需要 base level ${min} 或更高。请稍后重试。`,
  declined: (level, min) => `本机镜像是 base level ${level}，这个版本的 Polyforge 需要 base level ${min} 或更高，要先升级镜像才能启动本机。点「重试」后选「升级镜像」。`,
  mismatch: "下载的主机镜像与签名清单的 sha256 不符，已丢弃，没有使用它。请重试。",
  cancelled: "已取消下载主机镜像。",
  storage: "无法保存下载的主机镜像，请检查磁盘空间后重试。"
};
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const positive = (value, max) => Number.isSafeInteger(value) && value > 0 && value <= max;
function manifestOf(value) {
  if (!isObject(value)) return void 0;
  const keys = ["schema", "platform", "version", "level", "imageId", "sha256", "size", "rawSize", ...Object.hasOwn(value, "stage0") ? ["stage0"] : []];
  if (Object.keys(value).length !== keys.length || !keys.every((key) => Object.hasOwn(value, key))) return void 0;
  const { version, level, sha256: sha2562, size, rawSize, stage0 } = value;
  if (value.schema !== 1 || value.platform !== "linux/arm64" || typeof version !== "string" || version.length > 128 || !releaseVersion.test(version) || !positive(level, 1e6) || typeof value.imageId !== "string" || !imageId.test(value.imageId) || typeof sha2562 !== "string" || !sha256Hex.test(sha2562) || !positive(size, maxArchive$1) || !positive(rawSize, maxRaw) || stage0 !== void 0 && !positive(stage0, 1e3)) return void 0;
  return {
    schema: 1,
    platform: "linux/arm64",
    version,
    level,
    imageId: value.imageId,
    sha256: sha2562,
    size,
    rawSize,
    ...stage0 !== void 0 && { stage0 }
  };
}
function offerOf(payload, channel = CHANNEL) {
  const { version, file } = payload;
  const base = manifestOf({
    schema: 1,
    platform: payload.platform,
    version,
    level: payload.level,
    imageId: payload.imageId,
    sha256: payload.sha256,
    size: payload.size,
    rawSize: payload.rawSize,
    ...payload.stage0 !== void 0 && { stage0: payload.stage0 }
  });
  if (!base || file !== `polyforge-base-${version}-arm64.tar.zst`) throw new HostBaseError("invalid", sentences.invalid);
  return { base, url: channelUrl(`${BASE_SERIES}/${file}`, channel) };
}
async function writeAtomic(path, text2) {
  const temporary = node_path.join(node_path.dirname(path), `.${node_path.basename(path)}-${node_crypto.randomUUID()}`);
  const file = await fsPromises.open(temporary, "wx", 384);
  try {
    await file.writeFile(text2);
    await file.sync();
  } finally {
    await file.close();
  }
  try {
    await fsPromises.rename(temporary, path);
  } catch (error) {
    await fsPromises.rm(temporary, { force: true });
    throw error;
  }
  const directory = await fsPromises.open(node_path.dirname(path), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}
async function fileSha256(path) {
  const hash = node_crypto.createHash("sha256");
  let size = 0;
  for await (const chunk of node_fs.createReadStream(path)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { sha256: hash.digest("hex"), size };
}
const sizeOf = async (path) => (await fsPromises.stat(path).catch(() => void 0))?.size;
class HostBase {
  dir;
  envelopeFetch;
  rangeFetch;
  channel;
  minLevel;
  segment;
  retries;
  retryDelayMs;
  /**
   * `dir`: userData/host-base. `segment`: bytes per ranged GET; `retries`: attempts per segment after the first before a
   * download gives up (`offline`), `retryDelayMs` apart, doubling.
   */
  constructor({
    dir,
    envelopeFetch,
    rangeFetch,
    channel = CHANNEL,
    minLevel = MIN_BASE_LEVEL,
    segment = 16 * 1024 ** 2,
    retries = 4,
    retryDelayMs = 1e3
  }) {
    this.dir = dir;
    this.envelopeFetch = envelopeFetch;
    this.rangeFetch = rangeFetch;
    this.channel = channel;
    this.minLevel = minLevel;
    this.segment = segment;
    this.retries = retries;
    this.retryDelayMs = retryDelayMs;
  }
  /** The lowest base level the app runs (kiri-pin.mjs). */
  get lowestLevel() {
    return this.minLevel;
  }
  /** start.mjs's two files for a stored base: base.json and its archive. */
  files(base) {
    return { base: node_path.join(this.dir, "base.json"), archive: node_path.join(this.dir, `${base.sha256}.tar.zst`) };
  }
  /** The stored base, when its base.json is start.mjs's and its archive has the size base.json names; else null. */
  async stored() {
    let base;
    try {
      base = manifestOf(JSON.parse(await fsPromises.readFile(node_path.join(this.dir, "base.json"), "utf8")));
    } catch {
      return null;
    }
    if (!base || await sizeOf(this.files(base).archive) !== base.size) return null;
    return base;
  }
  /** Whether a start must get another image first: none stored, or one below the app's lowest base level. */
  needsUpgrade(stored) {
    return !stored || stored.level < this.minLevel;
  }
  /**
   * The base a local start runs: the stored one when it reaches the app's lowest base level; with none stored (the first
   * start), the channel's; below the lowest level, the channel's after `ask(current, lowest)` agreed (else `declined`).
   * Throws as latest() and install() do.
   */
  async ensure({ ask: ask2, signal, progress }) {
    const stored = await this.stored();
    if (stored && !this.needsUpgrade(stored)) return stored;
    if (stored && !await ask2(stored.level, this.minLevel)) throw new HostBaseError("declined", sentences.declined(stored.level, this.minLevel));
    signal?.throwIfAborted();
    return this.install(await this.latest(), { signal, progress });
  }
  /**
   * The channel's live arm64 base. Throws `offline` (no answer), `missing` (the channel has none), `invalid` (it does not
   * verify or describe a linux/arm64 base) or `too-old` (below the app's lowest base level).
   */
  async latest() {
    let payload;
    try {
      payload = await fetchEnvelope(this.envelopeFetch, `${BASE_SERIES}/manifest.json`, { kind: "base" }, this.channel);
    } catch (error) {
      if (error instanceof EnvelopeError) throw new HostBaseError("invalid", sentences.invalid);
      throw new HostBaseError("offline", sentences.offline());
    }
    if (!payload) throw new HostBaseError("missing", sentences.missing);
    const offer = offerOf(payload, this.channel);
    if (offer.base.level < this.minLevel) throw new HostBaseError("too-old", sentences.tooOld(offer.base.level, this.minLevel));
    return offer;
  }
  /**
   * Downloads `offer` (resuming a partial download of the same file), checks it and makes it the stored base. Resolves
   * the stored base; throws `offline`, `missing` (gone from the channel meanwhile), `mismatch`, `cancelled` or `storage`.
   * The stored base changes only when everything passed.
   */
  async install(offer, { signal = new AbortController().signal, progress = () => {
  } } = {}) {
    const { base } = offer;
    const { archive } = this.files(base);
    try {
      await fsPromises.mkdir(this.dir, { recursive: true, mode: 448 });
    } catch {
      throw new HostBaseError("storage", sentences.storage);
    }
    const present2 = await sizeOf(archive) === base.size && (await fileSha256(archive).catch(() => void 0))?.sha256 === base.sha256;
    if (!present2) {
      const part = node_path.join(this.dir, `${base.sha256}.part`);
      await this.download(offer, part, signal, progress);
      const got = await fileSha256(part).catch(() => void 0);
      if (!got || got.size !== base.size || got.sha256 !== base.sha256) {
        await fsPromises.rm(part, { force: true });
        throw new HostBaseError("mismatch", sentences.mismatch);
      }
      try {
        await fsPromises.rename(part, archive);
      } catch {
        throw new HostBaseError("storage", sentences.storage);
      }
    }
    try {
      await writeAtomic(node_path.join(this.dir, "base.json"), `${JSON.stringify(base)}
`);
    } catch {
      throw new HostBaseError("storage", sentences.storage);
    }
    for (const name of await fsPromises.readdir(this.dir).catch(() => [])) {
      if (/^[a-f0-9]{64}\.(tar\.zst|part)$/.test(name) && name !== node_path.basename(archive)) await fsPromises.rm(node_path.join(this.dir, name), { force: true });
    }
    return base;
  }
  /** Appends the missing ranges of `offer`'s file to `part`, one segment per GET, each retried. */
  async download({ base, url }, part, signal, progress) {
    const total = base.size;
    const report = (received) => progress({ version: base.version, received, total });
    let have = await sizeOf(part) ?? 0;
    if (have > total) {
      await fsPromises.rm(part, { force: true });
      have = 0;
    }
    let file;
    try {
      file = await fsPromises.open(part, "a", 384);
    } catch {
      throw new HostBaseError("storage", sentences.storage);
    }
    const cancelled2 = () => new HostBaseError("cancelled", sentences.cancelled);
    try {
      report(have);
      for (let failures = 0; have < total; ) {
        if (signal.aborted) throw cancelled2();
        const end = Math.min(total, have + this.segment) - 1;
        try {
          const response = await this.rangeFetch(url, { headers: { range: `bytes=${have}-${end}` }, signal, redirect: "error", cache: "no-store" });
          if (response.status === 404) throw new HostBaseError("missing", sentences.missing);
          const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
          if (response.status !== 206 || !range || Number(range[1]) !== have || Number(range[2]) !== end || Number(range[3]) !== total) {
            await response.body?.cancel().catch(() => {
            });
            throw new Error("Unexpected range answer.");
          }
          const reader = response.body.getReader();
          for (; ; ) {
            const { done, value } = await reader.read();
            if (done) break;
            if (have + value.length > end + 1) throw new Error("A range answer longer than asked.");
            try {
              await file.write(value);
            } catch {
              throw new HostBaseError("storage", sentences.storage);
            }
            have += value.length;
            failures = 0;
            report(have);
            if (signal.aborted) {
              await reader.cancel().catch(() => {
              });
              throw cancelled2();
            }
          }
          if (have !== end + 1) throw new Error("A range answer shorter than asked.");
        } catch (error) {
          if (error instanceof HostBaseError) throw error;
          if (signal.aborted) throw cancelled2();
          if (++failures > this.retries) throw new HostBaseError("offline", sentences.offline(total));
          try {
            await promises.setTimeout(this.retryDelayMs * 2 ** (failures - 1), void 0, { signal });
          } catch {
            throw cancelled2();
          }
        }
      }
      await file.sync();
    } finally {
      await file.close();
    }
  }
}
function createStage(window, background) {
  const root = window.contentView;
  const views = /* @__PURE__ */ new Set();
  const loading = /* @__PURE__ */ new Set();
  let color = background;
  const full = () => {
    const [width, height] = window.getContentSize();
    return { x: 0, y: 0, width, height };
  };
  const layout = () => {
    if (window.isDestroyed()) return;
    const bounds = full();
    for (const view of [...root.children]) view.setBounds(bounds);
  };
  window.on("resize", layout);
  window.on("enter-full-screen", layout);
  window.on("leave-full-screen", layout);
  window.setBackgroundColor(color);
  const adopt = (view) => {
    if (views.has(view)) return;
    views.add(view);
    view.setBackgroundColor(color);
  };
  return {
    window,
    stage(view) {
      adopt(view);
      loading.add(view);
      view.setBounds(full());
      view.setVisible(false);
      root.addChildView(view, 0);
    },
    show(view) {
      adopt(view);
      loading.delete(view);
      view.setBounds(full());
      root.addChildView(view);
      view.setVisible(true);
      view.webContents.focus();
      for (const other of [...root.children]) {
        if (other !== view && !loading.has(other)) root.removeChildView(other);
      }
    },
    close(view) {
      views.delete(view);
      loading.delete(view);
      if (!window.isDestroyed() && root.children.includes(view)) root.removeChildView(view);
      if (!view.webContents.isDestroyed()) view.webContents.close();
    },
    setBackground(next) {
      color = next;
      if (!window.isDestroyed()) window.setBackgroundColor(next);
      for (const view of views) view.setBackgroundColor(next);
    }
  };
}
const MAX_CA_BYTES = 16 * 1024;
const maxDepth = 4;
const serverAuth = "1.3.6.1.5.5.7.3.1";
const pemBlock = /-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+?-----END CERTIFICATE-----/g;
const ACCEPT = 0;
const CHROMIUM = -3;
function hostCa(text2) {
  if (typeof text2 !== "string" || text2.length > MAX_CA_BYTES) return void 0;
  const blocks = text2.match(pemBlock) ?? [];
  if (blocks.length !== 1 || text2.replace(pemBlock, "").trim()) return void 0;
  try {
    const certificate = new node_crypto.X509Certificate(blocks[0]);
    if (!certificate.ca) return void 0;
    return { pem: `${blocks[0].replace(/\r\n/g, "\n")}
`, fingerprint: certificate.fingerprint256 };
  } catch {
    return void 0;
  }
}
function current(certificate, now) {
  return new Date(certificate.validFrom) <= now && now <= new Date(certificate.validTo);
}
function bare(hostname) {
  return hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
}
function issuedUnder(hostname, chain, ca, now = /* @__PURE__ */ new Date()) {
  try {
    const root = new node_crypto.X509Certificate(ca);
    const certificates = chain.slice(0, maxDepth).map((pem) => new node_crypto.X509Certificate(pem));
    const [leaf] = certificates;
    const name = bare(hostname);
    if (!leaf || leaf.ca || !root.ca || !current(root, now)) return false;
    if (node_net.isIP(name) ? leaf.checkIP(name) === void 0 : leaf.checkHost(name) === void 0) return false;
    if (leaf.keyUsage && !leaf.keyUsage.includes(serverAuth)) return false;
    for (let index = 0; index < certificates.length; index++) {
      const certificate = certificates[index];
      if (!current(certificate, now)) return false;
      if (certificate.checkIssued(root) && certificate.verify(root.publicKey)) return true;
      const issuer = certificates[index + 1];
      if (!issuer?.ca || !certificate.checkIssued(issuer) || !certificate.verify(issuer.publicKey)) return false;
    }
    return false;
  } catch {
    return false;
  }
}
function certificateChain(certificate) {
  const chain = [];
  for (let next = certificate; next && typeof next.data === "string" && chain.length < maxDepth; next = next.issuerCert) {
    if (chain.includes(next.data)) break;
    chain.push(next.data);
  }
  return chain;
}
function verdict(origin, ca, request) {
  const host = URL.parse(origin)?.hostname;
  if (!ca || !host || bare(request.hostname) !== bare(host)) return CHROMIUM;
  return issuedUnder(request.hostname, certificateChain(request.certificate), ca) ? ACCEPT : CHROMIUM;
}
class HostPartitions {
  proxy;
  prepared = /* @__PURE__ */ new WeakMap();
  constructor(proxy) {
    this.proxy = proxy;
  }
  /**
   * Before a request in `origin`'s partition `profile`, which trusts `ca` beyond the system's: its verify proc (once, the
   * partition's first use fixes its CA) and its proxy mode; resolves once applied.
   */
  prepare(profile, origin, ca) {
    let state = this.prepared.get(profile);
    if (!state) {
      profile.setCertificateVerifyProc((request, callback) => callback(verdict(origin, ca, request)));
      state = { applied: Promise.resolve() };
      this.prepared.set(profile, state);
    }
    const proxy = this.proxy(origin);
    if (state.proxy !== proxy) {
      state.proxy = proxy;
      state.applied = state.applied.then(() => profile.setProxy({ mode: proxy }));
    }
    return state.applied;
  }
  /** After `origin`'s proxy mode changed: applied, and the partition's open connections closed, so its page reconnects at once. */
  async changed(profile, origin, ca) {
    await this.prepare(profile, origin, ca);
    await profile.closeAllConnections();
  }
}
const AIHUB_WORK = "/var/lib/polyforge-aihub-upgrade";
const DOCKER$1 = "docker --host unix:///var/run/docker.sock";
const arches = { x86_64: "amd64", amd64: "amd64", aarch64: "arm64", arm64: "arm64" };
const aihubArch = (machine) => machine ? arches[machine] : void 0;
const AIHUB_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;
function aihubAddress(server) {
  if (typeof server !== "string" || server.length > 512 || /\s/.test(server)) return void 0;
  let url;
  try {
    url = new URL(server);
  } catch {
    return void 0;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:" || url.username || url.password || url.search || url.hash) return void 0;
  if (url.pathname !== "/" && url.pathname !== "") return void 0;
  return url.origin;
}
const backupName$1 = /^aihub-backup-[A-Za-z0-9._+-]+-[0-9]{8}T[0-9]{6}Z$/;
const containerName$1 = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
function aihubInputIssue(input) {
  if (!input || typeof input !== "object") return "input";
  const value = input;
  if (value.kind !== "drill" && value.kind !== "upgrade") return "kind";
  if (typeof value.version !== "string" || !AIHUB_VERSION.test(value.version)) return "version";
  if (value.container !== void 0 && (typeof value.container !== "string" || !containerName$1.test(value.container))) return "container";
  if (value.confirmPrune !== void 0) {
    if (value.kind !== "upgrade" || !Array.isArray(value.confirmPrune) || value.confirmPrune.length > 64 || !value.confirmPrune.every((name) => typeof name === "string" && backupName$1.test(name))) return "confirmPrune";
  }
  return void 0;
}
const say = `say() { printf '${REMOTE_MARKER.replace("	", "\\t")}%s\\t%s\\n' "$1" "$(printf '%s' "$2" | tr '\\t\\r\\n' '   ')"; }`;
const runLines = (work) => [
  `if [ -f ${work}/current ]; then`,
  `  IFS="$(printf '\\t')" read -r kind ver log pid < ${work}/current || true`,
  `  code=$(sed -n 's/^@exit \\([0-9][0-9]*\\)$/\\1/p' "$log" 2>/dev/null | tail -n 1)`,
  '  if [ -n "$code" ]; then state=ended; elif [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then state=running; else state=lost; fi',
  `  printf '${REMOTE_MARKER.replace("	", "\\t")}run\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$kind" "$ver" "$log" "$state" "$code"`,
  "fi"
];
function aihubCheckScript(work = AIHUB_WORK) {
  return [
    "export LC_ALL=C",
    `D='${DOCKER$1}'`,
    say,
    'say uid "$(id -u)"',
    'say arch "$(uname -m)"',
    '[ "$(id -u)" = 0 ] || exit 0',
    ...runLines(work),
    "command -v docker >/dev/null 2>&1 || { say nodocker 1; exit 0; }",
    "for id in $($D ps -q --no-trunc 2>/dev/null); do",
    `  case "$($D inspect --type container --format '{{json .Config.Entrypoint}}' "$id" 2>/dev/null)" in '["/aihub"'*) ;; *) continue ;; esac`,
    `  name=$($D inspect --type container --format '{{.Name}}' "$id" 2>/dev/null); name=\${name#/}`,
    '  ver=$($D exec "$id" /aihub -version 2>/dev/null | tail -n 1 | tr -d "\\r\\t")',
    `  printf '${REMOTE_MARKER.replace("	", "\\t")}aihub\\t%s\\t%s\\n' "$name" "$ver"`,
    "done"
  ].join("\n");
}
function parseAihubCheck(lines, work = AIHUB_WORK) {
  const report = { docker: true, containers: [] };
  for (const line of lines) {
    if (!line.startsWith(REMOTE_MARKER)) continue;
    const [key, ...rest] = line.slice(REMOTE_MARKER.length).split("	");
    if (key === "uid") report.uid = rest.join("	");
    else if (key === "arch") report.machine = rest.join("	");
    else if (key === "nodocker") report.docker = false;
    else if (key === "aihub" && rest[0] && containerName$1.test(rest[0])) report.containers.push({ name: rest[0], version: (rest[1] ?? "").trim() });
    else if (key === "run") report.run = parseRun(rest, work);
  }
  return report;
}
function parseRun([kind, version, log, state, code], work) {
  if (kind !== "drill" && kind !== "upgrade" || !version || !log?.startsWith(`${work}/runs/`)) return void 0;
  if (state !== "running" && state !== "ended" && state !== "lost") return void 0;
  return { kind, version, log, state, ...state === "ended" && /^\d+$/.test(code ?? "") && { exit: Number(code) } };
}
const aihubTag = (version) => `v${version}`;
function aihubStartScript(source, input, stamp, work = AIHUB_WORK) {
  if (aihubInputIssue(input) || input.version !== source.version || !/^\d{8}T\d{6}Z$/.test(stamp)) throw new Error("Invalid AIHub upgrade input.");
  const dir = `${work}/${source.version}`;
  const log = `${work}/runs/${stamp}-${input.kind}-${source.version}.log`;
  const tag = aihubTag(source.version);
  const args = input.kind === "drill" ? [tag, "--on-server", "--package", dir, "--dry-run"] : [tag, "--on-server", "--package", dir, "--confirm", tag, ...input.confirmPrune?.length ? ["--confirm-prune", input.confirmPrune.join(",")] : []];
  const pkg = JSON.stringify({ version: source.version, arch: source.arch, imageId: source.imageId, manifestDigest: source.manifestDigest, archive: "image.tar.zst" });
  const fetch = (file) => `fetch ${shellQuote(file.url)} ${shellQuote(file.sha256)} ${shellQuote(file.file)}`;
  return [
    "set -u",
    "export LC_ALL=C",
    say,
    `W=${shellQuote(work)}`,
    `[ "$(id -u)" = 0 ] || { say error not-root; exit 0; }`,
    "umask 077",
    'mkdir -p "$W/downloads" "$W/runs" || { say error package; exit 0; }',
    ...runLines(work).map((line) => line.replace(/^ {2}printf .*$/, '  [ "$state" != running ] || { say error busy; exit 0; }')),
    "fetch() {",
    '  f="$W/downloads/$3"',
    `  if [ -f "$f" ] && printf '%s  %s\\n' "$2" "$f" | sha256sum -c --status; then return 0; fi`,
    "  say phase download",
    `  curl --proto '=https' -fsSL --retry 3 -o "$f.part" "$1" || { rm -f "$f.part"; say error download; exit 0; }`,
    '  mv -f "$f.part" "$f"',
    `  printf '%s  %s\\n' "$2" "$f" | sha256sum -c --status || { rm -f "$f"; say error sha; exit 0; }`,
    "}",
    fetch(source.archive),
    fetch(source.deploy),
    `K=${shellQuote(dir)}`,
    'rm -rf "$K" && mkdir -p "$K" || { say error package; exit 0; }',
    `tar -xzf "$W/downloads/"${shellQuote(source.deploy.file)} -C "$K" && [ -f "$K/deploy.sh" ] || { say error package; exit 0; }`,
    `ln -f "$W/downloads/"${shellQuote(source.archive.file)} "$K/image.tar.zst" || { say error package; exit 0; }`,
    `printf '%s\\n' ${shellQuote(pkg)} > "$K/package.json"`,
    `log=${shellQuote(log)}`,
    'cd "$K"',
    // Before the log is named: the job's first read may come before the detached run is scheduled to open it.
    ': > "$log" || { say error package; exit 0; }',
    `${input.container ? `AIHUB_CONTAINER=${shellQuote(input.container)} ` : ""}setsid sh -c 'sh ./deploy.sh "$@" > "$0" 2>&1; echo "@exit $?" >> "$0"' "$log" ${args.map(shellQuote).join(" ")} < /dev/null > /dev/null 2>&1 &`,
    "pid=$!",
    `printf '%s\\t%s\\t%s\\t%s\\n' ${shellQuote(input.kind)} ${shellQuote(source.version)} "$log" "$pid" > "$W/current"`,
    'say log "$log"'
  ].join("\n");
}
function aihubFollowScript(log, from, work = AIHUB_WORK) {
  if (!log.startsWith(`${work}/runs/`) || /[^A-Za-z0-9._/-]/.test(log) || !Number.isSafeInteger(from) || from < 0) {
    throw new Error("Invalid AIHub run log.");
  }
  return [
    "export LC_ALL=C",
    say,
    `log=${shellQuote(log)}`,
    '[ -f "$log" ] || { say gone 1; exit 0; }',
    'total=$(wc -l < "$log" | tr -d " ")',
    `awk -v a=${from + 1} -v b="$total" 'NR>=a && NR<=b { print "${REMOTE_MARKER.replace("	", "\\t")}line\\t" $0 }' "$log"`,
    'say total "$total"',
    `if IFS="$(printf '\\t')" read -r _k _v l pid < ${work}/current 2>/dev/null && [ "$l" = "$log" ] && kill -0 "$pid" 2>/dev/null; then say alive 1; fi`
  ].join("\n");
}
function parseAihubFollow(lines) {
  const report = { gone: false, lines: [], alive: false };
  for (const line of lines) {
    if (!line.startsWith(REMOTE_MARKER)) continue;
    const rest = line.slice(REMOTE_MARKER.length);
    const tab = rest.indexOf("	");
    const key = tab < 0 ? rest : rest.slice(0, tab);
    const value = tab < 0 ? "" : rest.slice(tab + 1);
    if (key === "line") report.lines.push(value);
    else if (key === "total" && /^\d+$/.test(value)) report.total = Number(value);
    else if (key === "alive") report.alive = true;
    else if (key === "gone") report.gone = true;
  }
  return report;
}
const stepPhase = { 0: "check", 1: "check", 2: "backup", 3: "backup", 4: "backup", 5: "backup", 6: "switch", 7: "verify", 8: "verify" };
function deployLine(line) {
  const step = /^== step (\d+): /.exec(line);
  if (step) return stepPhase[step[1]] ? { phase: stepPhase[step[1]] } : void 0;
  const plan = /^@plan\t([a-z][a-z0-9-]{0,31})\t(.*)$/.exec(line);
  if (plan) return { plan: { key: plan[1], value: plan[2].slice(0, 2e3) } };
  const exit = /^@exit (\d+)$/.exec(line);
  return exit ? { exit: Number(exit[1]) } : void 0;
}
function deployReason(lines) {
  const failed2 = lines.map((line) => /^deploy: FAILED at step [^:]*: (.+)$/.exec(line)?.[1]).find(Boolean);
  if (failed2) return failed2;
  return [...lines].reverse().map((line) => /^deploy: (.+)$/.exec(line)?.[1]).find(Boolean);
}
function deployPrevious(lines) {
  for (const line of [...lines].reverse()) {
    const match = /^deployed=\S+ previous=(\S+)/.exec(line);
    if (match) return match[1];
  }
  return void 0;
}
function planPrune(plan) {
  const value = plan.find((entry) => entry.key === "prune")?.value ?? "";
  return value.split(/[\s,]+/).filter((name) => backupName$1.test(name)).sort();
}
const maxArchive = 2 * 1024 * 1024 * 1024;
const maxDeploy = 64 * 1024 * 1024;
const sha256 = /^[0-9a-f]{64}$/;
const digest = /^sha256:[0-9a-f]{64}$/;
const sized = (value, max) => Number.isSafeInteger(value) && value >= 1 && value <= max;
async function aihubSource(fetch, arch, channel = CHANNEL) {
  const payload = await fetchEnvelope(fetch, `aihub/${arch}/manifest.json`, { kind: "aihub" }, channel);
  if (!payload) return null;
  const { version, platform: platform2, file, size, imageId: imageId2, manifestDigest } = payload;
  const deploy = payload.deploy;
  if (!AIHUB_VERSION.test(version) || platform2 !== `linux/${arch}` || file !== `polyforge-aihub-${version}-${arch}.tar.zst` || typeof payload.sha256 !== "string" || !sha256.test(payload.sha256) || !sized(size, maxArchive) || typeof imageId2 !== "string" || !digest.test(imageId2) || typeof manifestDigest !== "string" || !digest.test(manifestDigest) || !deploy || typeof deploy !== "object" || deploy.file !== `polyforge-aihub-deploy-${version}.tar.gz` || typeof deploy.sha256 !== "string" || !sha256.test(deploy.sha256) || !sized(deploy.size, maxDeploy)) {
    throw new Error("The AIHub manifest does not describe this AIHub.");
  }
  const at = (name) => channelUrl(`aihub/${arch}/${name}`, channel);
  return {
    version,
    arch,
    imageId: imageId2,
    manifestDigest,
    archive: { url: at(file), file, sha256: payload.sha256, size },
    deploy: { url: at(deploy.file), file: deploy.file, sha256: deploy.sha256, size: deploy.size }
  };
}
const maxInstaller = 64 * 1024 * 1024;
async function installerSource(fetch, version, channel = CHANNEL) {
  if (!version || !HOST_VERSION.test(`v${version}`)) return null;
  const payload = await fetchEnvelope(fetch, `installer/manifest-${version}.json`, { kind: "installer", version }, channel);
  return payload && described(payload, channel);
}
async function latestInstallerSource(fetch, channel = CHANNEL) {
  const payload = await fetchEnvelope(fetch, "installer/manifest.json", { kind: "installer" }, channel);
  if (!payload) return null;
  if (!HOST_VERSION.test(`v${payload.version}`)) throw new Error("The installer manifest names a version the installer cannot take.");
  return described(payload, channel);
}
function described(payload, channel) {
  const { file, size, sha256: sha2562, version } = payload;
  if (file !== `${INSTALLER_DIR}-v${version}.tar.gz` || typeof sha2562 !== "string" || !/^[0-9a-f]{64}$/.test(sha2562) || !Number.isSafeInteger(size) || size < 1 || size > maxInstaller) {
    throw new Error("The installer manifest does not describe this installer.");
  }
  return { url: channelUrl(`installer/${file}`, channel), version: `v${version}`, sha256: sha2562, size };
}
const LOCAL_UPDATE_PHASE = "local-workstation:update-phase";
const LOCAL_UPDATE_RESULT = "local-workstation:update-result";
const LOCAL_UPDATE_PENDING = "local-workstation:update-pending";
function finishUpdate(result) {
  if (result.status === "recovery-required") return { action: "recover", message: result.message };
  const shown = { status: result.status, message: result.message };
  if (result.status !== "switched" && result.status !== "rolled-back") return { action: "notify", result: shown };
  return { action: "reload", result: shown };
}
async function retryUntil(attempt, stop, { timeoutMs = 3e4, intervalMs = 500, now = Date.now, wait = (ms) => new Promise((done) => setTimeout(done, ms)) } = {}) {
  const deadline = now() + timeoutMs;
  for (; ; ) {
    if (stop()) return void 0;
    try {
      return await attempt();
    } catch (error) {
      if (stop()) return void 0;
      if (now() + intervalMs > deadline) throw error;
    }
    await wait(intervalMs);
  }
}
const TERMINALS_PATH = "/api/workstation/terminals";
const countTimeout = 5e3;
const closeTimeout = 3e4;
const updateDetail = "更新期间本机会短暂中断，完成后页面自动刷新并显示结果。";
function parse(text2) {
  try {
    const value = JSON.parse(text2);
    return value && typeof value === "object" ? value : void 0;
  } catch {
    return void 0;
  }
}
async function runningTerminals(request) {
  const response = await request({ method: "GET", credentials: "include", timeout: countTimeout });
  const running = parse(response.body)?.running;
  if (response.status !== 200 || typeof running !== "number" || !Number.isSafeInteger(running) || running < 0) {
    throw new Error(`The terminal count request answered ${response.status}.`);
  }
  return running;
}
async function closeTerminals(request) {
  const response = await request({ method: "DELETE", credentials: "include", timeout: closeTimeout });
  if (response.status !== 200 || parse(response.body)?.ok !== true) {
    throw new Error(`The terminal close request answered ${response.status}.`);
  }
}
async function confirmLocalUpdate({ version, signal, request, ask: ask2, warn }) {
  let running = 0;
  try {
    running = await runningTerminals(request);
  } catch (error) {
    warn(`Cannot count the local host's terminals: ${error.message}`);
  }
  if (signal.aborted) return false;
  if (!running) return ask2({ message: `更新本机到 ${version}？`, detail: updateDetail, confirm: "下载并更新" });
  const confirmed = await ask2({
    message: `有 ${running} 个终端在运行，更新会关闭它们。`,
    detail: `更新本机到 ${version}。${updateDetail}`,
    confirm: "关闭终端并更新"
  });
  if (!confirmed || signal.aborted) return false;
  try {
    await closeTerminals(request);
  } catch (error) {
    warn(`Cannot close the local host's terminals: ${error.message}`);
  }
  return !signal.aborted;
}
const execute$2 = node_util.promisify(node_child_process.execFile);
const appName = "Kiri.app";
const engine = "Contents/MacOS/kiri";
const cli = "Contents/Resources/bin/docker";
const requirement = '=identifier "dev.kiri.app" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "Z44N5GDT9Q"';
const runtimeFiles = ["runtime.json", KIRI_ARCHIVE];
async function verifyApp(bundle, signal) {
  if (!(await fsPromises.lstat(bundle)).isDirectory()) throw new Error("Expected a Kiri app bundle.");
  await fsPromises.access(node_path.join(bundle, engine), node_fs.constants.X_OK);
  await fsPromises.access(node_path.join(bundle, cli), node_fs.constants.X_OK);
  await execute$2("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle], { signal, timeout: 12e4 });
  await execute$2("/usr/bin/codesign", ["--verify", "-R", requirement, bundle], { signal, timeout: 3e4 });
}
async function installRuntime(resources, userData2, signal) {
  const root = node_path.join(userData2, "kiri-runtime");
  await fsPromises.mkdir(root, { mode: 448, recursive: true });
  if (!(await fsPromises.lstat(root)).isDirectory()) throw new Error("Expected a private Kiri runtime directory.");
  const bundle = node_path.join(root, appName);
  if (await fsPromises.lstat(bundle).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  })) {
    await verifyApp(bundle, signal);
    return bundle;
  }
  const manifest = JSON.parse(await fsPromises.readFile(node_path.join(resources, "runtime.json"), "utf8"));
  if (manifest?.version !== KIRI_VERSION || manifest.archive !== KIRI_ARCHIVE || typeof manifest.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(manifest.sha256)) {
    throw new Error("Invalid Kiri runtime manifest.");
  }
  const stage2 = await fsPromises.mkdtemp(node_path.join(root, ".install-"));
  try {
    const archive = node_path.join(stage2, KIRI_ARCHIVE);
    const input = await fsPromises.open(node_path.join(resources, KIRI_ARCHIVE), node_fs.constants.O_RDONLY | node_fs.constants.O_NOFOLLOW | node_fs.constants.O_NONBLOCK);
    try {
      if (!(await input.stat()).isFile()) throw new Error("Expected a Kiri runtime archive.");
      const hash = node_crypto.createHash("sha256");
      await promises$1.pipeline(input.createReadStream({ autoClose: false }), async function* (chunks) {
        for await (const bytes of chunks) {
          hash.update(bytes);
          yield bytes;
        }
      }, node_fs.createWriteStream(archive, { mode: 384, flags: "wx" }), { signal });
      if (hash.digest("hex") !== manifest.sha256) throw new Error("Invalid Kiri runtime archive hash.");
    } finally {
      await input.close();
    }
    const extracted = node_path.join(stage2, "extracted");
    await fsPromises.mkdir(extracted, { mode: 448 });
    await execute$2("/usr/bin/tar", ["-xzf", archive, "-C", extracted], { signal, timeout: 18e4 });
    const entries = await fsPromises.readdir(extracted);
    if (!entries.includes(appName) || entries.some((name) => name !== appName && name !== `._${appName}`)) {
      throw new Error("Unexpected Kiri archive layout.");
    }
    const staged = node_path.join(extracted, appName);
    await verifyApp(staged, signal);
    signal.throwIfAborted();
    await fsPromises.rename(staged, bundle);
    return bundle;
  } finally {
    await fsPromises.rm(stage2, { recursive: true, force: true });
  }
}
function kiriDocker(dockerPath, env) {
  return async (args, { signal, timeout = 3e4 } = {}) => (await execute$2(dockerPath, ["--context", "kiri", ...args], {
    env,
    signal,
    timeout,
    maxBuffer: 8192
  })).stdout.trim();
}
function bundledEngine(userData2) {
  return node_path.join(userData2, "kiri-runtime", appName, engine);
}
async function engineResources(runtime, env, signal) {
  try {
    const info = await kiriDocker(runtime.dockerPath, env)(["info", "--format", "{{.NCPU}} {{.MemTotal}}"], { signal, timeout: 1e4 });
    const match = /^(\d+) (\d+)$/.exec(info);
    if (!match || Number(match[1]) < 1) return void 0;
    return { cpus: Number(match[1]), memoryMiB: Math.floor(Number(match[2]) / (1024 * 1024)) };
  } catch {
    return void 0;
  }
}
async function readyRuntime(resources, userData2, home, env, signal) {
  const bundle = await installRuntime(resources, userData2, signal);
  const dockerPath = node_path.join(bundle, cli);
  const endpoint = `unix://${node_path.join(home, ".kiri/run/docker.sock")}`;
  const wait = AbortSignal.any([signal, AbortSignal.timeout(9e4)]);
  const docker2 = (args) => kiriDocker(dockerPath, env)(args, { signal: wait, timeout: 3e3 });
  const inspectContext = () => docker2(["context", "inspect", "kiri", "--format", "{{.Endpoints.docker.Host}}"]);
  let address = await inspectContext().catch(() => void 0);
  if (address === void 0) {
    wait.throwIfAborted();
    await docker2(["context", "create", "kiri", "--docker", `host=${endpoint}`]).catch(() => {
    });
    address = await inspectContext();
  }
  if (address !== endpoint) throw new Error("The kiri Docker context points to an unexpected endpoint.");
  await execute$2(node_path.join(bundle, engine), ["engine", "start"], { env, signal: wait, maxBuffer: 8192 });
  for (; ; ) {
    if (await inspectContext() !== endpoint) throw new Error("The kiri Docker context points to an unexpected endpoint.");
    if (await docker2(["version", "--format", "{{.Server.Version}}"]).catch(() => "")) return { dockerPath, endpoint };
    await promises.setTimeout(350, void 0, { signal: wait });
  }
}
const execute$1 = node_util.promisify(node_child_process.execFile);
const mebibyte = 1024 * 1024;
const memoryFloorMiB = 2048;
const LOCAL_RESOURCES_FILE = "local-resources.json";
function thisMac() {
  return { cpus: node_os.availableParallelism(), memoryMiB: Math.floor(node_os.totalmem() / mebibyte) };
}
function limitRange(machine) {
  const memoryMax = Math.floor(machine.memoryMiB * 9 / 10);
  return { cpus: { min: 1, max: Math.max(1, machine.cpus) }, memoryMiB: { min: Math.min(memoryFloorMiB, memoryMax), max: memoryMax } };
}
function clamp(value, { min, max }) {
  return Math.min(max, Math.max(min, value));
}
function defaultLimits(machine) {
  const range = limitRange(machine);
  return {
    cpus: clamp(Math.floor(machine.cpus * 7 / 10), range.cpus),
    memoryMiB: clamp(Math.floor(machine.memoryMiB * 7 / 10), range.memoryMiB)
  };
}
function wantedLimits(saved, machine) {
  if (!saved) return defaultLimits(machine);
  const range = limitRange(machine);
  return { cpus: clamp(saved.cpus, range.cpus), memoryMiB: clamp(saved.memoryMiB, range.memoryMiB) };
}
function limitsIssue(value, machine) {
  if (value === null) return void 0;
  const limits = value;
  if (typeof value !== "object" || Array.isArray(value) || Object.keys(limits).sort().join() !== "cpus,memoryMiB") {
    return "资源上限的格式不对。";
  }
  const range = limitRange(machine);
  const inRange = (key) => Number.isSafeInteger(limits[key]) && limits[key] >= range[key].min && limits[key] <= range[key].max;
  if (!inRange("cpus")) return `CPU 上限需为 ${range.cpus.min}–${range.cpus.max} 之间的整数（核）。`;
  if (!inRange("memoryMiB")) return `内存上限需为 ${range.memoryMiB.min}–${range.memoryMiB.max} 之间的整数（MiB）。`;
  return void 0;
}
function savedShape(value) {
  const record2 = value;
  if (typeof value !== "object" || value === null || Object.keys(record2).sort().join() !== "cpus,memoryMiB,schema" || record2.schema !== 1) return null;
  const { cpus, memoryMiB } = record2;
  if (!Number.isSafeInteger(cpus) || !Number.isSafeInteger(memoryMiB) || cpus < 1 || memoryMiB < 1) return null;
  return { cpus, memoryMiB };
}
async function readSavedLimits(userData2) {
  try {
    return savedShape(JSON.parse((await readPrivateFile(fsPromises__namespace, node_path.join(userData2, LOCAL_RESOURCES_FILE), 4096)).toString("utf8")));
  } catch {
    return null;
  }
}
async function saveLimits(userData2, limits) {
  const path = node_path.join(userData2, LOCAL_RESOURCES_FILE);
  if (!limits) {
    await fsPromises.rm(path, { force: true });
    return;
  }
  await writePrivateAtomic(
    fsPromises__namespace,
    path,
    Buffer.from(`${JSON.stringify({ schema: 1, cpus: limits.cpus, memoryMiB: limits.memoryMiB })}
`, "utf8")
  );
}
async function saveResources(userData2, value) {
  const issue2 = limitsIssue(value, thisMac());
  if (issue2) return { ok: false, message: issue2 };
  try {
    await saveLimits(userData2, value);
    return { ok: true };
  } catch {
    return { ok: false, message: "无法保存资源上限。" };
  }
}
function kiriEnv(limits) {
  return { KIRI_CPUS: String(limits.cpus), KIRI_MEMORY_MIB: String(limits.memoryMiB) };
}
function limitsApplied(effective, wanted) {
  if (!effective) return void 0;
  if (effective.cpus !== wanted.cpus) return false;
  if (effective.memoryMiB <= 0) return void 0;
  const slack = Math.max(256, Math.floor(wanted.memoryMiB * 6 / 100));
  return effective.memoryMiB <= wanted.memoryMiB && effective.memoryMiB >= wanted.memoryMiB - slack;
}
function kiriDaemons(listing, engines) {
  const daemons = { bundled: [], other: [] };
  for (const line of listing.split("\n")) {
    const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const [, pid, args] = match;
    if (engines.some((engine2) => args === `${engine2} daemon` || args.startsWith(`${engine2} daemon `))) daemons.bundled.push(Number(pid));
    else if (/(?:^|\/)kiri daemon(?: |$)/.test(args)) daemons.other.push(Number(pid));
  }
  return daemons;
}
async function listDaemons(engine2) {
  const engines = [.../* @__PURE__ */ new Set([engine2, await fsPromises.realpath(engine2).catch(() => engine2)])];
  const { stdout } = await execute$1("/bin/ps", ["-A", "-ww", "-o", "pid=", "-o", "args="], { timeout: 1e4, maxBuffer: 16 * mebibyte });
  return kiriDaemons(stdout, engines);
}
function engineOwner(daemons) {
  return daemons.other.length ? "other" : daemons.bundled.length ? "bundled" : "none";
}
async function stopDaemons(engine2, pids, abort, options = {}) {
  const { list = () => listDaemons(engine2), timeoutMs = 3e4, intervalMs = 250 } = options;
  const send = options.signal ?? ((pid, name) => {
    try {
      process.kill(pid, name);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  });
  const alive2 = async () => (await list()).bundled.filter((pid) => pids.includes(pid));
  const waitGone = async (ms) => {
    const deadline = Date.now() + ms;
    for (; ; ) {
      const left = await alive2();
      if (!left.length || Date.now() >= deadline) return left;
      await promises.setTimeout(intervalMs, void 0, { signal: abort });
    }
  };
  for (const pid of await alive2()) send(pid, "SIGTERM");
  const stuck = await waitGone(timeoutMs);
  if (!stuck.length) return;
  for (const pid of stuck) send(pid, "SIGKILL");
  if ((await waitGone(5e3)).length) throw new Error("The bundled Kiri engine did not stop.");
}
function describeResources({ machine, saved, effective, daemons }) {
  const known = effective && effective.cpus > 0 && effective.memoryMiB > 0 ? effective : void 0;
  return {
    machine,
    defaults: defaultLimits(machine),
    saved,
    range: limitRange(machine),
    ...known && { effective: known },
    engine: engineOwner(daemons),
    applied: limitsApplied(known, wantedLimits(saved, machine)) === true
  };
}
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const LOCAL_SECRET_FILE = "kiri-workstation-secret";
async function localSecret(userData2) {
  const stored = await readLocalSecret(userData2);
  if (stored !== void 0) return stored;
  const secret = node_crypto.randomBytes(32).toString("base64url");
  await writePrivateAtomic(fsPromises__namespace, node_path.join(userData2, LOCAL_SECRET_FILE), Buffer.concat([Buffer.from([0]), Buffer.from(secret)]));
  return secret;
}
async function readLocalSecret(userData2) {
  const path = node_path.join(userData2, LOCAL_SECRET_FILE);
  const file = await fsPromises__namespace.open(path, node_fs.constants.O_RDONLY | node_fs.constants.O_NOFOLLOW | node_fs.constants.O_NONBLOCK).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (file) {
    try {
      const st = await file.stat();
      if (!st.isFile() || (st.mode & 511) !== 384 || st.uid !== process.getuid?.() || st.nlink !== 1 || st.size > 4096) {
        throw new Error("Invalid workstation credential file.");
      }
      const [format, ...data] = await file.readFile();
      if (format !== 1) {
        const secret = format === 0 ? Buffer.from(data).toString("utf8") : "";
        if (!secretPattern.test(secret)) throw new Error("Invalid workstation credential.");
        return secret;
      }
    } finally {
      await file.close();
    }
  }
  return void 0;
}
function localSessionToken(password) {
  const body = JSON.stringify({ password });
  return new Promise((resolve, reject) => {
    const failure2 = () => reject(new Error("无法登录本机。"));
    const req = node_http.request(`${LOCAL_ORIGIN}/api/web-auth`, {
      method: "POST",
      agent: false,
      signal: AbortSignal.timeout(3e3),
      headers: { origin: LOCAL_ORIGIN, "content-type": "application/json", "content-length": Buffer.byteLength(body) }
    }, async (res) => {
      try {
        if (res.statusCode !== 200 || res.headers["set-cookie"]?.length !== 1) return failure2();
        const match = /^pi_web_session=([A-Za-z0-9_-]{43}); HttpOnly; SameSite=Strict; Path=\/; Max-Age=43200$/.exec(res.headers["set-cookie"][0]);
        if (!match) return failure2();
        let text2 = "";
        for await (const chunk of res.setEncoding("utf8")) {
          text2 += chunk;
          if (text2.length > 1024) return failure2();
        }
        if (JSON.parse(text2)?.ok !== true) return failure2();
        resolve(match[1]);
      } catch {
        failure2();
      } finally {
        res.destroy();
      }
    });
    req.on("error", failure2);
    req.end(body);
  });
}
function runFile(file, args) {
  return new Promise((resolve, reject) => {
    node_child_process.execFile(file, args, { encoding: "utf8", timeout: 2e3 }, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}
async function macOwner(deps = {}) {
  let login;
  try {
    login = (deps.login ?? (() => node_os.userInfo().username))().trim();
  } catch {
    return void 0;
  }
  if (!validAihubOwner(login)) return void 0;
  if ((deps.platform ?? process.platform) !== "darwin") return { login, name: login };
  const full = await (deps.run ?? runFile)("/usr/bin/id", ["-F"]).then((text2) => text2.trim(), () => "");
  return { login, name: validAihubOwner(full) ? full : login };
}
const LOCAL_EXPORT_BUSY = "本机正在启动、更新、导出或停止，请稍后再试。";
const platform = "linux/arm64";
const targets = { state: "/var/lib/polyforge/station", workspace: "/workspace" };
const volumeNames = { state: "polyforge-kiri-state", workspace: "polyforge-kiri-workspace" };
const containerName = "polyforge-kiri-workstation";
const containerNames = /^\/([A-Za-z0-9][A-Za-z0-9_.-]{0,127})$/;
const inspectFormat = "[{{json .Name}},{{json .Image}},{{json .State.Running}},{{json .State.Paused}},{{json .Mounts}}]";
const exportLabel = "io.polyforge.kiri.export";
const copyTimeoutMs = 60 * 6e4;
async function inspectLocal(docker2, id, signal) {
  const [name, image, running, paused, mounts] = JSON.parse(await docker2(["container", "inspect", "--format", inspectFormat, id], { signal }));
  const match = typeof name === "string" ? containerNames.exec(name) : null;
  if (!match || typeof image !== "string" || !/^sha256:[a-f0-9]{64}$/.test(image) || running !== true || typeof paused !== "boolean" || !Array.isArray(mounts)) throw new Error("Unexpected local container.");
  const volume = (key) => {
    const found = mounts.filter((mount) => mount?.Destination === targets[key]);
    if (found.length !== 1 || found[0].Type !== "volume" || found[0].Name !== volumeNames[key]) {
      throw new Error("Unexpected local container volume.");
    }
    return volumeNames[key];
  };
  return { name: match[1], image, paused, volumes: { state: volume("state"), workspace: volume("workspace") } };
}
function workspaceName(name) {
  return name === null || typeof name === "string" && name.length > 0 && name.length <= 64 && name !== "." && name !== ".." && !/[/\u0000-\u001f\u007f]/.test(name);
}
async function workspaceFolder(home, name) {
  if (!workspaceName(name)) return void 0;
  const root = node_path.join(home, "Kiri", containerName, "workspace");
  const folder = name === null ? root : node_path.join(root, name);
  return (await fsPromises.lstat(folder).catch(() => void 0))?.isDirectory() ? folder : void 0;
}
async function exportFolder(folder, home) {
  let dir;
  try {
    if (typeof folder !== "string" || !node_path.isAbsolute(folder)) throw new Error();
    dir = await fsPromises.realpath(folder);
  } catch {
    return { message: "无法打开所选文件夹。" };
  }
  const root = await fsPromises.realpath(home).catch(() => home);
  if (dir !== root && !dir.startsWith(root + node_path.sep) && !dir.startsWith("/Volumes/")) {
    return { message: "请选择个人文件夹或外接磁盘里的文件夹。" };
  }
  if (/[,"\u0000-\u001f\u007f]/.test(dir)) return { message: "文件夹路径不能包含逗号、双引号或换行，请换一个文件夹。" };
  try {
    if (!(await fsPromises.lstat(dir)).isDirectory()) throw new Error();
    await fsPromises.access(dir, node_fs.constants.W_OK);
  } catch {
    return { message: "无法写入所选文件夹。" };
  }
  return { dir };
}
function backupName(now) {
  return `polyforge-backup-${now.toISOString().replace(/\.\d+Z$/, "Z").replace(/[-:]/g, "")}.tar.gz`;
}
const helperScript = String.raw`
export LC_ALL=C TZ=UTC
unset TAR_OPTIONS POSIXLY_CORRECT GZIP
umask 077
target="/to/$2"
if [ "$1" = check ]; then
  : > "$target"
  rm -f -- "$target"
  exit 0
fi
tar --create --gzip --file="$target" --directory=/from --numeric-owner --one-file-system --sort=name \
  --anchored --exclude=state/aihub/snapshots --exclude=state/tailscale/state --exclude=state/containers state workspace 2>/dev/null
gzip --test "$target"
`;
function helperArgs(name, nonce, container2, dir, action, file) {
  return [
    "run",
    "--rm",
    "--name",
    name,
    "--label",
    `${exportLabel}=${nonce}`,
    "--platform",
    platform,
    "--pull",
    "never",
    "--network",
    "none",
    "--user",
    "0:0",
    "--entrypoint",
    "/usr/bin/timeout",
    "--mount",
    `type=volume,src=${container2.volumes.state},dst=/from/state,readonly`,
    "--mount",
    `type=volume,src=${container2.volumes.workspace},dst=/from/workspace,readonly`,
    "--mount",
    `type=bind,src=${dir},dst=/to`,
    container2.image,
    "--kill-after=10s",
    `${copyTimeoutMs / 1e3}s`,
    "/bin/bash",
    "-euc",
    helperScript,
    "kiri-export",
    action,
    file
  ];
}
async function isPaused(docker2, id) {
  return JSON.parse(await docker2(["container", "inspect", "--format", "{{json .State.Paused}}", id])) === true;
}
async function resume(docker2, id) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (!await isPaused(docker2, id)) return true;
      await docker2(["unpause", id]);
    } catch {
    }
    await promises.setTimeout(attempt * 500);
  }
  try {
    return !await isPaused(docker2, id);
  } catch {
    return false;
  }
}
async function exportVolumes({ docker: docker2, id, folder, home, phase, signal, now = /* @__PURE__ */ new Date() }) {
  phase("preparing");
  const target = await exportFolder(folder, home);
  if ("message" in target) return { ok: false, message: target.message };
  const file = backupName(now);
  const final = node_path.join(target.dir, file);
  const temp = node_path.join(target.dir, `.${file}.partial`);
  const nonce = node_crypto.randomBytes(16).toString("hex");
  const helper = `polyforge-kiri-export-${nonce}`;
  let container2;
  try {
    container2 = await inspectLocal(docker2, id, signal);
  } catch {
    return { ok: false, message: signal.aborted ? "导出已取消。" : "无法读取本机状态，未导出数据。" };
  }
  if (container2.paused) return { ok: false, message: LOCAL_EXPORT_BUSY };
  for (const path of [final, temp]) {
    if (await fsPromises.lstat(path).catch(() => void 0)) return { ok: false, message: "所选文件夹里已有同名文件，请稍后再试。" };
  }
  try {
    await docker2(helperArgs(helper, nonce, container2, target.dir, "check", `.${file}.partial`), { signal, timeout: 12e4 });
  } catch {
    await docker2(["container", "rm", "--force", helper]).catch(() => {
    });
    await fsPromises.rm(temp, { force: true }).catch(() => {
    });
    return { ok: false, message: signal.aborted ? "导出已取消。" : "无法在所选文件夹中写入备份，未导出数据。" };
  }
  let failure2;
  phase("pausing");
  try {
    if (await docker2(["pause", id], { signal }) !== id) throw new Error("Pause was not acknowledged.");
  } catch {
    failure2 = signal.aborted ? "导出已取消。" : "无法暂停本机，未导出数据。";
  }
  if (!failure2) {
    phase("copying");
    try {
      await docker2(helperArgs(helper, nonce, container2, target.dir, "copy", `.${file}.partial`), { signal, timeout: copyTimeoutMs + 3e4 });
      if (!(await fsPromises.lstat(temp)).isFile()) throw new Error("The helper did not write a file.");
    } catch {
      await docker2(["container", "rm", "--force", helper]).catch(() => {
      });
      await fsPromises.rm(temp, { force: true }).catch(() => {
      });
      failure2 = signal.aborted ? "导出已取消，未完成的文件已删除。" : "导出失败，未完成的文件已删除。请检查所选位置的剩余空间后重试。";
    }
  }
  phase("resuming");
  const resumed = await resume(docker2, id);
  const stuck = "本机未能恢复运行，请退出并重新打开 Polyforge。";
  if (failure2) return { ok: false, message: resumed ? failure2 : `${failure2}${stuck}` };
  try {
    await fsPromises.chmod(temp, 384);
    if (await fsPromises.lstat(final).catch(() => void 0)) throw new Error("The backup name is taken.");
    await fsPromises.rename(temp, final);
    const { size } = await fsPromises.stat(final);
    if (!resumed) return { ok: false, message: `备份已保存到 ${final}，但${stuck}` };
    phase("done");
    return { ok: true, file: final, bytes: size };
  } catch {
    await fsPromises.rm(temp, { force: true }).catch(() => {
    });
    return { ok: false, message: `无法保存备份文件，未完成的文件已删除。${resumed ? "" : stuck}` };
  }
}
const hostHoldLabels = {
  writes: "有请求正在写入",
  harnesses: "Harness 正在安装或更新",
  terminals: "终端在运行",
  claudeAccount: "Claude 登录在进行",
  github: "GitHub 操作在进行",
  remote: "对外访问的操作在进行",
  hostEnv: "主机环境在安装",
  containers: "容器引擎的操作在进行",
  systemPackages: "系统软件包在安装",
  rebuild: "重建环境在运行"
};
const sessionHoldLabels = {
  turn: "本轮运行中",
  awaitingInput: "等待输入",
  runtimeBusy: "运行时报告忙",
  starting: "运行时启动中",
  retiring: "运行时退出中",
  dispatching: "派发中",
  delivering: "投递中",
  controlling: "控制中",
  forking: "分支中"
};
const word = /^[a-z][a-zA-Z]{0,31}$/;
const sessionItem = /^session:([A-Za-z0-9_-]{1,128}):([a-zA-Z+]{1,300})$/;
const isHostHold = (value) => hostHolds.includes(value);
const isSessionHold = (value) => sessionHolds.includes(value);
const shortSession = (id) => id.length > 10 ? id.slice(0, 8) : id;
function sessionHoldText(id, holds) {
  return `会话 ${shortSession(id)}（${holds.map((hold) => isSessionHold(hold) ? sessionHoldLabels[hold] : hold).join("、")}）`;
}
function holdsText(detail) {
  if (typeof detail !== "string" || !detail || detail.length > 2048) return;
  const parts = [];
  for (const item of detail.split(",")) {
    const session = sessionItem.exec(item);
    if (session) {
      const holds = session[2].split("+");
      if (!holds.every((hold) => word.test(hold))) return;
      parts.push(sessionHoldText(session[1], holds));
    } else if (word.test(item)) parts.push(isHostHold(item) ? hostHoldLabels[item] : item);
    else return;
  }
  return parts.join("、");
}
const busy = "主机正忙（有终端或会话在运行，或正在安装）。请关闭终端或等它们结束后重试。";
const notMaintained = "主机未能进入维护状态，请稍后重试。";
const notDownloaded = "无法下载或验证更新，请检查网络后重试。";
const refusals = {
  "maintenance-busy": busy,
  // A running work item holds the upgrade until it ends or its pause has settled (launcher components.mjs idleStatus).
  "daemon-busy": "pf 还有任务在运行。请等任务结束，或先暂停工单（pf pause）并等暂停完成，再重试。",
  "operation-in-progress": "主机正在进行另一次更新或重启，请稍后重试。",
  "components-not-ready": "主机服务尚未就绪，请稍后重试。",
  "channel-version-changed": "更新频道的版本刚刚变化，请重新检查更新。",
  "maintenance-auth-failed": notMaintained,
  "maintenance-unconfirmed": notMaintained,
  "daemon-idle-unconfirmed": "无法确认 pf 是否空闲，请稍后重试。",
  "daemon-unconfirmed": notMaintained,
  "daemon-changed": notMaintained,
  "channel-invalid": notDownloaded,
  "channel-unavailable": notDownloaded,
  "manifest-invalid": notDownloaded,
  "signature-invalid": notDownloaded,
  "archive-download-failed": notDownloaded,
  "archive-size-mismatch": notDownloaded,
  "archive-digest-mismatch": notDownloaded,
  "archive-layout-invalid": notDownloaded,
  // The built-in AIHub's snapshot before the switch (stage 1 upgrade, launcher/supervise.mjs): nothing was drained or changed yet.
  "aihub-snapshot-space": "磁盘剩余空间不够为内置 AIHub 拍升级前快照。请清理主机磁盘，或在 设置 › AIHub 清空内置 AIHub 的隔离区后重试。",
  "aihub-snapshot-failed": "未能为内置 AIHub 拍升级前快照，数据未改动。请稍后重试；仍失败时查看主机日志。",
  "upgrade-operation-failed": "更新过程出错。请稍后重试；仍失败时查看主机日志。",
  // The built-in AIHub's restore from the last update is unfinished; the bootstrap that runs the update did not answer.
  "aihub-restore-required": "内置 AIHub 上次更新的恢复还没完成。请先在 设置 › AIHub 内置 AIHub 的「危险操作」里从快照恢复，或重启主机让它重试，再更新。",
  "supervisor-unavailable": "无法连接主机的引导程序，请稍后重试。",
  // M's stage 1 (workstation/launcher): a switch already requested, the downloaded release's tree or layout wrong, the
  // switch record not writable.
  "transition-pending": "主机已有一次更新或回退在进行，请稍后重试。",
  "transition-exists": "主机已有一次更新或回退在进行，请稍后重试。",
  "release-tree-mismatch": notDownloaded,
  "release-layout-invalid": notDownloaded,
  "state-write-failed": "主机无法写入更新记录（磁盘已满或只读），请检查主机磁盘后重试。",
  // M's stage 1 (launcher/supervise.mjs): the release needs a newer base image than this host's (settings `blocked`).
  "base-required": "新版本需要更新的主机镜像，不能在应用内更新。Mac 本机请安装新版 Polyforge 应用，Linux 主机请用新的主机安装包运行 install-workstation.sh --upgrade。"
};
const hubRestored = "数据已恢复到更新前";
const releaseInvalid = "新版本未通过签名或完整性校验，没有切换。";
const rollbacks = {
  "component-health-failed": "新版本的主机服务未通过健康检查。",
  "upgrade-operation-failed": "切换到新版本时出错；请稍后重试，仍失败时查看主机日志。",
  "aihub-integrity-failed": "内置 AIHub 的数据库未通过完整性检查，数据未改动；请在 设置 › AIHub 内置 AIHub 的「危险操作」里从快照恢复后再更新。",
  "aihub-restore-required": "内置 AIHub 未能恢复升级前的快照，已保持停止，数据保留未动；请在 设置 › AIHub 内置 AIHub 的「危险操作」里从快照恢复。",
  "aihub-snapshot-failed": "未能为内置 AIHub 拍升级前快照，数据未改动。",
  "aihub-snapshot-space": "磁盘剩余空间不够为内置 AIHub 拍快照，数据未改动；请清理主机磁盘，或在 设置 › AIHub 清空隔离区后重试。",
  "aihub-schema-newer": `内置 AIHub 的数据比新版本的程序还新，新版本拒绝启动它，${hubRestored}。`,
  "aihub-schema-pending": `新版本的内置 AIHub 发现数据还有未执行的升级步骤，拒绝启动，${hubRestored}。`,
  "aihub-migrate-failed": `新版本未能升级内置 AIHub 的数据，${hubRestored}；请查看主机日志。`,
  "aihub-identity-failed": `新版本未能为内置 AIHub 建立管理员身份，${hubRestored}。`,
  "aihub-start-failed": `新版本的内置 AIHub 未能启动，${hubRestored}；请查看主机日志。`,
  "aihub-not-ready": `新版本的内置 AIHub 没有及时就绪，${hubRestored}；请稍后重试。`,
  "aihub-default-cell-taken": "默认连接已指向另一个 AIHub，内置 AIHub 无法启动；请先把它改成命名 AIHub，或停止内置 AIHub 后再更新。",
  // M's stage 0 (workstation/boot, CONTRACT §I1): the candidate's trial failed without a reason of its own, or stage 0
  // refused the candidate before it ever started (the release ran on unchanged).
  "trial-exit": "新版本启动后很快就退出了。",
  "trial-watchdog": "新版本启动后没有响应。",
  "trial-timeout": "新版本没有在限定时间内完成启动。",
  "trial-interrupted": "新版本的试运行被中断了（主机重启或断电）。",
  "version-not-newer": "下载的版本并不比当前版本新，没有切换。",
  "release-signature-invalid": releaseInvalid,
  "release-manifest-invalid": releaseInvalid,
  "release-tree-mismatch": releaseInvalid,
  "release-layout-invalid": releaseInvalid,
  "release-unsigned": releaseInvalid,
  "release-missing": "新版本的文件不完整，没有切换。",
  "base-too-old": "新版本需要更新的主机镜像，没有切换。Mac 本机请安装新版 Polyforge 应用，Linux 主机请用新的主机安装包运行 install-workstation.sh --upgrade。",
  "state-write-failed": "主机无法写入切换记录（磁盘已满或只读），没有切换；请检查主机磁盘。"
};
function rollbackReason(reason) {
  return typeof reason === "string" && Object.hasOwn(rollbacks, reason) ? rollbacks[reason] : void 0;
}
function updateRefusal(reason, subject, detail) {
  const holds = reason === "maintenance-busy" ? holdsText(detail) : void 0;
  if (holds) return `${subject}未更新：主机正忙：${holds}。请等它们结束后重试；「调试」面板里可以看到它们现在的状态。`;
  return typeof reason === "string" && Object.hasOwn(refusals, reason) ? `${subject}未更新：${refusals[reason]}` : void 0;
}
const execute = node_util.promisify(node_child_process.execFile);
const kiriFiles = ["start.mjs", "release.json"];
const startFailure = "无法启动本机，请检查本地运行环境后重试。首次启动需要联网：主机要从分发频道下载最新的 Bundle。";
const stopFailure = "无法停止本机，请检查本地运行环境。";
const restartBusy = "本机正在启动、更新、导出或停止，请稍后再重启。";
const restartFailure = "无法重启本机，请检查本地运行环境后重试。";
const bundlePath = "/opt/polyforge/bootstrap/bundle.mjs";
const bundleRecovery = "本机更新结果无法确认，可能仍在恢复，请检查本地运行环境。";
const outputLimit = 8192;
const bundleVersionPattern = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const runKiri = `
import { pathToFileURL } from 'node:url';
const [script, entry] = process.argv.slice(1);
process.stdin.setEncoding('utf8');
let input = '';
for await (const chunk of process.stdin) input += chunk;
const result = await (await import(pathToFileURL(script).href))[entry](JSON.parse(input));
process.stdout.write(JSON.stringify(result) + '\\n');
`;
function childEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(NODE_|ELECTRON_)/.test(key)) delete env[key];
  }
  for (const key of [
    "PF_STATION_PASSWORD",
    "DOCKER_CONFIG",
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_TLS",
    "DOCKER_TLS_VERIFY",
    "DOCKER_API_VERSION",
    "DOCKER_DEFAULT_PLATFORM",
    "KIRI_SOCKET"
  ]) delete env[key];
  return env;
}
const LOCAL_HANDING = "正在把本机数据交给新的主机用户 root（只做一次，数据多时要几分钟）…";
const LOCAL_HAND_FAILED = "本机数据没能全部交给新的主机用户 root，本机没有启动。点「重试」会接着做完（已交接的不再重做）；仍失败时请退出 Polyforge 后重新打开再试。";
const LOCAL_ADOPTING = "正在接管后台运行的本机…";
const LOCAL_REPLACING = "本机正在后台运行，这个版本需要重启它，会话会短暂中断…";
const kiriNotices = /* @__PURE__ */ new Map([
  ["kiri-start hand-volumes", LOCAL_HANDING],
  ["kiri-start adopt", LOCAL_ADOPTING],
  ["kiri-start replace-running", LOCAL_REPLACING]
]);
class LocalHandError extends Error {
  constructor() {
    super(LOCAL_HAND_FAILED);
  }
}
async function startKiri(directory, options, notice = () => {
}) {
  const command = execute(process.execPath, [
    "--input-type=module",
    "--eval",
    runKiri,
    node_path.join(directory, "start.mjs"),
    "startLocal"
  ], {
    cwd: directory,
    env: { ...childEnv(), ELECTRON_RUN_AS_NODE: "1" },
    maxBuffer: 8192
  });
  command.child.stdin?.on("error", () => {
  }).end(JSON.stringify(options));
  let handFailed = false;
  let partial = "";
  command.child.stderr?.on("data", (chunk) => {
    const lines = (partial + String(chunk)).split("\n");
    partial = lines.pop().slice(-256);
    for (const line2 of lines) {
      const text2 = kiriNotices.get(line2);
      if (text2) notice(text2);
      else if (line2 === "kiri-start hand-volumes-failed") handFailed = true;
    }
  });
  let stdout;
  try {
    ({ stdout } = await command);
  } catch (error) {
    throw handFailed ? new LocalHandError() : error;
  }
  const line = stdout.replace(/\r?\n$/, "");
  if (/[\r\n]/.test(line)) throw new Error("Invalid Kiri result.");
  return JSON.parse(line);
}
function isContainer(id) {
  return typeof id === "string" && /^[a-f0-9]{64}$/.test(id);
}
const imageOutcomes = ["current", "installed", "upgraded", "reverted", "held"];
function liveId(value) {
  const result = value;
  if (result?.origin !== LOCAL_ORIGIN || result.url !== `${LOCAL_ORIGIN}/app/` || !isContainer(result.container) || !imageOutcomes.includes(result.image)) {
    throw new Error("Invalid Kiri container result.");
  }
  return { id: result.container, image: result.image };
}
function localStartOptions(base, userData2, runtime, password, owner) {
  return {
    base: base.base,
    archive: base.archive,
    hostImage: node_path.join(userData2, "host-image.json"),
    ...runtime,
    password,
    owner,
    aihubDefault: true
  };
}
function downloadText({ version, received, total }) {
  const mb2 = (bytes) => `${Math.floor(bytes / 1024 ** 2)} MB`;
  return `正在下载主机镜像 ${version}：${mb2(received)} / ${mb2(total)}`;
}
function docker(runtime, args, signal, timeout) {
  return kiriDocker(runtime.dockerPath, childEnv())(args, { signal, ...timeout && { timeout } });
}
const STOP_GRACE_SECONDS = 90;
const STOP_TIMEOUT_MS = 12e4;
const stopArgs = (id) => ["container", "stop", "--time", String(STOP_GRACE_SECONDS), id];
async function verifyContext(runtime, signal) {
  const endpoint = await docker(runtime, ["context", "inspect", "kiri", "--format", "{{.Endpoints.docker.Host}}"], signal);
  if (!/^unix:\/\/\/[^\r\n]+$/.test(endpoint) || endpoint !== runtime.endpoint) throw new Error("Unexpected Kiri endpoint.");
}
async function stopContainer(id, runtime) {
  try {
    await verifyContext(runtime);
    await docker(runtime, stopArgs(id), void 0, STOP_TIMEOUT_MS);
  } catch {
    throw new Error(stopFailure);
  }
}
function bundleVersion(value) {
  const match = typeof value === "string" && value.length <= 128 ? bundleVersionPattern.exec(value) : null;
  return !!match && !match[4]?.split(".").some((part) => /^0\d+$/.test(part));
}
async function upgradeBundle(runtime, id, version) {
  const child = node_child_process.spawn(runtime.dockerPath, ["--context", "kiri", "exec", id, "node", bundlePath, "upgrade", version], {
    env: childEnv(),
    stdio: ["ignore", "pipe", "ignore"]
  });
  let size = 0;
  const output = [];
  child.stdout.on("data", (chunk) => {
    size += chunk.length;
    if (size <= outputLimit) output.push(chunk);
  });
  const [code] = await node_events.once(child, "close");
  if (code === null || size > outputLimit) throw new Error("Missing Bundle upgrade result.");
  const result = JSON.parse(Buffer.concat(output).toString("utf8"));
  if (result?.status === "recovery-required") return { status: "recovery-required", message: bundleRecovery };
  if (code !== 0 || !bundleVersion(result?.version)) throw new Error("Invalid Bundle upgrade result.");
  if (result.status === "upgraded" && result.version === version) {
    return { status: "switched", message: `本机已更新到 ${version}。` };
  }
  if (result.status === "rolled-back") {
    return { status: "rolled-back", message: `本机更新失败，已恢复更新前的版本。${rollbackReason(result.reason) ?? ""}` };
  }
  if (result.status === "unchanged") return refusedUpdate(result.reason, "本机未更新，请稍后重试。", result.detail);
  throw new Error("Unconfirmed Bundle upgrade.");
}
function refusedUpdate(reason, fallback, detail) {
  if (reason === "version-not-newer") return { status: "unchanged", message: "本机已是最新版本。" };
  return { status: "failed", message: updateRefusal(reason, "本机", detail) ?? fallback };
}
const cancelled$1 = { status: "cancelled", message: "" };
class LocalWorkstation {
  launch;
  directory;
  /** What the last start reported about the host image (null before one finished). */
  image = null;
  userData;
  home;
  supported;
  hostBase;
  constructor(resourcesPath, userData2, home, supported, hostBase2) {
    this.userData = userData2;
    this.home = home;
    this.supported = supported;
    this.hostBase = hostBase2;
    this.directory = node_path.join(resourcesPath, "kiri");
  }
  get busy() {
    return this.launch !== void 0;
  }
  get running() {
    return !!this.launch?.id && !this.launch.closing && !this.launch.restart;
  }
  get updating() {
    return !!this.launch?.update;
  }
  get imageOutcome() {
    return this.image;
  }
  /** The host runs and no start, update, export, restart or stop is in progress. */
  get idle() {
    const launch = this.launch;
    return !!launch?.id && !!launch.runtime && !launch.closing && !launch.update && !launch.export && !launch.restart;
  }
  /** Whether an export can start now (idle). */
  get canExport() {
    return this.idle;
  }
  /** The run mode of the host this app started (running, or starting, restarting, stopping); null when there is none. */
  get mode() {
    return this.launch?.mode ?? null;
  }
  /** The host's state for the menu bar (menu-bar.ts). */
  get phase() {
    const launch = this.launch;
    if (!launch) return "stopped";
    if (launch.closing) return "stopping";
    if (launch.restart) return "restarting";
    if (!launch.id) return "starting";
    return launch.update ? "updating" : "running";
  }
  get canCancelUpdate() {
    const update = this.launch?.update;
    return !!update && !update.switching && !update.controller.signal.aborted;
  }
  unavailable() {
    if (!this.supported) return "本机仅支持 Mac ARM64 安装包。";
    const present2 = (file) => {
      try {
        return !!node_fs.lstatSync(node_path.join(this.directory, file), { throwIfNoEntry: false })?.isFile();
      } catch {
        return false;
      }
    };
    if (!kiriFiles.every(present2)) return "此安装包不支持本机。";
    if (!runtimeFiles.every(present2)) return "此安装包不含本地运行环境。";
    return null;
  }
  /**
   * Starts the owned container. `step` hears 'runtime', 'image' (with the download's progress while one runs) and
   * 'container'; the caller's own 'interface' step follows. `ask` is asked before a start replaces a stored image below
   * the app's lowest base level (host-base.ts ensure).
   */
  async start(step = () => {
  }, ask2 = async () => false) {
    if (this.launch) throw new Error("本机正在启动、运行或停止。");
    const unavailable = this.unavailable();
    if (unavailable) throw new Error(unavailable);
    const controller = new AbortController();
    step("runtime");
    const ready = this.readyEngine(controller.signal, true).then(async (runtime) => {
      launch.mode = await readHostMode(this.userData);
      launch.runtime = runtime;
      step("image");
      let shown = 0;
      const base = await this.hostBase.ensure({ ask: ask2, signal: controller.signal, progress: (progress) => {
        const now = Date.now();
        if (now - shown < 250 && progress.received < progress.total) return;
        shown = now;
        step("image", downloadText(progress));
      } });
      controller.signal.throwIfAborted();
      launch.password = await localSecret(this.userData);
      const owner = await macOwner();
      controller.signal.throwIfAborted();
      step("container");
      const live = liveId(await startKiri(
        this.directory,
        localStartOptions(this.hostBase.files(base), this.userData, runtime, launch.password, owner),
        (line) => step("container", line)
      ));
      launch.id = live.id;
      this.image = live.image;
    });
    const launch = { ready, controller, password: "", mode: "foreground" };
    this.launch = launch;
    try {
      await ready;
      return !launch.closing;
    } catch (error) {
      if (launch.closing) return false;
      launch.password = "";
      this.launch = void 0;
      throw new Error(error instanceof HostBaseError || error instanceof LocalHandError ? error.message : startFailure);
    }
  }
  /**
   * Runs `kiri engine start` with the saved (or default) limits in KIRI_CPUS and KIRI_MEMORY_MIB; Kiri reads them only
   * when that start spawns its daemon. With `refresh`, a bundled engine that kept other limits is restarted once when
   * its VM runs no container (stopStaleEngine).
   */
  async readyEngine(signal, refresh) {
    const limits = wantedLimits(await readSavedLimits(this.userData), thisMac());
    const env = { ...childEnv(), ...kiriEnv(limits) };
    const runtime = await readyRuntime(this.directory, this.userData, this.home, env, signal);
    if (!refresh || !await this.stopStaleEngine(runtime, limits, signal)) return runtime;
    return readyRuntime(this.directory, this.userData, this.home, env, signal);
  }
  /**
   * Before the host's container runs: stops the bundled daemon when Kiri reports other limits than `limits` and no
   * container runs in its VM, so the next engine start applies them. Never one another Kiri started, never with running
   * containers (the user's own). Resolves whether it stopped one.
   */
  async stopStaleEngine(runtime, limits, signal) {
    const engine2 = bundledEngine(this.userData);
    let daemons;
    try {
      daemons = await listDaemons(engine2);
      if (daemons.other.length || !daemons.bundled.length) return false;
      if (limitsApplied(await engineResources(runtime, childEnv(), signal), limits) !== false) return false;
      if (await docker(runtime, ["ps", "-q"], signal)) return false;
    } catch {
      signal.throwIfAborted();
      return false;
    }
    await stopDaemons(engine2, daemons.bundled, signal).catch(() => signal.throwIfAborted());
    return true;
  }
  /**
   * Restarts the host on a fresh bundled Kiri engine, so the saved limits apply: stops the container, stops the daemon
   * the bundled kiri started (SIGTERM, then SIGKILL after 30 s) and starts both again. When another Kiri started the
   * engine it stops nothing. With `engine: false` (a new run mode, which the container's arguments do not carry) only
   * the container stops and starts again, whoever started the engine. Either reads the saved run mode again. A failure
   * after the container stopped leaves the host stopped.
   */
  async restart({ engine: withEngine = true } = {}) {
    const idle = () => {
      const launch2 = this.launch;
      return launch2?.id && launch2.runtime && !launch2.closing && !launch2.update && !launch2.export && !launch2.restart ? { launch: launch2, id: launch2.id, runtime: launch2.runtime } : void 0;
    };
    if (!idle()) return { ok: false, message: restartBusy };
    const engine2 = bundledEngine(this.userData);
    let daemons = { bundled: [], other: [] };
    if (withEngine) {
      try {
        daemons = await listDaemons(engine2);
      } catch {
        return { ok: false, message: restartFailure };
      }
      if (daemons.other.length) return { ok: false, engine: "other", message: WORKSTATION_COPY.resources.userKiri };
    }
    const current2 = idle();
    if (!current2) return { ok: false, message: restartBusy };
    const { launch, id, runtime } = current2;
    const signal = launch.controller.signal;
    const run = (async () => {
      await stopContainer(id, runtime);
      launch.id = void 0;
      launch.mode = await readHostMode(this.userData);
      let next = runtime;
      if (withEngine) {
        await stopDaemons(engine2, daemons.bundled, signal);
        next = await this.readyEngine(signal, false);
        launch.runtime = next;
      }
      const owner = await macOwner();
      const base = await this.hostBase.stored();
      if (!base) throw new Error("The stored host image is gone.");
      signal.throwIfAborted();
      const live = liveId(await startKiri(
        this.directory,
        localStartOptions(this.hostBase.files(base), this.userData, next, launch.password, owner)
      ));
      launch.id = live.id;
      this.image = live.image;
    })();
    launch.restart = run;
    try {
      await run;
      return { ok: true };
    } catch {
      if (launch.id === id) return { ok: false, message: stopFailure };
      if (!launch.closing && this.launch === launch) {
        launch.password = "";
        this.launch = void 0;
      }
      return { ok: false, message: restartFailure };
    } finally {
      launch.restart = void 0;
    }
  }
  /** This Mac's Kiri limits for the page; what the VM runs with only while the host runs. */
  async resources() {
    const launch = this.launch;
    const runtime = launch?.id && !launch.closing && !launch.restart ? launch.runtime : void 0;
    const [saved, daemons, effective] = await Promise.all([
      readSavedLimits(this.userData),
      listDaemons(bundledEngine(this.userData)).catch(() => ({ bundled: [], other: [] })),
      runtime ? engineResources(runtime, childEnv()) : void 0
    ]);
    return describeResources({ machine: thisMac(), saved, effective, daemons });
  }
  /**
   * Whether Kiri says the running host's container runs (the menu bar's check); undefined when no host runs or Kiri
   * does not answer.
   */
  async probe() {
    const launch = this.launch;
    const id = launch?.id;
    const runtime = launch?.runtime;
    if (!id || !runtime) return void 0;
    try {
      const running = await docker(runtime, ["container", "inspect", "--format", "{{.State.Running}}", id], void 0, 1e4);
      return running === "true" ? true : running === "false" ? false : void 0;
    } catch {
      return void 0;
    }
  }
  /** Saves the page's limits (null: the defaults) in userData; they apply when the bundled engine next starts. */
  saveResources(value) {
    return saveResources(this.userData, value);
  }
  sessionToken() {
    const launch = this.launch;
    if (!launch?.id || launch.closing) throw new Error("本机未运行。");
    return localSessionToken(launch.password);
  }
  update(confirm, phase) {
    const launch = this.launch;
    if (launch?.export) return Promise.resolve({ status: "failed", message: "正在导出数据，请在导出完成后再检查更新。" });
    if (!launch?.id || !launch.runtime || launch.closing || launch.update || launch.restart) return Promise.resolve(cancelled$1);
    const update = { controller: new AbortController(), switching: false };
    launch.update = update;
    return update.done = this.runUpdate(launch, launch.id, launch.runtime, update, confirm, phase).finally(() => {
      launch.update = void 0;
    });
  }
  cancelUpdate() {
    if (this.canCancelUpdate) this.launch?.update?.controller.abort();
  }
  /**
   * 设置 › 主机 › 此主机 ›「升级镜像」 on this Mac (MACSPLIT, dev.31; the page asked first): the channel's arm64 base
   * replaces the stored one (host-base.ts: download, resume, sha256), then the host restarts on it through start.mjs, a
   * trial: an image that fails the health gate gives way to the previous one ('rolled-back'). Busy like an update (no
   * start, update, export, restart or stop meanwhile); quitting cancels the download, never the restart.
   */
  upgradeImage(phase) {
    const launch = this.launch;
    if (launch?.export) return Promise.resolve({ status: "failed", message: "正在导出数据，请在导出完成后再升级镜像。" });
    if (!launch?.id || !launch.runtime || launch.closing || launch.update || launch.restart) return Promise.resolve(cancelled$1);
    const update = { controller: new AbortController(), switching: false };
    launch.update = update;
    return update.done = this.runImageUpgrade(launch, launch.id, launch.runtime, update, phase).finally(() => {
      launch.update = void 0;
    });
  }
  async runImageUpgrade(launch, id, runtime, update, phase) {
    const signal = update.controller.signal;
    let base;
    try {
      phase({ step: "checking", text: "正在检查本机镜像…" });
      const [stored, offer] = await Promise.all([this.hostBase.stored(), this.hostBase.latest()]);
      if (stored?.imageId === offer.base.imageId) {
        return this.image === "reverted" || this.image === "held" ? { status: "failed", message: WORKSTATION_COPY.localImage.held.detail } : { status: "unchanged", message: "本机镜像已是最新。" };
      }
      let shown = 0;
      base = await this.hostBase.install(offer, { signal, progress: (progress) => {
        const now = Date.now();
        if (now - shown < 250 && progress.received < progress.total) return;
        shown = now;
        phase({ step: "downloading", text: `${downloadText(progress)}…` });
      } });
    } catch (error) {
      if (signal.aborted) return cancelled$1;
      return { status: "failed", message: error instanceof HostBaseError ? error.message : "无法升级本机镜像，请检查网络后重试。" };
    }
    update.switching = true;
    phase({ step: "installing", text: `正在用新镜像 ${base.version} 重启本机，服务会短暂中断…` });
    try {
      await verifyContext(runtime);
      await docker(runtime, stopArgs(id), void 0, STOP_TIMEOUT_MS);
    } catch {
      return { status: "failed", message: `无法停止本机：新镜像 ${base.version} 已下载，下次启动本机时换用。` };
    }
    launch.id = void 0;
    try {
      const owner = await macOwner();
      const live = liveId(await startKiri(
        this.directory,
        localStartOptions(this.hostBase.files(base), this.userData, runtime, launch.password, owner)
      ));
      launch.id = live.id;
      this.image = live.image;
    } catch {
      return { status: "recovery-required", message: "本机换用新镜像后没能启动，请重新打开本机。" };
    }
    if (this.image === "reverted") return { status: "rolled-back", message: WORKSTATION_COPY.image.localRolledBack };
    return { status: "switched", message: WORKSTATION_COPY.image.localDone(base.version) };
  }
  async runUpdate(launch, id, runtime, update, confirm, phase) {
    const signal = update.controller.signal;
    try {
      phase({ step: "checking", text: "正在检查本机更新…" });
      await verifyContext(runtime, signal);
      const check = await docker(runtime, ["exec", id, "node", bundlePath, "check"], signal);
      signal.throwIfAborted();
      const { current: current2, latest, upgradable } = JSON.parse(check);
      if (!bundleVersion(current2) || !bundleVersion(latest) || typeof upgradable !== "boolean" || upgradable && current2 === latest) {
        throw new Error("Invalid Bundle check result.");
      }
      if (!upgradable) return { status: "unchanged", message: "当前没有可用的本机更新。" };
      if (!await confirm(latest, signal) || signal.aborted) return cancelled$1;
      await verifyContext(runtime, signal);
      signal.throwIfAborted();
      update.switching = true;
      phase({ step: "installing", text: `正在更新本机 ${latest}，服务会短暂中断…` });
      const result = await upgradeBundle(runtime, id, latest);
      if (result.status !== "recovery-required") return result;
    } catch {
      if (!update.switching) {
        if (signal.aborted) return cancelled$1;
        return { status: "failed", message: "无法检查本机更新，请检查网络和本地运行环境后重试。" };
      }
    }
    launch.id = void 0;
    launch.password = "";
    return { status: "recovery-required", message: bundleRecovery };
  }
  /**
   * The Finder folder of workspace `name` (null: the workspace root) in Kiri's read-only ~/Kiri mount of the running
   * container under `home`; undefined when it is not there.
   */
  async workspaceFolder(home, name) {
    const launch = this.launch;
    if (!launch?.id || !launch.runtime || launch.closing) return void 0;
    return workspaceFolder(home, name);
  }
  /** Exports both data volumes to `folder` (see exportVolumes); busy while a start, update, export or stop runs. */
  exportData(home, folder, phase) {
    const launch = this.launch;
    const id = launch?.id;
    const runtime = launch?.runtime;
    if (!launch || !id || !runtime || !this.canExport) return Promise.resolve({ ok: false, message: LOCAL_EXPORT_BUSY });
    const controller = new AbortController();
    const signal = controller.signal;
    const done = (async () => {
      try {
        await verifyContext(runtime, signal);
      } catch {
        return { ok: false, message: signal.aborted ? "导出已取消。" : "无法连接本地运行环境，未导出数据。" };
      }
      return exportVolumes({ docker: kiriDocker(runtime.dockerPath, childEnv()), id, folder, home, phase, signal });
    })().finally(() => {
      launch.export = void 0;
    });
    launch.export = { controller, done };
    return done;
  }
  close() {
    const launch = this.launch;
    if (!launch) return;
    this.cancelUpdate();
    launch.export?.controller.abort();
    launch.controller.abort();
    return launch.closing ??= launch.ready.catch(() => {
    }).then(async () => {
      await launch.restart?.catch(() => {
      });
      await launch.update?.done;
      await launch.export?.done;
      if (launch.id && launch.runtime) await stopContainer(launch.id, launch.runtime);
    }).finally(() => {
      launch.password = "";
      this.launch = void 0;
    });
  }
}
function ownedLocalSender(event, current2, running, refusal) {
  if (!running || !current2 || current2.contents.isDestroyed() || current2.window.isDestroyed()) throw new Error(refusal);
  const frame = event.senderFrame;
  if (event.sender !== current2.contents || !frame || frame !== current2.contents.mainFrame || !isLocalWorkstationEntry(frame.url)) {
    throw new Error(refusal);
  }
  return current2;
}
function localHostKey(options) {
  const { allowed, secret, clipboard } = options;
  let copied;
  let timer;
  async function clearClipboard() {
    if (timer) clearTimeout(timer);
    timer = void 0;
    const key = copied;
    copied = void 0;
    if (key !== void 0 && await Promise.resolve(clipboard.readText()).catch(() => "") === key) clipboard.clear();
  }
  return {
    async reveal(event) {
      allowed(event);
      return secret();
    },
    async copy(event) {
      allowed(event);
      const key = await secret();
      allowed(event);
      if (timer) clearTimeout(timer);
      await clipboard.writeText(key);
      copied = key;
      timer = setTimeout(() => void clearClipboard(), LOCAL_HOST_KEY_CLEAR_SECONDS * 1e3);
      return { clearAfterSeconds: LOCAL_HOST_KEY_CLEAR_SECONDS };
    },
    clearClipboard
  };
}
async function storedHostKey(userData2) {
  const key = await readLocalSecret(userData2);
  if (key === void 0) throw new Error(WORKSTATION_COPY.hostKey.missing);
  return key;
}
const refused = "此页面无权访问本机。";
async function signInLocal(local2, profile, wanted) {
  const value = await local2.sessionToken();
  if (!wanted()) return false;
  await profile.cookies.set({ url: LOCAL_ORIGIN, name: "pi_web_session", value, path: "/", httpOnly: true, sameSite: "strict" });
  return true;
}
async function reloadSignedIn(local2, contents, stale, beforeReload) {
  if (!await retryUntil(() => signInLocal(local2, contents.session, () => !stale()), stale) || stale()) return;
  beforeReload?.();
  contents.reloadIgnoringCache();
}
function registerLocalIpc(local2, owned, update, checkApp2 = async () => ({ status: "unavailable" }), upgradeImage = async () => {
}, restarted = () => {
}) {
  const exported = /* @__PURE__ */ new Set();
  function ownedSender(event, refusal = refused) {
    return ownedLocalSender(event, owned(), local2.running, refusal);
  }
  const hostKey = localHostKey({
    allowed: (event) => {
      ownedSender(event, "此页面无权查看本机的主机密钥。");
    },
    secret: () => storedHostKey(electron.app.getPath("userData")),
    clipboard: electron.clipboard
  });
  electron.ipcMain.handle(LOCAL_HOST_KEY, (event) => hostKey.reveal(event));
  electron.ipcMain.handle(COPY_LOCAL_HOST_KEY, (event) => hostKey.copy(event));
  electron.app.on("will-quit", () => {
    void hostKey.clearClipboard();
  });
  electron.ipcMain.handle(UPDATE_LOCAL_WORKSTATION, (event) => {
    ownedSender(event, "此页面无权更新本机。");
    return update();
  });
  electron.ipcMain.handle(CHECK_APP_UPDATE, (event) => {
    ownedSender(event, "此页面无权检查应用更新。");
    return checkApp2();
  });
  electron.ipcMain.handle(UPGRADE_LOCAL_IMAGE, (event) => {
    ownedSender(event, "此页面无权升级本机镜像。");
    return upgradeImage();
  });
  electron.ipcMain.handle(REVEAL_LOCAL_WORKSPACE, async (event, name) => {
    ownedSender(event);
    if (!workspaceName(name)) return false;
    const folder = await local2.workspaceFolder(electron.app.getPath("home"), name);
    return !!folder && await electron.shell.openPath(folder) === "";
  });
  electron.ipcMain.handle(EXPORT_LOCAL_DATA, async (event) => {
    const current2 = ownedSender(event);
    if (!local2.canExport) return { ok: false, message: LOCAL_EXPORT_BUSY };
    const picked = await electron.dialog.showOpenDialog(current2.window, {
      title: "导出数据",
      message: "选择保存备份的文件夹。备份包含登录凭据和密钥，请妥善保管。",
      buttonLabel: "导出到这里",
      defaultPath: electron.app.getPath("documents"),
      properties: ["openDirectory", "createDirectory"]
    });
    const folder = picked.filePaths[0];
    if (picked.canceled || !folder) return { ok: false, canceled: true };
    ownedSender(event);
    const contents = event.sender;
    const result = await local2.exportData(electron.app.getPath("home"), folder, (phase) => {
      if (!contents.isDestroyed()) contents.send(LOCAL_EXPORT_PROGRESS, phase);
    });
    if (result.ok) exported.add(result.file);
    return result;
  });
  electron.ipcMain.handle(REVEAL_LOCAL_EXPORT, async (event, file) => {
    ownedSender(event);
    if (typeof file !== "string" || !exported.has(file) || !(await fsPromises.lstat(file).catch(() => void 0))?.isFile()) return false;
    electron.shell.showItemInFolder(file);
    return true;
  });
  electron.ipcMain.handle(LOCAL_RESOURCES, (event) => {
    ownedSender(event);
    return local2.resources();
  });
  electron.ipcMain.handle(SET_LOCAL_RESOURCES, (event, limits) => {
    ownedSender(event);
    return local2.saveResources(limits);
  });
  electron.ipcMain.handle(LOCAL_HOST_MODE, async (event) => {
    ownedSender(event);
    return describeHostMode(await readHostMode(electron.app.getPath("userData")), local2.mode, readLoginItem(electron.app));
  });
  electron.ipcMain.handle(SET_LOCAL_HOST_MODE, async (event, change) => {
    ownedSender(event);
    const issue2 = hostModeIssue(change);
    if (issue2) return { ok: false, message: issue2 };
    const { mode, openAtLogin } = change;
    try {
      await saveHostMode(electron.app.getPath("userData"), mode);
      writeLoginItem(electron.app, openAtLogin);
    } catch {
      return { ok: false, message: WORKSTATION_COPY.hostMode.saveFailed };
    }
    return { ok: true };
  });
  electron.ipcMain.handle(RESTART_LOCAL, async (event, what) => {
    const current2 = ownedSender(event);
    const result = await local2.restart({ engine: what !== "mode" });
    restarted();
    if (!result.ok) return result;
    const { contents } = current2;
    try {
      await reloadSignedIn(local2, contents, () => owned()?.contents !== contents || contents.isDestroyed() || !local2.running);
    } catch {
      return { ok: false, message: "本机已重启，但无法登录。请重新打开本机。" };
    }
    return result;
  });
  return { clearHostKey: () => hostKey.clearClipboard() };
}
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const record$1 = (value) => isRecord(value) ? value : {};
const AIHUB_UPGRADE_COPY = {
  fail: {
    noTarget: "这台 AIHub 还没有设置 SSH 登录。",
    notRoot: "需要用 root 登录服务器。",
    noDocker: "服务器上没有 Docker。",
    channel: "读不到分发频道，请稍后重试。",
    arch: "不支持这台服务器的处理器架构（只支持 amd64 和 arm64）。",
    noRelease: "分发频道里还没有这种架构的 AIHub 版本。",
    noAihub: "服务器上没有找到运行中的 AIHub 容器。",
    pickContainer: "服务器上有多个 AIHub 容器，请选择要升级的那个。",
    versionChanged: "频道里的最新版本已经变了，请重新检查。",
    running: "服务器上已有一次演习或升级在进行，请等它结束。",
    noRun: "服务器上没有找到这次运行，请重新检查。",
    drillFirst: "请先完成这个版本的演习。",
    pruneMismatch: "要删除的旧备份与演习计划不一致，请重新演习。",
    download: (host) => `服务器下载新版本失败（访问 ${host} 出错），请确认服务器能访问它后重试。`,
    sha: "下载的文件校验不通过，已删除，请重试。",
    package: "部署包无法解开，请重试。",
    followLost: (log) => `与服务器的连接断开超过 5 分钟。运行仍在服务器上继续，之后点「检查」可以接着看；日志在 ${log}。`,
    logGone: (log) => `服务器上找不到日志 ${log}。`,
    lost: (log) => `运行意外中止（可能服务器重启了），请登录服务器查看日志 ${log}。`,
    rolledBack: "新版本没有通过验证，已自动回到原来的版本。",
    unknown: (log) => `升级状态不明：既没能确认新版本，也没能自动回到原来的版本。请登录服务器，按日志 ${log} 末尾的提示处理。`,
    locked: "服务器上另有一次部署在进行（可能是命令行部署），请等它结束再试。",
    refused: (reason) => reason ? `没有执行：${reason}` : "没有执行，原因见详情。"
  }
};
const copy$1 = AIHUB_UPGRADE_COPY.fail;
const maxLines = 200;
const queryWait = 6e4;
const startWait = 20 * 6e4;
const pollEvery = 2e3;
const reconnectFor = 5 * 6e4;
const failure$3 = (code, message, extra = {}) => ({ ok: false, code, message: message ?? WORKSTATION_COPY.ssh.fail[code], ...extra });
const delay$1 = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.());
const snapshot = (job) => ({ ...job, lines: [...job.lines], plan: job.plan.map((entry) => ({ ...entry })) });
const utcStamp = () => (/* @__PURE__ */ new Date()).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
class AihubUpgrader {
  jobs = /* @__PURE__ */ new Map();
  /** The last successful drill per AIHub: its version, container and the old backups its plan named. */
  drilled = /* @__PURE__ */ new Map();
  deps;
  constructor(deps) {
    this.deps = deps;
  }
  now() {
    return (this.deps.now ?? Date.now)();
  }
  job(aihub) {
    const key = aihubAddress(aihub);
    const job = key ? this.jobs.get(key) : void 0;
    return job ? snapshot(job) : null;
  }
  /** Drops a finished job's outcome; a running job stays. */
  dismiss(aihub) {
    const key = aihubAddress(aihub);
    const job = key ? this.jobs.get(key) : void 0;
    if (!key || !job?.result) return false;
    this.jobs.delete(key);
    this.deps.notify(key, null);
    return true;
  }
  async withLogin(key, task) {
    const target = await this.deps.target(key);
    if (!target) return failure$3("not-found", copy$1.noTarget);
    const login = await this.deps.login(target);
    if (!login.ok) return login;
    try {
      return await task(login.connection);
    } finally {
      login.connection.end();
    }
  }
  async query(connection, script, wait = this.deps.queryWait ?? queryWait) {
    const result = await connection.run(script, wait);
    if (result.timedOut) return failure$3("timeout", WORKSTATION_COPY.ssh.commandTimeout);
    if (result.lost) return failure$3("disconnected");
    return result;
  }
  /** The server's facts (root, arch, AIHub containers, its run) and the channel's newest for its arch. */
  async facts(connection) {
    const result = await this.query(connection, aihubCheckScript(this.deps.work));
    if ("ok" in result) return result;
    const report = parseAihubCheck(result.stdout, this.deps.work);
    if (report.uid !== "0") return failure$3("not-root", copy$1.notRoot);
    if (!report.docker) return failure$3("remote-failed", copy$1.noDocker);
    const arch = aihubArch(report.machine);
    let source = null;
    if (arch) {
      try {
        source = await this.deps.source(arch);
      } catch {
        return failure$3("remote-failed", copy$1.channel);
      }
    }
    return {
      ...arch && { arch },
      containers: report.containers,
      ...report.run && { run: report.run },
      ...source && { latest: { version: source.version } },
      source
    };
  }
  /** 「检查」: read only, nothing starts. */
  async check(aihub) {
    const key = aihubAddress(aihub);
    if (!key) return failure$3("invalid");
    try {
      return await this.withLogin(key, async (connection) => {
        const facts = await this.facts(connection);
        if ("ok" in facts) return facts;
        const { source: _source, ...check } = facts;
        return { ok: true, ...check };
      });
    } catch (error) {
      console.error("AIHub check failed:", error.message);
      return failure$3("remote-failed");
    }
  }
  /**
   * Starts a drill or the upgrade of the AIHub at `aihub`, or attaches to its running job (`attached`). Refused at once:
   * a bad input, an AIHub without a saved SSH target, an upgrade this app did not drill (that version and container,
   * those backups to delete). With `follow`, nothing new starts: the job follows the run 「检查」 found on the server.
   * Everything after (login, channel, download, deploy.sh) is the job's and ends in its outcome.
   */
  async start(aihub, input) {
    const key = aihubAddress(aihub);
    if (!key) return failure$3("invalid");
    const current2 = this.jobs.get(key);
    if (current2 && !current2.result) return { ok: true, job: snapshot(current2), attached: true };
    const follow = input?.follow;
    if (aihubInputIssue(input) || follow !== void 0 && follow !== true) return failure$3("invalid");
    const wanted = input;
    if (!await this.deps.target(key)) return failure$3("not-found", copy$1.noTarget);
    if (!wanted.follow && wanted.kind === "upgrade") {
      const drill = this.drilled.get(key);
      if (!drill || drill.version !== wanted.version || drill.container !== wanted.container) return failure$3("invalid", copy$1.drillFirst);
      if ([...wanted.confirmPrune ?? []].sort().join() !== drill.prune.join()) return failure$3("invalid", copy$1.pruneMismatch);
    }
    const other = this.jobs.get(key);
    if (other && !other.result) return { ok: true, job: snapshot(other), attached: true };
    const job = { aihub: key, kind: wanted.kind, version: wanted.version, phase: "connect", lines: [], plan: [], started: this.now() };
    this.jobs.set(key, job);
    const changed = () => {
      if (this.jobs.get(key) === job) this.deps.notify(key, snapshot(job));
    };
    changed();
    const finish = (result) => {
      job.result = result;
      job.finished = this.now();
      if (result.ok && result.kind === "drill") {
        this.drilled.set(key, { version: result.version, ...wanted.container && { container: wanted.container }, prune: planPrune(result.plan) });
      }
      if (result.ok && result.kind === "upgrade") this.drilled.delete(key);
      changed();
    };
    void this.run(key, job, wanted, changed).then(finish, (error) => {
      console.error("AIHub upgrade failed:", error?.message);
      finish(failure$3("remote-failed"));
    });
    return { ok: true, job: snapshot(job), attached: false };
  }
  /** The job's work: start the run (or find the one to follow), then follow its log to its end. */
  async run(key, job, input, changed) {
    const started = await this.withLogin(key, async (connection) => {
      const facts = await this.facts(connection);
      if ("ok" in facts) return facts;
      if (input.follow) {
        const run = facts.run;
        if (!run || run.kind !== input.kind || run.version !== input.version) return failure$3("not-found", copy$1.noRun);
        return { following: run };
      }
      if (facts.run?.state === "running") return failure$3("busy", copy$1.running);
      if (!facts.containers.length) return failure$3("remote-failed", copy$1.noAihub);
      if (input.container ? !facts.containers.some((item) => item.name === input.container) : facts.containers.length > 1) {
        return failure$3("invalid", copy$1.pickContainer);
      }
      if (!facts.arch) return failure$3("remote-failed", copy$1.arch);
      if (!facts.source) return failure$3("remote-failed", copy$1.noRelease);
      if (facts.source.version !== input.version) return failure$3("invalid", copy$1.versionChanged);
      job.phase = "download";
      changed();
      const script = aihubStartScript(facts.source, input, (this.deps.stamp ?? utcStamp)(), this.deps.work);
      const result = await this.query(connection, script, this.deps.queryWait ?? startWait);
      if ("ok" in result) return result;
      const said = /* @__PURE__ */ new Map();
      for (const line of result.stdout) {
        const [marker2, name, value] = line.split("	");
        if (marker2 === "@pf" && (name === "log" || name === "error")) said.set(name, value ?? "");
      }
      const error = said.get("error");
      if (error === "not-root") return failure$3("not-root", copy$1.notRoot);
      if (error === "busy") return failure$3("busy", copy$1.running);
      if (error === "download") return failure$3("install-failed", copy$1.download(new URL(facts.source.archive.url).host));
      if (error === "sha") return failure$3("install-failed", copy$1.sha);
      const log = said.get("log");
      if (error !== void 0 || !log) return failure$3("install-failed", copy$1.package);
      return { following: { kind: input.kind, version: input.version, log } };
    });
    if ("ok" in started) return started;
    return this.follow(key, job, started.following, changed);
  }
  /**
   * Reads the run's log until its `@exit` line. A dropped connection logs in again for up to reconnectFor; a process
   * gone without its exit line (killed, the server rebooted) is a lost run, once a second read finds nothing more.
   */
  async follow(key, job, run, changed) {
    const all = [];
    let exit;
    let connection;
    let lostSince;
    let dead = 0;
    const wait = () => delay$1(this.deps.pollEvery ?? pollEvery);
    try {
      while (exit === void 0) {
        if (lostSince !== void 0 && this.now() - lostSince > (this.deps.reconnectFor ?? reconnectFor)) {
          return failure$3("disconnected", copy$1.followLost(run.log));
        }
        if (!connection) {
          const target = await this.deps.target(key);
          const login = target ? await this.deps.login(target) : failure$3("not-found", copy$1.noTarget);
          if (!login.ok) {
            lostSince ??= this.now();
            await wait();
            continue;
          }
          connection = login.connection;
        }
        const result = await connection.run(aihubFollowScript(run.log, all.length, this.deps.work), this.deps.queryWait ?? queryWait);
        if (result.lost || result.timedOut) {
          connection.end();
          connection = void 0;
          lostSince ??= this.now();
          await wait();
          continue;
        }
        lostSince = void 0;
        const report = parseAihubFollow(result.stdout);
        if (report.gone) return failure$3("install-failed", copy$1.logGone(run.log));
        let touched = false;
        for (const line of report.lines) {
          all.push(line);
          const said = deployLine(line);
          if (said && "exit" in said) exit = said.exit;
          else if (said && "phase" in said) {
            job.phase = said.phase;
            touched = true;
          } else if (said && "plan" in said) {
            job.plan = [...job.plan, said.plan];
            touched = true;
          }
          if (!line.startsWith("@")) {
            job.lines = [...job.lines, line].slice(-maxLines);
            touched = true;
          }
        }
        if (touched) changed();
        if (exit !== void 0) break;
        dead = !report.alive && !report.lines.length ? dead + 1 : 0;
        if (dead >= 2) return failure$3("install-failed", copy$1.lost(run.log));
        await wait();
      }
    } finally {
      connection?.end();
    }
    return this.outcome(run, exit, all, job.plan);
  }
  outcome(run, exit, lines, plan) {
    const detail = lines.filter((line) => line.trim() && !line.startsWith("@")).slice(-20).join("\n");
    const previous = deployPrevious(lines);
    if (exit === 0) return { ok: true, kind: run.kind, version: run.version, plan, ...previous && { previous } };
    if (exit === 10) return failure$3("rolled-back", copy$1.rolledBack, { detail });
    if (exit === 11) return failure$3("install-failed", copy$1.unknown(run.log), { detail });
    if (exit === 3) return failure$3("busy", copy$1.locked, { detail });
    return failure$3("install-failed", copy$1.refused(deployReason(lines)), { detail });
  }
}
const copy = (job) => ({ ...job, lines: [...job.lines] });
class ImageUpgradeJobs {
  jobs = /* @__PURE__ */ new Map();
  notify;
  now;
  constructor(notify, now = Date.now) {
    this.notify = notify;
    this.now = now;
  }
  get running() {
    return [...this.jobs.values()].some((job) => !job.result);
  }
  get(host) {
    const job = this.jobs.get(host);
    return job ? copy(job) : null;
  }
  /**
   * The host's job: the running one (`attached`), else a new one launched now, replacing an ended one. Registered before
   * `launch` runs, so a second start in the same tick attaches too.
   */
  start(host, launch) {
    const current2 = this.jobs.get(host);
    if (current2 && !current2.result) return { job: copy(current2), attached: true };
    const job = { host, phase: "connect", lines: [], started: this.now() };
    this.jobs.set(host, job);
    const mine = () => this.jobs.get(host) === job && !job.result;
    const changed = () => this.notify(host, copy(job));
    const sink = {
      version: (version) => {
        if (mine()) {
          job.version = version;
          changed();
        }
      },
      phase: (phase) => {
        if (mine()) {
          job.phase = phase;
          changed();
        }
      },
      lines: (lines) => {
        if (!mine() || !lines.length) return;
        job.lines = [...job.lines, ...lines].slice(-200);
        changed();
      },
      moved: (moved) => {
        if (mine()) {
          job.moved = { ...moved };
          changed();
        }
      }
    };
    const finish = (result) => {
      if (!mine()) return;
      job.result = result;
      job.finished = this.now();
      changed();
    };
    changed();
    let outcome;
    try {
      outcome = launch(sink);
    } catch (error) {
      outcome = Promise.reject(error);
    }
    void outcome.then(finish, (error) => {
      console.error("Image upgrade failed:", error?.message);
      finish({ ok: false, code: "remote-failed", message: WORKSTATION_COPY.ssh.fail["remote-failed"] });
    });
    return { job: copy(job), attached: false };
  }
  /** Drops the host's ended job; false for none or a running one. */
  dismiss(host) {
    const job = this.jobs.get(host);
    if (!job?.result) return false;
    this.jobs.delete(host);
    this.notify(host, null);
    return true;
  }
}
function imageUpgradeQuitGate(deps) {
  let confirmed = false;
  let asking = false;
  return {
    beforeQuit(event) {
      if (confirmed || !asking && !deps.running()) return false;
      event.preventDefault();
      if (asking) return true;
      asking = true;
      void deps.confirm().catch(() => false).then((yes) => {
        asking = false;
        if (!yes) return;
        confirmed = true;
        deps.quit();
      });
      return true;
    },
    holding: () => asking
  };
}
const { ssh: sshCopy$1, check: checkCopy, existing: existingCopy, installer: installerCopy, resources: resourcesCopy } = WORKSTATION_COPY;
const DOCKER = "docker --host unix:///var/run/docker.sock";
const HOST_IMAGE_REPO = "polyforge-base";
const LEGACY_HOST_IMAGE = "ghcr.io/silgrid/polyforge-workstation";
const project = /^pf-station-[0-9a-f]{24}$/;
const containerId = /^[0-9a-f]{64}$/;
const stationTarget = "/var/lib/polyforge/station";
const cancelWait = 1e5;
const reportWait = 6e4;
const logLines = 200;
const maxSessions = 4;
const reportHead = [
  "export LC_ALL=C",
  `D='${DOCKER}'`,
  `say() { printf '@pf\\t%s\\t%s\\n' "$1" "$(printf '%s' "$2" | tr '\\t\\r\\n' '   ')"; }`,
  'say uid "$(id -u)"',
  'say uname "$(uname -s) $(uname -m)"',
  'say os "$(base64 < /etc/os-release 2>/dev/null)"',
  'say cpus "$(nproc 2>/dev/null)"',
  `say memory "$(sed -n 's/^MemTotal:[[:space:]]*\\([0-9]*\\) kB$/\\1/p' /proc/meminfo 2>/dev/null)"`,
  // Phase one installs as root: nothing more for anyone else.
  '[ "$(id -u)" = 0 ] || exit 0'
];
const infoFormat = "{{.OSType}}|{{.Architecture}}|{{.ServerVersion}}|{{.DockerRootDir}}|{{json .SecurityOptions}}|{{.CgroupVersion}}";
const hostFormat = [
  "{{json .Id}}",
  '{{json (index .Config.Labels "com.docker.compose.project")}}',
  '{{json (index .Config.Labels "com.docker.compose.project.working_dir")}}',
  "{{json .Image}}",
  "{{json .State.Status}}",
  // inspect templates run on the JSON map: a container without a health check has no Health key at all.
  '{{with index .State "Health"}}{{json .Status}}{{else}}null{{end}}',
  "{{json .Mounts}}",
  "{{json .HostConfig.NanoCpus}}",
  "{{json .HostConfig.Memory}}",
  // Only the origin: the key (PF_STATION_PASSWORD) never leaves the server while hosts are listed.
  '{{range .Config.Env}}{{if eq (index (split . "=") 0) "PF_STATION_ORIGIN"}}{{json .}}{{end}}{{end}}'
].join('{{"\\t"}}');
const hostLines = [
  "ids=$($D ps -aq --no-trunc --filter label=com.docker.compose.service=station 2>/dev/null)",
  'if [ -n "$ids" ]; then',
  `  $D inspect --type container --format '${hostFormat}' $ids 2>/dev/null | while IFS= read -r line; do printf '@pf\\thost\\t%s\\n' "$line"; done`,
  `  images=$($D inspect --type container --format '{{.Image}}' $ids 2>/dev/null | sort -u)`,
  `  [ -z "$images" ] || $D image inspect --format '{{json .Id}}{{"\\t"}}{{json .RepoTags}}' $images 2>/dev/null | while IFS= read -r line; do printf '@pf\\ttag\\t%s\\n' "$line"; done`,
  "fi"
];
const dockerLines = [
  "[ -x /snap/bin/docker ] && say snap 1",
  "docker=$(command -v docker 2>/dev/null)",
  'say docker "$docker"',
  '[ -n "$docker" ] || exit 0',
  'say dockerversion "$(docker --version 2>&1 | head -n 1)"',
  "[ -S /var/run/docker.sock ] && say socket 1",
  'for s in /run/user/*/docker.sock; do [ -S "$s" ] && { say rootless 1; break; }; done',
  `if ! info=$($D info --format '${infoFormat}' 2>/dev/null); then`,
  '  say infoerror "$($D info 2>&1 >/dev/null | head -n 1)"',
  "  exit 0",
  "fi",
  'say info "$info"',
  'if compose=$($D compose version --short 2>/dev/null); then say compose "$compose"; else say composefail 1; fi'
];
function precheckScript({ plan, source }) {
  const port = String(plan.port);
  return [
    ...reportHead,
    "[ -d /run/systemd/system ] && say systemd 1",
    `command -v bash >/dev/null 2>&1 && say bash "$(bash -c 'echo "\${BASH_VERSINFO[0]}"' 2>/dev/null)"`,
    "missing=",
    "for tool in base64 cmp curl find flock gzip mktemp realpath sha256sum stat tar; do",
    '  command -v "$tool" >/dev/null 2>&1 || missing="$missing $tool"',
    "done",
    // The installer needs the GNU forms.
    'command -v realpath >/dev/null 2>&1 && ! realpath -zm / >/dev/null 2>&1 && missing="$missing realpath"',
    'command -v stat >/dev/null 2>&1 && ! stat -c %u / >/dev/null 2>&1 && missing="$missing stat"',
    'say missing "$missing"',
    `near() { p=$1; while [ ! -e "$p" ] && [ "$p" != / ]; do p=$(dirname -- "$p"); done; printf '%s' "$p"; }`,
    `avail() { df -Pk -- "$1" 2>/dev/null | tail -n 1 | tr -s ' ' | cut -d' ' -f4; }`,
    // 'dir UID MODE FULL' (FULL 1 when it has an entry), 'other' (a link or a file), 'absent' (can be made) or 'readonly'.
    "dirinfo() {",
    '  if [ -L "$1" ] || { [ -e "$1" ] && [ ! -d "$1" ]; }; then printf other',
    '  elif [ -d "$1" ]; then',
    '    full=1; [ -z "$(find "$1" -mindepth 1 -maxdepth 1 -print -quit 2>&1)" ] && full=0',
    `    printf 'dir %s %s' "$(stat -c '%u %a' -- "$1")" "$full"`,
    '  else p=$(near "$1"); if [ -d "$p" ] && [ -w "$p" ]; then printf absent; else printf readonly; fi',
    "  fi",
    "}",
    // The installer resolves both directories the same way (realpath -m) and names the project after the data one.
    `data=$(realpath -m -- ${shellPath(plan.dataDir)} 2>/dev/null)`,
    `ws=$(realpath -m -- ${shellPath(plan.workspaceDir)} 2>/dev/null)`,
    'say data "$data"',
    'say workspace "$ws"',
    'if [ -n "$data" ] && [ -n "$ws" ]; then',
    `  say project "pf-station-$(printf '%s' "$data" | sha256sum | cut -c1-24)"`,
    '  say dirdata "$(dirinfo "$data")"',
    '  say dirstation "$(dirinfo "$data/station")"',
    '  say dirworkspace "$(dirinfo "$ws")"',
    '  say diskdata "$(avail "$(near "$data")")"',
    '  say diskworkspace "$(avail "$(near "$ws")")"',
    "fi",
    `if command -v ss >/dev/null 2>&1; then say port "$(ss -tlnp 'sport = :${port}' 2>/dev/null | tail -n +2 | head -n 1)"; else say noss 1; fi`,
    // Every TCP port something listens on (the last ':' part of each local address), for the free port 「改用 N」 offers.
    `command -v ss >/dev/null 2>&1 && say listening "$(ss -tln 2>/dev/null | tail -n +2 | tr -s ' ' | cut -d' ' -f4 | sed 's/.*://' | sort -un)"`,
    // The installer and the images it loads come from the channel host: one probe of the installer covers all three.
    ...source ? [
      `command -v curl >/dev/null 2>&1 && { curl --proto =https -fsS -o /dev/null -r 0-0 --max-time 15 ${shellQuote(source.url)} </dev/null >/dev/null 2>&1; say download "$?"; }`
    ] : [],
    'command -v getenforce >/dev/null 2>&1 && say selinux "$(getenforce 2>/dev/null)"',
    ...dockerLines,
    "root=${info#*|*|*|}; root=${root%|*|*}",
    'say diskroot "$(avail "$root")"',
    `say portowner "$($D ps --filter publish=${port} --format '{{.Label "com.docker.compose.project"}}|{{.Names}}' 2>/dev/null | head -n 1)"`,
    ...hostLines,
    ""
  ].join("\n");
}
function hostsScript() {
  return [...reportHead, ...dockerLines, ...hostLines, ""].join("\n");
}
function container(id) {
  if (!containerId.test(id)) throw new TypeError("Not a container id.");
  return id;
}
function readKeyScript(id) {
  const format = '{{range .Config.Env}}{{if eq (index (split . "=") 0) "PF_STATION_PASSWORD"}}{{.}}{{"\\n"}}{{end}}{{end}}';
  return ["export LC_ALL=C", `${DOCKER} inspect --type container --format '${format}' ${container(id)}`, ""].join("\n");
}
function startScript(id, compose) {
  if (!project.test(compose)) throw new TypeError("Not a host project.");
  return [
    "export LC_ALL=C",
    `D='${DOCKER}'`,
    `$D start ${container(id)} >/dev/null || exit 1`,
    `for c in $($D ps -aq --filter label=com.docker.compose.project=${compose} --filter label=com.docker.compose.service=caddy 2>/dev/null); do`,
    '  $D start "$c" >/dev/null 2>&1',
    "done",
    "i=0",
    'while [ "$i" -lt 60 ]; do',
    `  case $($D inspect --type container --format '{{.State.Status}}/{{with index .State "Health"}}{{.Status}}{{end}}' ${id} 2>/dev/null) in`,
    "    running/healthy|running/) exit 0 ;;",
    "    exited/*|dead/*) exit 1 ;;",
    "  esac",
    "  sleep 3",
    "  i=$((i + 1))",
    "done",
    "exit 1",
    ""
  ].join("\n");
}
function updateScript(id, limits) {
  if (!Number.isSafeInteger(limits.cpus) || !Number.isSafeInteger(limits.memoryMiB)) throw new TypeError("Limits must be integers.");
  const memory = `${limits.memoryMiB}m`;
  return ["export LC_ALL=C", `${DOCKER} update --cpus ${limits.cpus} --memory ${memory} --memory-swap ${memory} ${container(id)}`, ""].join("\n");
}
const projectFilter = (compose) => `label=com.docker.compose.project=${compose}`;
function projectScript(plan) {
  return [
    "export LC_ALL=C",
    `D='${DOCKER}'`,
    `data=$(realpath -m -- ${shellPath(plan.dataDir)} 2>/dev/null) && [ -n "$data" ] || exit 1`,
    `p=pf-station-$(printf '%s' "$data" | sha256sum | cut -c1-24)`,
    `printf '@pf\\tproject\\t%s\\n' "$p"`,
    `f=${projectFilter("$p")}`,
    'c=$($D ps -aq --filter "$f") && n=$($D network ls -q --filter "$f") && v=$($D volume ls -q --filter "$f") || exit 1',
    `if [ -z "$c$n$v" ]; then printf '@pf\\tabsent\\t1\\n'; fi`,
    ""
  ].join("\n");
}
function cleanupScript(compose) {
  if (!project.test(compose)) throw new TypeError("Not a host project.");
  return [
    "export LC_ALL=C",
    `D='${DOCKER}'`,
    `f=${projectFilter(compose)}`,
    "round=0",
    "while :; do",
    '  c=$($D ps -aq --filter "$f") && n=$($D network ls -q --filter "$f") && v=$($D volume ls -q --filter "$f") || exit 1',
    '  [ -n "$c$n$v" ] || break',
    '  [ "$round" -lt 5 ] || exit 1',
    "  round=$((round + 1))",
    '  [ -z "$c" ] || $D rm --force $c >/dev/null 2>&1',
    '  [ -z "$n" ] || $D network rm $n >/dev/null 2>&1',
    '  [ -z "$v" ] || $D volume rm $v >/dev/null 2>&1',
    "  sleep 1",
    "done",
    `[ "$round" = 0 ] || printf 'Removed what the cancelled install had created in Docker (Compose project %s); the directories were kept.\\n' ${compose}`,
    ""
  ].join("\n");
}
const CADDY_ROOT = "/data/caddy/pki/authorities/local/root.crt";
function caScript(where) {
  let name;
  if ("project" in where) {
    if (!project.test(where.project)) throw new TypeError("Not a host project.");
    name = [`p=${where.project}`];
  } else {
    name = [
      `data=$(realpath -m -- ${shellPath(where.dataDir)} 2>/dev/null) && [ -n "$data" ] || exit 1`,
      `p=pf-station-$(printf '%s' "$data" | sha256sum | cut -c1-24)`
    ];
  }
  return [
    "export LC_ALL=C",
    `D='${DOCKER}'`,
    ...name,
    `c=$($D ps -q --filter ${projectFilter("$p")} --filter label=com.docker.compose.service=caddy 2>/dev/null | head -n 1)`,
    '[ -n "$c" ] || exit 3',
    `$D exec "$c" cat ${CADDY_ROOT}`,
    ""
  ].join("\n");
}
function authorizeScript(publicKey) {
  const dir = ROOT_AUTHORIZED_KEYS.slice(0, ROOT_AUTHORIZED_KEYS.lastIndexOf("/"));
  return [
    "export LC_ALL=C",
    `[ "$(id -u)" = 0 ] || { printf '@pf\\terror\\tnot-root\\n'; exit 3; }`,
    `{ ${authorizedKeyCommand(publicKey)}; } || exit 1`,
    `if command -v restorecon >/dev/null 2>&1; then restorecon -R ${dir} || true; fi`,
    ""
  ].join("\n");
}
function cancelScript(pgid) {
  if (!Number.isSafeInteger(pgid) || pgid < 2) throw new TypeError("Not a process group.");
  return `kill -INT -${pgid}
`;
}
function probeScript(plan) {
  const authority = `${plan.host}:${plan.port}`;
  const resolve = plan.host.startsWith("[") ? "" : `--resolve ${shellQuote(`${authority}:127.0.0.1`)} `;
  return [
    "export LC_ALL=C",
    `curl -${plan.scheme === "https" ? "k" : ""}sS -o /dev/null -w '%{http_code}' --max-time 10 ${resolve}${shellQuote(`${plan.scheme}://${authority}/api/web-auth`)} </dev/null 2>/dev/null`,
    ""
  ].join("\n");
}
function tunnelCommand(target, host, port) {
  const server = target.host.startsWith("[") ? target.host.slice(1, -1) : target.host;
  const login = `${target.user}@${server}`;
  return `ssh -N -L ${port}:${host}:${port}${target.port === 22 ? "" : ` -p ${target.port}`} ` + (/^[A-Za-z0-9._@:-]+$/.test(login) ? login : shellQuote(login));
}
function parseReport(lines) {
  const report = { values: /* @__PURE__ */ new Map(), hosts: [], tags: [] };
  for (const line of lines) {
    if (!line.startsWith(REMOTE_MARKER)) continue;
    const [key, ...rest] = line.slice(REMOTE_MARKER.length).split("	");
    if (key === "host") report.hosts.push(rest);
    else if (key === "tag") report.tags.push(rest);
    else if (!report.values.has(key)) report.values.set(key, rest.join("	"));
  }
  return report;
}
function json$1(text2) {
  if (!text2) return void 0;
  try {
    return JSON.parse(text2);
  } catch {
    return void 0;
  }
}
function dockerInfo(text2) {
  if (!text2) return void 0;
  const parts = text2.split("|");
  if (parts.length < 6) return void 0;
  const [os2, arch, version] = parts;
  const cgroup = parts.at(-1);
  const security = json$1(parts.at(-2));
  return {
    os: os2,
    arch,
    version,
    cgroup,
    root: parts.slice(3, -2).join("|"),
    security: Array.isArray(security) ? security.filter((item) => typeof item === "string") : []
  };
}
function os(report) {
  const text2 = Buffer.from((report.values.get("os") ?? "").replace(/\s+/g, ""), "base64").toString("utf8");
  return parseOsRelease(text2);
}
function count(text2) {
  return /^\d{1,15}$/.test(text2 ?? "") ? Number(text2) : 0;
}
function reportFacts(report) {
  const info = dockerInfo(report.values.get("info"));
  const compose = report.values.get("compose");
  return {
    system: os(report).name,
    cpus: count(report.values.get("cpus")),
    memoryMiB: Math.floor(count(report.values.get("memory")) / 1024),
    ...info?.version && { docker: info.version },
    ...compose && { compose: compose.replace(/^v/, "") }
  };
}
function savedAt(saved, origin) {
  return saved.find((row) => row.origin === origin) ?? saved.find((row) => httpsMove(row.origin, origin));
}
const states = { running: "running", restarting: "restarting" };
function hostTagVersion(tag) {
  const version = tag.startsWith(`${HOST_IMAGE_REPO}:`) ? `v${tag.slice(HOST_IMAGE_REPO.length + 1)}` : tag.startsWith(`${LEGACY_HOST_IMAGE}:`) ? tag.slice(LEGACY_HOST_IMAGE.length + 1) : "";
  return HOST_VERSION.test(version) ? version : void 0;
}
const healths = /* @__PURE__ */ new Set(["healthy", "unhealthy", "starting"]);
function reportHosts(report, appVersion, saved) {
  const tags = /* @__PURE__ */ new Map();
  for (const [id, list] of report.tags) {
    const value = json$1(list);
    const image = json$1(id);
    if (typeof image === "string" && Array.isArray(value)) tags.set(image, value.filter((tag) => typeof tag === "string"));
  }
  const hosts2 = [];
  const projects = /* @__PURE__ */ new Map();
  for (const fields of report.hosts) {
    if (fields.length !== 10) continue;
    const [id, name, workingDir, image, status, health, mounts, nanoCpus, memory, originEnv] = fields.map(json$1);
    const origin = typeof originEnv === "string" && originEnv.startsWith("PF_STATION_ORIGIN=") ? originEnv.slice(18) : "";
    const address = parseOrigin(origin);
    if (typeof id !== "string" || !containerId.test(id) || typeof name !== "string" || !project.test(name) || !address.ok || address.origin !== origin || !Array.isArray(mounts)) continue;
    const mount = (target) => mounts.find((item) => item?.Destination === target);
    const station = mount(stationTarget);
    if (!station) continue;
    const workspace = mount("/workspace");
    const bind = station.Type === "bind" && typeof station.Source === "string" && station.Source.endsWith("/station");
    const dataDir = bind ? station.Source.slice(0, -"/station".length) : typeof workingDir === "string" ? workingDir.replace(/\/\.pf-station$/, "") : "";
    if (!dataDir) continue;
    const version = (tags.get(typeof image === "string" ? image : "") ?? []).map(hostTagVersion).find(Boolean);
    const savedId = savedAt(saved, origin)?.id;
    hosts2.push({
      container: id,
      origin,
      dataDir,
      ...bind && workspace?.Type === "bind" && typeof workspace.Source === "string" && { workspaceDir: workspace.Source },
      storage: bind ? "directories" : "volumes",
      state: states[typeof status === "string" ? status : ""] ?? "stopped",
      ...typeof health === "string" && healths.has(health) && { health },
      ...version && { version },
      compare: appVersion ? compareHostVersions(version, appVersion) : "unknown",
      // Compose stores CPUs with a rounding error (22 → 22000001024 NanoCpus): read to 0.01 CPU.
      ...typeof nanoCpus === "number" && nanoCpus > 0 && { cpus: Math.round(nanoCpus / 1e7) / 100 },
      ...typeof memory === "number" && memory > 0 && { memoryMiB: Math.floor(memory / 1048576) },
      ...savedId && { savedId }
    });
    projects.set(id, name);
  }
  hosts2.sort((a, b) => a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0);
  return { hosts: hosts2, projects };
}
const gib = 1024 * 1024;
const freeText = (kib) => memoryText(Math.floor(kib / 1024));
function precheckResult(report, input, saved) {
  const value = (key) => report.values.get(key);
  const facts = reportFacts(report);
  const checks = [];
  const fail2 = (id, message, fix, extra) => checks.push({ id, status: "fail", message, ...fix && { fix }, ...extra });
  if (value("uid") !== "0") {
    fail2("root", checkCopy.root.fail);
    return { checks, facts, hosts: [], projects: /* @__PURE__ */ new Map() };
  }
  checks.push({ id: "root", status: "pass", message: checkCopy.root.pass });
  const release2 = os(report);
  const family = osFamily(release2);
  const familyFix = (fix) => family === "other" ? void 0 : fix[family];
  const [kernel = "", arch = ""] = (value("uname") ?? "").split(" ");
  if (kernel === "Linux" && arch === "x86_64") {
    checks.push({ id: "os", status: "pass", message: checkCopy.os.pass(facts.system, facts.cpus, memoryText(facts.memoryMiB)) });
  } else fail2("os", checkCopy.os.fail(kernel || "?", arch || "?"));
  if (count(value("bash")) < 4) fail2("bash", checkCopy.bash.fail, familyFix(checkCopy.bash.fix));
  const missing = (value("missing") ?? "").trim().split(/\s+/).filter(Boolean);
  if (missing.length) fail2("tools", checkCopy.tools.fail([...new Set(missing)].join("、")), familyFix(checkCopy.tools.fix));
  const docker2 = value("docker") ?? "";
  const replace = checkCopy.docker.replace;
  let dockerInstall;
  let info;
  if (!docker2) {
    if (value("snap") === "1") fail2("docker", `${checkCopy.docker.snap}${replace}`);
    else {
      dockerInstall = dockerInstallOffer(release2, value("systemd") === "1");
      if (dockerInstall.auto) fail2("docker", checkCopy.docker.missingAuto, void 0, { action: "install-docker" });
      else fail2("docker", checkCopy.docker.missing);
    }
  } else if (/podman/i.test(value("dockerversion") ?? "")) fail2("docker", `${checkCopy.docker.podman}${replace}`);
  else if (docker2.startsWith("/snap/")) fail2("docker", `${checkCopy.docker.snap}${replace}`);
  else {
    info = dockerInfo(value("info"));
    if (!info) {
      if (value("socket") !== "1" && value("rootless") === "1") fail2("docker", `${checkCopy.docker.rootless}${replace}`);
      else {
        const client = /\d+\.\d+\.\d+/.exec(value("dockerversion") ?? "")?.[0];
        if (client) checks.push({ id: "docker", status: "pass", message: checkCopy.docker.pass(client) });
        fail2("docker-service", checkCopy.dockerService.fail, checkCopy.dockerService.fix);
      }
    } else if (info.security.some((option) => option.includes("name=rootless"))) {
      fail2("docker", `${checkCopy.docker.rootless}${replace}`);
      info = void 0;
    } else {
      checks.push({ id: "docker", status: "pass", message: checkCopy.docker.pass(info.version) });
      if (info.os !== "linux" || info.arch !== "x86_64" && info.arch !== "amd64") fail2("engine", checkCopy.engine.fail);
      const compose = value("compose");
      const major = /^v?(\d+)\./.exec(compose ?? "")?.[1];
      if (compose && major && Number(major) >= 2) checks.push({ id: "compose", status: "pass", message: checkCopy.compose.pass(compose.replace(/^v/, "")) });
      else fail2("compose", checkCopy.compose.fail, familyFix(checkCopy.compose.fix));
    }
  }
  const found = info ? reportHosts(report, input.source?.version, saved) : { hosts: [], projects: /* @__PURE__ */ new Map() };
  const port = input.plan.port;
  const own = value("project");
  const target = own ? found.hosts.find((host) => found.projects.get(host.container) === own) : void 0;
  const hostPort = (host) => {
    const address = parseOrigin(host.origin);
    return address.ok ? address.port : void 0;
  };
  const portHost = found.hosts.find((host) => host !== target && hostPort(host) === port);
  const suggestion = () => {
    if (value("noss") === "1") return {};
    const taken = /* @__PURE__ */ new Set([...(value("listening") ?? "").split(/\s+/).filter(Boolean).map(Number), ...found.hosts.map(hostPort)]);
    for (let next = port + 1; next <= Math.min(port + 100, 65535); next++) if (!taken.has(next)) return { action: "use-port", port: next };
    return {};
  };
  if (portHost) fail2("port", checkCopy.port.takenHost(port, portHost.dataDir), checkCopy.port.fix(port), suggestion());
  else if (value("noss") === "1") checks.push({ id: "port", status: "warn", message: checkCopy.port.unchecked(port) });
  else {
    const listener = value("port") ?? "";
    const [ownerProject = "", ownerName = ""] = (value("portowner") ?? "").split("|");
    if (!listener && !ownerProject && !ownerName) checks.push({ id: "port", status: "pass", message: checkCopy.port.pass(port) });
    else if (ownerProject && ownerProject === own) checks.push({ id: "port", status: "pass", message: checkCopy.port.reuse(port) });
    else if (project.test(ownerProject)) {
      const other = found.hosts.find((host) => found.projects.get(host.container) === ownerProject);
      fail2("port", checkCopy.port.takenHost(port, other?.dataDir ?? ownerProject), checkCopy.port.fix(port), suggestion());
    } else {
      const process2 = /users:\(\("([^"]+)"/.exec(listener)?.[1];
      fail2("port", checkCopy.port.taken(port, ownerName || process2 || "?"), checkCopy.port.fix(port), suggestion());
    }
  }
  const disks = [];
  const disk = (path, key, failBelow) => {
    const kib = value(key);
    if (path && kib && /^\d+$/.test(kib)) disks.push({ path, kib: Number(kib), failBelow });
  };
  disk(info?.root, "diskroot", 2 * gib);
  disk(value("data"), "diskdata", gib);
  disk(value("workspace"), "diskworkspace", gib);
  const short = disks.find((item) => item.kib < item.failBelow) ?? disks.find((item) => item.kib < 5 * gib);
  if (short && short.kib < short.failBelow) fail2("disk", checkCopy.disk.fail(short.path, freeText(short.kib)), checkCopy.disk.fix);
  else if (short) checks.push({ id: "disk", status: "warn", message: checkCopy.disk.warn(short.path, freeText(short.kib)) });
  else if (disks.length) checks.push({ id: "disk", status: "pass", message: checkCopy.disk.pass(freeText(disks[0].kib)) });
  const overlap = overlapCheck(value("data"), value("workspace"), found.hosts.filter((host) => host !== target));
  if (overlap) checks.push(overlap);
  else checks.push(...dirsChecks(value("uid") ?? "0", value("data"), value("workspace"), value("dirdata"), value("dirstation"), value("dirworkspace")));
  const download = value("download");
  if (download !== void 0 && download !== "0" && input.source) fail2("download", checkCopy.download.fail(new URL(input.source.url).host));
  if (info && value("selinux") === "Enforcing" && info.security.some((option) => option.includes("name=selinux"))) {
    checks.push({
      id: "selinux",
      status: "warn",
      message: checkCopy.selinux.warn,
      fix: checkCopy.selinux.fix(shellQuote(value("data") ?? ""), shellQuote(value("workspace") ?? ""))
    });
  }
  if (info && info.cgroup !== "2") checks.push({ id: "cgroup", status: "warn", message: checkCopy.cgroup.warn });
  return { checks, facts, hosts: found.hosts, projects: found.projects, ...dockerInstall && { dockerInstall }, ...target && { target: target.container } };
}
function overlapCheck(data, workspace, others) {
  const inside = (a, b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  for (const [kind, dir] of [["数据目录", data], ["工作空间目录", workspace]]) {
    if (!dir) continue;
    const other = others.find((host) => [host.dataDir, host.workspaceDir].some((own) => own && inside(dir, own)));
    if (other) return { id: "dirs", status: "fail", message: checkCopy.dirs.overlap(kind, dir, other.origin) };
  }
}
function dirsChecks(login, data, workspace, dataInfo, stationInfo, workspaceInfo) {
  if (!data || !workspace) return [];
  const copy2 = checkCopy.dirs;
  const fail2 = (message, fix) => [{ id: "dirs", status: "fail", message, ...fix && { fix } }];
  const parse2 = (text2 = "") => {
    const [kind, uid2, mode, full] = text2.split(" ");
    return { kind, uid: uid2, mode, empty: full === "0" };
  };
  const d = parse2(dataInfo);
  if (d.kind === "readonly") return fail2(copy2.parent(data));
  if (d.kind === "other" || d.kind === "dir" && (d.uid !== "0" || d.mode !== "700")) return fail2(copy2.data(data), copy2.dataFix(shellQuote(data)));
  const s = parse2(stationInfo);
  if (s.kind === "other") return fail2(copy2.station(`${data}/station`));
  const w = parse2(workspaceInfo);
  if (w.kind === "readonly") return fail2(copy2.parent(workspace));
  if (w.kind === "other") return fail2(copy2.workspace(workspace));
  const user = checkCopy.user;
  const handOver = s.kind === "dir" && !s.empty && s.uid !== login ? user.handOver : "";
  return [
    { id: "dirs", status: "pass", message: copy2.pass },
    { id: "user", status: "pass", message: `${user.login(login)}${handOver}` }
  ];
}
const ansi = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
function logLine(line, secret) {
  let text2 = line.replace(ansi, "");
  text2 = text2.slice(text2.lastIndexOf("\r") + 1).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
  return secret ? text2.split(secret).join("••••") : text2;
}
const attemptId = /^[A-Za-z0-9_-]{16,64}$/;
const jobOwner = 0;
const failure$2 = (code, extra = {}) => ({ ok: false, code, message: sshCopy$1.fail[code], ...extra });
const timedOut = () => failure$2("timeout", { message: sshCopy$1.commandTimeout });
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.());
const newId = () => node_crypto.randomBytes(8).toString("hex");
function dropOnAbort(signal, connection) {
  const drop = () => connection.destroy();
  signal.addEventListener("abort", drop, { once: true });
  void connection.closed.then(() => signal.removeEventListener("abort", drop));
}
function planOf(value) {
  const plan = record$1(value);
  return {
    scheme: plan.scheme,
    host: plan.host,
    port: plan.port,
    dataDir: plan.dataDir,
    workspaceDir: plan.workspaceDir,
    ...plan.cpus !== void 0 && { cpus: plan.cpus },
    ...plan.memoryMiB !== void 0 && { memoryMiB: plan.memoryMiB },
    ...plan.aihub === true && { aihub: true }
  };
}
async function macOwnerName() {
  return (await macOwner().catch(() => void 0))?.name;
}
function savedInstall(plan) {
  return {
    scheme: plan.scheme,
    host: plan.host,
    port: plan.port,
    dataDir: normalizeInstallPath(plan.dataDir),
    workspaceDir: normalizeInstallPath(plan.workspaceDir)
  };
}
function planOrigin(plan) {
  const parsed = parseOrigin(`${plan.scheme}://${plan.host}:${plan.port}`);
  return parsed.ok ? parsed.origin : "";
}
class RemoteInstaller {
  sessions = /* @__PURE__ */ new Map();
  runs = /* @__PURE__ */ new Map();
  /** Logins still running, by the page's attempt id. */
  attempts = /* @__PURE__ */ new Map();
  store;
  deps;
  jobs;
  aihub;
  constructor(deps) {
    this.deps = deps;
    this.jobs = new ImageUpgradeJobs((host, job) => deps.notifyImageUpgrade?.(host, job));
    this.aihub = new AihubUpgrader({
      target: async (aihub) => (await (await this.sshStore()).aihubTargets())[aihub],
      login: (target) => this.appKeyLogin(target),
      source: async (arch) => deps.aihubSource ? deps.aihubSource(arch) : null,
      notify: (aihub, job) => deps.notifyAihubUpgrade?.(aihub, job)
    });
  }
  /** A run's event: to its job, or to the page that started it. */
  send(run, event) {
    if (run.sink) run.sink(event);
    else this.deps.emit(run.owner, event);
  }
  ssh() {
    return Promise.resolve().then(() => require("./ssh-session-ClSsDWSf.js"));
  }
  sshStore() {
    return this.store ??= Promise.resolve().then(() => require("./ssh-identity-DGc20dfZ.js")).then(({ SshStore: Store }) => new Store(this.deps.userData));
  }
  get running() {
    return this.runs.size > 0;
  }
  /** An image upgrade job runs (quitting would interrupt it). */
  get imageUpgradeRunning() {
    return this.jobs.running;
  }
  async identity() {
    const key = await (await this.sshStore()).appKey();
    return {
      publicKey: key.publicKey,
      fingerprint: key.fingerprint,
      appendCommand: authorizedKeyCommand(key.publicKey),
      ...key.regenerated && { regenerated: true }
    };
  }
  async targets() {
    return (await this.sshStore()).targets();
  }
  async forget(id) {
    await (await this.sshStore()).forgetTarget(id);
  }
  loginFailure(result, auth) {
    const { code, hostKey, knownHostKey } = result;
    if (code === "cancelled") return failure$2(code);
    if (code === "auth-rejected") {
      return auth === "key" ? failure$2(code, { message: sshCopy$1.keyNotOnServer }) : failure$2(code, { message: sshCopy$1.passwordRejected, field: "password" });
    }
    if (code === "unreachable" || code === "timeout") return failure$2(code, { field: "sshHost" });
    return failure$2(code, { ...hostKey && { hostKey }, ...knownHostKey && { knownHostKey } });
  }
  /**
   * Logs in to `target`; a key the user confirmed is remembered once the key exchange has passed. `signal` abandons it
   * ('cancelled'), and drops the connection if it aborts after the login.
   */
  async login(target, auth, trust, replace, signal) {
    const store = await this.sshStore();
    const { login } = await this.ssh();
    const known = await store.knownHost(target);
    const result = await login(target, auth, { known, trust, replace }, this.deps.login, signal);
    if (result.learn) await store.rememberHost(target, result.learn);
    if (result.ok && signal) {
      if (signal.aborted) {
        result.connection.destroy();
        return { ok: false, code: "cancelled" };
      }
      dropOnAbort(signal, result.connection);
    }
    return result;
  }
  /** A login to a saved target with the app key; its server key must be the remembered one. */
  async appKeyLogin(target) {
    const key = await (await this.sshStore()).appKey();
    const result = await this.login(target, { privateKey: key.privateKey });
    return result.ok ? { ok: true, connection: result.connection } : this.loginFailure(result, "key");
  }
  async keyLogin(session) {
    const key = await (await this.sshStore()).appKey();
    const result = await this.login(session.target, { privateKey: key.privateKey }, void 0, void 0, session.abort?.signal);
    return result.ok ? { ok: true, connection: result.connection } : this.loginFailure(result, "key");
  }
  /** Whether the page that opened `session` still has it: closeOwner and close drop it while a request awaits. */
  live(session) {
    return this.sessions.get(session.id) === session;
  }
  async withLogin(session, task) {
    const login = await this.keyLogin(session);
    if (!login.ok) return login;
    try {
      return this.live(session) ? await task(login.connection) : failure$2("cancelled");
    } finally {
      login.connection.end();
    }
  }
  /**
   * A request on `id` from `owner`, one at a time per session. Closing the session meanwhile aborts it: its login or
   * connection is dropped at once (whatever it ran on the server loses its channel) and it ends as 'cancelled'.
   */
  async request(owner, id, task) {
    const session = typeof id === "string" ? this.sessions.get(id) : void 0;
    if (!session || session.owner !== owner) return failure$2("not-found");
    if (session.busy) return failure$2("busy");
    session.busy = true;
    const abort = new AbortController();
    session.abort = abort;
    try {
      const result = await task(session);
      return abort.signal.aborted && result.ok === false ? failure$2("cancelled") : result;
    } catch (error) {
      if (abort.signal.aborted) return failure$2("cancelled");
      console.error("SSH request failed:", error.message);
      return failure$2("remote-failed");
    } finally {
      if (session.abort === abort) session.abort = void 0;
      if (!session.run) session.busy = false;
    }
  }
  /** Logs in; with the page's `attempt` id, close(owner, attempt) abandons the login while it runs. */
  async connect(owner, input) {
    const attempt = isRecord(input) && typeof input.attempt === "string" && attemptId.test(input.attempt) && !this.attempts.has(input.attempt) ? input.attempt : void 0;
    const abort = new AbortController();
    if (attempt) this.attempts.set(attempt, { owner, abort });
    try {
      const result = await this.openSession(owner, input, abort.signal);
      if (!abort.signal.aborted) return result;
      if (result.ok) this.sessions.delete(result.session);
      return failure$2("cancelled");
    } catch (error) {
      if (abort.signal.aborted) return failure$2("cancelled");
      console.error("SSH login failed:", error.message);
      return failure$2("remote-failed");
    } finally {
      if (attempt && this.attempts.get(attempt)?.abort === abort) this.attempts.delete(attempt);
    }
  }
  async openSession(owner, input, signal) {
    const value = record$1(input);
    const target = parseSshTarget({ host: value.host, port: value.port, user: value.user });
    if (!target.ok) return remoteIssueFailure(target);
    const authIssue = sshAuthIssue(value.auth);
    if (authIssue) return remoteIssueFailure(authIssue);
    const auth = value.auth;
    const trust = typeof value.trust === "string" ? value.trust : void 0;
    const replace = value.replace === true;
    const where = { host: target.host, port: target.port, user: target.user };
    const key = await (await this.sshStore()).appKey();
    const first = await this.login(where, auth.method === "key" ? { privateKey: key.privateKey } : { password: auth.password }, trust, replace, signal);
    if (!first.ok) return this.loginFailure(first, auth.method);
    let keyAdded = false;
    if (auth.method === "password") {
      const added = await this.authorize(first.connection, key).finally(() => first.connection.end());
      if (!added.ok) return added;
      const check = await this.login(where, { privateKey: key.privateKey }, void 0, void 0, signal);
      if (!check.ok) return check.code === "auth-rejected" ? failure$2("key-not-accepted") : this.loginFailure(check, "key");
      check.connection.end();
      keyAdded = true;
    } else first.connection.end();
    const idle = [...this.sessions.values()].filter((other) => other.owner === owner && !other.busy);
    for (const other of idle.slice(0, Math.max(0, idle.length - maxSessions + 1))) this.sessions.delete(other.id);
    const session = { id: newId(), owner, target: where, hostKey: first.hostKey, busy: false };
    this.sessions.set(session.id, session);
    return { ok: true, session: session.id, hostKey: first.hostKey, keyAdded };
  }
  async authorize(connection, key) {
    const result = await connection.run(authorizeScript(key.publicKey));
    if (result.stdout.some((line) => parseRemoteMarker(line)?.type === "error")) return failure$2("not-root");
    return result.code === 0 ? { ok: true } : failure$2("remote-failed");
  }
  /** Runs a short query on the server, within reportWait. */
  query(connection, script) {
    return connection.run(script, this.deps.reportWait ?? reportWait);
  }
  async report(connection, script) {
    const result = await this.query(connection, script);
    if (result.timedOut) return timedOut();
    if (result.lost) return failure$2("disconnected");
    return result.code === 0 ? parseReport(result.stdout) : failure$2("remote-failed");
  }
  async precheck(owner, id, plan) {
    const wanted = planOf(plan);
    const issue2 = installPlanIssue(wanted);
    if (issue2) return remoteIssueFailure(issue2);
    return this.request(owner, id, (session) => this.withLogin(session, async (connection) => {
      const source = await this.deps.installerSource() ?? void 0;
      const report = await this.report(connection, precheckScript({ plan: wanted, source }));
      if ("ok" in report) return report;
      const { projects, ...result } = precheckResult(report, { plan: wanted, source }, this.deps.saved());
      session.facts = result.facts;
      session.found = { hosts: result.hosts, projects };
      session.docker = result.dockerInstall ?? (report.values.get("docker") ? "present" : void 0);
      return { ok: true, ...result };
    }));
  }
  /** The facts and hosts of the session's server, fresh. */
  async found(session, connection) {
    const report = await this.report(connection, hostsScript());
    if ("ok" in report) return report;
    if (report.values.get("uid") !== "0") return failure$2("not-root");
    const source = await this.deps.installerSource();
    session.facts = reportFacts(report);
    session.found = reportHosts(report, source?.version, this.deps.saved());
    return { facts: session.facts, found: session.found };
  }
  async hosts(owner, id) {
    return this.request(owner, id, (session) => this.withLogin(session, async (connection) => {
      const found = await this.found(session, connection);
      return "ok" in found ? found : { ok: true, facts: found.facts, hosts: found.found.hosts };
    }));
  }
  /** The key of a station container found on the server; never logged, never sent to the page. */
  async readKey(connection, id) {
    const result = await this.query(connection, readKeyScript(id));
    if (result.timedOut) return timedOut();
    const line = result.stdout.find((text2) => text2.startsWith("PF_STATION_PASSWORD="));
    const key = line?.slice("PF_STATION_PASSWORD=".length);
    return result.code === 0 && key !== void 0 && !keyIssue(key) ? key : failure$2("remote-failed");
  }
  /**
   * The internal CA of a host's HTTPS front (caScript), checked to be one CA certificate: `tries` reads, retryDelay apart,
   * since Caddy writes it once it has started. Lines around the certificate (a shell's echo) are ignored.
   */
  async readCa(connection, where, tries = 1) {
    for (let attempt = 1; ; attempt++) {
      if (!connection.alive) return failure$2("disconnected");
      const result = await this.query(connection, caScript(where));
      if (result.timedOut) return timedOut();
      if (result.lost) return failure$2("disconnected");
      const begin = result.stdout.findIndex((line) => line.trim() === "-----BEGIN CERTIFICATE-----");
      const end = result.stdout.findLastIndex((line) => line.trim() === "-----END CERTIFICATE-----");
      const ca = result.code === 0 && begin >= 0 && end > begin ? hostCa(result.stdout.slice(begin, end + 1).join("\n")) : void 0;
      if (ca) return ca;
      if (attempt >= tries) return failure$2("remote-failed", { message: installerCopy.noCa, fix: installerCopy.noCaFix });
      await delay(this.deps.retryDelay ?? 5e3);
    }
  }
  /**
   * Adds the host (or gives a saved one the key) and opens it, unless `open` is false; remembers the SSH target for the
   * settings. An HTTPS host's `ca` goes with it. A saved HTTP host the installer moved to this address moves with it.
   */
  async open(session, input, open = true) {
    const saved = savedAt(this.deps.saved(), input.origin);
    let result;
    if (saved) {
      const moved = saved.origin !== input.origin ? { origin: input.origin } : {};
      const updated = await this.deps.updateHost(saved.id, { key: input.key, ...moved, ...input.ca && { ca: input.ca } }, { open });
      result = updated.ok ? { ok: true, id: saved.id } : updated;
    } else result = await this.deps.addHost(input, { open });
    if (result.ok) {
      await (await this.sshStore()).saveTarget(result.id, session.target).catch((error) => console.error("Cannot save the SSH target:", error.message));
    }
    return result;
  }
  existing(session, id) {
    return typeof id === "string" ? session.found?.hosts.find((host) => host.container === id) : void 0;
  }
  async connectExisting(owner, id, input) {
    const { container: wanted, name } = record$1(input);
    return this.request(owner, id, (session) => this.withLogin(session, (connection) => this.connectFound(session, connection, wanted, name)));
  }
  async connectFound(session, connection, wanted, name) {
    const found = await this.found(session, connection);
    if ("ok" in found) return found;
    if (!this.live(session)) return failure$2("cancelled");
    const host = this.existing(session, wanted);
    if (!host) return failure$2("remote-failed");
    if (host.state !== "running" || host.health && host.health !== "healthy") {
      const health = host.health ? `，${existingCopy.health[host.health]}` : "";
      return failure$2("remote-failed", { message: `${existingCopy.state[host.state]}${health}` });
    }
    const key = await this.readKey(connection, host.container);
    if (typeof key !== "string") return key;
    if (!this.live(session)) return failure$2("cancelled");
    const address = parseOrigin(host.origin);
    const install = address.ok && host.workspaceDir && !installAddressIssue(address, address.port) && !installPathIssue(host.dataDir, host.workspaceDir) ? { scheme: address.scheme, host: address.host, port: address.port, dataDir: host.dataDir, workspaceDir: host.workspaceDir } : void 0;
    const compose = found.found.projects.get(host.container);
    const ca = address.ok && address.scheme === "https" && compose ? await this.readCa(connection, { project: compose }) : void 0;
    if (ca && "ok" in ca && ca.code !== "remote-failed") return ca;
    if (!this.live(session)) return failure$2("cancelled");
    const opened = await this.open(session, {
      name: typeof name === "string" ? name : "",
      origin: host.origin,
      key,
      ...install && { install },
      ...ca && !("ok" in ca) && { ca: ca.pem }
    });
    if (opened.ok) this.sessions.delete(session.id);
    if (opened.ok || opened.code !== "unreachable" && opened.code !== "timeout") return opened;
    if (address.ok && loopbackHost(address.host)) {
      return failure$2("unreachable", { message: installerCopy.loopbackOnly(host.origin), fix: tunnelCommand(session.target, address.host, address.port) });
    }
    return this.unreachable(session, connection, host.origin, true);
  }
  async startExisting(owner, id, input) {
    const { container: wanted, name } = record$1(input);
    return this.request(owner, id, (session) => this.withLogin(session, async (connection) => {
      const found = await this.found(session, connection);
      if ("ok" in found) return found;
      const host = this.existing(session, wanted);
      const compose = host && found.found.projects.get(host.container);
      if (!host || !compose) return failure$2("remote-failed");
      const started = await connection.run(startScript(host.container, compose));
      if (started.lost) return failure$2("disconnected");
      if (started.code !== 0) {
        return failure$2("remote-failed", { message: installerCopy.noResponse, fix: installerCopy.noResponseFix(host.container) });
      }
      if (!this.live(session)) return failure$2("cancelled");
      return this.connectFound(session, connection, wanted, name);
    }));
  }
  async updateResources(owner, id, input) {
    const { container: wanted, cpus, memoryMiB } = record$1(input);
    const limits = { cpus: cpus ?? Number.NaN, memoryMiB: memoryMiB ?? Number.NaN };
    const formIssue = resourceIssue(limits);
    if (formIssue) return remoteIssueFailure(formIssue);
    return this.request(owner, id, (session) => this.withLogin(session, async (connection) => {
      const found = await this.found(session, connection);
      if ("ok" in found) return found;
      const issue2 = resourceIssue(limits, { cpus: found.facts.cpus, memoryMiB: found.facts.memoryMiB });
      if (issue2) return remoteIssueFailure(issue2);
      const host = this.existing(session, wanted);
      if (!host) return failure$2("remote-failed");
      const result = await this.query(connection, updateScript(host.container, { cpus, memoryMiB }));
      if (result.timedOut) return timedOut();
      if (result.lost) return failure$2("disconnected", { message: resourcesCopy.lost });
      if (result.code === 0) return { ok: true };
      const lines = result.stderr.map((line) => logLine(line)).filter((line) => line.trim()).slice(-20);
      const reason = lines.at(-1);
      return failure$2("remote-failed", reason ? { message: `${sshCopy$1.fail["remote-failed"]}${reason}`, detail: lines.join("\n") } : {});
    }));
  }
  /**
   * Starts the image upgrade job of the saved host `id` (owner 2026-12-03; a job since IMGUPD2), or attaches to the one
   * running for it. Refused at once: an id that is no remote host's, or a host without a saved SSH target. Everything
   * after that (the login, the channel, the container, the run) is the job's and ends in its outcome.
   */
  async startImageUpgrade(id) {
    if (typeof id !== "string" || !/^r-[0-9a-f]{16}$/.test(id)) return failure$2("invalid");
    const running = this.jobs.get(id);
    if (running && !running.result) return { ok: true, job: running, attached: true };
    const host = this.deps.saved().find((row) => row.id === id);
    const target = host && (await this.targets())[id];
    if (!host || !target) return failure$2("not-found", { message: WORKSTATION_COPY.fail.notFound });
    return { ok: true, ...this.jobs.start(id, (sink) => this.upgradeImage(host, target, sink)) };
  }
  /** The shared AIHubs' saved SSH targets, by AIHub address. */
  async aihubTargets() {
    return (await this.sshStore()).aihubTargets();
  }
  /**
   * 「设置 SSH 登录…」 of a shared AIHub: saves the target of `owner`'s session `id` (connect logged in with the app key,
   * or put it on the server with the password, and remembered the server's key) for the AIHub at `aihub`.
   */
  async saveAihubTarget(owner, id, aihub) {
    const address = aihubAddress(aihub);
    if (!address) return failure$2("invalid");
    const session = typeof id === "string" ? this.sessions.get(id) : void 0;
    if (!session || session.owner !== owner) return failure$2("not-found");
    await (await this.sshStore()).saveAihubTarget(address, session.target);
    return { ok: true, target: { ...session.target } };
  }
  async forgetAihubTarget(aihub) {
    const address = aihubAddress(aihub);
    if (address) await (await this.sshStore()).forgetAihubTarget(address);
  }
  checkAihubUpgrade(aihub) {
    return this.aihub.check(aihub);
  }
  startAihubUpgrade(aihub, input) {
    return this.aihub.start(aihub, input);
  }
  aihubUpgradeJob(aihub) {
    return this.aihub.job(aihub);
  }
  dismissAihubUpgrade(aihub) {
    return this.aihub.dismiss(aihub);
  }
  imageUpgradeJob(id) {
    return typeof id === "string" ? this.jobs.get(id) : null;
  }
  dismissImageUpgrade(id) {
    return typeof id === "string" && this.jobs.dismiss(id);
  }
  /**
   * Reads the saved HTTPS host `id`'s internal CA again over its saved SSH target (RemoteInstall.fetchHostCa): its
   * station found by address, the caddy front of the same Compose project, then trustCa saves and applies it.
   */
  async fetchHostCa(owner, id) {
    if (typeof id !== "string" || !/^r-[0-9a-f]{16}$/.test(id)) return failure$2("invalid");
    const host = this.deps.saved().find((row) => row.id === id);
    const target = host && (await this.targets())[id];
    if (!host || !target || !this.deps.trustCa) return failure$2("not-found", { message: WORKSTATION_COPY.fail.notFound });
    if (!host.origin.startsWith("https://")) return failure$2("invalid", { message: installerCopy.caHttp });
    const session = { id: newId(), owner, target, hostKey: { algorithm: "", fingerprint: "" }, busy: true };
    this.sessions.set(session.id, session);
    try {
      return await this.withLogin(session, async (connection) => {
        const found = await this.found(session, connection);
        if ("ok" in found) return found;
        const station = found.found.hosts.find((item) => item.origin === host.origin);
        const compose = station && found.found.projects.get(station.container);
        if (!compose) return failure$2("remote-failed", { message: WORKSTATION_COPY.fail.notFound });
        const ca = await this.readCa(connection, { project: compose });
        if ("ok" in ca) return ca;
        if (!this.live(session)) return failure$2("cancelled");
        const trusted = await this.deps.trustCa(host.id, ca.pem);
        return trusted.ok ? { ok: true, fingerprint: ca.fingerprint } : failure$2("remote-failed", { message: trusted.message });
      });
    } finally {
      this.sessions.delete(session.id);
    }
  }
  /**
   * The image upgrade of `host`, found on the server by its address: the channel's newest installer from its signed
   * envelope, checked by sha256 on the server, then install-workstation.sh --upgrade on the host's data directory with
   * the key read from its container on stdin. The installer keeps the address, port and workspace of the earlier
   * install. Resolves with the outcome, a refusal before the run included.
   */
  async upgradeImage(host, target, sink) {
    const session = { id: newId(), owner: jobOwner, target, hostKey: { algorithm: "", fingerprint: "" }, busy: true };
    this.sessions.set(session.id, session);
    try {
      const source = await (this.deps.latestInstallerSource ?? this.deps.installerSource)().catch(() => void 0);
      if (source === void 0) return failure$2("remote-failed", { message: installerCopy.noLatest });
      if (source === null) return failure$2("remote-failed", { message: WORKSTATION_COPY.image.noInstaller });
      const version = source.version.replace(/^v/, "");
      sink.version(version);
      const login = await this.keyLogin(session);
      if (!login.ok) return login;
      const { connection } = login;
      let ended;
      let handed = false;
      try {
        const found = await this.found(session, connection);
        if ("ok" in found) return found;
        const container2 = found.found.hosts.find((item) => item.origin === host.origin);
        if (!container2) return failure$2("remote-failed", { message: WORKSTATION_COPY.fail.notFound });
        const script = sshImageUpgradeScript({ installer: { url: source.url, sha256: source.sha256 }, dataDir: container2.dataDir });
        if (!script.ok) return failure$2("remote-failed");
        const secret = await this.readKey(connection, container2.container);
        if (typeof secret !== "string") return secret;
        if (!this.live(session)) return failure$2("cancelled");
        ended = new Promise((resolve) => {
          const forward = (event) => {
            if (event.type === "phase") sink.phase(event.phase);
            else if (event.type === "log") {
              if (event.stream === "out") sink.lines(event.lines);
            } else resolve(event.result);
          };
          void this.startRun(session, "image", script.script, connection, void 0, { secret, url: source.url, version }, forward).then((started) => {
            handed = started.ok;
            if (!started.ok) {
              connection.end();
              resolve(started);
            }
          });
        });
        const result = await ended;
        if (host.origin.startsWith("http://") && (result.ok || result.code !== "cancelled")) {
          const moved = await this.followMove(session, host, container2.dataDir).catch(() => void 0);
          if (moved) sink.moved(moved);
        }
        return result;
      } finally {
        if (!handed) connection.end();
      }
    } finally {
      this.sessions.delete(session.id);
    }
  }
  /**
   * After the image upgrade of the saved HTTP host `host`: its station, found again by data directory over a new login,
   * says where it is now. Moved by the installer to HTTPS on the same host and port (httpsMove), the front's CA is read
   * and the saved host follows (updateHost: the new address and CA, checked by a sign-in, its shown page opened there);
   * `error` says why it could not. Undefined when it did not move, or the server cannot be read to tell.
   */
  async followMove(session, host, dataDir) {
    const login = await this.keyLogin(session);
    if (!login.ok) return void 0;
    const { connection } = login;
    try {
      const found = await this.found(session, connection);
      if ("ok" in found) return void 0;
      const station = found.found.hosts.find((item) => item.dataDir === dataDir);
      if (!station || !httpsMove(host.origin, station.origin)) return void 0;
      const compose = found.found.projects.get(station.container);
      const ca = compose ? await this.readCa(connection, { project: compose }, 3) : failure$2("remote-failed", { message: installerCopy.noCa });
      if ("ok" in ca) return { origin: station.origin, error: ca.message };
      const updated = await this.deps.updateHost(host.id, { origin: station.origin, ca: ca.pem }, { open: false });
      return updated.ok ? { origin: station.origin } : { origin: station.origin, error: updated.message };
    } finally {
      connection.end();
    }
  }
  async installDocker(owner, id, options) {
    const value = record$1(options);
    const wanted = { dataRoot: value.dataRoot, logMaxSize: value.logMaxSize, logMaxFile: value.logMaxFile };
    const script = dockerInstallScript(wanted);
    if (!script.ok) return remoteIssueFailure(script);
    return this.request(owner, id, async (session) => {
      if (session.docker === "present") return failure$2("docker-present");
      if (!session.docker?.auto) return failure$2("docker-unsupported");
      return this.startRun(session, "docker", script.script);
    });
  }
  async install(owner, id, input) {
    const value = record$1(input);
    const plan = planOf(value.plan);
    const planIssue = installPlanIssue(plan);
    if (planIssue) return remoteIssueFailure(planIssue);
    const origin = planOrigin(plan);
    const saved = this.deps.saved();
    const name = typeof value.name === "string" ? value.name.trim() : "";
    if (!saved.some((row) => row.origin === origin)) {
      const issue2 = nameIssue(name, saved.map((row) => row.name));
      if (issue2) return remoteIssueFailure(issue2);
    }
    const key = record$1(value.key);
    if (key.kind === "new") {
      const issue2 = keyIssue(key.key);
      if (issue2) return remoteIssueFailure(issue2);
    } else if (key.kind !== "keep" || typeof key.container !== "string") return failure$2("invalid", { field: "key" });
    const source = await this.deps.installerSource();
    if (!source) return failure$2("remote-failed", { message: installerCopy.noSource });
    const aihubOwner = await (this.deps.aihubOwner ?? macOwnerName)().catch(() => void 0);
    const script = sshInstallScript({
      ...plan,
      installer: { url: source.url, sha256: source.sha256 },
      ...validAihubOwner(aihubOwner) && { aihubOwner }
    });
    if (!script.ok) return remoteIssueFailure(script);
    return this.request(owner, id, async (session) => {
      const login = await this.keyLogin(session);
      if (!login.ok) return login;
      const { connection } = login;
      let handed = false;
      try {
        if (!this.live(session)) return failure$2("cancelled");
        const found = await this.found(session, connection);
        if ("ok" in found) return found;
        const limits = resourceIssue(plan, { cpus: found.facts.cpus, memoryMiB: found.facts.memoryMiB });
        if (limits) return remoteIssueFailure(limits);
        let secret = key.key;
        if (key.kind === "keep") {
          const host = this.existing(session, key.container);
          if (!host) return failure$2("remote-failed");
          const kept = await this.readKey(connection, host.container);
          if (typeof kept !== "string") return kept;
          secret = kept;
        }
        if (!this.live(session)) return failure$2("cancelled");
        const planned = await this.plannedProject(connection, plan);
        if (!planned) return failure$2("remote-failed");
        const target = found.found.hosts.find((host) => found.found.projects.get(host.container) === planned.project);
        if (target && !(key.kind === "keep" && key.container === target.container) && value.replace !== target.container) {
          return failure$2("invalid", { message: existingCopy.target.unconfirmed });
        }
        const created = planned.absent ? planned.project : void 0;
        const started = await this.startRun(
          session,
          "host",
          script.script,
          connection,
          { secret, name, origin, plan, url: source.url, ...created && { created } }
        );
        handed = started.ok;
        return started;
      } finally {
        if (!handed) connection.end();
      }
    });
  }
  /**
   * Starts a run on its own connection; its progress and outcome go to the session's page. A page gone before the run
   * is registered (closeOwner stops only registered runs) gets none: the connection ends, the request is cancelled.
   */
  async startRun(session, kind, script, given, host, image, sink) {
    let connection = given;
    if (!connection) {
      const login = await this.keyLogin(session);
      if (!login.ok) return login;
      connection = login.connection;
    }
    if (!this.live(session)) {
      connection.end();
      return failure$2("cancelled");
    }
    let finish;
    const run = {
      id: newId(),
      owner: session.owner,
      kind,
      ...sink && { sink },
      session,
      connection,
      secret: host?.secret ?? image?.secret,
      cancelled: false,
      tail: [],
      pending: { out: [], err: [] },
      ended: new Promise((resolve) => {
        finish = resolve;
      })
    };
    let execution;
    let keyDue = false;
    let error;
    const sendKey = () => {
      execution.write(`${run.secret}
`);
      execution.end();
    };
    const line = (stream) => (text2) => {
      if (stream === "out" && text2.startsWith(REMOTE_MARKER)) {
        const marker2 = parseRemoteMarker(text2);
        if (marker2?.type === "pgid") run.pgid = marker2.pgid;
        else if (marker2?.type === "error") error = marker2.code;
        else if (marker2?.type === "phase") {
          run.phase = marker2.phase;
          this.flush(run);
          this.send(run, { run: run.id, kind, type: "phase", phase: marker2.phase });
          if ((kind === "host" || kind === "image") && marker2.phase === "install") {
            if (execution) sendKey();
            else keyDue = true;
          }
        }
        return;
      }
      this.log(run, stream, text2);
    };
    try {
      execution = await connection.exec(script, { stdout: line("out"), stderr: line("err") });
    } catch {
      connection.end();
      return failure$2("disconnected");
    }
    if (!this.live(session)) {
      connection.end();
      return failure$2("cancelled");
    }
    if (kind === "docker") execution.end();
    else if (keyDue) sendKey();
    session.run = run;
    this.runs.set(run.id, run);
    void execution.done.then(async (end) => {
      let result;
      try {
        result = kind === "docker" ? this.dockerResult(run, end, error) : kind === "image" ? this.imageResult(run, end, error, image) : await this.hostResult(run, end, error, host);
      } catch (thrown) {
        console.error("SSH run failed:", thrown.message);
        result = failure$2("remote-failed");
      }
      this.flush(run);
      run.connection.end();
      this.runs.delete(run.id);
      session.run = void 0;
      session.busy = false;
      if (kind === "host" && result.ok) this.sessions.delete(session.id);
      this.send(run, { run: run.id, kind, type: "done", result });
      finish();
    });
    return { ok: true, run: run.id };
  }
  log(run, stream, text2) {
    const shown = logLine(text2, run.secret);
    run.tail.push(shown);
    if (run.tail.length > logLines) run.tail.shift();
    run.pending[stream].push(shown);
    run.timer ??= setTimeout(() => this.flush(run), 100);
  }
  flush(run) {
    clearTimeout(run.timer);
    run.timer = void 0;
    for (const stream of ["out", "err"]) {
      const lines = run.pending[stream];
      if (!lines.length) continue;
      run.pending[stream] = [];
      this.send(run, { run: run.id, kind: run.kind, type: "log", stream, lines });
    }
  }
  ended(run, end, error) {
    if (error) return failure$2(error);
    if (end.code === 0) return void 0;
    if (run.cancelled) return failure$2("cancelled");
    if (end.lost) return failure$2("disconnected");
    return failure$2("remote-failed");
  }
  dockerResult(run, end, error) {
    const failed2 = this.ended(run, end, error);
    if (failed2) {
      if (failed2.code !== "remote-failed") return failed2;
      const last = run.tail.findLast((line) => line.trim());
      return last ? { ...failed2, message: `${failed2.message}${last}` } : failed2;
    }
    run.session.docker = "present";
    return { ok: true };
  }
  /**
   * An image upgrade's outcome: done, or why not with the installer's last lines as `detail` — exit 10 is 'rolled-back'
   * (the host runs its previous image again, still usable), a failed download names the channel host, any other
   * failure the installer's sentence.
   */
  imageResult(run, end, error, image) {
    const failed2 = this.ended(run, end, error);
    if (!failed2) return { ok: true, version: image.version };
    const lines = run.tail.filter((line) => line.trim()).slice(-20);
    const detail = lines.length ? { detail: lines.join("\n") } : {};
    if (failed2.code !== "remote-failed") return { ...failed2, ...detail };
    if (run.phase === "download") {
      const mismatch = run.tail.some((line) => /: FAILED$/.test(line.trim()));
      return failure$2("install-failed", { message: mismatch ? WORKSTATION_COPY.image.shaMismatch : checkCopy.download.fail(new URL(image.url).host), ...detail });
    }
    if (end.code === 10) return failure$2("rolled-back", detail);
    const known = installerError(run.tail);
    return failure$2("install-failed", { ...known ?? { message: WORKSTATION_COPY.image.failed }, ...detail });
  }
  async hostResult(run, end, error, host) {
    const failed2 = this.ended(run, end, error);
    if (failed2) {
      if (failed2.code === "cancelled" && host.created) await this.removeCreated(run, host.created);
      if (failed2.code !== "remote-failed") return failed2;
      if (run.phase === "download") return failure$2("install-failed", { message: checkCopy.download.fail(new URL(host.url).host) });
      if (end.code === 10) return failure$2("install-failed", { message: installerCopy.rolledBack });
      const known = installerError(run.tail);
      const last = run.tail.findLast((line) => line.trim());
      return failure$2("install-failed", known ?? (last ? { message: `${sshCopy$1.fail["install-failed"]}${last}` } : {}));
    }
    const printed = run.tail.map((line) => /^Workstation available at (\S+)\/app\/(?:\s|$)/.exec(line)?.[1]).findLast(Boolean);
    if (printed !== host.origin) {
      return failure$2("install-failed", { message: installerCopy.originMismatch(printed ?? "?", host.origin) });
    }
    this.deps.emit(run.owner, { run: run.id, kind: "host", type: "phase", phase: "verify" });
    let ca;
    if (host.plan.scheme === "https") {
      const read = await this.readCa(run.connection, host.plan, 3);
      if ("ok" in read) return read;
      ca = read.pem;
    }
    const draft = { name: host.name, origin: host.origin, key: host.secret, install: savedInstall(host.plan), ...ca && { ca } };
    const aihub = installerOutcome(run.tail).aihub;
    const open = !aihub || aihub.running;
    let opened;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await delay(this.deps.retryDelay ?? 5e3);
      if (attempt === 0) this.deps.emit(run.owner, { run: run.id, kind: "host", type: "phase", phase: "open" });
      opened = await this.open(run.session, draft, open);
      if (opened.ok || opened.code !== "unreachable" && opened.code !== "timeout") return opened;
    }
    return this.unreachable(run.session, run.connection, host.origin, false);
  }
  /**
   * The Mac cannot reach the host at `origin`: asks the server whether the host answers there. It does: a closed port
   * (with 对外访问 as the way around it when `remote`). It does not: the host's container logs to read.
   */
  async unreachable(session, connection, origin, remote) {
    const address = parseOrigin(origin);
    const probe2 = address.ok && connection.alive ? await connection.run(probeScript({ scheme: address.scheme, host: address.host, port: address.port })).catch(() => void 0) : void 0;
    const status = probe2?.stdout.at(-1)?.trim() ?? "";
    if (address.ok && /^[1-4]\d\d$/.test(status)) {
      const message = installerCopy.macUnreachable(origin, address.port);
      return failure$2("unreachable", { message: remote ? `${message}${installerCopy.remoteAccess}` : message, fix: installerCopy.macUnreachableFix(address.port) });
    }
    const found = connection.alive ? await this.found(session, connection).catch(() => void 0) : void 0;
    const station = found && !("ok" in found) ? found.found.hosts.find((item) => item.origin === origin)?.container : void 0;
    return failure$2("unreachable", { message: installerCopy.noResponse, ...station && { fix: installerCopy.noResponseFix(station) } });
  }
  /**
   * The Compose project a host install of `plan` uses, and whether Docker has nothing of it yet (`absent`: the install
   * creates it, and a cancel removes it; otherwise a reinstall, an upgrade, a host there before, which a cancel leaves
   * as it is). Undefined when that cannot be told.
   */
  async plannedProject(connection, plan) {
    const result = await this.query(connection, projectScript(plan)).catch(() => void 0);
    if (!result || result.code !== 0) return void 0;
    const report = parseReport(result.stdout);
    const name = report.values.get("project") ?? "";
    return project.test(name) ? { project: name, absent: report.values.get("absent") === "1" } : void 0;
  }
  /** After a cancel: removes the Compose project the run created (cleanupScript) over the run's connection. */
  async removeCreated(run, compose) {
    const result = run.connection.alive ? await run.connection.run(cleanupScript(compose)).catch(() => void 0) : void 0;
    for (const line of result?.stdout ?? []) this.log(run, "out", line);
    if (result?.code === 0) return;
    this.log(run, "err", `Could not remove what the cancelled install created in Docker. On the server: docker rm --force $(docker ps -aq --filter ${projectFilter(compose)})`);
  }
  /**
   * Ctrl-C to the run's process group over its own connection, once; this caller waits at most `wait` from now (the
   * Ctrl-C itself included: it may hang on a dead link), then the connection is dropped. Each caller waits its own
   * time: the quit's 5 s does not inherit an earlier cancel's cancelWait.
   */
  async stop(run, wait) {
    run.cancelled = true;
    if (!run.interrupted) {
      run.interrupted = true;
      if (run.pgid && run.connection.alive) void run.connection.run(cancelScript(run.pgid)).catch(() => void 0);
      else run.connection.end();
    }
    let late = true;
    await Promise.race([run.ended.then(() => {
      late = false;
    }), delay(wait)]);
    if (late) run.connection.destroy();
    await run.ended;
  }
  async cancel(owner, id) {
    const run = typeof id === "string" ? this.runs.get(id) : void 0;
    if (run && run.owner === owner) await this.stop(run, cancelWait);
  }
  /**
   * Ends the session `id`: its run gets Ctrl-C, or the request in flight is aborted. An `id` that is a login attempt
   * still running abandons that login.
   */
  async close(owner, id) {
    const attempt = typeof id === "string" ? this.attempts.get(id) : void 0;
    if (attempt && attempt.owner === owner) {
      this.attempts.delete(id);
      attempt.abort.abort();
      return;
    }
    const session = typeof id === "string" ? this.sessions.get(id) : void 0;
    if (!session || session.owner !== owner) return;
    this.sessions.delete(session.id);
    if (session.run) await this.stop(session.run, cancelWait);
    else session.abort?.abort();
  }
  /** The page went away: its logins are abandoned, its runs get Ctrl-C and its sessions end. */
  closeOwner(owner) {
    for (const [id, attempt] of [...this.attempts]) if (attempt.owner === owner) void this.close(owner, id);
    for (const session of [...this.sessions.values()]) if (session.owner === owner) void this.close(owner, session.id);
    for (const run of [...this.runs.values()]) if (run.owner === owner) void this.stop(run, cancelWait);
  }
  /** The app quits: Ctrl-C to every run, at most `wait` ms, then every connection is dropped. */
  async cancelAll(wait) {
    await Promise.all([...this.runs.values()].map((run) => this.stop(run, wait)));
  }
}
const REFUSED = "此页面无权管理主机。";
function registerRemoteInstall(host) {
  const pages = /* @__PURE__ */ new Map();
  const core = new RemoteInstaller({
    ...host,
    emit(owner, event) {
      const contents = pages.get(owner);
      if (contents && !contents.isDestroyed()) contents.send(CLIENT_REMOTE_INSTALL.event, event);
    },
    // Every host page that used the bridge (a reloaded one asks imageUpgradeJob again on its first call).
    notifyImageUpgrade(id, job) {
      for (const contents of pages.values()) if (!contents.isDestroyed()) contents.send(CLIENT_REMOTE_INSTALL.imageUpgradeEvent, id, job);
    },
    notifyAihubUpgrade(aihub, job) {
      for (const contents of pages.values()) if (!contents.isDestroyed()) contents.send(CLIENT_REMOTE_INSTALL.aihubUpgradeEvent, aihub, job);
    }
  });
  const channel = CLIENT_REMOTE_INSTALL;
  const handle = (name, shownOnly, task) => {
    host.ipc.handle(name, async (event, ...args) => {
      const from = host.quitting() ? void 0 : host.sender(event);
      if (!from || shownOnly && !from.shown) throw new Error(REFUSED);
      await host.ready;
      const contents = event.sender;
      if (!pages.has(contents.id)) {
        const id = contents.id;
        pages.set(id, contents);
        const gone = () => core.closeOwner(id);
        contents.on("did-navigate", gone);
        contents.once("destroyed", () => {
          pages.delete(id);
          gone();
        });
      }
      return task(contents.id, ...args);
    });
  };
  handle(channel.identity, false, () => core.identity());
  handle(channel.targets, false, () => core.targets());
  handle(channel.connect, true, (owner, input) => core.connect(owner, input));
  handle(channel.precheck, true, (owner, id, plan) => core.precheck(owner, id, plan));
  handle(channel.hosts, true, (owner, id) => core.hosts(owner, id));
  handle(channel.installDocker, true, (owner, id, options) => core.installDocker(owner, id, options));
  handle(channel.connectExisting, true, (owner, id, input) => core.connectExisting(owner, id, input));
  handle(channel.startExisting, true, (owner, id, input) => core.startExisting(owner, id, input));
  handle(channel.install, true, (owner, id, input) => core.install(owner, id, input));
  handle(channel.updateResources, true, (owner, id, input) => core.updateResources(owner, id, input));
  handle(channel.startImageUpgrade, true, (_owner, id) => core.startImageUpgrade(id));
  handle(channel.imageUpgradeJob, false, (_owner, id) => core.imageUpgradeJob(id));
  handle(channel.dismissImageUpgrade, false, (_owner, id) => {
    core.dismissImageUpgrade(id);
  });
  handle(channel.fetchHostCa, true, (owner, id) => core.fetchHostCa(owner, id));
  handle(channel.aihubTargets, false, () => core.aihubTargets());
  handle(channel.saveAihubTarget, true, (owner, id, aihub) => core.saveAihubTarget(owner, id, aihub));
  handle(channel.forgetAihubTarget, true, (_owner, aihub) => core.forgetAihubTarget(aihub));
  handle(channel.checkAihubUpgrade, true, (_owner, aihub) => core.checkAihubUpgrade(aihub));
  handle(channel.startAihubUpgrade, true, (_owner, aihub, input) => core.startAihubUpgrade(aihub, input));
  handle(channel.aihubUpgradeJob, false, (_owner, aihub) => core.aihubUpgradeJob(aihub));
  handle(channel.dismissAihubUpgrade, false, (_owner, aihub) => {
    core.dismissAihubUpgrade(aihub);
  });
  handle(channel.cancel, false, (owner, id) => core.cancel(owner, id));
  handle(channel.close, false, (owner, id) => core.close(owner, id));
  const quitGate = imageUpgradeQuitGate({
    running: () => core.imageUpgradeRunning,
    confirm: () => host.confirmQuit(),
    quit: () => host.app.quit()
  });
  host.app.on("before-quit", (event) => {
    if (quitGate.beforeQuit(event)) return;
    if (!core.running) return;
    event.preventDefault();
    void core.cancelAll(5e3).finally(() => host.app.quit());
  });
  return {
    targets: () => core.targets(),
    forget: (id) => core.forget(id).catch((error) => console.error("Cannot drop the SSH target:", error.message)),
    quitHeld: () => quitGate.holding()
  };
}
const KIRI_CONTAINER = "polyforge-kiri-workstation";
const ENGINE_IDS = ["docker-desktop", "docker", "orbstack", "colima"];
const ENGINE_SOCKETS = (home) => ({
  "docker-desktop": node_path.join(home, ".docker/run/docker.sock"),
  docker: "/var/run/docker.sock",
  orbstack: node_path.join(home, ".orbstack/run/docker.sock"),
  colima: node_path.join(home, ".colima/default/docker.sock")
});
const PUMP_DELAYS = [1e3, 2e3, 4e3, 8e3, 15e3, 3e4];
const ACTIVE = /* @__PURE__ */ new Set(["transferring", "waiting-pump", "reconnecting"]);
const CONTAINER_ID = /^[0-9a-f]{64}$/;
const jobId = /^[0-9a-f]{16}$/;
const shaPattern = /^[0-9a-f]{64}$/;
const MANIFEST_HEAD = 256 * 1024;
const MANIFEST_MAX = 16 * 1024 * 1024;
const HEAD_READS = 4;
const PS_FORMAT = '{"ID":{{json .ID}},"Names":{{json .Names}},"Image":{{json .Image}},"State":{{json .State}},"Labels":{{json .Labels}}}';
const FIND_LIMIT = 50;
const refuse$1 = () => {
  throw new Error(REFUSED);
};
const failure$1 = (code, extra = {}) => ({ ok: false, code, ...extra });
const lastLine = (text2) => text2.split("\n").map((line) => line.trim()).filter(Boolean).at(-1);
function packagePath(value) {
  return typeof value === "string" && value.length <= 4096 && /^\/[^\0\r\n]*\.tar\.gz$/.test(value) && !/(^|\/)\.\.(\/|$)/.test(value);
}
function partPathOf(value, id) {
  if (typeof value !== "string" || value.length > 4096 || /(^|\/)\.\.(\/|$)/.test(value)) return void 0;
  return /^\/[^\0\r\n'"\\]*\/v02-import\/\.part-([0-9a-f]{16})$/.exec(value)?.[1] === id ? value : void 0;
}
function pumpJob(value, id) {
  if (!isRecord(value) || value.id !== id || !ACTIVE.has(value.status)) return void 0;
  const { source, progress, partPath } = value;
  const size = isRecord(value.package) ? value.package.size : void 0;
  const received = isRecord(progress) ? progress.received : void 0;
  const part = partPathOf(partPath, id);
  if (!isRecord(source) || source.kind !== "mac-local" || !part) return void 0;
  if (!Number.isSafeInteger(size) || !Number.isSafeInteger(received) || received < 0) return void 0;
  return { size, received, partPath: part };
}
function parseContainers(stdout) {
  const containers = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const id = row.ID;
    if (typeof id !== "string" || !CONTAINER_ID.test(id)) continue;
    const name = typeof row.Names === "string" ? row.Names.split(",")[0] : "";
    const image = typeof row.Image === "string" ? row.Image : "";
    const labels = typeof row.Labels === "string" ? row.Labels.split(",") : [];
    const service = labels.find((label) => label.startsWith("com.docker.compose.service="))?.slice("com.docker.compose.service=".length) ?? "";
    containers.push({
      id,
      name,
      image,
      state: typeof row.State === "string" ? row.State : "",
      candidate: service.startsWith("workstation") || /polyforge|workstation/i.test(image)
    });
  }
  return containers;
}
function parsePackages(stdout) {
  const packages = [];
  for (const line of stdout.split("\n")) {
    const [size, mtime, sha, path, ...rest] = line.split("	");
    if (rest.length || !/^\d+$/.test(size ?? "") || !/^\d+$/.test(mtime ?? "") || !packagePath(path)) continue;
    const sha2562 = sha?.slice(0, 64);
    packages.push({ path, size: Number(size), mtime: Number(mtime) * 1e3, ...sha2562 && shaPattern.test(sha2562) && { sha256: sha2562 } });
  }
  return packages;
}
const FIND_SCRIPT = `set -- $(for d in "$@"; do [ -d "$d" ] && printf '%s\\n' "$d"; done)
[ $# -gt 0 ] || exit 0
if command -v timeout >/dev/null 2>&1; then t='timeout 20'; else t=''; fi
$t find "$@" ${PACKAGE_FIND} 2>/dev/null | head -n ${FIND_LIMIT} | while IFS= read -r f; do
  s=$(stat -c '%s %Y' -- "$f" 2>/dev/null) || continue
  h=$(head -c 64 -- "$f.sha256" 2>/dev/null)
  printf '%s\\t%s\\t%s\\t%s\\n' "\${s% *}" "\${s#* }" "$h" "$f"
done
`;
const tarString = (block, start, length) => block.subarray(start, start + length).toString("utf8").replace(/\0.*$/s, "");
function tarNumber(block, start, length) {
  if (block[start] & 128) {
    let value = block[start] & 127;
    for (let index = start + 1; index < start + length; index++) value = value * 256 + block[index];
    return value;
  }
  return parseInt(tarString(block, start, length).trim() || "0", 8);
}
const padded = (size) => size + (512 - size % 512) % 512;
async function* tarFile(input, skip = 0, header) {
  const source = input[Symbol.asyncIterator]();
  try {
    yield* tarBody(source, skip, header);
  } finally {
    await source.return?.();
  }
}
async function* tarBody(source, skip, header) {
  let pending = Buffer.alloc(0);
  const take = async (bytes) => {
    while (pending.length < bytes) {
      const next = await source.next();
      if (next.done) return void 0;
      pending = Buffer.concat([pending, next.value]);
    }
    const taken = pending.subarray(0, bytes);
    pending = pending.subarray(bytes);
    return taken;
  };
  let paxSize;
  for (; ; ) {
    const block = await take(512);
    if (!block || block.every((byte) => byte === 0)) return;
    const type = String.fromCharCode(block[156]);
    const size = tarNumber(block, 124, 12);
    if (type !== "0" && type !== "\0" && type !== "7") {
      const data = await take(padded(size));
      if (!data) return;
      if (type === "x") {
        const record2 = /(?:^|\n)\d+ size=(\d+)\n/.exec(data.subarray(0, size).toString("utf8"));
        if (record2) paxSize = Number(record2[1]);
      }
      continue;
    }
    let left = paxSize ?? size;
    header?.({ size: left, mtime: tarNumber(block, 136, 12) });
    let skipping = Math.min(skip, left);
    left -= skipping;
    const emit = (chunk2) => {
      const dropped = Math.min(skipping, chunk2.length);
      skipping -= dropped;
      return chunk2.subarray(dropped);
    };
    let chunk = pending;
    pending = Buffer.alloc(0);
    for (; ; ) {
      if (chunk.length) {
        const kept = emit(chunk.subarray(0, Math.min(chunk.length, left + skipping)));
        if (kept.length) {
          left -= kept.length;
          yield kept;
        }
      }
      if (left <= 0 && skipping <= 0) return;
      const next = await source.next();
      if (next.done) return;
      chunk = next.value;
    }
  }
}
function readSummary(head, whole) {
  let inflated;
  try {
    inflated = node_zlib.gunzipSync(head, { finishFlush: node_zlib.constants.Z_SYNC_FLUSH });
  } catch {
    return "not-package";
  }
  const short = whole ? "not-package" : "more";
  let at = 0;
  let paxSize;
  for (let member = 0; member < 2; member++) {
    if (inflated.length < at + 512) return short;
    const block = inflated.subarray(at, at + 512);
    const size = tarNumber(block, 124, 12);
    if (String.fromCharCode(block[156]) === "x" && member === 0) {
      if (inflated.length < at + 512 + size) return short;
      const record2 = /(?:^|\n)\d+ size=(\d+)\n/.exec(inflated.subarray(at + 512, at + 512 + size).toString("utf8"));
      if (record2) paxSize = Number(record2[1]);
      at += 512 + padded(size);
      continue;
    }
    const name = tarString(block, 0, 100);
    const length = paxSize ?? size;
    if (name !== "manifest.json" && name !== "./manifest.json" || !Number.isSafeInteger(length)) return "not-package";
    if (inflated.length < at + 512 + length) return short;
    let doc;
    try {
      doc = JSON.parse(inflated.subarray(at + 512, at + 512 + length).toString("utf8"));
    } catch {
      return "not-package";
    }
    const summary = manifestSummary(doc);
    return summary ? { summary } : "not-package";
  }
  return "not-package";
}
function dockerEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(DOCKER_|NODE_|ELECTRON_)/.test(key)) delete env[key];
  return env;
}
class LocalMigration {
  deps;
  env;
  delays;
  runs = /* @__PURE__ */ new Map();
  constructor(deps) {
    this.deps = deps;
    this.env = deps.env ?? dockerEnv();
    this.delays = deps.delays ?? PUMP_DELAYS;
  }
  /**
   * `docker ARGS` with the bundled CLI (or `file` in `env`), `input` on its stdin: exit code (null for a signal or a
   * missing program), stdout bytes, stderr.
   */
  run(args, timeout = 15e3, input, file = this.deps.docker, env = this.env) {
    return new Promise((resolve) => {
      const child = node_child_process.execFile(file, args, { env, timeout, maxBuffer: 4 * 1024 * 1024, encoding: "buffer" }, (error, stdout, stderr) => {
        const code = error ? typeof error.code === "number" ? error.code : null : 0;
        resolve({ code, stdout: Buffer.from(stdout ?? ""), stderr: Buffer.from(stderr ?? "").toString("utf8") });
      });
      if (input) {
        child.stdin?.on("error", () => {
        });
        child.stdin?.end(input);
      }
    });
  }
  host(socket) {
    return ["-H", `unix://${socket}`];
  }
  /** The engine's socket path when it is there and is not Kiri's. */
  async socketOf(engine2) {
    const socket = this.deps.sockets[engine2];
    const real = await fsPromises.realpath(socket).catch(() => void 0);
    if (!real) return void 0;
    const kiri = this.deps.kiriSocket && await fsPromises.realpath(this.deps.kiriSocket).catch(() => void 0);
    return real === kiri ? void 0 : socket;
  }
  async engines() {
    const engines = [];
    const seen = /* @__PURE__ */ new Set();
    for (const id of ENGINE_IDS) {
      const socket = await this.socketOf(id);
      const real = socket && await fsPromises.realpath(socket).catch(() => void 0);
      if (!socket || !real || seen.has(real)) continue;
      const answer = await this.run([...this.host(socket), "version", "--format", "{{.Server.Version}}"], 5e3);
      const version = answer.stdout.toString("utf8").trim();
      if (answer.code !== 0 || !version || version.length > 64) continue;
      seen.add(real);
      engines.push({ id, socket, version });
    }
    return { ok: true, engines };
  }
  async containers(engine2) {
    if (!ENGINE_IDS.includes(engine2)) return refuse$1();
    const socket = await this.socketOf(engine2);
    if (!socket) return failure$1("engine-missing");
    const answer = await this.run([...this.host(socket), "ps", "-a", "--no-trunc", "--format", PS_FORMAT]);
    if (answer.code !== 0) return failure$1("docker-failed", this.detail(answer.stderr));
    return { ok: true, containers: parseContainers(answer.stdout.toString("utf8")) };
  }
  detail(stderr) {
    const line = lastLine(stderr);
    return line ? { detail: line.slice(0, 500) } : {};
  }
  sourceOf(input, needPath) {
    const { engine: engine2, container: container2, path } = input;
    if (engine2 === "mac") {
      if (container2 !== void 0 || !packagePath(path)) return refuse$1();
      return { engine: engine2, path };
    }
    if (!ENGINE_IDS.includes(engine2) || typeof container2 !== "string" || !CONTAINER_ID.test(container2)) return refuse$1();
    if (path === void 0 ? needPath : !packagePath(path)) return refuse$1();
    return { engine: engine2, container: container2, ...path !== void 0 && { path } };
  }
  async packages(input) {
    if (!isRecord(input)) return refuse$1();
    const source = this.sourceOf(input, false);
    const access = await this.access(source);
    if ("ok" in access) return access;
    if (!source.path) {
      if (!access.running) return failure$1("container-stopped");
      const socket = this.deps.sockets[source.engine];
      const answer = await this.run([...this.host(socket), "exec", source.container, "sh", "-c", FIND_SCRIPT, "_", "/workspace", "/root", "/home"], 3e4);
      if (answer.code !== 0) return failure$1("docker-failed", this.detail(answer.stderr));
      const found2 = parsePackages(answer.stdout.toString("utf8"));
      const read = new Array(found2.length);
      let next = 0;
      const reader = async () => {
        for (let index = next++; index < found2.length; index = next++) {
          const said2 = await this.summaryOf(access.reader, found2[index].path, found2[index].size);
          read[index] = said2 === "not-package" ? void 0 : { ...found2[index], ...said2 };
        }
      };
      await Promise.all(Array.from({ length: Math.min(HEAD_READS, found2.length) }, reader));
      return { ok: true, packages: read.filter((row) => row !== void 0) };
    }
    const found = await access.reader.describe(source.path);
    if (!found) return { ok: true, packages: [] };
    const said = await this.summaryOf(access.reader, source.path, found.size);
    if (said === "not-package") return failure$1("not-package");
    return { ok: true, packages: [{ path: source.path, ...found, ...said }] };
  }
  /**
   * What `path`'s manifest says, as the host's own search reads it: a longer head while the manifest runs past one, up
   * to MANIFEST_MAX (past that the package is listed without it).
   */
  async summaryOf(reader, path, size) {
    for (let bytes = MANIFEST_HEAD; ; bytes *= 2) {
      const head = await reader.head(path, bytes);
      const read = readSummary(head, head.length >= size);
      if (read === "not-package") return read;
      if (read !== "more") return { manifest: read.summary };
      if (bytes >= MANIFEST_MAX || head.length < bytes) return {};
    }
  }
  /**
   * The export tool in: `script` (@polyforge/shared INSTALL_KIT_SCRIPT) in the running `container` of `engine` as its
   * default user, or with engine 'mac' (no container) by this Mac's own sh as its user, into the home it was given
   * (polyforge#319: a bare-metal pf on this Mac); the kit's plain tar on its stdin. `installed`: the directories it printed.
   */
  async installKit(engine2, container2, tar, script) {
    let answer;
    if (engine2 === "mac") {
      if (!this.deps.home) return failure$1("state");
      answer = await this.run(["-c", script], 6e4, tar, "/bin/sh", { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: this.deps.home, LANG: "C.UTF-8" });
    } else {
      const access = await this.access({ engine: engine2, container: container2 });
      if ("ok" in access) return access;
      if (!access.running) return failure$1("container-stopped");
      const socket = this.deps.sockets[engine2];
      answer = await this.run([...this.host(socket), "exec", "-i", container2, "sh", "-c", script], 6e4, tar);
    }
    if (answer.code !== 0) return failure$1("install-failed", this.detail(answer.stderr));
    return { ok: true, installed: answer.stdout.toString("utf8").split("\n").filter((line) => line.startsWith("/") && !/[\0-\x1f]/.test(line)) };
  }
  /** How to read `source` now: its container running or stopped (or gone), or this Mac's files. */
  async access(source) {
    if (source.engine === "mac") return { reader: this.files(), running: true };
    const socket = await this.socketOf(source.engine);
    if (!socket) return failure$1("engine-missing");
    const answer = await this.run([...this.host(socket), "inspect", "-f", "{{.State.Running}}", source.container]);
    if (answer.code !== 0) return failure$1("container-missing");
    const running = answer.stdout.toString("utf8").trim() === "true";
    return { reader: running ? this.exec(socket, source.container) : this.copy(socket, source.container), running };
  }
  /** A child's stdout as a Stream; the child is tracked by `run` (if any) so a stop kills it. */
  stream(args, run) {
    const child = node_child_process.spawn(this.deps.docker, args, { env: this.env, stdio: ["ignore", "pipe", "ignore"] });
    run?.children.add(child);
    const ended = new Promise((resolve) => {
      child.once("error", () => resolve(false));
      child.once("close", (code) => {
        run?.children.delete(child);
        resolve(code === 0);
      });
    });
    const stop = () => {
      child.stdout.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    };
    return { chunks: child.stdout, stop, ended };
  }
  exec(socket, container2) {
    const base = [...this.host(socket), "exec", container2];
    return {
      describe: async (path) => {
        const stated = await this.run([...base, "stat", "-c", "%s %Y", "--", path]);
        const match = /^(\d+) (\d+)$/.exec(stated.stdout.toString("utf8").trim());
        if (stated.code !== 0 || !match) return void 0;
        const sha = (await this.run([...base, "head", "-c", "64", "--", `${path}.sha256`])).stdout.toString("utf8");
        return { size: Number(match[1]), mtime: Number(match[2]) * 1e3, ...shaPattern.test(sha) && { sha256: sha } };
      },
      head: async (path, bytes) => (await this.run([...base, "head", "-c", String(bytes), "--", path])).stdout,
      open: (path, offset, run) => this.stream([...base, "tail", "-c", `+${offset + 1}`, "--", path], run)
    };
  }
  /** A stopped container: docker cp streams the file as a one-member tar; resuming reads past the bytes B has. */
  copy(socket, container2) {
    const cp = (path) => [...this.host(socket), "cp", `${container2}:${path}`, "-"];
    const read = async (path, limit) => {
      const stream = this.stream(cp(path));
      let file;
      const chunks = [];
      let size = 0;
      try {
        for await (const chunk of tarFile(stream.chunks, 0, (header) => {
          file = header;
        })) {
          chunks.push(chunk);
          size += chunk.length;
          if (size >= limit) break;
        }
      } catch {
      }
      stream.stop();
      await stream.ended;
      return file && { file, bytes: Buffer.concat(chunks).subarray(0, limit) };
    };
    return {
      describe: async (path) => {
        let file;
        const stream = this.stream(cp(path));
        try {
          for await (const _chunk of tarFile(stream.chunks, 0, (header) => {
            file = header;
          })) break;
        } catch {
        }
        stream.stop();
        await stream.ended;
        if (!file) return void 0;
        const sha = (await read(`${path}.sha256`, 64))?.bytes.toString("utf8") ?? "";
        return { size: file.size, mtime: file.mtime * 1e3, ...shaPattern.test(sha) && { sha256: sha } };
      },
      head: async (path, bytes) => (await read(path, bytes))?.bytes ?? Buffer.alloc(0),
      open: (path, offset, run) => {
        const stream = this.stream(cp(path), run);
        return { ...stream, chunks: tarFile(stream.chunks, offset) };
      }
    };
  }
  /** This Mac's own files (a bare-metal pf's package). */
  files() {
    return {
      describe: async (path) => {
        const info = await fsPromises.stat(path).catch(() => void 0);
        if (!info?.isFile()) return void 0;
        const sha = (await fsPromises.readFile(`${path}.sha256`).catch(() => Buffer.alloc(0))).subarray(0, 64).toString("utf8");
        return { size: info.size, mtime: Math.floor(info.mtimeMs / 1e3) * 1e3, ...shaPattern.test(sha) && { sha256: sha } };
      },
      head: async (path, bytes) => {
        const file = await fsPromises.open(path, "r");
        try {
          const buffer = Buffer.alloc(bytes);
          const { bytesRead } = await file.read(buffer, 0, bytes, 0);
          return buffer.subarray(0, bytesRead);
        } finally {
          await file.close();
        }
      },
      open: (path, offset) => {
        const input = node_fs.createReadStream(path, { start: offset });
        const ended = new Promise((resolve) => {
          input.once("error", () => resolve(false));
          input.once("close", () => resolve(input.readableEnded));
        });
        return { chunks: input, stop: () => input.destroy(), ended };
      }
    };
  }
  /**
   * Starts moving mac-local job `id`'s package (or attaches to its pump): the page's source must be the job's own and
   * B must be waiting for bytes.
   */
  async pump(input) {
    if (!isRecord(input) || typeof input.jobId !== "string" || !jobId.test(input.jobId)) return refuse$1();
    const id = input.jobId;
    const source = this.sourceOf(input, true);
    if (this.runs.has(id)) return { ok: true };
    const answer = await this.deps.jobs.get(id);
    if (!answer.ok) return answer;
    const job = isRecord(answer.body) ? answer.body.job : void 0;
    const theirs = isRecord(job) && isRecord(job.source) ? job.source : void 0;
    if (answer.status !== 200 || !pumpJob(job, id) || theirs?.container !== source.container || theirs?.path !== source.path) {
      return failure$1("state", { status: answer.status, body: answer.body });
    }
    this.start(id, source);
    return { ok: true };
  }
  start(id, source) {
    if (this.runs.has(id)) return;
    const run = { id, source, stopped: false, children: /* @__PURE__ */ new Set() };
    this.runs.set(id, run);
    run.done = this.loop(run).catch((error) => console.error("The migration pump stopped:", error.message)).finally(() => {
      if (this.runs.get(id) === run) this.runs.delete(id);
    });
  }
  /** Whether job `id` has a pump now. */
  pumping(id) {
    return this.runs.has(id);
  }
  /** Resolves when job `id`'s pump has ended (at once when it has none). */
  async idle(id) {
    await this.runs.get(id)?.done;
  }
  pause(run, ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      run.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
  stop(run) {
    run.stopped = true;
    for (const child of run.children) if (child.exitCode === null) child.kill("SIGTERM");
    run.wake?.();
  }
  async loop(run) {
    const { jobs } = this.deps;
    let attempt = 0;
    while (!run.stopped && this.deps.localRunning()) {
      const answer = await jobs.get(run.id);
      if (run.stopped) return;
      if (answer.ok) {
        if (answer.status === 404) return;
        if (answer.status === 200) {
          const job = pumpJob(isRecord(answer.body) ? answer.body.job : void 0, run.id);
          if (!job) return;
          if (job.received === job.size) {
            const told = await jobs.pumped(run.id, job.size);
            if (told.ok && told.status === 200) return;
          } else if (job.received < job.size) {
            const moved = await this.transfer(run, job);
            if (moved === "changed") {
              console.error("A migration source changed size during the transfer; the pump stopped.");
              return;
            }
            if (moved === "moved") {
              attempt = 0;
              continue;
            }
          } else return;
        }
      }
      await this.pause(run, this.delays[Math.min(attempt++, this.delays.length - 1)]);
    }
  }
  /**
   * One stream from B's offset into the part file. 'moved': bytes went in and the writer ended cleanly (B is asked for
   * the new offset next); 'changed': the source is not the size B expects; 'failed': nothing moved.
   */
  async transfer(run, job) {
    const access = await this.access(run.source);
    if ("ok" in access || run.stopped) return "failed";
    const found = await access.reader.describe(run.source.path);
    if (!found || run.stopped) return "failed";
    if (found.size !== job.size) return "changed";
    const writer = node_child_process.spawn(this.deps.docker, [...this.deps.kiri, "exec", "-i", "--user", "0:0", this.deps.kiriContainer, "sh", "-c", 'cat >> "$1"', "_", job.partPath], {
      env: this.env,
      stdio: ["pipe", "ignore", "ignore"]
    });
    run.children.add(writer);
    const written = new Promise((resolve) => {
      writer.once("error", () => resolve(null));
      writer.once("close", (code2) => resolve(code2));
    });
    writer.stdin.on("error", () => {
    });
    const stream = access.reader.open(run.source.path, job.received, run);
    const want = job.size - job.received;
    let sent = 0;
    let writerEnded = false;
    void written.then(() => {
      writerEnded = true;
    });
    try {
      for await (const chunk of stream.chunks) {
        if (run.stopped || writerEnded) break;
        const part = sent + chunk.length > want ? chunk.subarray(0, want - sent) : chunk;
        sent += part.length;
        if (!writer.stdin.write(part)) await Promise.race([node_events.once(writer.stdin, "drain"), written]);
        if (sent >= want) break;
      }
    } catch {
    }
    stream.stop();
    writer.stdin.end();
    const code = await written;
    await stream.ended;
    run.children.delete(writer);
    return sent > 0 && code === 0 && !run.stopped ? "moved" : "failed";
  }
  /** Stops job `id`'s pump, waits for it, then asks this Mac's host to cancel the job. */
  async cancel(id) {
    if (typeof id !== "string" || !jobId.test(id)) return refuse$1();
    const run = this.runs.get(id);
    if (run) {
      this.stop(run);
      await run.done;
    }
    return this.deps.jobs.cancel(id);
  }
  /** Quitting: every pump stops at once (each job resumes when the app runs again). */
  stopAll() {
    for (const run of this.runs.values()) this.stop(run);
  }
  /** The engine on which `container` is, by its full id. */
  async engineOf(container2) {
    for (const id of ENGINE_IDS) {
      const socket = await this.socketOf(id);
      if (!socket) continue;
      const answer = await this.run([...this.host(socket), "inspect", "-f", "{{.Id}}", container2], 5e3);
      if (answer.code === 0 && answer.stdout.toString("utf8").trim() === container2) return id;
    }
    return void 0;
  }
  /**
   * Resumes every mac-local job of this Mac's host still waiting for bytes; resolves false when the host's list could
   * not be read (the caller tries again later).
   */
  async resumeAll() {
    const answer = await this.deps.jobs.list();
    const jobs = answer.ok && answer.status === 200 && isRecord(answer.body) ? answer.body.jobs : void 0;
    if (!Array.isArray(jobs)) return false;
    for (const job of jobs) {
      if (!isRecord(job) || typeof job.id !== "string" || !jobId.test(job.id) || this.runs.has(job.id) || !pumpJob(job, job.id)) continue;
      const source = job.source;
      if (!packagePath(source.path)) continue;
      if (source.container === void 0) {
        this.start(job.id, { engine: "mac", path: source.path });
        continue;
      }
      if (typeof source.container !== "string" || !CONTAINER_ID.test(source.container)) continue;
      const engine2 = await this.engineOf(source.container);
      if (engine2) this.start(job.id, { engine: engine2, container: source.container, path: source.path });
    }
    return true;
  }
}
const { fail } = WORKSTATION_COPY;
const PROBE_TIMEOUT = 5e3;
const LOGIN_TIMEOUT = 1e4;
const defaultMaxBody = 64 * 1024;
class AuthNetworkError extends Error {
  kind;
  constructor(kind, detail = kind) {
    super(detail);
    this.kind = kind;
  }
}
function networkErrorKind(message) {
  if (/redirect/i.test(message)) return "redirect";
  if (/ERR_(?:CERT_|SSL_|BAD_SSL_|CERTIFICATE_)/.test(message)) return "tls";
  if (/ERR_(?:CONNECTION_)?TIMED_OUT/.test(message)) return "timeout";
  return "unreachable";
}
function netCall(net, profile, origin, path, { method, body, credentials, timeout, maxBody, signal }) {
  return new Promise((resolve, reject) => {
    let request;
    let done = false;
    const abandon = () => finish(new AuthNetworkError("unreachable", "Abandoned."));
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abandon);
      if (error) {
        try {
          request.abort();
        } catch {
        }
        reject(error);
      } else resolve(value);
    };
    const timer = setTimeout(() => finish(new AuthNetworkError("timeout")), timeout);
    if (signal?.aborted) return abandon();
    signal?.addEventListener("abort", abandon, { once: true });
    try {
      request = net.request({
        method,
        url: `${origin}${path}`,
        session: profile,
        origin,
        credentials,
        redirect: "error",
        cache: "no-store"
      });
    } catch (error) {
      finish(new AuthNetworkError(networkErrorKind(String(error)), String(error)));
      return;
    }
    request.on("response", (response) => {
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxBody) finish(new AuthNetworkError("unreachable", "Response too large."));
        else chunks.push(chunk);
      });
      response.on("end", () => {
        const headers = {};
        for (const [name, value] of Object.entries(response.headers)) headers[name.toLowerCase()] = Array.isArray(value) ? value[0] : String(value);
        finish(void 0, { status: response.statusCode, body: Buffer.concat(chunks), headers });
      });
      response.on("error", () => finish(new AuthNetworkError("unreachable")));
    });
    request.on("error", (error) => finish(new AuthNetworkError(networkErrorKind(error.message), error.message)));
    if (body !== void 0) {
      request.setHeader("content-type", "application/json");
      request.end(body);
    } else request.end();
  });
}
function netRequest(net, profile, origin, path = "/api/web-auth", signal, maxBody = defaultMaxBody) {
  return async ({ method, body, credentials, timeout }) => {
    const answer = await netCall(net, profile, origin, path, { method, body, credentials, timeout, maxBody, signal });
    const retryAfter = answer.headers["retry-after"];
    return { status: answer.status, body: answer.body.toString("utf8"), ...retryAfter && { retryAfter } };
  };
}
function json(text2) {
  try {
    return JSON.parse(text2);
  } catch {
    return void 0;
  }
}
function authFailure(code, name, retryAfter) {
  const message = {
    "key-rejected": fail.keyRejected(name),
    "rate-limited": fail.rateLimited(retryAfter ?? 60),
    "host-mismatch": fail.hostMismatch,
    tls: fail.tls(name),
    unreachable: fail.offline(name),
    timeout: fail.timeout,
    "not-workstation": fail.notWorkstation
  }[code];
  return {
    ok: false,
    code,
    message,
    ...code === "key-rejected" && { field: "key" },
    ...code === "host-mismatch" && { field: "origin" },
    ...code === "rate-limited" && { retryAfter: retryAfter ?? 60 }
  };
}
function tlsMessage(name, origin, saved, targets2) {
  const row = saved.find((item) => item.origin === origin);
  return fail.tls(name, row && { name: row.name, ssh: Object.hasOwn(targets2, row.id) });
}
function networkFailure$2(error, name) {
  if (!(error instanceof AuthNetworkError)) return authFailure("unreachable", name);
  return authFailure(error.kind === "redirect" ? "not-workstation" : error.kind, name);
}
function failureStatus(code) {
  if (code === "unreachable" || code === "timeout" || code === "tls") return "offline";
  if (code === "host-mismatch") return "host-mismatch";
  return void 0;
}
const httpsFront = /^Client sent an HTTP request to an HTTPS server\./;
async function ask(request, name, credentials) {
  let response;
  try {
    response = await request({ method: "GET", credentials, timeout: PROBE_TIMEOUT });
  } catch (error) {
    return networkFailure$2(error, name);
  }
  if (response.status === 400 && httpsFront.test(response.body)) return { ok: false, code: "not-workstation", message: fail.movedToHttps(name) };
  if (response.status === 403) return authFailure("host-mismatch", name);
  if (response.status >= 500) return authFailure("unreachable", name);
  const answer = json(response.body);
  if (response.status !== 200 || answer?.enabled !== true || typeof answer.authenticated !== "boolean") {
    return authFailure("not-workstation", name);
  }
  return { ok: true, authenticated: answer.authenticated };
}
async function probe(request) {
  const answer = await ask(request, "", "omit");
  if (answer.ok) return "online";
  return answer.code === "host-mismatch" ? "host-mismatch" : "offline";
}
async function signIn({ request, name, key, hasCookie, reuse }) {
  const answer = await ask(request, name, reuse ? "include" : "omit");
  if (!answer.ok) return answer;
  if (reuse && answer.authenticated) return { ok: true };
  let response;
  try {
    response = await request({ method: "POST", body: JSON.stringify({ password: key }), credentials: "include", timeout: LOGIN_TIMEOUT });
  } catch (error) {
    return networkFailure$2(error, name);
  }
  if (response.status === 401) return authFailure("key-rejected", name);
  if (response.status === 429) {
    const seconds = Number(response.retryAfter);
    return authFailure("rate-limited", name, Number.isInteger(seconds) && seconds > 0 ? seconds : 60);
  }
  if (response.status === 403) return authFailure(/Host/.test(response.body) ? "host-mismatch" : "not-workstation", name);
  if (response.status >= 500) return authFailure("unreachable", name);
  const result = json(response.body);
  if (response.status !== 200 || result?.ok !== true) return authFailure("not-workstation", name);
  if (!await hasCookie()) return authFailure("not-workstation", name);
  return { ok: true };
}
const { fail: failText$1, ssh: sshCopy } = WORKSTATION_COPY;
const RELAY_REQUEST_LIMIT = 64 * 1024;
const RELAY_RESPONSE_LIMIT = 1024 * 1024;
const KIT_LIMIT = 64 * 1024 * 1024;
const KIT_TIMEOUT = 12e4;
const KIT_NAME = "export-v02-kit.tar.gz";
const SSH_DEADLINE = 3e4;
const jobIdPattern = /^[0-9a-f]{16}$/;
const MIGRATION_KEY = /^ssh-ed25519 [A-Za-z0-9+/]+=* pf-migx:([0-9a-f]{16}):[A-Za-z0-9._-]{1,64}$/;
const relayPath = /^\/api\/migrations(?:\/([0-9a-f]{16})(?:\/(login|containers|packages|start|cancel|retry|import|kit))?)?(?:\?[A-Za-z0-9%._~=&/-]{0,2048})?$/;
const routeMethods = {
  list: ["GET", "POST"],
  job: ["GET", "DELETE"],
  login: ["POST"],
  start: ["POST"],
  cancel: ["POST"],
  retry: ["POST"],
  import: ["POST"],
  kit: ["POST"],
  containers: ["GET"],
  packages: ["GET"]
};
const slowRoutes = /* @__PURE__ */ new Set(["login", "packages", "kit"]);
function relayRoute(method, path) {
  if (typeof method !== "string" || typeof path !== "string") return void 0;
  const match = relayPath.exec(path);
  if (!match) return void 0;
  const route = match[2] ?? (match[1] ? "job" : "list");
  if (!routeMethods[route].includes(method)) return void 0;
  return { timeout: slowRoutes.has(route) ? 6e4 : 3e4 };
}
const INSTALL_KEY_SCRIPT = `umask 077
mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" || exit 10
exp=$(date -d '+24 hours' +%Y%m%d%H%M 2>/dev/null || date -v+24H +%Y%m%d%H%M) || exit 11
printf 'restrict,expiry-time="%s" %s\\n' "$exp" "$PUB" >> "$HOME/.ssh/authorized_keys" || exit 12
chmod 600 "$HOME/.ssh/authorized_keys"
`;
const REMOVE_KEY_SCRIPT = `f="$HOME/.ssh/authorized_keys"; [ -f "$f" ] || exit 0
t="$f.pf-migx.$$"
grep -vF " $TAG" "$f" > "$t"; rc=$?
[ $rc -le 1 ] || { rm -f "$t"; exit 20; }
cat "$t" > "$f"; rm -f "$t"
`;
const refuse = () => {
  throw new Error(REFUSED);
};
const failure = (code, extra = {}) => ({ ok: false, code, ...extra });
function parseJson(text2) {
  try {
    return { ok: true, value: JSON.parse(text2) };
  } catch {
    return { ok: false };
  }
}
function hostFailure({ code, message, retryAfter }) {
  return { ok: false, code, message, ...retryAfter !== void 0 && { retryAfter } };
}
async function networkFailure$1(error, host) {
  const kind = error instanceof AuthNetworkError ? error.kind : "unreachable";
  const failure2 = hostFailure(authFailure(kind === "redirect" ? "not-workstation" : kind, host.name));
  return kind === "tls" && host.tlsMessage ? { ...failure2, message: await host.tlsMessage() } : failure2;
}
function lostLogin(status, body) {
  return status === 401 && !(isRecord(body) && typeof body.code === "string");
}
function netDownload(net, profile, origin) {
  return (path, maxBody, timeout) => netCall(net, profile, origin, path, { method: "GET", credentials: "include", timeout, maxBody });
}
function sshFailure(code) {
  if (code === "host-unknown") return failure("ssh-host-unknown", { message: sshCopy.fail["host-unknown"] });
  if (code === "host-changed") return failure("ssh-host-changed", { message: sshCopy.fail["host-changed"] });
  if (code === "auth-rejected" || code === "password-not-allowed") return failure("ssh-key-rejected", { message: sshCopy.keyNotOnServer });
  if (code === "timeout") return failure("ssh-timeout", { message: sshCopy.fail.timeout });
  return failure("ssh-unreachable", { message: sshCopy.fail.unreachable });
}
class Migrations {
  deps;
  /** This Mac's Docker and the pump; set by registerMigration (a Mac app with its own host). */
  local;
  constructor(deps) {
    this.deps = deps;
  }
  target(id) {
    if (typeof id !== "string") return refuse();
    if (id === "local" && !this.deps.hasLocal) return failure("no-local-host");
    return this.deps.host(id) ?? failure("not-found", { message: failText$1.notFound });
  }
  /**
   * One request to `host`, signed in again once on a lost login. Any status comes back with B's JSON as is; no answer,
   * a body that is not JSON, or a login the saved key no longer opens is a failure in the host's words.
   */
  async send(host, method, path, body, timeout) {
    const once = async () => {
      const answer = await host.request(path, RELAY_RESPONSE_LIMIT)({ method, ...body !== void 0 && { body }, credentials: "include", timeout });
      const parsed = parseJson(answer.body);
      return parsed.ok ? { status: answer.status, body: parsed.value } : void 0;
    };
    try {
      let answer = await once();
      if (answer && lostLogin(answer.status, answer.body)) {
        const signedIn = await host.signIn();
        if (!signedIn.ok) return hostFailure(signedIn);
        answer = await once();
        if (answer && lostLogin(answer.status, answer.body)) return hostFailure(authFailure("key-rejected", host.name));
      }
      if (!answer) return hostFailure(authFailure("not-workstation", host.name));
      return { ok: true, status: answer.status, body: answer.body };
    } catch (error) {
      return networkFailure$1(error, host);
    }
  }
  /** The page's request to `hostId`: refused (rejects) outside the relay table, as a write from a page not shown, or too large. */
  async relay(from, hostId, request) {
    if (!isRecord(request)) return refuse();
    const { method, path, body } = request;
    const route = relayRoute(method, path);
    if (!route) return refuse();
    if (method !== "GET" && !from.shown) return refuse();
    let text2;
    if (body !== void 0) {
      if (method !== "POST") return refuse();
      text2 = JSON.stringify(body);
      if (typeof text2 !== "string" || Buffer.byteLength(text2) > RELAY_REQUEST_LIMIT) return refuse();
    }
    const host = this.target(hostId);
    if ("ok" in host) return host;
    return this.send(host, method, path, text2, route.timeout);
  }
  /** This process's own requests to this Mac's host (the pump: a job, the list, pumped, cancel). */
  localJobs() {
    const call = (method, path, body) => {
      const host = this.target("local");
      return "ok" in host ? Promise.resolve(host) : this.send(host, method, path, body && JSON.stringify(body), 3e4);
    };
    return {
      get: (id) => call("GET", `/api/migrations/${id}`),
      list: () => call("GET", "/api/migrations"),
      pumped: (id, size) => call("POST", `/api/migrations/${id}/pumped`, { size }),
      cancel: (id) => call("POST", `/api/migrations/${id}/cancel`)
    };
  }
  /** The saved host `id`'s SSH target, the app's remembered key for it and the app key; a failure when any is missing. */
  async sshOf(id) {
    if (!this.deps.ssh) return failure("no-ssh-target");
    const ssh = await this.deps.ssh();
    const target = (await ssh.targets())[id];
    if (!target) return failure("no-ssh-target");
    const known = await ssh.knownHost(target);
    if (!known) return failure("ssh-host-unknown", { message: sshCopy.fail["host-unknown"] });
    return { ok: true, target, known, key: await ssh.appKey() };
  }
  /** Runs `script` on `target` as its SSH user with the app key; the server's key must be the remembered one. */
  async runSsh(access, script) {
    const { login } = await Promise.resolve().then(() => require("./ssh-session-ClSsDWSf.js"));
    const logged = await login(access.target, { privateKey: access.key.privateKey }, { known: access.known }, this.deps.login);
    if (!logged.ok) return sshFailure(logged.code);
    try {
      const result = await logged.connection.run(script, SSH_DEADLINE);
      if (result.code === 0) return { ok: true };
      if (result.timedOut) return failure("ssh-timeout", { message: sshCopy.commandTimeout });
      if (result.lost) return failure("ssh-unreachable", { message: sshCopy.fail.disconnected });
      const detail = result.stderr.filter((line) => line.trim()).at(-1);
      return failure("ssh-failed", { message: sshCopy.fail["remote-failed"], ...detail && { detail } });
    } finally {
      logged.connection.end();
    }
  }
  /**
   * A saved host as the source (design §1.1): ① POST /api/migrations on `target` with the source's SSH target and its
   * known_hosts line, ② B's one-time public key from its answer, ③ that key appended on the source over SSH with the app
   * key, ④ POST …/login { method:'installed' }. A failure after ① carries the job's id.
   */
  async connectSaved(from, input) {
    if (!from.shown || !isRecord(input)) return refuse();
    const { target: targetId, source, workspace } = input;
    if (typeof source !== "string" || typeof workspace !== "string" || !workspace || workspace.length > 4096) return refuse();
    const host = this.target(targetId);
    if ("ok" in host) return host;
    const label = this.deps.hostName?.(source);
    if (!label) return failure("no-ssh-target");
    const access = await this.sshOf(source);
    if (!access.ok) return access;
    const { target, known } = access;
    const { knownHostLine } = await Promise.resolve().then(() => require("./ssh-identity-DGc20dfZ.js"));
    const created = await this.send(host, "POST", "/api/migrations", JSON.stringify({
      workspace,
      source: { kind: "ssh", host: target.host, port: target.port, user: target.user, label, knownHost: knownHostLine(target, known) }
    }), 3e4);
    if (!created.ok) return created;
    const job = isRecord(created.body) ? created.body.job : void 0;
    if (created.status !== 200 || !isRecord(job)) return failure("host-error", { status: created.status, body: created.body });
    const jobId2 = typeof job.id === "string" && jobIdPattern.test(job.id) ? job.id : void 0;
    const publicKey = typeof job.publicKey === "string" ? job.publicKey : void 0;
    const marked = publicKey ? MIGRATION_KEY.exec(publicKey) : null;
    if (!jobId2 || !marked || marked[1] !== jobId2) return failure("host-error", { status: created.status, body: created.body, ...jobId2 && { jobId: jobId2 } });
    const installed = await this.runSsh(access, `PUB=${shellQuote(publicKey)}
${INSTALL_KEY_SCRIPT}`);
    if (!installed.ok) return { ...installed, jobId: jobId2 };
    const login = await this.send(host, "POST", `/api/migrations/${jobId2}/login`, JSON.stringify({ method: "installed", confirmHostKey: true }), 6e4);
    if (!login.ok) return { ...login, jobId: jobId2 };
    const after = isRecord(login.body) ? login.body.job : void 0;
    if (login.status !== 200 || !isRecord(after)) return failure("host-error", { status: login.status, body: login.body, jobId: jobId2 });
    return { ok: true, job: after };
  }
  /** Removes job `jobId`'s key line from the saved host `source` over SSH (B could not: design §2 「删不掉时」). */
  async removeKey(from, input) {
    if (!from.shown || !isRecord(input)) return refuse();
    const { source, jobId: jobId2 } = input;
    if (typeof source !== "string" || typeof jobId2 !== "string" || !jobIdPattern.test(jobId2)) return refuse();
    const access = await this.sshOf(source);
    if (!access.ok) return access;
    return this.runSsh(access, `TAG=${shellQuote(`pf-migx:${jobId2}:`)}
${REMOVE_KEY_SCRIPT}`);
  }
  /** B's export kit, checked against its X-Kit-SHA256, saved where the user chooses. */
  async saveKit(from, hostId) {
    if (!from.shown) return refuse();
    const host = this.target(hostId);
    if ("ok" in host) return host;
    const kit = await this.fetchKit(host);
    if (!kit.ok) return kit;
    const file = await this.deps.save?.(kit.name ?? KIT_NAME);
    if (!file) return failure("cancelled");
    await (this.deps.writeFile ?? ((target, bytes) => fsPromises.writeFile(target, bytes)))(file, kit.bytes);
    return { ok: true, file, sha256: kit.sha256 };
  }
  /** `host`'s GET /api/migrations/kit (a lost login signed in once), checked against its X-Kit-SHA256; `name` from its Content-Disposition. */
  async fetchKit(host) {
    const path = "/api/migrations/kit";
    let answer;
    try {
      answer = await host.download(path, KIT_LIMIT, KIT_TIMEOUT);
      if (answer.status === 401) {
        const parsed = parseJson(answer.body.toString("utf8"));
        if (lostLogin(401, parsed.ok ? parsed.value : void 0)) {
          const signedIn = await host.signIn();
          if (!signedIn.ok) return hostFailure(signedIn);
          answer = await host.download(path, KIT_LIMIT, KIT_TIMEOUT);
        }
      }
    } catch (error) {
      return networkFailure$1(error, host);
    }
    if (answer.status !== 200) {
      const parsed = parseJson(answer.body.toString("utf8"));
      if (lostLogin(answer.status, parsed.ok ? parsed.value : void 0)) return hostFailure(authFailure("key-rejected", host.name));
      return failure("host-error", { status: answer.status, body: parsed.ok ? parsed.value : null });
    }
    const sha2562 = node_crypto.createHash("sha256").update(answer.body).digest("hex");
    const expected = answer.headers["x-kit-sha256"];
    if (expected !== void 0 && expected.toLowerCase() !== sha2562) return failure("kit-corrupt");
    const named = /filename="([A-Za-z0-9._-]{1,128})"/.exec(answer.headers["content-disposition"] ?? "")?.[1];
    return { ok: true, bytes: answer.body, sha256: sha2562, ...named && !named.startsWith(".") && { name: named } };
  }
  /**
   * The export tool for 本机 Docker 里的旧容器 or this Mac itself: this Mac's host's kit (the only target such a source
   * has), unpacked to a plain tar, into a running container of `engine`, or with engine 'mac' and no container into this
   * Mac's user's skills directories (LocalMigration.installKit).
   */
  async installKit(from, input) {
    if (!from.shown || !isRecord(input)) return refuse();
    const { engine: engine2, container: container2 } = input;
    if (engine2 === "mac" ? container2 !== void 0 : !ENGINE_IDS.includes(engine2) || typeof container2 !== "string" || !CONTAINER_ID.test(container2)) return refuse();
    const local2 = this.localOrFailure();
    if (!(local2 instanceof LocalMigration)) return local2;
    const host = this.target("local");
    if ("ok" in host) return host;
    const kit = await this.fetchKit(host);
    if (!kit.ok) return kit;
    let tar;
    try {
      tar = node_zlib.gunzipSync(kit.bytes);
    } catch {
      return failure("kit-corrupt");
    }
    return local2.installKit(engine2, container2, tar, INSTALL_KIT_SCRIPT);
  }
  localOrFailure() {
    return this.deps.hasLocal && this.local ? this.local : failure("no-local-host");
  }
  async localEngines(_from) {
    const local2 = this.localOrFailure();
    return local2 instanceof LocalMigration ? local2.engines() : local2;
  }
  async localContainers(_from, engine2) {
    const local2 = this.localOrFailure();
    return local2 instanceof LocalMigration ? local2.containers(engine2) : local2;
  }
  async localPackages(_from, input) {
    const local2 = this.localOrFailure();
    return local2 instanceof LocalMigration ? local2.packages(input) : local2;
  }
  async pumpLocal(from, input) {
    if (!from.shown) return refuse();
    const local2 = this.localOrFailure();
    return local2 instanceof LocalMigration ? local2.pump(input) : local2;
  }
  async cancelLocal(from, jobId2) {
    if (!from.shown) return refuse();
    const local2 = this.localOrFailure();
    return local2 instanceof LocalMigration ? local2.cancel(jobId2) : local2;
  }
}
const RESUME_POLL = 5e3;
function registerMigration(reg) {
  const remoteHost = (id) => {
    const row = reg.remote(id);
    if (!row) return void 0;
    const profile = reg.partition(row.origin, false);
    return {
      name: row.name,
      request: (path, maxBody) => netRequest(reg.net, profile, row.origin, path, void 0, maxBody),
      download: netDownload(reg.net, profile, row.origin),
      async signIn() {
        const key = await reg.readKey(id).catch(() => void 0);
        return key === void 0 ? authFailure("key-rejected", row.name) : reg.signInRemote(row.origin, row.name, key, true);
      },
      tlsMessage: () => reg.tlsMessage(row.origin, row.name)
    };
  };
  const ownHost = () => {
    const local2 = reg.local;
    if (!local2) return void 0;
    const profile = reg.partition(LOCAL_ORIGIN, true);
    return {
      name: TERM.local,
      request: (path, maxBody) => netRequest(reg.net, profile, LOCAL_ORIGIN, path, void 0, maxBody),
      download: netDownload(reg.net, profile, LOCAL_ORIGIN),
      async signIn() {
        const signedIn = local2.running() && await local2.signIn(profile).catch(() => false);
        return signedIn ? { ok: true } : authFailure("unreachable", TERM.local);
      }
    };
  };
  let store;
  const core = new Migrations({
    host: (id) => id === "local" ? ownHost() : remoteHost(id),
    hasLocal: !!reg.local,
    hostName: (id) => id === "local" ? void 0 : reg.remote(id)?.name,
    ssh: () => store ??= Promise.resolve().then(() => require("./ssh-identity-DGc20dfZ.js")).then(({ SshStore }) => new SshStore(reg.userData)),
    async save(name) {
      const window = reg.window();
      const options = { defaultPath: node_path.join(reg.app.getPath("downloads"), name) };
      const answer = window ? await reg.dialog.showSaveDialog(window, options) : await reg.dialog.showSaveDialog(options);
      return answer.canceled || !answer.filePath ? void 0 : answer.filePath;
    }
  });
  if (reg.local) {
    const running = reg.local.running;
    const docker2 = node_path.join(node_path.dirname(node_path.dirname(bundledEngine(reg.userData))), "Resources", "bin", "docker");
    const local2 = core.local = new LocalMigration({
      docker: docker2,
      sockets: ENGINE_SOCKETS(reg.home),
      kiri: ["--context", "kiri"],
      kiriSocket: node_path.join(reg.home, ".kiri/run/docker.sock"),
      kiriContainer: KIRI_CONTAINER,
      jobs: core.localJobs(),
      localRunning: running,
      home: reg.home
    });
    let resumed = false;
    const watch = setInterval(() => {
      if (!running()) {
        resumed = false;
        return;
      }
      if (!resumed) void local2.resumeAll().then((done) => {
        if (done) resumed = true;
      });
    }, RESUME_POLL);
    watch.unref?.();
    reg.app.on("before-quit", () => {
      clearInterval(watch);
      local2.stopAll();
    });
  }
  const handle = (channel2, task) => {
    reg.ipc.handle(channel2, async (event, ...args) => {
      const from = reg.quitting() ? void 0 : reg.sender(event);
      if (!from) throw new Error(REFUSED);
      await reg.ready;
      return task(from, ...args);
    });
  };
  const channel = CLIENT_MIGRATION;
  const handlers = {
    relay: (from, host, request) => core.relay(from, host, request),
    connectSaved: (from, input) => core.connectSaved(from, input),
    removeKey: (from, input) => core.removeKey(from, input),
    saveKit: (from, host) => core.saveKit(from, host),
    localEngines: (from) => core.localEngines(from),
    localContainers: (from, engine2) => core.localContainers(from, engine2),
    localPackages: (from, input) => core.localPackages(from, input),
    pumpLocal: (from, input) => core.pumpLocal(from, input),
    cancelLocal: (from, jobId2) => core.cancelLocal(from, jobId2),
    installKit: (from, input) => core.installKit(from, input)
  };
  for (const [name, task] of Object.entries(handlers)) handle(channel[name], task);
  return core;
}
const REMOTE_LIST_FILE = "remote-workstations.json";
const REMOTE_KEYS_DIR = "remote-workstation-keys";
const LAST_WORKSTATION_FILE = "last-workstation";
const LOCAL_ID = "local";
const remoteId = /^r-[0-9a-f]{16}$/;
const maxListBytes = 1024 * 1024;
function isRemoteId(id) {
  return typeof id === "string" && remoteId.test(id);
}
function sameInstall(value) {
  const install = value;
  if (!install || typeof install !== "object" || Object.keys(install).length !== 5) return void 0;
  const { scheme, host, port, dataDir, workspaceDir } = install;
  if (scheme !== "https" && scheme !== "http" || typeof host !== "string" || !Number.isInteger(port) || port < 1 || port > 65535 || installPathIssue(dataDir, workspaceDir)) return void 0;
  return { scheme, host, port, dataDir, workspaceDir };
}
function record(value) {
  const row = value;
  if (!row || typeof row !== "object") return void 0;
  const keys = Object.keys(row);
  if (!isRemoteId(row.id) || typeof row.name !== "string" || row.name !== row.name.trim() || nameIssue(row.name, [])) return void 0;
  const address = parseOrigin(row.origin);
  if (!address.ok || address.origin !== row.origin || address.origin === LOCAL_ORIGIN) return void 0;
  const install = row.install === void 0 ? void 0 : sameInstall(row.install);
  if (row.install !== void 0 && !install) return void 0;
  if (row.proxy !== void 0 && row.proxy !== "direct") return void 0;
  if (row.ca !== void 0 && (address.scheme !== "https" || hostCa(row.ca)?.pem !== row.ca)) return void 0;
  const optional = [install, row.proxy, row.ca].filter((item) => item !== void 0).length;
  if (keys.length !== 3 + optional) return void 0;
  return {
    id: row.id,
    name: row.name,
    origin: row.origin,
    ...install && { install },
    ...row.proxy === "direct" && { proxy: "direct" },
    ...typeof row.ca === "string" && { ca: row.ca }
  };
}
function network(origin, change) {
  if (change.proxy !== void 0 && change.proxy !== "system" && change.proxy !== "direct") return void 0;
  const ca = change.ca === void 0 ? void 0 : hostCa(change.ca)?.pem;
  if (change.ca !== void 0 && (!ca || !origin.startsWith("https://"))) return void 0;
  return { ...change.proxy === "direct" && { proxy: "direct" }, ...ca && { ca } };
}
function invalidList() {
  throw new Error("Invalid remote host list.");
}
class RemoteWorkstations {
  listPath;
  keysDir;
  lastPath;
  rows = [];
  serial = serialQueue();
  fs;
  now;
  constructor(userData2, fs = fsPromises__namespace, now = () => /* @__PURE__ */ new Date()) {
    this.fs = fs;
    this.now = now;
    this.listPath = node_path.join(userData2, REMOTE_LIST_FILE);
    this.keysDir = node_path.join(userData2, REMOTE_KEYS_DIR);
    this.lastPath = node_path.join(userData2, LAST_WORKSTATION_FILE);
  }
  /** The saved remote hosts, in the order added. */
  list() {
    return this.rows.map((row) => ({ ...row, ...row.install && { install: { ...row.install } } }));
  }
  get(id) {
    return this.list().find((row) => row.id === id);
  }
  /**
   * Reads the list once at start. A damaged list (not JSON of schema 1, the wrong mode or owner, a link) is renamed
   * to remote-workstations.json.invalid-<time> and the app starts with none; `invalid` names that file, and orphan
   * keys are kept for a manual repair. With a readable list, key files of hosts no longer listed are removed: they
   * are left by a crash between the two writes of an add or a remove.
   */
  load() {
    return this.serial(async () => {
      let rows;
      try {
        rows = await this.readList();
      } catch {
        const invalid2 = `${this.listPath}.invalid-${this.now().toISOString().replace(/[:.]/g, "-")}`;
        this.rows = [];
        try {
          await this.fs.rename(this.listPath, invalid2);
        } catch {
          return { invalid: this.listPath };
        }
        return { invalid: invalid2 };
      }
      this.rows = rows;
      await this.removeOrphans().catch((error) => console.error("Cannot remove orphan remote host keys:", error));
      return {};
    });
  }
  async readList() {
    const bytes = await readPrivateFile(this.fs, this.listPath, maxListBytes, "Invalid remote host list.").catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!bytes) return [];
    const doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (doc?.schema !== 1 || !Array.isArray(doc.workstations) || Object.keys(doc).length !== 2) invalidList();
    const rows = doc.workstations.map(record);
    if (rows.some((row) => !row)) invalidList();
    const valid = rows;
    const unique = (values) => new Set(values).size === values.length;
    if (!unique(valid.map((row) => row.id)) || !unique(valid.map((row) => row.name)) || !unique(valid.map((row) => row.origin))) invalidList();
    return valid;
  }
  keysDirectory(create) {
    return privateDirectory(this.fs, this.keysDir, create, "Invalid remote host key directory.");
  }
  async removeOrphans() {
    if (!await this.keysDirectory(false)) return;
    const listed = new Set(this.rows.map((row) => row.id));
    for (const name of await this.fs.readdir(this.keysDir)) {
      if (!listed.has(name)) await this.fs.rm(node_path.join(this.keysDir, name), { force: true, recursive: true });
    }
  }
  writeAtomic(path, bytes, directory) {
    return writePrivateAtomic(this.fs, path, bytes, directory);
  }
  async writeList(rows) {
    const doc = { schema: 1, workstations: rows };
    await this.writeAtomic(this.listPath, Buffer.from(`${JSON.stringify(doc, null, 2)}
`), node_path.join(this.listPath, ".."));
    this.rows = rows;
  }
  async writeKey(id, key) {
    await this.keysDirectory(true);
    await this.writeAtomic(node_path.join(this.keysDir, id), Buffer.concat([Buffer.from([0]), Buffer.from(key, "utf8")]), this.keysDir);
  }
  /** The saved key of `id`; throws when it is missing or its file is not a private key file. */
  async readKey(id) {
    if (!isRemoteId(id)) throw new Error("Invalid remote host id.");
    await this.keysDirectory(false);
    const [format, ...data] = await readPrivateFile(this.fs, node_path.join(this.keysDir, id), 1 + MAX_KEY_BYTES, "Invalid remote host key file.");
    const key = format === 0 ? new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(data)) : "";
    if (keyIssue(key)) throw new Error("Invalid remote host key.");
    return key;
  }
  /** Checks a name and an origin against the other saved hosts; `except` is the host being changed. */
  issue(name, origin, except) {
    const others = this.rows.filter((row) => row.id !== except);
    if (name !== void 0) {
      const found = nameIssue(name, others.map((row) => row.name));
      if (found) return found;
    }
    if (origin !== void 0) {
      const address = parseOrigin(origin);
      if (!address.ok) return address;
      if (address.origin === LOCAL_ORIGIN) return { ok: false, code: "duplicate", field: "address", message: WORKSTATION_COPY.err.isLocal };
      if (others.some((row) => row.origin === address.origin)) {
        return { ok: false, code: "duplicate", field: "address", message: WORKSTATION_COPY.err.duplicate };
      }
    }
  }
  /** Saves a new host: its key first, then the list; a failed list write removes the key again. */
  add(input) {
    return this.serial(async () => {
      const found = this.issue(input.name, input.origin) ?? keyIssue(input.key);
      if (found) return found;
      const install = input.install && sameInstall(input.install);
      if (input.install && !install) return { ok: false, code: "invalid", field: "dataDir", message: WORKSTATION_COPY.err.dataDir };
      const address = parseOrigin(input.origin);
      if (!address.ok) return address;
      const settings = network(address.origin, input);
      if (!settings) return { ok: false, code: "invalid", field: "address", message: WORKSTATION_COPY.err.network };
      const row = {
        id: `r-${node_crypto.randomBytes(8).toString("hex")}`,
        name: input.name.trim(),
        origin: address.origin,
        ...install && { install },
        ...settings
      };
      await this.writeKey(row.id, input.key);
      try {
        await this.writeList([...this.rows, row]);
      } catch (error) {
        await this.fs.rm(node_path.join(this.keysDir, row.id), { force: true }).catch(() => {
        });
        throw error;
      }
      return { ok: true, record: { ...row } };
    });
  }
  /**
   * Changes a host's name, origin, key (an empty or missing key keeps the saved one), proxy mode or CA; the id stays. A
   * new address drops the install parameters and the CA (they describe the host at the old one) unless `ca` comes with it;
   * the installer's move of an HTTP host to HTTPS on the same host and port (httpsMove) keeps them, as HTTPS.
   */
  update(id, change) {
    return this.serial(async () => {
      const index = this.rows.findIndex((row2) => row2.id === id);
      if (index < 0) return { ok: false, code: "invalid", field: "name", message: WORKSTATION_COPY.fail.notFound };
      const found = this.issue(change.name, change.origin, id) ?? (change.key ? keyIssue(change.key) : void 0);
      if (found) return found;
      const current2 = this.rows[index];
      const origin = change.origin === void 0 ? current2.origin : parseOrigin(change.origin).origin;
      const settings = network(origin, { proxy: change.proxy ?? current2.proxy ?? "system", ca: change.ca ?? (origin === current2.origin ? current2.ca : void 0) });
      if (!settings) return { ok: false, code: "invalid", field: "address", message: WORKSTATION_COPY.err.network };
      const { proxy: _proxy, ca: _ca, ...rest } = current2;
      const row = { ...rest, ...change.name !== void 0 && { name: change.name.trim() }, origin, ...settings };
      if (origin !== current2.origin) {
        if (row.install && httpsMove(current2.origin, origin)) row.install = { ...row.install, scheme: "https" };
        else delete row.install;
      }
      if (change.key) await this.writeKey(id, change.key);
      if (JSON.stringify(row) !== JSON.stringify(current2)) await this.writeList(this.rows.map((other) => other.id === id ? row : other));
      return { ok: true, record: { ...row } };
    });
  }
  /** Removes a host: the list first, then its key. Returns false for an unknown id. */
  remove(id) {
    return this.serial(async () => {
      if (!this.rows.some((row) => row.id === id)) return false;
      await this.writeList(this.rows.filter((row) => row.id !== id));
      await this.fs.rm(node_path.join(this.keysDir, id), { force: true });
      return true;
    });
  }
  /** The host shown last ('local' or a remote id), if it was saved and still looks like an id. */
  async readLast() {
    const id = (await readPrivateFile(this.fs, this.lastPath, 64).catch(() => void 0))?.toString("utf8").trim();
    return id === LOCAL_ID || isRemoteId(id) ? id : void 0;
  }
  /** Records the host now shown, for the next start. */
  saveLast(id) {
    return this.serial(() => this.writeAtomic(this.lastPath, Buffer.from(`${id}
`), node_path.join(this.lastPath, "..")));
  }
}
const WINDOW_TITLE = "Polyforge";
const TRAFFIC_LIGHT_ROW_HEIGHT = 48;
const BUTTON = { width: 14, height: 16, gap: 6 };
const TRAFFIC_LIGHT_POSITION = { x: 12, y: (TRAFFIC_LIGHT_ROW_HEIGHT - BUTTON.height) / 2 };
const WINDOW_BACKGROUND = { light: "#f7f7f8", dark: "#1e1e20" };
const WINDOW_THEME_SOURCE = "window-chrome:theme-source";
const WINDOW_FULL_SCREEN = "window-chrome:full-screen";
const WINDOW_FULL_SCREEN_CHANGED = "window-chrome:full-screen-changed";
function isThemeSource(value) {
  return value === "system" || value === "light" || value === "dark";
}
function isWindowCanvas(value) {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
}
function windowBackground(dark, canvas) {
  return canvas ?? (dark ? WINDOW_BACKGROUND.dark : WINDOW_BACKGROUND.light);
}
function windowChrome(platform2) {
  if (platform2 !== "darwin") return void 0;
  const width = 2 * TRAFFIC_LIGHT_POSITION.x + 3 * BUTTON.width + 2 * BUTTON.gap;
  return { titleBar: "inset", trafficLights: { width } };
}
function windowOptions(platform2, dark) {
  const options = { title: WINDOW_TITLE, backgroundColor: windowBackground(dark) };
  if (!windowChrome(platform2)) return options;
  return { ...options, titleBarStyle: "hiddenInset", trafficLightPosition: { ...TRAFFIC_LIGHT_POSITION } };
}
const THEME_SOURCE_FILE = "theme-source";
function readThemeSource(directory) {
  try {
    const text2 = node_fs.readFileSync(node_path.join(directory, THEME_SOURCE_FILE), "utf8");
    return isThemeSource(text2) ? text2 : "system";
  } catch {
    return "system";
  }
}
function writeThemeSource(directory, theme) {
  const file = node_path.join(directory, THEME_SOURCE_FILE);
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    node_fs.writeFileSync(temporary, theme);
    node_fs.renameSync(temporary, file);
  } catch (error) {
    node_fs.rmSync(temporary, { force: true });
    throw error;
  }
}
function themeSourceCache(directory) {
  let saved = readThemeSource(directory);
  return {
    initial: saved,
    save(theme) {
      if (theme === saved) return;
      writeThemeSource(directory, theme);
      saved = theme;
    }
  };
}
if (process.platform === "darwin") {
  electron.app.commandLine.appendSwitch("use-mock-keychain");
  nameApp(electron.app);
}
const { fail: failText } = WORKSTATION_COPY;
const launcherPath = node_path.join(__dirname, "../renderer/index.html");
const launcherUrl = node_url.pathToFileURL(launcherPath).href;
const isolatedPreferences = {
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  nodeIntegrationInWorker: false,
  webviewTag: false,
  webSecurity: true,
  navigateOnDragDrop: false
};
const imageWindow = { width: 1024, height: 768, title: "原图", autoHideMenuBar: true, webPreferences: { ...isolatedPreferences, javascript: false } };
function lockImageWindow(window, url) {
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => {
    if (event.url !== url) event.preventDefault();
  });
  window.webContents.on("will-attach-webview", (event) => event.preventDefault());
}
function openPreview(origin, profile, url, showHost) {
  const window = new electron.BrowserWindow({
    width: 1200,
    height: 800,
    title: "端口",
    autoHideMenuBar: true,
    webPreferences: { ...isolatedPreferences, session: profile }
  });
  const contents = window.webContents;
  let handedOut = 0;
  const leave = (next, how) => {
    const where = previewExit(origin, next, how);
    if (where === "host") showHost();
    if (where === "browser" && Date.now() - handedOut >= 1e3) {
      handedOut = Date.now();
      void electron.shell.openExternal(next);
    }
    return where;
  };
  contents.setWindowOpenHandler(({ url: next }) => {
    if (leave(next, "window") === "preview") openPreview(origin, profile, next, showHost);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event) => {
    if (leave(event.url, "navigate") !== "preview") event.preventDefault();
  });
  contents.on("will-redirect", (event) => {
    if (event.isMainFrame && !isPreviewPage(origin, event.url)) event.preventDefault();
  });
  contents.on("will-attach-webview", (event) => event.preventDefault());
  void window.loadURL(url);
}
const supportsLocal = electron.app.isPackaged && process.platform === "darwin" && process.arch === "arm64";
const bundledLocal = supportsLocal && node_fs.existsSync(node_path.join(process.resourcesPath, "kiri"));
const localLauncherUrl = `${launcherUrl}${LOCAL_LAUNCHER_SEARCH}`;
const quitLauncherUrl = `${launcherUrl}${QUIT_LAUNCHER_SEARCH}`;
const startupLauncherUrl = bundledLocal ? localLauncherUrl : launcherUrl;
const userData = electron.app.getPath("userData");
const release = bundledLocal ? appRelease(process.resourcesPath) : void 0;
const channelFetch = webFetch((url, init) => electron.net.fetch(url, init));
const hostBase = new HostBase({ dir: node_path.join(userData, "host-base"), envelopeFetch: channelFetch, rangeFetch: (url, init) => electron.net.fetch(url, init) });
const local = new LocalWorkstation(process.resourcesPath, userData, electron.app.getPath("home"), supportsLocal, hostBase);
const remotes = new RemoteWorkstations(userData);
const remotesLoaded = remotes.load().catch((error) => {
  console.error("Cannot read the remote hosts:", error);
  return {};
});
const pendingNetwork = /* @__PURE__ */ new Map();
function hostNetwork(origin) {
  const pending = pendingNetwork.get(origin);
  if (pending) return pending;
  const row = remotes.list().find((item) => item.origin === origin);
  return { proxy: row?.proxy ?? "system", ...row?.ca && { ca: row.ca } };
}
const partitions = new HostPartitions((origin) => hostNetwork(origin).proxy);
const themeCache = themeSourceCache(userData);
const hostDownloads = createHostDownloads({
  downloads: () => electron.app.getPath("downloads"),
  progress: (fraction) => {
    if (stage) stage.window.setProgressBar(fraction);
  },
  finished: (path) => electron.app.dock?.downloadFinished(path),
  failed: (message) => void (stage ? electron.dialog.showMessageBox(stage.window, { type: "warning", message, buttons: ["好"] }) : electron.dialog.showMessageBox({ type: "warning", message, buttons: ["好"] }))
});
const statusLifetime = 3e4;
const loadTimeout = 3e4;
const quietOpen = 1e3;
const hosts = /* @__PURE__ */ new Map();
const opening = /* @__PURE__ */ new Map();
let currentId;
let stage;
let launcher;
const statuses = /* @__PURE__ */ new Map();
const probes = /* @__PURE__ */ new Map();
let switching = false;
let localSwitch;
let installer;
let launcherPage;
let pendingUpdate;
let quitting = false;
let keptInMenuBar = false;
function menuBarImage() {
  const { width, height, bitmap } = menuBarIcon(2);
  const image = electron.nativeImage.createFromBitmap(bitmap, { width, height, scaleFactor: 2 });
  image.setTemplateImage(true);
  return image;
}
const bar = menuBar({
  createTray() {
    try {
      const tray = new electron.Tray(menuBarImage());
      return {
        setMenu: (items) => tray.setContextMenu(electron.Menu.buildFromTemplate(items)),
        setToolTip: (text2) => tray.setToolTip(text2),
        destroy: () => tray.destroy()
      };
    } catch (error) {
      console.error("Cannot show the menu bar item:", error);
      return { setMenu() {
      }, setToolTip() {
      }, destroy() {
      } };
    }
  },
  phase: () => local.phase,
  probe: () => local.probe(),
  open: () => openWindow(),
  stopAndQuit: () => appQuit.stopAndQuit(),
  quit: () => electron.app.quit()
});
function settleLocalSwitch(result) {
  const settle = localSwitch;
  localSwitch = void 0;
  settle?.(result);
}
function switchFailure(message = "") {
  return { ok: false, code: "load-failed", message: message || failText.switchFailed };
}
const alive = (window) => !!window && !window.isDestroyed();
const currentHost = () => currentId === void 0 ? void 0 : hosts.get(currentId);
const ownedHost = () => hosts.get(LOCAL_ID);
const allHosts = () => [...hosts.values(), ...opening.values()];
function untrack(host) {
  if (opening.get(host.id) === host) opening.delete(host.id);
  if (hosts.get(host.id) === host) {
    hosts.delete(host.id);
    if (currentId === host.id) currentId = void 0;
  }
  if (pendingUpdate?.contents === host.contents) pendingUpdate = void 0;
}
function appUpdateDialog(options) {
  const parent = stage?.window;
  return alive(parent) && parent.isVisible() ? electron.dialog.showMessageBox(parent, options) : electron.dialog.showMessageBox(options);
}
async function confirmQuitDuringImageUpgrade() {
  const text2 = WORKSTATION_COPY.image.quitRunning;
  const { response } = await appUpdateDialog({
    type: "warning",
    message: text2.message,
    detail: text2.detail,
    buttons: [text2.cancel, text2.confirm],
    defaultId: 0,
    cancelId: 0
  });
  return response === 1;
}
const appUpdate = createAppUpdate(release, node_path.dirname(node_path.dirname(node_path.dirname(node_path.dirname(electron.app.getPath("exe"))))), {
  fetch: channelFetch,
  async ask({ version, current: current2, command }) {
    if (quitting) return "later";
    const { response } = await appUpdateDialog({
      type: "question",
      message: `Polyforge ${version} 可以安装了`,
      detail: `当前是 ${current2}。安装会在终端里运行主页的安装命令：下载并核对新版本，退出 Polyforge（${quitMode() === "background" ? `${TERM.local}继续在后台运行，新版本打开后接管它` : `${TERM.local}会先停止`}）后替换应用并重新打开。

${command}`,
      buttons: ["稍后", "打开主页", "复制安装命令", "在终端中安装"],
      defaultId: 3,
      cancelId: 0
    });
    return quitting ? "later" : ["later", "home", "copy", "install"][response] ?? "later";
  },
  notice(message) {
    if (!quitting) void appUpdateDialog({ type: "info", message }).catch(() => {
    });
  },
  copy(text2) {
    electron.clipboard.writeText(text2);
  },
  openExternal(url) {
    void electron.shell.openExternal(url);
  },
  async runInstall(script) {
    const folder = node_path.join(electron.app.getPath("temp"), "polyforge-install");
    await fsPromises.mkdir(folder, { recursive: true, mode: 448 });
    const file = node_path.join(folder, "install-polyforge.command");
    await fsPromises.writeFile(file, script, { mode: 448 });
    const failure2 = await electron.shell.openPath(file);
    if (failure2) throw new Error(failure2);
  },
  changed() {
    refreshUpdateMenu();
  }
});
let appNews;
async function checkApp() {
  const result = await appUpdate.check();
  if (result.status === "latest") appNews?.set(null);
  else if (result.status === "offered") appNews?.set(result.version);
  return result;
}
function workstationRows(viewer) {
  const rows = bundledLocal ? [{
    id: LOCAL_ID,
    local: true,
    name: TERM.local,
    origin: LOCAL_ORIGIN,
    current: viewer === LOCAL_ID,
    status: local.running ? "online" : "unchecked"
  }] : [];
  for (const row of remotes.list()) {
    rows.push({
      id: row.id,
      local: false,
      name: row.name,
      origin: row.origin,
      current: viewer === row.id,
      status: statuses.get(row.id)?.status ?? "unchecked",
      ...row.install && { install: row.install },
      proxy: row.proxy ?? "system",
      ...row.ca && { ca: { fingerprint: caFingerprint(row.ca) } }
    });
  }
  return rows;
}
const fingerprints = /* @__PURE__ */ new Map();
function caFingerprint(pem) {
  let found = fingerprints.get(pem);
  if (found === void 0) {
    found = hostCa(pem)?.fingerprint ?? "";
    fingerprints.set(pem, found);
  }
  return found;
}
function launcherRows() {
  return workstationRows().map(({ id, local: own, name, origin, status }) => ({ id, local: own, name, origin, status }));
}
function onLauncherPage() {
  return !quitting && !!launcher && !launcher.webContents.isDestroyed() && launcher.webContents.getURL() === launcherPage?.url;
}
function announce() {
  for (const host of allHosts()) {
    if (!host.contents.isDestroyed()) host.contents.send(CLIENT_WORKSTATIONS.changed, workstationRows(host.id));
  }
  if (onLauncherPage()) launcher.webContents.send(WORKSTATIONS_CHANGED, launcherRows());
}
function setStatus(id, status) {
  const before = statuses.get(id)?.status;
  statuses.set(id, { status, checkedAt: Date.now() });
  if (before !== status) announce();
}
function noteResult(id, result) {
  const status = result.ok ? "online" : failureStatus(result.code);
  if (id && status) setStatus(id, status);
}
function partitionName(origin, owned, ca = owned ? void 0 : hostNetwork(origin).ca) {
  if (owned) return "workstation-owned";
  return `workstation-${node_crypto.createHash("sha256").update(ca ? `${origin}
${caFingerprint(ca)}` : origin).digest("hex")}`;
}
function workstationSession(origin, owned, ca = owned ? void 0 : hostNetwork(origin).ca) {
  const profile = electron.session.fromPartition(partitionName(origin, owned, ca));
  profile.setPermissionRequestHandler((_contents, permission, reply, details) => reply(allowsPermission(origin, permission, details.requestingUrl)));
  profile.setPermissionCheckHandler((_contents, permission, requesting, details) => allowsPermission(origin, permission, requesting, details.embeddingOrigin));
  if (!owned) void partitions.prepare(profile, origin, ca);
  return profile;
}
async function remoteSession(origin) {
  const { ca } = hostNetwork(origin);
  const profile = workstationSession(origin, false, ca);
  await partitions.prepare(profile, origin, ca);
  return profile;
}
function applyProxy(origin) {
  const { ca } = hostNetwork(origin);
  return partitions.changed(workstationSession(origin, false, ca), origin, ca).catch((error) => console.error("Cannot apply a host's proxy mode:", error));
}
function probeHost(row) {
  const running = probes.get(row.id);
  if (running) return running;
  const task = remoteSession(row.origin).then((profile) => probe(netRequest(electron.net, profile, row.origin))).then((status) => {
    if (remotes.get(row.id)?.origin === row.origin) setStatus(row.id, status);
  }).finally(() => probes.delete(row.id));
  probes.set(row.id, task);
  return task;
}
function probeStale() {
  const now = Date.now();
  for (const row of remotes.list()) {
    if (now - (statuses.get(row.id)?.checkedAt ?? 0) > statusLifetime) void probeHost(row);
  }
}
async function signInRemote(origin, name, key, reuse, signal) {
  const profile = await remoteSession(origin);
  const result = await signIn({
    request: netRequest(electron.net, profile, origin, void 0, signal),
    name,
    key,
    reuse,
    hasCookie: async () => (await profile.cookies.get({ url: origin, name: "pi_web_session" })).length > 0
  });
  return result.ok || result.code !== "tls" ? result : { ...result, message: await tlsFailureMessage(origin, name) };
}
async function tlsFailureMessage(origin, name) {
  const targets2 = await remoteInstall.targets().catch(() => ({}));
  return tlsMessage(name, origin, remotes.list(), targets2);
}
function refreshUpdateMenu() {
  const menu = electron.Menu.getApplicationMenu();
  const check = menu?.getMenuItemById("update-workstation");
  const cancel = menu?.getMenuItemById("cancel-local-update");
  const client = menu?.getMenuItemById("update-mac-client");
  const owned = currentId === LOCAL_ID && !!ownedHost() && local.running && !quitting;
  const shown = currentHost();
  const remote = !!shown && shown.id !== LOCAL_ID && shown.updates === true && !quitting;
  if (check) check.enabled = owned && !local.updating || remote;
  if (cancel) cancel.enabled = owned && local.canCancelUpdate;
  if (client) {
    client.enabled = !quitting && !appUpdate.busy;
    client.label = appUpdate.busy ? "正在检查更新…" : "检查更新…";
  }
  syncMenuBar();
}
let windowCanvas;
function applyWindowBackground() {
  const dark = electron.nativeTheme.shouldUseDarkColors;
  stage?.setBackground(windowBackground(dark, windowCanvas));
  if (launcher && !launcher.webContents.isDestroyed()) launcher.webContents.send(THEME, dark);
}
function applyTheme(theme, canvas) {
  electron.nativeTheme.themeSource = theme;
  windowCanvas = canvas;
  applyWindowBackground();
  try {
    themeCache.save(theme);
  } catch (error) {
    console.error("Cannot cache the theme for the next start:", error);
  }
}
function dropHost(host) {
  untrack(host);
  host.dropping = true;
  host.loading?.(failText.loadFailed);
  if (stage) stage.close(host.view);
  else if (!host.contents.isDestroyed()) host.contents.close();
  refreshUpdateMenu();
}
function closeHosts() {
  for (const host of allHosts()) dropHost(host);
  currentId = pendingUpdate = void 0;
  refreshUpdateMenu();
}
function mainStage() {
  if (stage) return stage;
  keptInMenuBar = false;
  void electron.app.dock?.show();
  const window = new electron.BaseWindow({
    width: 1280,
    height: 840,
    minWidth: 600,
    minHeight: 460,
    show: false,
    // macOS: an inset title bar whose traffic lights sit in the host pages' top rows (the preload's windowChrome) and
    // the launcher page's top strip.
    ...windowOptions(process.platform, electron.nativeTheme.shouldUseDarkColors)
  });
  windowCanvas = void 0;
  const current2 = createStage(window, windowBackground(electron.nativeTheme.shouldUseDarkColors));
  const view = new electron.WebContentsView({ webPreferences: { ...isolatedPreferences, preload: node_path.join(__dirname, "../preload/index.js") } });
  const contents = view.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-frame-navigate", (event) => event.preventDefault());
  contents.on("will-redirect", (event) => event.preventDefault());
  contents.on("will-attach-webview", (event) => event.preventDefault());
  stage = current2;
  launcher = view;
  if (windowChrome(process.platform)) {
    const notify = (fullScreen) => {
      for (const host of allHosts()) if (!host.contents.isDestroyed()) host.contents.send(WINDOW_FULL_SCREEN_CHANGED, fullScreen);
    };
    window.on("enter-full-screen", () => notify(true));
    window.on("leave-full-screen", () => notify(false));
  }
  window.on("close", (event) => appQuit.closeWindow(event));
  window.on("closed", () => {
    settleLocalSwitch(switchFailure());
    closeHosts();
    current2.close(view);
    if (stage === current2) stage = launcher = launcherPage = void 0;
    if (keptInMenuBar) {
      electron.app.dock?.hide();
      syncMenuBar();
      return;
    }
    void local.close()?.catch((error) => console.error(error.message));
  });
  return current2;
}
function showLauncherPage() {
  currentId = void 0;
  if (windowCanvas !== void 0) {
    windowCanvas = void 0;
    applyWindowBackground();
  }
  mainStage().show(launcher);
  refreshUpdateMenu();
}
function present(host) {
  const replaced = hosts.get(host.id);
  if (opening.get(host.id) === host) {
    opening.delete(host.id);
    hosts.set(host.id, host);
  }
  currentId = host.id;
  settleLocalSwitch(host.id === LOCAL_ID ? { ok: true } : switchFailure(failText.switchInterrupted));
  if (host.theme && (host.theme !== electron.nativeTheme.themeSource || host.canvas !== windowCanvas)) applyTheme(host.theme, host.canvas);
  const current2 = mainStage();
  current2.show(host.view);
  current2.window.show();
  if (replaced && replaced !== host) dropHost(replaced);
  refreshUpdateMenu();
  if (host.id !== LOCAL_ID) setStatus(host.id, "online");
  announce();
  void remotes.saveLast(host.id).catch((error) => console.error("Cannot record the last host:", error));
}
function hostFailed(host, message) {
  if (hosts.get(host.id) !== host || quitting) return;
  const shown = currentId === host.id;
  if (host.id === LOCAL_ID && shown) {
    showSettings(message);
    return;
  }
  dropHost(host);
  if (shown) showLauncher(message);
}
function createHostView(id, origin) {
  const current2 = mainStage();
  const view = new electron.WebContentsView({
    // Every host page gets the Client App bridge; only the local entry gets the local update bridge.
    webPreferences: {
      ...isolatedPreferences,
      session: workstationSession(origin, id === LOCAL_ID),
      preload: node_path.join(__dirname, "../preload/local-workstation.js")
    }
  });
  const contents = view.webContents;
  const host = { id, origin, view, contents, partition: partitionName(origin, id === LOCAL_ID) };
  const previous = opening.get(id);
  if (previous) dropHost(previous);
  opening.set(id, host);
  const fail2 = (message) => {
    if (host.loading) host.loading(message);
    else hostFailed(host, message);
  };
  const showHost = () => {
    if (currentId !== id) return void openHost(id, "page");
    const stage2 = mainStage();
    stage2.window.show();
    stage2.window.focus();
  };
  contents.setWindowOpenHandler(({ url }) => {
    if (isPageBlob(origin, url)) return { action: "allow", overrideBrowserWindowOptions: imageWindow };
    if (isPreviewPage(origin, url)) openPreview(origin, contents.session, url, showHost);
    if (url === releasesUrl || url === githubDeviceUrl || url === androidDownloadUrl || isTailscaleLoginPage(url)) void electron.shell.openExternal(url);
    return { action: "deny" };
  });
  contents.on("did-create-window", (window, { url }) => lockImageWindow(window, url));
  contents.on("will-frame-navigate", (event) => {
    if (!(event.isMainFrame ? allowsAppNavigation(origin, event.url) : isWebTabFrame(origin, event.url))) event.preventDefault();
  });
  contents.on("will-redirect", (event) => {
    if (event.isMainFrame ? allowsAppNavigation(origin, event.url) : isWebTabFrame(origin, event.url)) return;
    event.preventDefault();
    if (event.isMainFrame && host.loading) fail2("主机将页面重定向到了不允许的地址。");
  });
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.on("context-menu", (_event, params) => {
    if (params.editFlags.canCopy && params.selectionText) {
      electron.Menu.buildFromTemplate([{ role: "copy", label: "复制" }]).popup({ window: current2.window, ...params.frame && { frame: params.frame } });
    }
  });
  contents.on("will-prevent-unload", (event) => {
    const options = {
      type: "warning",
      buttons: ["离开", "留下"],
      defaultId: 1,
      cancelId: 1,
      message: "文件栏有未保存的改动",
      detail: "离开或刷新此页会丢掉这些改动。"
    };
    const choice = alive(current2.window) ? electron.dialog.showMessageBoxSync(current2.window, options) : electron.dialog.showMessageBoxSync(options);
    if (choice === 0) event.preventDefault();
  });
  contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
    if (isMainFrame && !allowsAppNavigation(origin, url)) fail2("主机导航到了不允许的地址。");
  });
  contents.on("did-navigate", (_event, url, status) => {
    if (host.updates) {
      host.updates = false;
      refreshUpdateMenu();
    }
    if (!allowsAppNavigation(origin, url)) fail2("主机导航到了不允许的地址。");
    else if (status >= 400) fail2(`主机界面加载失败（HTTP ${status}）。`);
  });
  contents.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
    if (isMainFrame && code !== -3) fail2(`主机界面加载失败（${description}）。`);
  });
  contents.on("render-process-gone", () => fail2("主机页面已退出，请重新打开。"));
  contents.once("destroyed", () => {
    if (host.dropping) return;
    untrack(host);
    host.loading?.(failText.loadFailed);
    refreshUpdateMenu();
  });
  current2.stage(view);
  return host;
}
function loadHost(host) {
  return new Promise((resolve) => {
    let timer;
    const settle = (result) => {
      if (!host.loading) return;
      host.loading = void 0;
      clearTimeout(timer);
      resolve(result);
    };
    host.loading = (message) => settle({ ok: false, code: "load-failed", message });
    timer = setTimeout(() => settle({ ok: false, code: "timeout", message: failText.loadTimeout }), loadTimeout);
    const failed2 = host.id === LOCAL_ID ? "无法打开本机界面。" : failText.loadFailed;
    host.contents.loadURL(`${host.origin}/app/`).then(
      () => settle(quitting || opening.get(host.id) !== host ? { ok: false, code: "load-failed", message: failed2 } : { ok: true }),
      () => settle({ ok: false, code: "load-failed", message: failed2 })
    );
  });
}
function busyFailure(message = failText.busy) {
  return { ok: false, code: "busy", message };
}
const notFound = () => ({ ok: false, code: "not-found", message: failText.notFound });
function localBlocks() {
  return local.busy && (!local.running || local.updating);
}
async function withSwitch(task) {
  if (quitting || switching) return busyFailure(failText.switching);
  switching = true;
  try {
    return await task();
  } finally {
    switching = false;
  }
}
async function openRemote(row) {
  if (localBlocks()) return busyFailure();
  const cached = hosts.get(row.id);
  if (cached && cached.origin === row.origin && !cached.contents.isDestroyed() && cached.partition === partitionName(row.origin, false)) {
    present(cached);
    return { ok: true };
  }
  const key = await remotes.readKey(row.id).catch(() => void 0);
  if (key === void 0) return authFailure("key-rejected", row.name);
  const signedIn = await signInRemote(row.origin, row.name, key, true);
  noteResult(row.id, signedIn);
  if (!signedIn.ok) return signedIn;
  if (quitting || remotes.get(row.id)?.origin !== row.origin) return notFound();
  const host = createHostView(row.id, row.origin);
  const loaded = await loadHost(host);
  if (!loaded.ok) {
    dropHost(host);
    return loaded;
  }
  present(host);
  return { ok: true };
}
function openHost(id, from) {
  if (id === LOCAL_ID) return openLocal(from);
  return withSwitch(async () => {
    const row = isRemoteId(id) ? remotes.get(id) : void 0;
    return row ? openRemote(row) : notFound();
  });
}
function localStep(step, detail) {
  if (onLauncherPage()) launcher.webContents.send(STATUS, LOCAL_STARTING, true, step, detail);
}
async function askImageUpgrade(current2, lowest) {
  const answer = await appUpdateDialog({
    type: "question",
    message: "本机镜像需要升级",
    detail: `本机镜像是 base level ${current2}，这个版本的 Polyforge 需要 base level ${lowest} 或更高。升级会从分发频道下载新镜像并用它启动本机：数据保留，失败会自动回到当前镜像；容器里自行用 apt 装的软件会丢失。`,
    buttons: ["取消", "升级镜像"],
    defaultId: 1,
    cancelId: 0
  });
  return answer.response === 1 && !quitting;
}
function openLocalView() {
  const host = createHostView(LOCAL_ID, LOCAL_ORIGIN);
  const profile = host.contents.session;
  const wanted = () => !quitting && opening.get(LOCAL_ID) === host;
  void (async () => {
    await profile.setProxy({ mode: "direct" });
    if (!wanted() || !await signInLocal(local, profile, wanted)) return;
    const loaded = await loadHost(host);
    if (!wanted()) return;
    if (loaded.ok) present(host);
    else showSettings(loaded.message);
  })().catch(() => {
    if (wanted()) showSettings("无法打开本机界面。");
  });
  return host;
}
let imageNoticeShown = false;
function noteImageOutcome() {
  const outcome = local.imageOutcome;
  if (outcome !== "reverted" && outcome !== "held" || imageNoticeShown || quitting) return;
  imageNoticeShown = true;
  void appUpdateDialog({ type: "warning", ...WORKSTATION_COPY.localImage[outcome] }).catch(() => {
  });
}
async function startLocal() {
  try {
    if (!await local.start(localStep, askImageUpgrade)) return { error: "" };
    noteImageOutcome();
    localStep("interface");
    try {
      openLocalView();
    } catch {
      showSettings("无法打开本机界面。");
      return { error: "" };
    }
    announce();
    return {};
  } catch (error) {
    return { error: error instanceof Error ? error.message : "无法启动本机。" };
  }
}
async function openLocal(from) {
  if (!bundledLocal) return notFound();
  if (switching || quitting) return busyFailure(failText.switching);
  const cached = hosts.get(LOCAL_ID);
  if (cached && !cached.contents.isDestroyed() && local.running && !local.updating) {
    present(cached);
    return { ok: true };
  }
  if (!cached && local.running && !local.updating) {
    if (!opening.has(LOCAL_ID)) openLocalView();
    return { ok: true };
  }
  if (local.busy) return busyFailure();
  if (from === "page") {
    showLocalStart();
    return { ok: true };
  }
  const result = await startLocal();
  return result.error ? { ok: false, code: "load-failed", message: result.error } : { ok: true };
}
function loadLauncherPage(url) {
  mainStage();
  if (launcherPage?.url === url) return launcherPage;
  return launcherPage = { url, ready: launcher.webContents.loadURL(url) };
}
function showSettings(message = "", url = launcherPage?.url ?? startupLauncherUrl) {
  settleLocalSwitch(switchFailure(message));
  if (quitting) return;
  const page = loadLauncherPage(url);
  showLauncherPage();
  closeHosts();
  const notify = (text2, busy2 = false) => {
    if (!quitting && launcherPage === page && launcher.webContents.getURL() === page.url) launcher.webContents.send(STATUS, text2, busy2);
  };
  const cleanup = local.close();
  const result = cleanup ? cleanup.then(() => message, (error) => error.message).finally(syncMenuBar) : message;
  void page.ready.then(async () => {
    if (quitting || launcherPage !== page) return;
    if (cleanup) notify("正在等待本机清理…", true);
    stage.window.show();
    notify(await result);
    announce();
  }).catch((error) => console.error("Cannot load the launcher:", error));
}
function showLauncher(message = "") {
  settleLocalSwitch(switchFailure(message));
  if (quitting) return;
  const page = loadLauncherPage(launcherUrl);
  showLauncherPage();
  void page.ready.then(() => {
    if (quitting || launcherPage !== page) return;
    stage.window.show();
    announce();
    if (message) launcher.webContents.send(STATUS, message, false);
  }).catch((error) => console.error("Cannot load the launcher:", error));
}
function showLocalStart() {
  const page = loadLauncherPage(localLauncherUrl);
  showLauncherPage();
  void page.ready.then(() => {
    if (quitting || launcherPage !== page) return;
    stage.window.show();
    void runLocalStart(page);
  }).catch((error) => console.error("Cannot load the launcher:", error));
}
async function runLocalStart(page) {
  const active = () => !quitting && launcherPage === page;
  const contents = launcher.webContents;
  const cleanup = local.close();
  if (cleanup) {
    contents.send(STATUS, "正在等待本机清理…", true);
    try {
      await cleanup;
    } catch (error) {
      settleLocalSwitch(switchFailure(error.message));
      if (active()) contents.send(STATUS, error.message, false);
      return;
    }
  }
  if (!active()) return;
  contents.send(STATUS, LOCAL_STARTING, true);
  const result = await startLocal();
  if (result.error !== void 0) settleLocalSwitch(switchFailure(result.error));
  if (result.error && active() && !ownedHost() && !local.busy) {
    contents.send(STATUS, result.error, false);
  }
}
function openLauncher(autoStart, url = startupLauncherUrl, show = true) {
  settleLocalSwitch(switchFailure());
  const page = loadLauncherPage(url);
  showLauncherPage();
  void page.ready.then(async () => {
    if (quitting || launcherPage !== page) return;
    if (show) stage.window.show();
    if (autoStart && bundledLocal) await runLocalStart(page);
  }).catch((error) => console.error("Cannot load the launcher:", error));
  return page;
}
async function startUp() {
  const { invalid: invalid2 } = await remotesLoaded;
  const last = await remotes.readLast();
  if (quitting || stage) return;
  if (bundledLocal && local.busy) {
    const page2 = openLauncher(false, launcherUrl, false);
    await page2.ready.catch(() => {
    });
    const result2 = await openLocal("launcher");
    if (!result2.ok && !quitting && launcherPage === page2) showLauncher(result2.message);
    return;
  }
  const ids = [...bundledLocal ? [LOCAL_ID] : [], ...remotes.list().map((row2) => row2.id)];
  const target = last && ids.includes(last) ? last : ids.length === 1 ? ids[0] : void 0;
  if (target === LOCAL_ID) {
    openLauncher(true, localLauncherUrl);
    return;
  }
  const page = openLauncher(false, launcherUrl, !target);
  const { window } = stage;
  const contents = launcher.webContents;
  const active = () => !quitting && launcherPage === page;
  const tell = (message, busy2 = false) => {
    if (active()) contents.send(STATUS, message, busy2);
  };
  await page.ready.catch(() => {
  });
  if (invalid2) tell(WORKSTATION_COPY.launcher.invalidList(node_path.basename(invalid2)));
  if (!target) return;
  const row = remotes.get(target);
  let done = false;
  const reveal = setTimeout(() => {
    if (done || !active() || currentId !== void 0) return;
    window.show();
    tell(WORKSTATION_COPY.menu.opening(row.name), true);
  }, quietOpen);
  const result = await openHost(target, "launcher");
  done = true;
  clearTimeout(reveal);
  if (!active()) return;
  if (result.ok) {
    tell("");
    return;
  }
  window.show();
  announce();
  tell(result.message);
}
let quitPage;
let quitState;
function sendQuitState() {
  const contents = launcher?.webContents;
  if (quitState && quitPage && contents && !contents.isDestroyed() && contents.getURL() === quitPage.url) contents.send(QUIT_STATUS, quitState);
}
function showQuit(view) {
  quitState = view;
  if (quitPage) return sendQuitState();
  const page = quitPage = loadLauncherPage(quitLauncherUrl);
  showLauncherPage();
  closeHosts();
  void page.ready.then(() => {
    if (launcherPage !== page) return;
    stage?.window.show();
    sendQuitState();
  }).catch((error) => console.error("Cannot load the quit view:", error));
}
function quitMode() {
  return local.idle && local.mode === "background" ? "background" : "foreground";
}
function syncMenuBar() {
  bar.sync(!quitting && local.busy && local.mode === "background");
}
function openWindow() {
  const window = stage?.window;
  if (alive(window)) {
    window.show();
    window.focus();
    return;
  }
  void startUp();
}
async function startQuietly() {
  electron.app.dock?.hide();
  try {
    if (!await local.start(() => syncMenuBar(), askImageUpgrade)) return;
  } catch (error) {
    if (!quitting) showSettings(error instanceof Error ? error.message : "无法启动本机。", localLauncherUrl);
    return;
  }
  noteImageOutcome();
  refreshUpdateMenu();
  if (local.mode !== "background") openWindow();
}
const appQuit = quitFlow({
  mode: quitMode,
  held: () => remoteInstall.quitHeld(),
  begin(keep) {
    quitting = true;
    appNews?.stop();
    settleLocalSwitch(switchFailure());
    syncMenuBar();
    const remote = allHosts().some((host) => host.id !== LOCAL_ID);
    return { stop: keep ? void 0 : local.close(), remote };
  },
  hide() {
    keptInMenuBar = true;
  },
  show: showQuit,
  quit: () => electron.app.quit(),
  exit: () => electron.app.exit(0),
  // app.exit() skips will-quit, whose cleanup is the copied host key leaving the clipboard (local-ipc.ts).
  cleanup: () => localIpc.clearHostKey()
});
function fromLauncher(event) {
  const contents = launcher?.webContents;
  const frame = event.senderFrame;
  return !!contents && !contents.isDestroyed() && event.sender === contents && frame === contents.mainFrame && frame.url === launcherPage?.url;
}
electron.ipcMain.handle(LOCAL_AVAILABILITY, (event) => fromLauncher(event) ? local.unavailable() : "此页面无权启动本机。");
electron.ipcMain.handle(START_LOCAL, (event) => quitting || !fromLauncher(event) ? { error: "此页面无权启动本机。" } : startLocal());
electron.ipcMain.handle(CANCEL, (event) => {
  if (fromLauncher(event)) showSettings();
});
electron.ipcMain.handle(FORCE_QUIT, (event) => {
  if (fromLauncher(event)) appQuit.forceQuit();
});
electron.ipcMain.handle(WORKSTATIONS, async (event) => {
  if (quitting || !fromLauncher(event)) throw new Error(REFUSED);
  await remotesLoaded;
  probeStale();
  return launcherRows();
});
electron.ipcMain.handle(OPEN_WORKSTATION, async (event, id) => {
  if (quitting || !fromLauncher(event)) throw new Error(REFUSED);
  await remotesLoaded;
  return typeof id === "string" ? openHost(id, "launcher") : notFound();
});
electron.ipcMain.handle(ADD_WORKSTATION, (event, input) => {
  if (quitting || !fromLauncher(event)) throw new Error(REFUSED);
  const { name, origin, key } = input ?? {};
  return addHost({ name, origin, key });
});
function senderHost(event) {
  if (quitting) return void 0;
  const frame = event.senderFrame;
  for (const host of allHosts()) {
    const { contents } = host;
    if (!contents.isDestroyed() && event.sender === contents && !!frame && frame === contents.mainFrame && allowsAppNavigation(host.origin, frame.url)) return host;
  }
  return void 0;
}
function handlePage(channel, shownOnly, handler) {
  electron.ipcMain.handle(channel, async (event, ...args) => {
    const host = senderHost(event);
    if (!host || shownOnly && currentHost() !== host) throw new Error(REFUSED);
    await remotesLoaded;
    return handler(host, ...args);
  });
}
const text = (value) => typeof value === "string" ? value : void 0;
const networkFailure = () => ({ ok: false, code: "invalid", field: "origin", message: WORKSTATION_COPY.err.network });
function addHost(input, options, signal) {
  return withSwitch(async () => {
    await remotesLoaded;
    const draft = {
      name: text(input.name) ?? "",
      origin: text(input.origin) ?? "",
      key: text(input.key) ?? "",
      ...input.install !== void 0 && { install: input.install }
    };
    const saved = remotes.list();
    const issue2 = draftIssue(draft, { names: saved.map((row) => row.name), origins: saved.map((row) => row.origin) });
    if (issue2) return issueFailure(issue2);
    if (localBlocks()) return busyFailure();
    const origin = workstationOrigin(draft.origin);
    const name = draft.name.trim();
    const ca = input.ca === void 0 ? void 0 : hostCa(input.ca)?.pem;
    if (input.ca !== void 0 && (!ca || !origin.startsWith("https://"))) return networkFailure();
    if (ca) pendingNetwork.set(origin, { proxy: "system", ca });
    try {
      const signedIn = await signInRemote(origin, name, draft.key, false, signal);
      if (signal?.aborted) return cancelled();
      if (!signedIn.ok) return signedIn;
      const added = await remotes.add({ name, origin, key: draft.key, ...draft.install && { install: draft.install }, ...ca && { ca } });
      if (!added.ok) return issueFailure(added);
      if (options?.open === false) {
        setStatus(added.record.id, "online");
        return { ok: true, id: added.record.id };
      }
      const opened = await openRemote(added.record);
      if (!opened.ok) {
        await remotes.remove(added.record.id).catch((error) => console.error("Cannot undo an added host:", error));
        statuses.delete(added.record.id);
        announce();
        return opened;
      }
      return { ok: true, id: added.record.id };
    } finally {
      if (ca) pendingNetwork.delete(origin);
    }
  });
}
function forget(row) {
  const cached = hosts.get(row.id);
  if (cached && cached.origin === row.origin) dropHost(cached);
  statuses.delete(row.id);
  const profile = workstationSession(row.origin, false, row.ca);
  void Promise.all([profile.clearStorageData(), profile.clearCache()]).catch((error) => console.error("Cannot clear a removed host's data:", error));
}
async function movePage(id) {
  const row = remotes.get(id);
  const page = hosts.get(id);
  if (!row || !page || page.contents.isDestroyed() || page.partition === partitionName(row.origin, false)) return { ok: true };
  if (currentId === id) return openRemote(row);
  dropHost(page);
  return { ok: true };
}
function updateHost(id, change, options, trusted) {
  return withSwitch(async () => {
    const row = typeof id === "string" ? remotes.get(id) : void 0;
    if (!row) return notFound();
    const { name, origin: address, key, proxy } = change ?? {};
    if (proxy !== void 0 && proxy !== "system" && proxy !== "direct") return networkFailure();
    const wanted = {
      ...name !== void 0 && { name: text(name) ?? "" },
      ...text(key) && { key },
      ...proxy !== void 0 && { proxy }
    };
    let origin = row.origin;
    if (address !== void 0) {
      try {
        origin = workstationOrigin(address);
      } catch (error) {
        return { ok: false, code: "invalid", field: "origin", message: error.message };
      }
    }
    const ca = trusted?.ca === void 0 ? void 0 : hostCa(trusted.ca)?.pem;
    if (trusted?.ca !== void 0 && (!ca || !origin.startsWith("https://"))) return networkFailure();
    const moved = origin !== row.origin;
    if (wanted.key) {
      const issue2 = keyIssue(wanted.key);
      if (issue2) return issueFailure(issue2);
    }
    const network2 = { proxy: wanted.proxy ?? row.proxy ?? "system", ...ca ? { ca } : !moved && row.ca ? { ca: row.ca } : {} };
    const checking = moved || Boolean(ca);
    if (checking) pendingNetwork.set(origin, network2);
    try {
      if (moved || wanted.key) {
        const key2 = wanted.key ?? await remotes.readKey(row.id).catch(() => void 0);
        if (!key2) return authFailure("key-rejected", row.name);
        const checked = await signInRemote(origin, wanted.name?.trim() || row.name, key2, false);
        if (!checked.ok) return checked;
      }
    } finally {
      if (checking) pendingNetwork.delete(origin);
    }
    const updated = await remotes.update(row.id, { ...wanted, ...moved && { origin }, ...ca && { ca } });
    if (!updated.ok) return issueFailure(updated);
    if (!moved && wanted.proxy !== void 0 && wanted.proxy !== (row.proxy ?? "system")) await applyProxy(origin);
    if (!moved && ca) {
      const shifted = await movePage(row.id);
      if (!shifted.ok) return shifted;
    }
    if (moved) {
      const old = hosts.get(row.id);
      if (old && currentId === row.id) {
        const opened = await openRemote(updated.record);
        if (!opened.ok) return opened;
      }
      forget(row);
    }
    if (moved || wanted.key) setStatus(row.id, "online");
    announce();
    if (options?.open === true && currentId !== row.id) return openRemote(updated.record);
    return { ok: true };
  });
}
async function trustCa(id, pem) {
  await remotesLoaded;
  const row = remotes.get(id);
  if (!row) return notFound();
  const ca = hostCa(pem)?.pem;
  if (!ca || !row.origin.startsWith("https://")) return networkFailure();
  const updated = await remotes.update(row.id, { ca });
  if (!updated.ok) return issueFailure(updated);
  announce();
  setTimeout(() => {
    void withSwitch(() => movePage(row.id)).then((moved) => {
      if (!moved.ok) console.error(`Cannot open ${row.name} under its new CA: ${moved.message}`);
    });
  }, 100);
  return { ok: true };
}
async function signInAgain(host, options) {
  const { contents } = host;
  if (host.id === LOCAL_ID) {
    try {
      if (!local.running || !await signInLocal(local, contents.session, () => allHosts().includes(host))) return busyFailure();
    } catch {
      return { ok: false, code: "unreachable", message: failText.offline(TERM.local) };
    }
  } else {
    const row = remotes.get(host.id);
    if (!row || row.origin !== host.origin) return notFound();
    const key = await remotes.readKey(row.id).catch(() => void 0);
    if (key === void 0) return authFailure("key-rejected", row.name);
    const result = await signInRemote(row.origin, row.name, key, true);
    noteResult(row.id, result);
    if (!result.ok) return result;
  }
  if (options?.reload === false) return { ok: true };
  setTimeout(() => {
    if (allHosts().includes(host) && !contents.isDestroyed()) contents.reloadIgnoringCache();
  }, 100);
  return { ok: true };
}
function installerSourceOnce() {
  installer ??= installerSource(channelFetch, release).catch((error) => {
    console.error("Cannot read the installer source:", error);
    installer = void 0;
    return null;
  });
  return installer;
}
async function switchToLocal() {
  if (localSwitch) return busyFailure(failText.switching);
  const shown = new Promise((resolve) => {
    localSwitch = resolve;
  });
  const started = await openLocal("page");
  if (!started.ok) settleLocalSwitch(started);
  return shown;
}
async function removeShown(host, id) {
  const row = typeof id === "string" && id === host.id ? remotes.get(id) : void 0;
  if (!row || row.origin !== host.origin) return notFound();
  if (!bundledLocal) return { ok: false, code: "busy", message: failText.removeCurrent };
  const switched = await switchToLocal();
  if (!switched.ok) return { ...switched, message: failText.removeNoSwitch(row.name, switched.message) };
  if (remotes.get(row.id)?.origin !== row.origin || !await remotes.remove(row.id)) return notFound();
  statuses.delete(row.id);
  void remoteInstall.forget(row.id);
  announce();
  setTimeout(() => forget(row), 100);
  return { ok: true };
}
const remoteInstall = registerRemoteInstall({ ipc: electron.ipcMain, app: electron.app, userData, ready: remotesLoaded, quitting: () => quitting, confirmQuit: confirmQuitDuringImageUpgrade, sender: (event) => {
  const host = senderHost(event);
  return host && { shown: currentHost() === host };
}, installerSource: installerSourceOnce, latestInstallerSource: () => latestInstallerSource(channelFetch), aihubSource: (arch) => aihubSource(channelFetch, arch), saved: () => remotes.list(), addHost, updateHost: (id, change, options) => updateHost(id, { key: change.key, origin: change.origin }, options, { ca: change.ca }), trustCa });
registerMigration({ ipc: electron.ipcMain, app: electron.app, ready: remotesLoaded, quitting: () => quitting, sender: (event) => {
  const host = senderHost(event);
  return host && { id: host.id, shown: currentHost() === host };
}, net: electron.net, partition: workstationSession, remote: (id) => remotes.get(id), readKey: (id) => remotes.readKey(id), signInRemote: (origin, name, key, reuse) => signInRemote(origin, name, key, reuse), tlsMessage: tlsFailureMessage, local: bundledLocal ? { running: () => local.running, signIn: (profile) => signInLocal(local, profile, () => !quitting) } : void 0, userData, home: electron.app.getPath("home"), dialog: electron.dialog, window: () => stage?.window });
handlePage(CLIENT_WORKSTATIONS.list, false, (host) => {
  probeStale();
  return workstationRows(host.id);
});
handlePage(CLIENT_WORKSTATIONS.refresh, false, async (host) => {
  await Promise.all(remotes.list().map(probeHost));
  return workstationRows(host.id);
});
handlePage(CLIENT_WORKSTATIONS.generateKey, false, () => node_crypto.randomBytes(32).toString("base64url"));
const attempts = /* @__PURE__ */ new Map();
const cancelled = () => ({ ok: false, code: "cancelled", message: failText.cancelled });
async function withAttempt(host, id, task) {
  const attempt = typeof id === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(id) && !attempts.has(id) ? id : void 0;
  if (!attempt) return task();
  const abort = new AbortController();
  attempts.set(attempt, { host, abort });
  try {
    return await task(abort.signal);
  } finally {
    if (attempts.get(attempt)?.abort === abort) attempts.delete(attempt);
  }
}
handlePage(CLIENT_WORKSTATIONS.abort, false, (host, id) => {
  const found = typeof id === "string" ? attempts.get(id) : void 0;
  if (!found || found.host !== host) return;
  attempts.delete(id);
  found.abort.abort();
});
handlePage(CLIENT_WORKSTATIONS.test, false, (host, input) => withAttempt(
  host,
  input?.attempt,
  (signal) => testHost(input, signal)
));
async function testHost(input, signal) {
  const { origin: address, key: given, id } = input ?? {};
  let origin;
  try {
    origin = workstationOrigin(address);
  } catch (error) {
    return { ok: false, code: "invalid", field: "origin", message: error.message };
  }
  const saved = id === void 0 ? void 0 : typeof id === "string" ? remotes.get(id) : void 0;
  if (id !== void 0 && !saved) return notFound();
  let key = text(given) ?? "";
  if (key) {
    const issue2 = keyIssue(key);
    if (issue2) return issueFailure(issue2);
  } else {
    const stored = saved && await remotes.readKey(saved.id).catch(() => void 0);
    if (!stored) return issueFailure(keyIssue(""));
    key = stored;
  }
  const result = await signInRemote(origin, saved?.name ?? new URL(origin).host, key, false, signal);
  if (signal?.aborted) return cancelled();
  noteResult(remotes.list().find((row) => row.origin === origin)?.id, result);
  return result;
}
handlePage(CLIENT_WORKSTATIONS.add, true, (host, draft) => {
  const { name, origin, key, install, attempt } = draft ?? {};
  return withAttempt(host, attempt, (signal) => addHost({ name, origin, key, install }, void 0, signal));
});
handlePage(CLIENT_WORKSTATIONS.open, true, (_host, id) => typeof id === "string" ? openHost(id, "page") : notFound());
handlePage(CLIENT_WORKSTATIONS.update, true, (_host, id, change, options) => updateHost(id, change, options));
handlePage(CLIENT_WORKSTATIONS.remove, true, async (_host, id) => {
  const row = typeof id === "string" ? remotes.get(id) : void 0;
  if (!row) return notFound();
  if (row.id === currentId) return { ok: false, code: "busy", message: failText.removeCurrent };
  if (!await remotes.remove(row.id)) return notFound();
  forget(row);
  void remoteInstall.forget(row.id);
  announce();
  return { ok: true };
});
handlePage(CLIENT_WORKSTATIONS.removeCurrent, true, (host, id) => removeShown(host, id));
handlePage(CLIENT_WORKSTATIONS.signInAgain, false, (host, options) => signInAgain(host, options));
handlePage(CLIENT_WORKSTATIONS.installerSource, false, () => installerSourceOnce());
electron.ipcMain.on(WINDOW_THEME_SOURCE, (event, theme, canvas) => {
  const host = senderHost(event);
  if (!host || !isThemeSource(theme)) return;
  host.theme = theme;
  host.canvas = isWindowCanvas(canvas) ? canvas : void 0;
  if (currentHost() === host) applyTheme(theme, host.canvas);
});
electron.ipcMain.on(CLIENT_HOST_UPDATE.ready, (event, ready) => {
  const host = senderHost(event);
  if (!host) return;
  host.updates = ready === true;
  refreshUpdateMenu();
});
electron.ipcMain.on(CLIENT_SETTINGS.ready, (event, ready) => {
  const host = senderHost(event);
  if (host) host.settings = ready === true;
});
electron.ipcMain.on(THEME, (event) => {
  event.returnValue = electron.nativeTheme.shouldUseDarkColors;
});
electron.ipcMain.on(WINDOW_FULL_SCREEN, (event) => {
  const window = stage?.window;
  event.returnValue = allHosts().some((host) => host.contents === event.sender) && alive(window) && window.isFullScreen();
});
const localIpc = registerLocalIpc(local, () => {
  const owned = ownedHost();
  return quitting || currentId !== LOCAL_ID || !owned || !stage ? void 0 : { contents: owned.contents, window: stage.window };
}, () => updateLocalWorkstation(), () => checkApp(), () => upgradeLocalImage(), () => refreshUpdateMenu());
electron.ipcMain.handle(CLIENT_APP_UPDATE.state, (event) => senderHost(event) ? appNews?.version ?? null : null);
electron.ipcMain.handle(CLIENT_APP_UPDATE.check, async (event) => {
  if (!senderHost(event) || quitting || !appUpdate.available) return;
  await checkApp();
});
electron.ipcMain.on(LOCAL_UPDATE_PENDING, (event) => {
  const pending = pendingUpdate;
  const contents = pending && !pending.contents.isDestroyed() ? pending.contents : void 0;
  const frame = event.senderFrame;
  const forLocal = !!pending && pending.contents === ownedHost()?.contents;
  const taken = !quitting && !!contents && forLocal && event.sender === contents && !!frame && frame === contents.mainFrame && isLocalWorkstationEntry(frame.url);
  if (taken) pendingUpdate = void 0;
  event.returnValue = taken ? pending.result : null;
});
async function updateLocalWorkstation() {
  const current2 = ownedHost();
  if (!current2 || !stage || currentId !== LOCAL_ID || quitting || !local.running || local.updating) return;
  const { contents } = current2;
  const parent = stage.window;
  const tell = (channel, value) => {
    if (!quitting && ownedHost() === current2 && !contents.isDestroyed()) contents.send(channel, value);
  };
  const result = await local.update((version, signal) => confirmLocalUpdate({
    version,
    signal,
    // The local page's partition holds its login (signInLocal).
    request: netRequest(electron.net, contents.session, LOCAL_ORIGIN, TERMINALS_PATH),
    ask: async ({ message, detail, confirm }) => {
      const answer = await electron.dialog.showMessageBox(parent, {
        type: "question",
        message,
        detail,
        buttons: ["取消", confirm],
        defaultId: 0,
        cancelId: 0,
        signal
      });
      return answer.response === 1 && current2 === ownedHost() && !quitting;
    },
    warn: (message) => console.error(message)
  }), (phase) => {
    refreshUpdateMenu();
    tell(LOCAL_UPDATE_PHASE, phase);
  });
  refreshUpdateMenu();
  if (quitting || current2 !== ownedHost()) return;
  const finish = finishUpdate(result);
  if (finish.action === "recover") {
    showSettings(finish.message);
  } else if (finish.action === "notify") {
    tell(LOCAL_UPDATE_RESULT, finish.result);
  } else {
    tell(LOCAL_UPDATE_PHASE, { step: "reloading", text: "正在刷新主机界面…" });
    try {
      await reloadSignedIn(
        local,
        contents,
        () => quitting || ownedHost() !== current2 || !local.running,
        () => {
          pendingUpdate = { contents, result: finish.result };
        }
      );
    } catch {
      showSettings("本机服务重启后无法登录。请重试。");
    }
  }
}
async function upgradeLocalImage() {
  const current2 = ownedHost();
  if (!current2 || !stage || currentId !== LOCAL_ID || quitting || !local.running || local.updating) return;
  const { contents } = current2;
  const tell = (channel, value) => {
    if (!quitting && ownedHost() === current2 && !contents.isDestroyed()) contents.send(channel, value);
  };
  const result = await local.upgradeImage((phase) => {
    refreshUpdateMenu();
    tell(LOCAL_UPDATE_PHASE, phase);
  });
  refreshUpdateMenu();
  if (quitting || current2 !== ownedHost()) return;
  const finish = finishUpdate(result);
  if (finish.action === "recover") {
    showSettings(finish.message);
  } else if (finish.action === "notify") {
    tell(LOCAL_UPDATE_RESULT, finish.result);
  } else {
    tell(LOCAL_UPDATE_PHASE, { step: "reloading", text: "正在刷新主机界面…" });
    try {
      await reloadSignedIn(
        local,
        contents,
        () => quitting || ownedHost() !== current2 || !local.running,
        () => {
          pendingUpdate = { contents, result: finish.result };
        }
      );
    } catch {
      showSettings("本机重启后无法登录。请重试。");
    }
  }
}
void electron.app.whenReady().then(() => {
  if (supportsLocal && !electron.app.requestSingleInstanceLock()) {
    electron.app.quit();
    return;
  }
  electron.app.on("second-instance", () => openWindow());
  electron.powerMonitor.on("shutdown", (event) => {
    if (!local.busy) return;
    event?.preventDefault();
    appQuit.stopAndQuit();
  });
  electron.powerMonitor.on("suspend", () => {
    local.cancelUpdate();
    refreshUpdateMenu();
  });
  electron.powerMonitor.on("resume", () => bar.wake());
  if (appUpdate.available) {
    appNews = watchAppUpdate(() => appUpdate.peek(), (version) => {
      for (const host of allHosts()) if (!host.contents.isDestroyed()) host.contents.send(CLIENT_APP_UPDATE.changed, version);
    });
  }
  electron.nativeTheme.themeSource = themeCache.initial;
  electron.nativeTheme.on("updated", applyWindowBackground);
  electron.app.on("session-created", (profile) => {
    profile.on("will-download", (event, item, contents) => {
      const host = allHosts().find((view) => view.contents === contents);
      if (host && allowsHostDownload(host.origin, item.getURLChain(), item.getMimeType())) hostDownloads.save(item);
      else event.preventDefault();
    });
  });
  if (process.platform === "darwin") electron.app.setAboutPanelOptions({ applicationName: APP_NAME });
  electron.Menu.setApplicationMenu(electron.Menu.buildFromTemplate(applicationMenu(process.platform, {
    ...appUpdate.available && { checkClientUpdate: () => {
      if (!quitting) void checkApp();
    } },
    // ⌘,: the shown page's 设置; the launcher's host list where no page shows or the page cannot (an older one).
    openSettings: () => {
      const shown = currentHost();
      if (quitting) return;
      if (shown?.settings && !shown.contents.isDestroyed() && stage?.window.isVisible()) shown.contents.send(CLIENT_SETTINGS.request);
      else showLauncher();
    },
    // Back to the host list: the host pages stay and the local host keeps running.
    connectionSettings: () => showLauncher(),
    reloadWorkstation: () => {
      const shown = currentHost();
      if (shown && stage?.window.isVisible()) shown.contents.reloadIgnoringCache();
    },
    updateWorkstation: () => {
      const shown = currentHost();
      if (!shown || quitting) return;
      if (shown.id === LOCAL_ID) void updateLocalWorkstation().catch(() => {
      });
      else if (shown.updates && !shown.contents.isDestroyed()) shown.contents.send(CLIENT_HOST_UPDATE.request);
    },
    cancelLocalUpdate: () => {
      local.cancelUpdate();
      refreshUpdateMenu();
    }
  })));
  void (async () => {
    if (bundledLocal && readLoginItem(electron.app)?.wasOpenedAtLogin && await readHostMode(userData) === "background") await startQuietly();
    else await startUp();
  })();
  electron.app.on("activate", () => {
    if (!stage) void startUp();
  });
});
electron.app.on("before-quit", (event) => appQuit.beforeQuit(event));
electron.app.on("window-all-closed", () => {
  if (process.platform !== "darwin") electron.app.quit();
});
exports.PrivateFileError = PrivateFileError;
exports.aihubAddress = aihubAddress;
exports.isRemoteId = isRemoteId;
exports.parseSshTarget = parseSshTarget;
exports.privateDirectory = privateDirectory;
exports.readPrivateFile = readPrivateFile;
exports.serialQueue = serialQueue;
exports.writePrivateAtomic = writePrivateAtomic;
