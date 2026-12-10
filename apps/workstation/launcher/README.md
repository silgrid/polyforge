# 二级启动器（stage 1，`station/launcher/`）

stage 1 是 Bundle 里的常驻监管进程，以及它的一次性命令。它随每个 release 发布，打包后位于 `<release>/station/launcher/`。镜像里的 stage 0（Go 写的静态程序，源码 `cmd/bootloader` 与 `internal/bootloader`，装在 `/opt/polyforge/bootstrap/bootloader`）负责验签、维护指针、试运行和回退，并按冻结契约 `../boot/CONTRACT.md`（ABI 1）启动本目录的三个入口。业务全部在这里：

- 下载更新：`segfetch.mjs` 分段并行下载，加 `requires.base` 门；
- 内置 AIHub：监管进程，以及快照 / 迁移 / 恢复事务；
- tailscaled；
- 容器引擎 Kiri（经镜像里的 root 启动门运行，dev.31）；
- 工作站服务（station，执行引擎在它里面，CONTRACT 附录 D4）；
- 控制套接字；
- 回退后由旧 release 清理现场。

本目录取代了 dev.22–25 的单级启动器 `bundle/runtime.mjs`（已删除）。

## 入口与模块

| 文件 | 作用 |
|---|---|
| `supervise.mjs` | 常驻入口。stage 0 以 `node --disable-warning=ExperimentalWarning <L>/supervise.mjs` 启动它，cwd 为 release 目录，fd 3 是健康 socketpair，环境变量 `PF_BOOT_*` 见 CONTRACT §I1.8。没有 stage 0 时（`PF_BOOT_ABI≠1`）以 2 退出，最后一行 stderr 为 `stage0-required` |
| `cli.mjs` | 一次性命令（I4）。stage 0 把自己不认识的子命令 `execve` 到这里：`bootloader check` 就是 `cli.mjs check` |
| `settle.mjs` | 离线 revert 时由 stage 0 运行（§I1.18.3 O5），没有 fd 3。目标 release 用自己的 pf 恢复 hub 快照后退出 0；失败退出 1，最后一行 stderr 为原因码 |
| `common.mjs` | 原因码 `Failure`、版本比较、状态路径、持久写、`PF_BOOT_*` 解析、`productEnv`（去掉 `PF_BOOT_*`）、`withMiseShims` |
| `health.mjs` | fd 3 行协议：`ALIVE`（启动时立即发一次，之后每 2 s）、`READY`、`FAIL <code>`、`REASON <code>`，以及接收 `COMMITTED <id>` |
| `transition.mjs` | 读 `selection.json` / `boot-state.json`（只读）；创建 `requested` 的 `transition.json`（用 `link()`，不会覆盖已有记录）；按 phase 删除属于自己的 transition |
| `switch.mjs` | 种子是否接受；CLI 在切换后轮询 `lastOutcome`；把结果映射回 dev.25 的 upgrade 输出 |
| `channel.mjs` | 读镜像 `channel.json`（只认新格式，§I6.2）；计算有效源（§I6.3）；Bundle 信封与 payload 校验；`check` |
| `envelope.mjs` | 从 `channel/envelope.mjs` 复制来的验签部分。打包规则只允许 import `node:` 内置模块和本目录文件，所以复制一份；`test/units.test.mjs` 交叉核对两份实现，改动时两边一起改 |
| `tree.mjs` | stage 1 自己的 `pf-tree-v1` 实现（异步，不阻塞心跳），用 CONTRACT 向量测试 |
| `release.mjs` | 安装下载的 release（§I2.4）：已装 release 里有同一签名树的组件直接硬链接（见「下载」的组件去重），其余组件 ZIP → `downloads/` → 每个组件只解压到自己的根目录（`zip.mjs`，只用 Node，不调用 python3 或 unzip）→ 写 `.release.json` → 重算树摘要并核对 → fsync → rename |
| `prefetch.mjs` | 主机唯一的更新检查与下载（见「更新频道与后台预下载」）：计时与三种触发、`check-update` 的回答、空间检查、装好新版本并写 `staged.json`、交给 upgrade |
| `stage-child.mjs` | 一次安装（`release.mjs` `stage`）的子进程：`prefetch.mjs` 以 `nice -n 19`（有 util-linux 时加 `ionice -c 2 -n 7`）启动它，校验与解压不抢运行中的主机；stdin 一行 JSON，stdout 装好的 `{version, id}`，失败时最后一行 stderr 是原因码 |
| `zip.mjs` | 组件 ZIP 的解包器（CONTRACT 附录 I11），只用 Node 标准库：成员规则与 stage 0 相同，另查本地头与中央目录一致、成员不重叠、CRC32；与 stage 0 共用 `boot/test/vectors/zip-vectors.json` |
| `release-order.mjs` | Polyforge 裸制品版本排序；Bundle 携带共享源的逐字节副本，兼容版本仍由 `common.mjs` 按原规则比较。 |
| `segfetch.mjs` | 分段并行下载器（原 `bundle/segfetch.mjs` 移到这里，见下文「下载」） |
| `hub.mjs` | 内置 AIHub（照搬 dev.25），新增 `revertHub`（先用目标 pf 的 `storeVerdict` 判定）、隔离区列表 `listQuarantine`、恢复日志 `restore.json`；dev.31 加唯一的 aside 名 `asideName`、删除 `deleteHub`、清空 `purgeQuarantine`/`sweepTrash`、启动前续做 `settleQuarantine`、非正常停止后的检查 `checkStore`、401 重发策略 `keyVerdict` |
| `tailscale.mjs` | tailscaled 的辅助函数（照搬 dev.25） |
| `container-engine.mjs` | 容器引擎 Kiri（dev.31）：开关 `engine.json`、经 `/run/polyforge/engine.sock` 请镜像的启动门（`bootloader engine-gate`）以 root 运行已安装版本、就绪探测、退避重启、`containers` 控制命令；`supervise.mjs` 只有挂钩行（见下文「运行时：容器引擎」） |
| `components.mjs` | station（含引擎）、ingress（两端关闭 Nagle：会话事件流是许多小帧，要立即发出）、本机请求、空闲检查（照搬 dev.25） |
| `legacy.mjs` | 过渡代码（附录 B3）：代管 dev.22–25 的 legacy release 时，按 dev.28 的做法起它的组件——Go pf 的 `pf supervise` 和 `station/src.ts`，两个进程对 launcher 算一个任务。删除条件：没有 dev.22–25 的卷还要接管 |
| `control.mjs` | 控制套接字的服务端和客户端（一行请求最多 8 KiB：`aihub purge` 最多 20 个名字） |
| `legacy-home.mjs` | 过渡代码：Harness 配置迁移。删除条件：第一个正式 v0.3.0 tag 发布之后 |

打包规则（MPK，`bundle/README.md`「组件内容」）：

- 只收 `*.mjs` 和 `*.md`；`test/` 不进 Bundle；
- 三个入口必须在根目录；
- import 只能是 `node:` 内置模块或本目录内的相对路径。

## 启动序列（每次都一样）

1. 打开 fd 3，立即发 `ALIVE`。执行 Harness 配置迁移。建 `config`、`data`、`aihub` 目录和空的 `cli.toml`。
2. 按 `PF_BOOT_MODE` 和 `PF_BOOT_TRANSITION` 读 `transition.json`：

   | 情形 | 动作 |
   |---|---|
   | `trial` / `revert` / `fallback`，并且 `to` 是自己、phase 为 `trial` | 候选。hub 在 `payload.hubRan` 为真时用 strict 模式（fallback 一律宽松）。revert / fallback 在 hub 启动之前，先用自己的 pf 执行 `revertHub`（自己的 pf 接受这个库就保留数据，否则恢复快照，见下文「切换」第 6 步）。revert 失败：`FAIL`；fallback 失败：hub 保持停止，并报 `REASON aihub-restore-required` |
   | `rollback`（`from` 是自己，phase 为 `rolled-back` / `rejected`） | 旧 release 清理新 release 动过的现场：`rollbackHub`（自己的 pf 恢复快照；候选新建的库移到 quarantine；没动过库就只丢快照）→ 删除 transition。恢复失败时保留 `upgrade.json`，hub 停在 `aihub-restore-required`，并报 `REASON aihub-restore-required`，pair 照常启动 |
   | `committed`，并且 `to` 是自己 | `commitHub`，删除 transition（与收到 `COMMITTED <id>` 时的处理相同） |
   | 没有 transition | `repairHub`（与 dev.25 相同，以自己为 current） |

3. 有 `PF_BOOT_SEED_RELEASE`（mode 为 normal）时判断种子，什么组件都还没启动：
   - **拒绝**：种子不比自己新、目录缺失（`seed-not-newer` / `seed-missing`）；`upgrade.json` 还在（`aihub-restore-required`）；空间不够快照（`aihub-snapshot-space`）；快照 integrity 失败。拒绝时照常启动，stderr 写 `launcher seed-declined-<码>`。stage 0 下次启动会再提供。
   - **接受**：快照 → 写 kind=`seed` 的 `requested` transition（`payload {hubRan, snapshot}`）→ `exit 75`。
4. tailscaled 与容器引擎（开关打开时，不挡 station）、ingress，然后 hub、station，全部健康后 `READY`，最后才开始监听控制套接字（与 dev.25 相同）。候选启动失败时先停掉自己启动的组件，再 `FAIL <码>` 并 exit 1。已提交的 release 启动失败时按 1 s 起翻倍、最多 60 s 的间隔重试（见「运行时：工作站服务」），一直重试，直到 stage 0 的 READY 上限。

## 切换（在线 upgrade / revert）

1. upgrade 依次执行（与 dev.25 相同）：`check`、`requires.base` 门、下载安装、引擎空闲、上次恢复已完成、快照空间、维护租约、drain、续租。下载安装就是「更新频道与后台预下载」里那一条检查与下载路径：要升级的版本已装好（`staged.json`）就直接用，不再读频道；还在下载就等它下完（接着下，不重来）。引擎在 station 的 pf 套接字（`<data>/daemon.sock`）上答 `/status`、`/ops/drain`，路由、键名和原因码（`daemon-busy` 等）都与 dev.28 的 daemon 相同。
   「引擎空闲」：计数（queue、tasks、后台模型调用、每个 Cell 的 running/pending）全为 0，且 `jobs` 为空或全是**已落定的暂停**（`status: paused` 且 `pause_settled: true`：`pf pause` 已经完成收尾，即 SessionEnd(paused) 已送达 AIHub，没有挂起或 park 的 close，也没有正在进行的 resume）。这样的工单保留记录，但不占 agent 和槽位，所以不挡升级。暂停还没收尾完的工单，以及其余状态（running、claiming 等），仍回答 `daemon-busy`。随后的 drain 由引擎按同一条件再判一次（pf `upgradeIdle`）。
2. 之后**停掉全部组件**（hub、station、tailscaled、容器引擎），用当前 pf 拍快照（`aihub/upgrade.json`，格式不变）。
3. 写 `transition.json`（`requested`，`payload {hubRan, snapshot}`），回答 `{status:'switching', transition, to}`，然后 **exit 75**。这一步不写 `selection.json`：指针只有 stage 0 写。
4. 第 2–3 步之间失败（例如快照 integrity 失败、transition 写入失败）时什么都没切换：丢掉为这次切换拍的快照，重新启动自己的组件，回答 `rolled-back / <码>`。
5. 已经装好、但这次被拒绝的 release 不删除（只有 stage 0 在启动时修剪）。下次升级同一版本时，如果某个目录的已签名信封和树摘要完全相同，就直接复用它。

revert（§I1.18.3 在线）：

- 前提：`selection.current` 是自己，`previous` 是 `--to`，没有进行中的 transition。
- 静默步骤与 upgrade 相同，停掉全部组件。hub 启用、有库、却没有 `<UTC>-<previous>-to-<self>` 快照时，这时才用**目标**的 pf 执行 `migrate --check`（hub 运行时占着库）：不接受（不是 0 或 3）→ 重新启动自己的组件，拒绝 `revert-no-snapshot`；接受 → 继续。然后写 kind=`revert` 的 transition（`payload.snapshot` = 快照名或 `null`），`exit 75`。
- 目标 release 以 revert 模式启动后先执行 `revertHub`（见下文「切换」第 6 步）：自己的 pf 接受这个库就保留数据；否则用自己的 pf 执行 `restore --aside quarantine/<UTC>-before-<快照>`，升级之后写入的数据进 quarantine，不删除。

owner Q4：tailscaled 不跨切换保持。旧 release 停掉它，接下来运行的 release 再拉起它，状态目录与登录不变。

## 更新频道与后台预下载

`check`、后台检查与 `upgrade` 读镜像的 `channel.json`，再按主机信息文件 `<c>/host-info.json`（`{"schema":1,"dev":…,"channel":…}`，station 写，设置 › 主机「开发版」「更新频道」，`../boot/CONTRACT.md` 附录 H）读所选频道和比它稳定的频道：`dev` → `dev`、`rc`、`release`；`rc` → `rc`、`release`；`release` 只读自己。每个频道只把 `channel` 换成它、`root` 换成 `/channels/<它>`，公钥、`keyId` 与源仍是镜像的；各自清单的 payload `channel` 必须等于它。清单 404 的频道跳过，其余任何失败使整次检查失败（没有半套结果）；取发布顺序最新的一个（`channel.mjs` `latest`），回答里带上它所在的 `channel`。没有可读的 `host-info.json`，或镜像频道不是三个之一（演练的 test 频道）时，只读镜像频道。改身份或频道不安装任何东西，`newer()` 照旧只向前；最新版需要更高的镜像等级时回答 `blocked: base-required`，不退而选较旧的。

一条检查与下载路径（`prefetch.mjs`）：没有切换进行中的 supervisor 只有一个检查，三种触发——主机定时（启动时，候选在 COMMITTED 之后；之后每 6 小时，失败（断网、频道不可达）30 分钟后重试，只记诊断行 `launcher update-check-<码>`，不提示、不报错，保留上一次的回答）、页面「检查更新」（`check --now`）、改了 `host-info.json`（station 发起 `check --now`）。发现可装的新版本、且没有别的操作（upgrade、revert、hub 操作）持有操作锁时，就下载（segfetch 的一种速度）、校验、按「下载」的规则装成 `releases/<uuid>`（组件去重照旧），不切换，然后写 `<c>/staged.json` = `{version, id}`（stage 0 的 B9 保留它，容器重启不删）。安装在 `stage-child.mjs` 子进程里以最低 CPU 与磁盘优先级运行；开始前看状态卷剩余空间，不够（各组件 ZIP 与展开大小之和加 256 MiB）就不下，回答带 `space: {needBytes, availableBytes}`，健康检查显示「新版本下载」提醒。最多一个：更新的版本装好后改写 `staged.json`、删掉上一个预装且没被 selection 与 transition 引用的目录；正在下载的旧版本先停下。`staged.json` 指向的版本不比本 release 新时，启动时删掉该文件。控制套接字的 `check-update` 回答上一次的结果，`{now:true}` 时立即检查，重叠的检查合并；有下载时回答带 `staged`（`downloading` 或 `ready`）。「更新到 X」（upgrade）= 下载好就切换：已装好直接切；还在下载就等它下完（不重来）；还没下就先走同一个检查与下载（拿到的不是 X 回答 `channel-version-changed`，空间不够回答 `download-space`）。下载、切换、回退同一时刻只有一个：upgrade 与 revert 持有操作锁，revert 先停下正在进行的下载。测试旋钮 `PF_LAUNCHER_TEST_UPDATE_PERIOD_MS`、`PF_LAUNCHER_TEST_UPDATE_RETRY_MS`。

## 下载（segfetch.mjs）

组件 URL 是 `<origin><root>/blobs/sha256/<sha256>`，清单是 `<origin><root>/bundle/<arch>/manifest.json`。

- **有效源**：current release 已验签 payload 里的 `origins`（只认 https；current 可以是三个频道中任何一个签的）排在前，镜像 `channel.json.origins` 排在后（§I6.3）。
- **连接**：先发 `Range: bytes=0-0` 探测，再开 10 条 HTTP/1.1 连接分段下载，每段可续传，最后核对整个文件的 sha256 和 size，确认无误才 rename。服务器不支持 Range 时用单流。
- **时限与重试**：每个请求 30 s 没有字节算停滞，没有整体时限。每段最多重试 6 次，退避 1/2/4/8/16/30 s，每次重试换下一个源。重定向一律拒绝。
- **4xx**：除 408、429 外的 4xx 不重试，立即失败（owner 12-02 裁定，`channel/segfetch.sh` 应保持一致）。
- **代理**：读容器环境里的 `HTTPS_PROXY`、`HTTP_PROXY`、`NO_PROXY`（及小写形式，小写优先），规则就是 Node 自带 `http(s).Agent` 的 `proxyEnv`（Node 24.5 起；各 base level 都是 24.22.2）。https 源经代理的 CONNECT 隧道（每段仍是自己的连接，TLS 仍只报 `http/1.1`），http 源以绝对 URL 请求代理；`NO_PROXY` 的 `*`、主机、`主机:端口`、`.后缀`、`*.后缀`、IPv4 区间命中时直连；不是 http(s) 的代理地址被忽略（直连）。`check` 和 `upgrade` 取清单（`channel.mjs`）与下载组件用同一套（`segfetch.mjs` 的 `requestAgent`）。stage 0 原样把这些变量传给 stage 1。代理回 407（凭据缺或错），或以 408、429 以外的 4xx 拒绝隧道时，报 `download-proxy-refused`，不重试、不换源（5xx 仍按网络失败重试）。Node 解析不了代理地址时，下载报 `download-proxy-invalid`，取清单报 `channel-unavailable`；代理地址和其中的 user:pass 不进任何报错、日志或诊断行。首启由 stage 0 下载，读同样的变量（`../boot/CONTRACT.md` 附录 E）。
- **续传目录**：`components/downloads/<组件>.zip.d/<sha256>/`，容器重启后接着下。sha 不变时，已核对过的 `downloads/<组件>.zip` 直接复用。安装成功后删除 `downloads/`。
- **组件去重**（plan-v2 S8，owner O5）：清单里某个组件的签名树摘要（`tree`），如果 `releases/` 下已装的某个 release 也有（current、previous 或上次被拒的），就把那个目录里的这个组件逐文件硬链接过来（跨文件系统时退回复制），不下载它的 ZIP；只有树变了的组件才下载。五个组件（`bin`、`runtime`、`station`、`web`、`workflows`）都这样复用，所以几个 release 用同一个 Node（`runtime/`）时它只占一份空间。已装目录的 `.release.json` 只用来挑候选，链接前重算该组件的树摘要，对不上（被改过、读不出）就照常下载。已装文件的权限本来就是 §I2.4 第 2 步统一过的，硬链接共用同一份 inode，所以 release 装好后不能再改其中文件（stage 0 与 stage 1 都不写 release 目录）。之后与解压出的组件一样核对全部五个树摘要，安装事务、校验和回滚都不变。链接中被杀时，留下的 `.stage-*` 由 stage 0 下次启动时清掉，下一次升级重新链接。
- **原因码**：对外仍是 `archive-download-failed`、`archive-size-mismatch`、`archive-digest-mismatch`。stderr 诊断行里有细分码 `launcher download-*`（`download-http-status`、`-stalled`、`-network`、`-redirect`、`-io`、`-aborted`、`-proxy-invalid`、`-proxy-refused` 等）。

## 接口 I4：stage 1 CLI

经 stage 0 转发：`/opt/polyforge/bootstrap/bootloader <子命令>`。主机只以 root 运行（`boot/CONTRACT.md` 附录 F），stage 0 不切换用户。所有命令都在 stdout 输出一行 JSON。

| 命令 | 输出 | 退出码 |
|---|---|---|
| `check [--now]` | `{current, latest, upgradable, blocked, requiredBase, baseLevel, channel, staged?}`。`latest` 是主机频道集合里最新的版本，`channel` 是它所在的频道（见「更新频道与后台预下载」）。`blocked` 为 `null` 或 `'base-required'`（payload 的 `requires.base` 大于镜像的 `base.json.level`）；被阻止时 `upgradable:false`。`requiredBase` 恒为 payload 的整数；`baseLevel` 是 `PF_BOOT_BASE_LEVEL`（stage 0 总会给）。`staged` 只在 `upgradable` 且后台正在下载（`downloading`）或已装好（`ready`）这个版本时出现。`current` 是 `PF_BOOT_VERSION`：stage 0 把 `check` 转发给正在运行的 release，试运行期间即候选，所以这段时间 `current` 是候选版本（CONTRACT 附录 A7）。问在运行的 supervisor（`check-update`；`--now` 时立即检查，否则回答上一次的结果）；supervisor 不在时直接读频道 | 0；失败 1，最后一行 stderr 为 `channel-invalid` / `channel-unavailable` / `signature-invalid` / `manifest-invalid` |
| `upgrade <版本>` | `{status, version, reason?, detail?}`（`detail` 只随 `maintenance-busy`：station 拒绝维护租约时 409 的 `busy` 列表，逗号分隔，每项是挡住它的项名如 `containers`，或 `session:<会话 id>:<原因>+<原因>`；其余内容丢弃，最多 8 项），`status` 仍只有 `upgraded`、`rolled-back`、`unchanged`、`recovery-required` 四种（没有新的 status）。切换期间 CLI 一直等待，从 `boot-state.json` 的 `lastOutcome` 读结果；回退时还要等旧 release 再次 READY，再把 `lastOutcome.notes` 里的 `aihub-restore-required` 作为 reason | 0；请求发出后连接出错：输出 `recovery-required`，exit 1 |
| `revert --expect-current <uuid> --to <uuid>` | §I1.18.3：`{status:'reverted'\|'refused'\|'failed', mode:'online', reason, detail?, current}`（`detail` 同 upgrade） | 0 / 3 / 5；参数错误 2 |
| `aihub status\|start\|stop`、`aihub restore <快照>` | 与 dev.25 相同（见下文） | 0 / 1 |
| `aihub delete`、`aihub purge <名字>…`（dev.31） | 状态对象；`delete` 与 `restore` 的回答另带 `aside`（数据挪进的隔离区条目）。`purge` 收 1–20 个名字（见下文「删除与清空」） | 0 / 1 |
| `tailscale status\|start [hostname]\|stop\|restart` | 与 dev.25 相同（见下文） | 0 / 1 |
| `launcher-status` | `{abi:1, release:{version,id}, mode, foster, transition:{id,kind,phase}\|null, switching?, station}`；`station` 为 `{state: starting\|running}`、`{state: degraded, reason: 'station-engine-down'}` 或 `{state: failed, reason, failures, retryMs}`（见「运行时：工作站服务」） | 0 / 1 |

upgrade 的 reason 比 dev.25 多出的固定码（客户端文案表应补上，不在本路范围）：

| reason | 出现于 | 含义 |
|---|---|---|
| `base-required` | `unchanged` | 需要更新应用或基础镜像（`check.blocked` 同义） |
| `transition-pending` | `unchanged` | 上一次切换还没清理完（候选尚未收到 COMMITTED）；稍后重试 |
| `release-tree-mismatch` | `unchanged` | 下载内容与签名的树摘要不符 |
| `component-health-failed`、`aihub-*` | `rolled-back` | 候选经 `FAIL` 报上来的码（与 dev.25 相同的集合） |
| `trial-exit`、`trial-watchdog`、`trial-timeout`、`trial-interrupted` | `rolled-back` | stage 0 的试运行失败码（候选没有报 FAIL 就退出、挂起、超时、被中断） |
| `version-not-newer`、`release-*`、`base-too-old`、`state-write-failed` 等 | `rolled-back` | stage 0 拒绝了候选（`rejected`，候选从未启动） |
| `switch-outcome-unknown` | `recovery-required` | 等待 2100 s 仍没有 `lastOutcome` |

控制套接字 `components/control.sock`（一行 JSON 请求，回答 `{value}` 或 `{error}`）：`check-update {now?}`、`upgrade`、`revert {expectCurrent, to}`、`launcher {action:'status'}`、`aihub …`、`tailscale …`、`containers …`（只走套接字，没有 CLI 子命令）。`check` 先走套接字的 `check-update`。切换已记录之后，任何请求都回答 `{error:'switching'}`。

## 接口 I6 的消费

- stage 0 把 `PF_STATION_LAUNCHER=m1` 放进 stage 1 的环境。stage 1 原样传给 station 和 hub（附录 D3），不传任何 `PF_BOOT_*`（`productEnv`）。fd 3 也不会传给子进程（测试核对 `/proc/<pid>/fd/3` 和 environ）。
- `channel.json` 只认新格式（5 个键，`keyId` 必须是该公钥的 key id）。老格式报 `channel-invalid`：老镜像从不运行 stage 1，station 读老格式由 MST 负责。
- station 自己用镜像的 PATH（release 的 `bin/` 在前）；步骤的 PATH 由 station 交给它的引擎（`~/.local/bin` 在最前，`service/user-bin.ts`），不经 launcher。

## 运行时：工作站服务（station）

- **进程**：`node --disable-warning=ExperimentalWarning <release>/station/station.mjs --config <cli.toml> --data-dir <data> --workflows-dir <release>/workflows`，cwd 为 `<release>/station`。三个旗标就是 dev.28 的 `pf supervise` 传给 daemon 的那三个，引擎在同一进程里解析（E6 `parseEngineArgs`）。不再启动 `pf supervise`。环境：容器环境去掉 `PF_BOOT_*`，PATH 前加本 release 的 `bin/`，加 `XDG_CONFIG_HOME`、`POLYFORGE_DATA_DIR`、`PF_DAEMON_SOCKET=<data>/daemon.sock`，再加 `PF_STATION_PASSWORD`、`PF_STATION_HOST/PORT/WEB/PF`。
- **就绪**（每次启动以 20 s 为限，`stationReadyMs`）：页面 `/app/`、登录 `/api/web-auth`，以及 pf 套接字的 `GET /status`（`version` 等于 `bin/pf --json version` 的版本，`shutting_down: false`，`jobs`、`cells` 是数组）。套接字由 station 进程自己监听，身份 = station 的 pid 加套接字的 inode；不再读 `daemon.lock`。
- **判定**：到时还没就绪即失败，判定码写进日志（`launcher <码>`）和 `launcher-status` 的 `station.reason`：`station-exited`（进程在就绪前退出）、`station-engine-down`（页面答、pf 套接字不答：引擎拒绝启动，station 带着页面照常运行，F1）、`station-not-ready`（其余），以及启动前的 `pf-version-failed`、`web-stage-failed`。候选（试运行）照旧以 `FAIL component-health-failed` 失败并回滚（客户端认这个码）。
- **降级（引擎起不来，页面照常）**：已提交的 release 遇到 `station-engine-down` 时不算失败，保留 dev.28 的可恢复性（那时页面与 daemon 分开，daemon 挂了页面仍在、可进设置修配置）。具体做法：
  - 照常开放入口，并发 `READY`（日志 `launcher ready-degraded`）；
  - 不重启 station，由 station 自己按 30 s 起翻倍、最多 5 min 的间隔重试引擎（改了配置后 1 s 内重试一次，见 service/src.ts）；
  - `launcher-status` 报 `{state: 'degraded', reason: 'station-engine-down'}`；
  - 期间 upgrade、在线 revert 回答 `components-not-ready`，hub 的 stop/restore 不等引擎（没有引擎就没有作业）；
  - launcher 每 5 s（`engineWatchMs`）看一次 pf 套接字，引擎起来后转为 `running`（日志 `launcher engine-up`），再补做内置 AIHub 的 key 绑定。

  候选（试运行）不降级，仍以 `component-health-failed` 回滚。
- **重试**：其余失败（页面也不答，或进程退出）先停掉这个 station，再按 1 s、2 s、4 s … 最多 60 s 的间隔重启（`stationRetryMs`，连续失败次数计在 `station.failures`）；就绪并运行满 60 s 后重新计数。期间 `launcher-status` 的 `station` 为 `{state: 'failed', reason, failures, retryMs}`，就绪后为 `{state: 'running'}`。一直起不来时，stage 0 在 READY 上限（§I1.10）后按崩溃处理。
- **停止**：SIGTERM（引擎按 W72 顺序关停后退出），最多等 65 s，再确认套接字没人应答。每个进程只发一次 SIGTERM：引擎的处理是一次性的，第二个 SIGTERM 会立刻结束它的关停；stage 0 停止时 SIGTERM 发给整个进程组，station 已经收到，stage 1 不再补发。
- **重启**：运行中的 station 退出（`station-exited`）同样按上面的间隔重启。
- **代管 legacy release**（`PF_BOOT_FOSTER=1`，附录 B3）：dev.22–25 的 release 没有 `station.mjs`，由 `legacy.mjs` 按 dev.28 的方式起 daemon 和 `station/src.ts`（就绪、空闲、drain 照旧读同一个 pf 套接字）；种子试运行失败后它在本 launcher 下继续运行。

## 运行时：内置 AIHub

stage 1 除了工作站服务，还监管主机自己的 AIHub，在 pf 里就是 `default` Cell（`http://localhost:8420`）。

- **进程**：本 release 的 `bin/pf aihub --data-dir <state>/aihub/data --listen 127.0.0.1:8420`；TS 的 `bin/pf` 用 execve 把它交给 Go 的 `station/aihub/aihub`（同一 pid，CONTRACT 附录 D2），所以 hub.mjs 的调用都不变。环境与 station 相同，但不含 `PF_STATION_PASSWORD`。输出写入 `aihub/aihub.log`（0600），每次启动时如果超过 10 MiB 就轮转为 `aihub.log.1`。
- **就绪**：进程活着，并且不带凭据的 `GET /api/v1/me` 返回 typed 401（`AUTH-401`），30 秒为限。
- **启动顺序**：stage 1 每次启动先续完被杀的删除（`quarantine/*.partial`）并在后台清掉 `trash/`（见下文「删除与清空」）；每次 hub 启动先续完被打断的恢复（见下文「恢复日志」），上次没有正常停止就先检查库（见下文「非正常停止后的检查」），然后 hub（`migrate --check` → 需要时先快照再迁移 → 身份 → 写 `running.json` → 启动 → 就绪 → 绑定密钥 → 5 s 后探测密钥）→ 工作站服务。
- **重启**：hub 退出后退避重启，从 5 s 起每次翻倍、封顶 60 s，连续运行满 60 s 后清零。hub 退出不会让工作站服务重启。
- **严格与宽松**：候选只有在切换前 hub 正在运行（`payload.hubRan`）时，才把 hub 算进自己的启动健康（失败就 `FAIL`，由 stage 0 回滚）。种子事务把启用的 hub 算进去。已提交 release 的普通启动里，hub 失败不挡另外的组件，只把状态记为 `failed`。
- **第一次启动**：与 `upgrade`、start、stop、restore 一样持有 operation 锁。这期间收到 SIGTERM 时，等它结束后照常停掉已启动的组件。
- **停止顺序**：先停工作站服务，再停 hub（SIGTERM，15 s 后 SIGKILL）。stage 0 的 SIGTERM 同时发给整个进程组。

### 开关与状态

`aihub/state.json`（0600）只由 stage 1 写入，内容为 `{enabled, identity?: {userId, displayName, login?, createdAt}}`，从不含密钥。文件不存在时，只有 `PF_STATION_AIHUB_DEFAULT=on` 才启用：Mac 应用总传它（`kiri/start.mjs` 的 `aihubDefault: true`），Linux 安装器不传（加 `--aihub` 时安装后另行启动）。

| 请求 | 回答 |
|---|---|
| `{command:'aihub', action:'status'}` | 立即回答，不等 operation 锁 |
| `{command:'aihub', action:'start'}` | hub 运行或失败时回答；超过 120 s 回答 `aihub-not-ready`，启动在后台继续 |
| `{command:'aihub', action:'stop'}` | 停下后回答 |
| `{command:'aihub', action:'restore', snapshot}` | 恢复完成（hub 启用时还要启动完成）后回答，带 `aside` |
| `{command:'aihub', action:'delete'}`（dev.31） | 删除完成（hub 启用时还要在空库上启动完成）后回答，带 `aside`；没有数据可挪时直接回答当前状态 |
| `{command:'aihub', action:'purge', names}`（dev.31） | 改名进 `trash/` 后立即回答，删除在后台进行 |

- **失败格式**：`{error: <原因码>}`。`aihub-busy` 另在顶层带 `running`、`pending`。
- **锁**：start、stop、restore、delete、purge 与 `upgrade` / `revert` 共用 operation 锁，被占时回答 `operation-in-progress`；`recovering` 时一律回答 `restart-required`。
- **step agent 能否访问**：控制套接字与 stage 1 同 UID，同 UID 的进程都能连上，与现有的 upgrade、stop、restore 同级。delete 有忙碌检查（`default` Cell 有工作就拒绝），数据只挪进隔离区、还能找回；purge 不可逆。按 owner 11-10 裁定只记这一条风险，不加硬隔离。

状态对象如下（`aihub status` 的 stdout 也是它）：

```text
{enabled, state: running|starting|stopped|failed|disabled, reason?, checking?: true, notice?: 'aihub-check-timeout',
 admin?: {userId, displayName, login?}, address: '127.0.0.1:8420', usage?: {dataBytes, snapshotBytes, quarantineBytes,
 measuredAt}, snapshots: [{name, createdAt, kind: upgrade|enable, from?, to?}], quarantine?: [{name, createdAt?}],
 log?: [最近 50 行，只在 failed 时]}
```

- `usage` 由一次 `du` 依次数 `data`、`snapshots`、`quarantine`，硬链接只算在第一个目录里，所以 `quarantineBytes` 就是清空隔离区能腾出的空间；恢复、删除、清空之后立即重算。
- `checking` 只在 `starting` 时出现：检查正在进行。`notice` 是上次启动的提示，不是故障。

CLI 失败时 exit 1，stderr 最后一行是原因码；`aihub-busy` 之前还有一行 `{"running":n,"pending":m}`。

- **停止**：`default` Cell 还有作业时拒绝（`aihub-busy`）。读不到引擎状态时回答 `daemon-idle-unconfirmed`。
- **启动时拒绝**：`cli.toml` 根表的 server 不是 `http://localhost:8420`，或者已有 key 却没有身份：`aihub-default-cell-taken`。上次切换的恢复没有完成：`aihub-restore-required`。

### 第一次启动的身份

1. hub 启动前，在 0700 的 `aihub/.issue/` 下运行 `pf aihub init --email=owner@builtin.polyforge.local --display-name=<PF_STATION_OWNER_NAME，取不到用登录名> --role=admin --project= --key-name=builtin-owner --key-out aihub/.issue/key`，然后把身份写进 `state.json`。`state.json` 已记着身份时（删除之后的空库、丢了 key 的重发）加 `--user-id=<userId>`：用户沿用同一个 id，库里同 email 的用户 id 不同就拒绝 `aihub-identity-mismatch`（Cell 不能原地换用户）。
2. 启动 hub。
3. station 就绪后，stage 1 在自己的进程里 import 自己所在 release 的 `station/hub-key.mjs`（launcher 目录旁边；代管 legacy release 时就是候选的）（`service/hub-key.ts`，由 `bundle/build-station.mjs` 打成单文件），调用 `bindHubKey`：先像 `pf config set` 那样写 `server`、`user_id`（加锁写 cli.toml，再请 station 重载），再调 C4 的 `cellRotateKey`（station 用 hub 核对 key，然后写入并应用）。`pf cell` 不再有 CLI 动词（O-a）。最后删除 `.issue/`；`aihub.log` 记一行结果（`hub-key: bound <usr> (api_key <状态>)` 或失败原因，不含 key）。

崩溃恢复规则与 dev.25 相同。key 只出现在 `cli.toml` 和临时的 `.issue/key` 中。

### 切换事务（`aihub/upgrade.json`，格式与 dev.25 相同）

日志格式为 `{pending, from, phase, snapshot}`，phase 依次是 `snapshot` → `snapshotted` → `candidate-touched`。老镜像接手卷时仍能修复它。

1. **拒绝与空间检查**（drain 之前）：`upgrade.json` 还在时回答 `unchanged / aihub-restore-required`，种子也拒绝。剩余空间必须 ≥ 2.2 ×（库加上快照要复制的文件）+ 64 MiB。
2. 全部组件停下后，由**旧** release 的 pf 拍快照：`aihub/snapshots/<UTC>-<from>-to-<to>`。integrity 失败时什么都没动，回答 `rolled-back / aihub-integrity-failed`。
3. 写 transition，`exit 75`。候选（stage 0 的 trial）要迁移或新建库之前，先把 phase 写成 `candidate-touched`。
4. **提交**：stage 0 发 `COMMITTED` 后，候选删除 `upgrade.json` 和 transition，快照只保留最新两份。
5. **失败**：stage 0 以 rollback 模式启动旧 release，旧 release 执行 `rollbackHub`：
   - phase 为 `candidate-touched`：用自己的 pf 执行 `restore --aside quarantine/<快照名>`；
   - 升级前还没有库：把候选建的库移到 quarantine；
   - phase 更早：只删快照。
   - 恢复失败：`upgrade.json` 保留，hub 保持停止，报 `REASON aihub-restore-required`，下次启动重试。
6. **revert / fallback**（离线 revert 的 `settle.mjs` 相同；CONTRACT 附录 C1）：目标 release 执行 `revertHub`，先用自己的 pf 执行 `migrate --check`（不改任何东西）：
   - 0 或 3（接受）：保留数据，不恢复、不进 quarantine，只删 `upgrade.json`（否则 hub 启动时会被它拦住），快照不动；诊断 `aihub-kept`；
   - exit 1 且 stderr 含 `aihub-schema-newer`（库里记录了它不认识的版本），或其他失败（没有 `schema.json`、文件损坏、锁被占、pf 崩溃）：恢复最新的 `<UTC>-<self>-to-<from>` 快照（在线 revert 记在 `payload.snapshot` 里），替换下来的库进 `quarantine/<UTC>-before-<快照>`，不删除；诊断 `aihub-reverted`。没有快照时报 `aihub-restore-required`，什么都不改。
   - 判断依据是数据目录的 `schema.json`（pf 记录的已应用版本；G 在应用一个版本之前先记下它和 `applying`，提交后去掉 `applying`）。保留数据后，`deploy/sql` 的版本是唯一的兼容边界：旧 pf 读不了的数据变化必须作为一个新版本发布。
   - 过渡期：回退到 dev.26 / dev.27 时执行的是**它们自己的** launcher，仍是「有快照就恢复」（owner D2，不写过渡代码）。
   - `aihub status` 的 `quarantine` 列出 `aihub/quarantine/` 下每个目录（`createdAt` 取名字开头的 UTC 时间），没有条目时不带这个键；设置 → AIHub 卡片据此显示一行提示。

### 恢复日志（`aihub/restore.json`，G3 / pf 50c1d190）

每次 `pf aihub restore` 之前先写 `{snapshot, aside, phase:'restoring', startedAt}`，pf 成功后删除。这包括：

- 切换后的回滚；
- revert；
- 迁移失败后的回退；
- 手工 `aihub restore`。

restore 在两次 rename 之间被杀时，`data/` 不存在而 `data.restore/` 存在，pf 会以 `aihub-restore-interrupted` 拒绝打开库。stage 1 在每次 hub 启动前（首次启动、退避重启、start 命令）处理：

- 有日志：用同样的快照名和 aside 重跑 restore，把它续完（`launcher aihub-restore-resumed`）；
- 已经完成（库在、aside 在、没有 `data.restore`）：只删日志；
- 没有可用日志，却遇到上述状态：hub 停在 `aihub-restore-required`，绝不新建空库，也不会报成 `aihub-identity-failed`。pf 回答里的 `aihub-restore-interrupted` 一律映射为 `aihub-restore-required`。

### 从快照恢复（dev.31 起的规则）

- 忙碌检查之后先看空间：快照要复制的文件（不算硬链接的 git 对象）加 64 MiB，不够就拒绝 `aihub-snapshot-space`，什么都不动。
- aside 用唯一名：`<UTC>-before-<快照>`，同一秒已有同名（或 `restore.json` 正引用它）时依次试 `<UTC>-2-before-<快照>` … `<UTC>-99-…`。名字只用 `[0-9A-Za-z.+-]`、以 UTC 时间开头、不超过 200 字符，dev.30 的校验照样接受。回滚和迁移失败的恢复用快照名本身，冲突时同样插序号。
- pf 失败后按文件系统判断：`data/` 在、`data.restore/` 不在、`quarantine/<aside>` 不在，就是 pf 在动数据之前拒绝了。这时删掉 `restore.json`，hub 回到原来的状态，按 pf 的话拒绝：`aihub-snapshot-newer`（快照记录了本 pf 不认识的 schema 版本，pf 报 `aihub-schema-newer`）、`aihub-snapshot-invalid`、`aihub-integrity-failed`，其他失败 `aihub-restore-failed`。只有确实换到一半才报 `aihub-restore-required`，保留日志。启动时续做的恢复（`resumeRestore`）遇到同样的事前拒绝，也删掉日志、在原库上照常启动（`launcher aihub-restore-dropped`），不再挂起。恢复成功后删掉 `running.json`（被换走的库才是它说的那个）。
- 回滚、revert 里的恢复失败仍一律是 `aihub-restore-required`（切换的日志拦着 hub）。回滚的恢复做完、`restore.json` 已删而 `upgrade.json` 还没删时被杀：下次 `rollbackHub` 看到库在、没有 `data.restore`、`quarantine/<快照名>` 已在，就只删日志，不再恢复第二次。

### 删除与清空（dev.31，OD-AR D-1–D-4）

- **删除**（`aihub delete`）：拒绝 `recovering`、忙碌（`aihub-busy`）。停 hub → 建 `quarantine/<UTC>-deleted.partial/`（唯一名同上）→ 把 `data/`、`data.restore/`、`snapshots/`、`upgrade.json`、`restore.json` 逐个改名进去，删掉 `.issue/`（旧库的明文 key 不带进隔离区）和 `running.json` → fsync → 改名为 `<UTC>-deleted`。`state.json` 有身份就 `pf aihub init --user-id`，新 key 写进 `.issue/key`。hub 原来启用就在空库上启动并绑定，原来停着就继续停（key 等下次启动再绑）。挪走 `upgrade.json` 等于替代未完成的切换，与手工恢复同理。
- **清空**（`aihub purge <名字>…`）：每个名字必须是隔离区里的目录、不以 `.partial` 结尾，1–20 个、不重复，否则拒绝 `aihub-quarantine-invalid`，什么都不动。逐个改名为 `trash/<名字>-<8 位随机>`，fsync，回答，再在后台 `rm -rf`。`trash/` 不叫 `.tmp-*`：dev.30 的 `repairHub` 用不带递归的 `rm` 删 `aihub/.tmp-*`，碰到目录会出错。
- **被杀之后**：stage 1 每次启动先处理 `quarantine/*.partial`：把剩下的挪进去再改名（`launcher aihub-delete-resumed`；之后的 hub 启动发现没有库，按身份 `init --user-id`），并在后台清 `trash/`。每次 hub 启动（首次、退避重启、start 命令）也先做这一步；做不完（改名失败）就不启动，hub 显示 `failed`、原因 `aihub-delete-unfinished`，不自动重试，下一次 start 再试。删除动作本身中途改名失败也一样：hub 停在 `aihub-delete-unfinished`，答复这个码。状态的 `quarantine` 不列 `.partial`。

### 非正常停止后的检查（dev.31，OD-AR D-5、D-6）

- spawn hub 之前写 `aihub/running.json` `{release, startedAt}` 并 fsync；hub 以退出码 0 退出（SIGTERM 的正常关停）时同步删掉。SIGKILL、崩溃、断电都会留下它。
- 每次 hub 启动在续完恢复之后、迁移之前，看到标记（且有库）就用本 release 的 pf 跑 `pf aihub check`（quick_check，持有库的锁），上限 10 分钟：0 照常（`launcher aihub-check-ok`）；4 损坏，不迁移、不启动，原因 `aihub-integrity-failed`，标记保留，下次启动还查，不自动恢复快照，也不提供「仍然启动」；超时照常启动，状态带 `notice: 'aihub-check-timeout'`。代管 dev.22–25 的 legacy release 时跳过（它的 pf 不认识 `check`，会在默认目录起服务；`launcher aihub-check-unsupported`）。
- 检查期间状态带 `checking: true`；start 命令照旧在 120 s 后答 `aihub-not-ready`，检查继续。
- **READY 之前的上限**：首次 boot 里 hub 先于工作站服务启动，整个过程在 stage 0 的 READY 上限（1800 s，CONTRACT §I1.10）之内。所以 READY 之前检查的上限取 `min(10 分钟, 1800 s − 已用时间 − 960 s)`（960 s 留给后面的一步 pf 操作和其余启动），用完就不检查、照常启动并带 `notice: 'aihub-check-timeout'`（`checkTimeout`）。READY 之后（退避重启、start 命令）仍是 10 分钟。注意：快照 900 s 加迁移 900 s 本身就可能超过 READY 上限，这是迁移原有的风险，检查不再加重它。

### 401 自动重发（dev.31，OD-AR D-9）

- 每次绑定之后 5 s、之后每 10 分钟，经主机的 pf 套接字以 `default` Cell 查一次 `GET /api/v1/me`（本 release 的 `station/hub-key.mjs` 的 `probeHubKey`，station 的代理加 Cell 自己的 key，启动器不持有 key）。答 `ok`、`rejected`（带类型的 `*-401`，不认光秃的 HTTP 401）或 `unknown`。
- 跳过：有 operation 在进行、hub 或引擎不在服务、`.issue/key` 还等着绑定、hub 因别的原因故障、`default` Cell 正在 drain（`/status` 的 `draining: true`：刚重发的 key 在等切换，旧 key 吃 401 是预期内的；旧 key 被拒时 Cell 几秒内自己切换，drain 随即结束，见下一条）。
- `rejected`：在 operation 锁里停 hub（不做忙碌检查）→ `init --user-id` 撤销并重发同名 `builtin-owner` key → 启动 → 绑定 → 30 s 后再探测。每次 supervisor 运行期间 24 小时内最多 3 次，第一次立即，之后两次至少隔 10 分钟；3 次都没恢复就停手，状态 `failed`、原因 `aihub-key-rejected`（hub 进程照常运行），之后一次探测 `ok` 就清掉。owner 手动 start 或主机重启重新计数。
- `aihub.log` 只记 `hub-key: rejected (AUTH-401), reissue n/3` 和绑定结果，不含 key。
- 绑定之后的切换（dev.31 ROTDRAIN，修了 OD-AR D-10）：Cell 有 job 记录时，新 key 先进入 pending。station 发现内置 AIHub 用带类型的 `AUTH-401` 拒绝旧 key、接受新 key（`GET /api/v1/me`），就立即切换，不再等停着的 job（等答复、暂停、end_pending）结束；之后逐条核对 job 记录，新库里没有的工单（删除数据之后）就释放本地 job、隔离它的胶囊。重发 key 时库没变，job 照常继续。不换 key 时，AIHub 回 `CORE-404` 的 job 记录同样会被释放：在启动时，或在 30 秒一次的会话校验里（rc.1，polyforge#305）。细则见 `docs/reference/config.md` 的 connection-change 一行。

### 原因码

- `aihub-schema-newer`、`aihub-schema-pending`
- `aihub-migrate-failed`
- `aihub-identity-failed`
- `aihub-start-failed`
- `aihub-not-ready`
- `aihub-snapshot-space`
- `aihub-snapshot-failed`
- `aihub-integrity-failed`
- `aihub-restore-required`
- `aihub-snapshot-invalid`
- `aihub-busy`
- `aihub-default-cell-taken`
- `operation-in-progress`
- `restart-required`
- `daemon-idle-unconfirmed`
- dev.31：`aihub-snapshot-newer`、`aihub-restore-failed`、`aihub-identity-mismatch`、`aihub-quarantine-invalid`、`aihub-key-rejected`、`aihub-delete-unfinished`；提示（`notice`，不是故障）`aihub-check-timeout`

只出现在诊断行（`launcher <code>`）里的码：

- `aihub-restored`、`aihub-reverted`、`aihub-kept`、`aihub-restore-resumed`
- dev.31：`aihub-restore-dropped`、`aihub-deleted`、`aihub-delete-resumed`、`aihub-purged`、`aihub-check-ok`、`aihub-check-unsupported`、`aihub-key-reissue`
- `aihub-snapshot-discarded`
- `aihub-upgrade-committed`
- `switch-requested-<kind>`、`switch-committed`
- `seed-accepted`、`seed-declined-<码>`
- `ready`

## 运行时：对外访问（tailscaled）

第三个组件是用户态网络的 tailscaled。

- **文件**：`<state>/tailscale/`（0700）的布局、`remote.json`（`{enabled, hostname?}`，只有 stage 1 写）、`current`、`bin/<版本>/`、`state/`、`tailscaled.sock`、`tailscaled.log`（超过 10 MiB 轮转）与 dev.25 相同。
- **启动参数**：`tailscaled --tun=userspace-networking --statedir=<state>/tailscale/state --socket=<state>/tailscale/tailscaled.sock --port=0 --no-logs-no-support`，工作目录为 `<state>/tailscale`。环境只传白名单变量，另设 `HOME` 和 `TS_LOGS_DIR` 为 `state/`。
- **启停**：`remote.json` 启用且二进制都在时，与 station 并行启动。就绪 = 20 s 内答出 NoState 以外的 BackendState。退避与 hub 相同。停止时 SIGTERM，10 s 后 SIGKILL。
- **切换**（owner Q4）：随旧 release 停止，由下一个运行的 release 重新拉起。
- **更新**：`restart` 用新的 `current` 启动；20 s 内到不了 Running / NeedsLogin / NeedsMachineAuth / Stopped 就回到上一版，回答 `tailscale-update-failed`。

| 请求 | 行为 |
|---|---|
| `{command:'tailscale', action:'status'}` | 立即回答 |
| `{command:'tailscale', action:'start', hostname?}` | 写 `enabled: true`，再启动并等就绪 |
| `{command:'tailscale', action:'stop'}` | 写 `enabled: false`，再停进程；登录状态保留 |
| `{command:'tailscale', action:'restart'}` | 更新后重启，失败回退；关闭时什么都不做 |

- **锁**：tailscale 有自己的锁，与 operation 锁分开。
- **状态对象**：`{enabled, state: running|starting|stopped|failed|disabled|not-installed, hostname?, version?, reason?, log?}`。
- **原因码**：`tailscale-not-installed`、`tailscale-hostname-invalid`、`tailscale-start-failed`、`tailscale-not-ready`、`tailscale-update-failed`、`operation-in-progress`、`invalid-command`、`operation-failed`、`supervisor-unavailable`。只出现在诊断行里的码：`tailscale-exited`、`tailscale-update-rolled-back`、`tailscale-remote-invalid`。

## 运行时：容器引擎（Kiri）

第五个组件是容器引擎 Kiri（dev.31），规则与 tailscaled 相同：开关打开时随 release 启动，崩溃后按 5 s 起翻倍、最多 60 s 退避重启（运行满 60 s 后清零），每次 Bundle 切换随旧 release 停下、由接下来运行的 release 再起；stage 1 退出时它也停。

- **以 root 运行**：引擎只经启动门运行，stage 1 不自己起 `kiri daemon`（stage 1 也是 root，但门把参数与环境写死）。它连镜像里的启动门 `/run/polyforge/engine.sock`（`bootloader engine-gate`，源码 `internal/bootloader/gate.go`；`enter-station.sh` 在特权容器里以 root 起，套接字属主机用户 root、`0600`），发 `{"run":"<版本>"}`；门运行 `<state>/containers/bin/<版本>/kiri daemon`，参数与环境写死。这条连接就是进程：stage 1 半关连接即停引擎（门先 SIGTERM，140 s 后 SIGKILL 进程组），引擎退出时门回答 `{"exit":…}` 并关连接。stage 1 等引擎退出最多 30 s，之后照常继续；门还在停旧引擎时，新的启动得到 `engine-busy`，按退避重试。
- **就绪**：`/run/kiri/docker.sock` 的 `GET /_ping` 回答 `OK`（以主机用户身份连，套接字的组是主机用户的组），60 s 内不就绪为 `engine-not-ready`。
- **文件**：`<state>/containers/`（0700）里 `engine.json`（`{enabled}`，只有 stage 1 写）、`engine.log`（门转来的引擎输出和 stage 1 的起停行，超过 10 MiB 轮转）；`bin/<版本>/` 与 `current` 由 station 的安装写（`service/container-engine-install.ts`），`home/` 与 `lib/` 由门建（root）。
- **不能运行时**：门没在监听（容器不是特权启动，或没以 root 进入）为 `not-privileged`，开关保持原样，什么都不起。

| 控制命令 | 行为 |
|---|---|
| `{command:'containers', action:'status'}` | 立即回答 `{enabled, state, support?, version?, reason?, log?}`；`state`：`unsupported`、`not-installed`、`disabled`、`starting`、`running`、`failed` |
| `{command:'containers', action:'start'}` | 写 `enabled: true`，再经门启动并等就绪 |
| `{command:'containers', action:'stop'}` | 写 `enabled: false`，再停引擎；数据保留 |
| `{command:'containers', action:'restart'}` | station 换了 `current` 之后用新版本重启；关闭时什么都不做 |

- **锁**：容器引擎有自己的锁，与 operation 锁、tailscale 锁都分开；`status` 不等锁。
- **原因码**：`engine-not-privileged`、`engine-not-installed`、`engine-start-failed`、`engine-not-ready`、`engine-exited`、`engine-busy`、`engine-gate-unavailable`、`engine-data-invalid`、`operation-in-progress`、`invalid-command`。只出现在诊断行里的码：`engine-stop-slow`、`engine-switch-invalid`。

## 测试

在 `V/` 下逐个运行（Node 24 的 `node --test` 不会展开目录）：

```sh
node --test workstation/launcher/test/units.test.mjs
node --test workstation/launcher/test/cli.test.mjs
node --test workstation/launcher/test/release.test.mjs     # 自己在 unshare --net --mount 里重跑
node --test workstation/launcher/test/segfetch.test.mjs    # 同上
node --test workstation/launcher/test/supervise*.test.mjs  # 四个文件，每个用例在 unshare --net --mount 里
node --test workstation/launcher/test/two-stage*.test.mjs  # 四个文件，真 bootloader
node --test workstation/launcher/test/container-engine.test.mjs   # 真启动门 + 假 kiri，每个用例在 unshare --net --mount 里
```

| 文件 | 覆盖 |
|---|---|
| `units.test.mjs` | 版本；空闲检查；`pf-tree-v1` 对照 CONTRACT 向量；复制的验签与原件一致；`channel.json` 与 payload；每个日志 phase 的 `repairHub`；候选建库的隔离；空间门槛（200 MiB tmpfs）；种子拒绝；`revertHub`（表驱动：`--check` 0/3/applying、newer/applying 未知版本、无 `schema.json`、读不出 × 有无快照、指定快照）与隔离区列表；transition 的写权限；切换结果映射；随测试冻结的 dev.28 stage 1 的校验和；Harness 配置迁移 |
| `cli.test.mjs` | `upgrade` 连不上监管进程时回答 unchanged；CLI 时限；切换后等 `lastOutcome`（upgraded / rolled-back / hub 停住）；dev.25 的 status 原样透传；revert 输出与退出码 0/3/5/2；`settle.mjs`（pf 不接受时恢复、接受时保留）；没有 stage 0 时不运行 |
| `release.test.mjs` | 信封、签名与 payload 绑定；`check` 的 base 门与有效源；组件安装：越界、符号链接、重名、反斜杠、跨根成员、多余 `bin/` 文件、树摘要不符、过大、摘要不符、404 立即失败、同一 release 复用；组件去重：树相同不下载（计数为 0）、只下载变了的组件、已装副本被改过就重新下载、下载中和复制中被杀后再次升级收敛；代理：只有代理能到的频道，`check` 与安装都经 `HTTP_PROXY`，`NO_PROXY` 命中直连 |
| `prefetch.test.mjs` | 频道集合与取最新（开发版读三个、预览版读两个，`X.dev.N` 在 `X` 前，404 的频道跳过，不可达整次失败）；base 门不下载；安装、`staged.json`、不切换；「更新到 X」接手下载中的版本、离线也接手已装好的、还没下载时走同一个检查与下载；更新的版本替换并删掉旧目录；旧的 `staged.json` 启动时删除；别的操作占着时不下载；先离线、稍后自己重试并装好；安装子进程 nice 19（与 ionice）；状态卷放不下时不下载、回答 `space`；回退先停下正在进行的下载 |
| `segfetch.test.mjs` | 原 D 路 21 例，加 4xx 不重试（408/429 重试；404、403、410 只请求一次，单流和分段两条路径都测）；代理（`test/proxy.mjs`：netns 里的最小代理，`channel.invalid` 只有它能解析）：http 源经 `HTTP_PROXY` 分段下载、代理后面停滞仍超时，https 源经 `HTTPS_PROXY` 的 CONNECT（仍只 `http/1.1`，user:pass 只给代理，隧道 407 报 `download-proxy-refused`、只请求一次），`NO_PROXY` 命中直连、小写优先、绝对 URL 请求的 407 报 `download-proxy-refused`、只请求一次，解析不了的代理地址报 `download-proxy-invalid` 且不出现地址原文（含 CLI） |
| `supervise-*.test.mjs`、`supervise.test.mjs` | `test/stage0.mjs`（stage 0 的测试替身）加 dev.29 形态的假件（`bin/pf` 把 `aihub` execve 给假 `station/aihub/aihub`；假 `station/station.mjs` 带引擎的 pf 套接字；假 `station/hub-key.mjs`）和假 tailscaled，按主题分四个文件。`supervise-hub`：内置 AIHub 各例（升级、快照与恢复、首启中的停止）。`supervise-switch`：引擎拒绝启动时已提交的 release 降级（页面照开、READY、不重启、`launcher-status` 写明、引擎起来后转 running），候选因此试运行失败，以及重试间隔；HTTPS 下的维护租约；镜像种子。`supervise-tailscale`：tailscaled 各例（含跨切换、可选的真 tailscaled）。`supervise`：恢复被打断后续完与没有日志时停住；station 的启动参数与环境；fd 3 时序与子进程环境；station 只收到一次 SIGTERM；base 门；候选 stage 1 无法加载；在线 revert（恢复快照并在 status 列出隔离区；没有快照时停组件后用目标 pf 预检：接受则保留数据、不接受则重启组件并拒绝 `revert-no-snapshot`）。经 stage 0 替身运行时，`hub-run.mjs` 用 `PF_LAUNCHER_TEST_READY_MS`（10 s）缩短 station 与 tailscaled 的就绪时限（产品默认 20 s；真 stage 0 按 CONTRACT 附录 B8 删掉 `PF_*TEST*` 变量，release 不会带上它），等不到就绪的用例因此只等 10 s |
| `two-stage*.test.mjs` | 真 Go stage 0（`bootloader`，测试时 `go build` 一次，或用 `PF_BOOTLOADER_BIN` 指定的程序）加真 launcher，按主题分四个文件。`two-stage-switch`：首启、提交、签名的版本序、坏候选、健康失败回滚、试运行中断电、root 下 bootloader 与 pf 都以 root 运行、经代理（`../boot/CONTRACT.md` 附录 E：频道只有代理能到时，首启、`check`、`upgrade` 都经 `HTTP_PROXY`，升级只下载树变了的组件）。`two-stage`：在线和离线 revert（恢复快照；pf 接受时保留数据）、fallback 保留数据。`two-stage-revert-loss`：revert 中断电矩阵（判定中、restore 两次 rename 之前/之间/之后，在线 5 例 + 离线 1 例）。`two-stage-hub`：内置 AIHub 自己的步骤中断电（设置里的恢复、删除与 401 重发的初始化、异常停止后的检查、删除与清理的残留）。真 stage 0 按附录 B8 删掉 `PF_*TEST*` 变量，这里的就绪时限是产品的 20 s |
| `container-engine.test.mjs` | 第五个组件：镜像的真启动门（`test/driver.mjs` 在命名空间里以 root 起它，绑到 `/run`）加假 kiri。开关与持久、经门起停、kill -9 后退避重启、launcher 停止时引擎随之停、Bundle 升级（提交与回滚）时停下并由下一个 release 再起、旧镜像与非特权容器的原因、未安装、启动即崩溃 |

用私有网络与挂载命名空间的用例（经 `test/fixtures.mjs` 的 `inNamespace`、`reexecInNamespace`，以及 `segfetch`、`units` 各一处）要以 root 运行（`unshare --net --mount` 和 `ip`；主机容器默认就是 root），不建用户命名空间；以别的用户运行时这些用例开头就失败，报「needs to run as root (需要以 root 运行)」，不跳过（polyforge#299）。挂载命名空间里 `/run` 是空的 tmpfs，被测的 launcher 看不到所在机器自己的引擎门与 Kiri；传给被测进程的环境去掉了所在机器的 `PF_STATION_*` 等变量（`../test-host.mjs`）。镜像内的测试（`kiri/base/test-in-image.sh`，以 node 运行）由调用方按文件与用例名排除这些用例。真 tailscaled 用例要设 `PF_TEST_TAILSCALE_DIR`。
