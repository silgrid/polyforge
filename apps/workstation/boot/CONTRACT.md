# 两级启动器契约（stage 0 ABI 1，迁移版 M 冻结）

本文是镜像内 stage 0（`/opt/polyforge/bootstrap/bundle.mjs`；stage 0 第 3 版起为 `/opt/polyforge/bootstrap/bootloader`，见附录 I）与 Bundle 内 stage 1（`station/launcher/`）之间、以及它们与 Mac 应用、Linux 安装器、station、发布工具之间的**冻结契约**。M = `0.3.0-dev.26`，ABI = `1`。实现：stage 0 = Go 静态程序 `cmd/bootloader` + `internal/bootloader`（第 3 版，附录 I；第 1、2 版是已删除的 `bootloader.mjs`），stage 1 = `V/workstation/launcher/`（S1 路），打包 = `bundle/package.mjs`（PK 路）。树摘要的参考实现与测试向量在本目录 `test/vectors/`（§I2.5）。

用语：**必须** = MUST，**不得** = MUST NOT，**应当** = SHOULD，**可以** = MAY。「S0」= stage 0，「S1」= stage 1。`<state>` = `$PF_STATION_STATE`（缺省 `/var/lib/polyforge/station`），`<c>` = `<state>/components`。「R」= release 引用 `{"version":"<版本>","id":"<uuid>"}`。原因码一律是 `[a-z][a-z0-9-]{0,63}` 的固定字符串，不含用户数据。

目录：

- [I1 stage 0 契约](#i1-stage-0-契约)：镜像文件、状态卷、三个状态文件、release 校验、启动 stage 1、fd 3 协议、时限、退出码、boot 主循环、切换、崩溃循环、种子、接管老卷、子命令、日志、断电保证、stage 1 义务
- [I2 release 格式](#i2-release-格式)：布局、`.release.json`、树摘要 `pf-tree-v1`、安装规则、测试向量
- [I6 station 环境与 channel.json](#i6-station-环境与-channeljson)
- [变更策略](#变更策略)

---

## I1 stage 0 契约

> stage 0 第 3 版（附录 I）取代本章的镜像文件、Node 路径、种子、legacy 接管与代管、`boot-station.sh` 取锁各条；协议（状态文件、fd 3、时限、退出码、子命令输出）不变。与本章冲突时以附录 I 为准。

### I1.1 镜像内文件（`/opt/polyforge/bootstrap/`，只读层）

| 文件 | 内容 | S0 用法 |
|---|---|---|
| `bundle.mjs` | stage 0 本体（0444） | — |
| `boot-station.sh` | 容器 CMD：取锁后 `exec /opt/polyforge/node/bin/node --disable-warning=ExperimentalWarning /opt/polyforge/bootstrap/bundle.mjs boot`；以 `pf` 名调用时 `exec … bundle.mjs run-pf "$@"` | — |
| `enter-station.sh` | ENTRYPOINT，root → `PF_STATION_USER`（与 dev.25 相同）；dev.31 起，特权容器里以 root 进入且设了 `PF_STATION_USER`（含 `0:0`）时，降权前先在独立会话里起 `engine-gate.mjs` | — |
| `engine-gate.mjs` | dev.31 起：容器引擎 Kiri 的 root 启动门（`/run/polyforge/engine.sock`，属 station 用户、0600），只为 stage 1 的 `launcher/container-engine.mjs` 运行状态卷上已安装的 `kiri daemon` | —（S0 不用） |
| `channel.json` | 新格式（§I6.2） | 只读 `channel`、`keyId`、`publicKeyPem` |
| `base.json` | `{"level":1,"version":"0.3.0-dev.26","platform":"linux/arm64"}` | 读 `level`（正整数）、`version`、`platform` |
| `seed/` | 一个完整 release 树（§I2.1），含 `.release.json` | 首启安装、种子候选、foster、兜底 CLI |

Node 固定在 `/opt/polyforge/node/bin/node`。S0 启动任何子进程时必须用 `process.execPath`（镜像里即上面的路径），不得依赖 `PATH`。

S0 启动时（任何子命令）必须先检查：`base.json` 可解析且 `level` 为正整数、`platform` = `linux/<arch>`（`x64`→`amd64`，`arm64`→`arm64`）；`channel.json` 为新格式且合法（§I6.2）。不通过 → 退出码 4，最后一行 stderr `image-invalid`。

### I1.2 状态卷布局（`<c>/`）

| 路径 | 唯一写者 | 格式 | 老镜像（dev.22–25）怎么看 |
|---|---|---|---|
| `supervisor.lock` | `boot-station.sh` 打开（fd 9）并 `flock` 一辈子；离线 `revert` 时由 S0 取；Mac `start.mjs` 把老卷交给 root 时也取（dev.31，`handScript`，取不到就什么都不改） | 空文件；**文件名不变** | 同一把锁，互斥 |
| `selection.json` | **只有 S0** | §I1.4（与 dev.22–25 逐字段相同） | 原样可读可写 |
| `releases/<uuid>/` | 创建者：S0（种子）或 S1（下载）；创建后内容只读 | §I2.1 | 可运行（四个根目录布局不变） |
| `releases/<uuid>/.release.json` | 创建该 release 的一方；S0 在「种子等同补签」（§I1.17）时补写 | §I2.2 | 忽略 |
| `transition.json` | 按 phase 分权，见 §I1.5 | §I1.5 | 忽略 |
| `transition.stale.json` | 只有 S0 | 被判失效的 transition 原文（覆盖旧的） | 忽略 |
| `boot-state.json` | **只有 S0** | §I1.6 | 忽略 |
| `boot.log`、`boot.log.1` | 只有 S0 | §I1.19 | — |
| `.selection-*`、`.transition-*`、`.boot-state-*`、`.release-*` | 写入方的临时文件 | — | 老启动器删 `.selection-*` |
| `.stage-*`、`downloads/`、`control.sock` | S1 | S1 自定 | 老启动器删 `.stage-*` |
| `host-info.json` | station（首次启动与 设置 › 主机「开发版」「更新频道」） | 附录 H1 | 忽略 |
| `staged.json` | S1（后台预下载） | 附录 H5 | 忽略 |

`<c>` 以外（`<state>/aihub/`、`tailscale/`、`polyforge-config/`、`polyforge-data/`、`home/`）全部归 S1，S0 不得读写。`<state>/aihub/upgrade.json` 的格式由 S1 保持与 dev.25 相同，老镜像接手时能修复。

S0 创建的目录权限 0700，文件 0600（显式给出，不依赖 umask），进程 umask 022（附录 G）。

### I1.3 公共约定

- **R**：`{"version":V,"id":U}`，只有这两个键。`V` 匹配 `runtime.mjs:24` 的 `versionPattern`（预发布段数字不得有前导零，长度 ≤ 128）；`U` 匹配 `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`。两个 R 「相同」= `id` 相同且 `version` 相同。
- **版本比较**：两个裸版本都符合 [Polyforge 发版版本规则](../../../docs/reference/release.md#polyforge-release-version-order) 时，S0、S1 用同一排序核心：例如 `rc.3 < rc.3.1 < rc.4.dev.2 < rc.4`。镜像的 `bundle.mjs` 和 Bundle 的 `station/launcher/common.mjs` 各从同目录导入 `release-order.mjs`；`tools/release/gen-release-order.mjs` 生成两个副本，测试将它们与同源生成的 `packages/shared/src/release-order.mjs` 逐字节比对。任一版本不在该规则的输入域内，沿用原 SemVer 优先级（例如带 `v` 或 build metadata 的兼容引用）。这只改变排序，不改变记录、清单、签名或频道的准入规则。
- **时间**：`Date.prototype.toISOString()` 的形式，如 `"2026-12-03T01:02:03.456Z"`。
- **持久写 W(file, value)**：在 `<c>` 下以 `O_CREAT|O_EXCL`、0600 创建临时文件 `.<名>-<uuid>`（`selection.json` → `.selection-<uuid>`，`transition.json` → `.transition-<uuid>`，`boot-state.json` → `.boot-state-<uuid>`），写入 `JSON.stringify(value) + "\n"`，`fsync` 该文件，`rename` 到目标，再 `fsync` `<c>` 目录。任一步失败即整个 W 失败。
- **持久删 D(file)**：`unlink`，再 `fsync` 所在目录。
- **读**：三个状态文件都必须按 UTF-8 严格解码、`JSON.parse`；超过上限（selection 4 KiB、transition 64 KiB、boot-state 64 KiB）即无效。读者必须忽略未知字段（selection 除外，见 §I1.4）。
- **arch**：`process.arch` `x64`→`amd64`，`arm64`→`arm64`，其他 → `image-invalid`。

### I1.4 selection.json（格式与 dev.22–25 相同，冻结）

```json
{"current":{"version":"0.3.0-dev.26","id":"5f0c6a2e-1b7d-4c3e-9a51-0d8e2f4b6c71"},"previous":{"version":"0.3.0-dev.25","id":"0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d"},"pending":null}
```

- 键正好是 `current`（R）、`previous`（R 或 `null`）、`pending`（R 或 `null`）。S0 写入时不得加任何字段（老启动器 `runtime.mjs:247-252` 读它）。
- 只有 S0 写；S1、station、Mac/Linux 启动方只读。
- `pending ≠ null` 只在 transition 处于 `requested`（重试中）或 `trial` 时出现；没有 transition 却有 pending（老启动器被打断的升级）时，S0 在启动时置 `pending:null`（§I1.12 B8），与 `runtime.mjs:305-312` 相同。

### I1.5 transition.json（一次切换的记录）

```json
{"schema":1,"id":"9d4c1f7a-2b3e-4c5d-8e6f-7a8b9c0d1e2f","kind":"upgrade",
 "from":{"version":"0.3.0-dev.26","id":"5f0c6a2e-1b7d-4c3e-9a51-0d8e2f4b6c71"},
 "to":{"version":"0.3.0-dev.27","id":"7e6d5c4b-3a29-4810-9f8e-7d6c5b4a3928"},
 "phase":"trial","reason":null,"createdAt":"2026-12-03T01:00:00.000Z","updatedAt":"2026-12-03T01:00:05.120Z",
 "trialStartedAt":"2026-12-03T01:00:05.120Z","payload":{"hubRan":true,"snapshot":"aihub-0.3.0-dev.26-to-0.3.0-dev.27"}}
```

| 字段 | 规定 |
|---|---|
| `schema` | 整数 `1` |
| `id` | uuid，创建者生成，之后不变 |
| `kind` | `upgrade`（在线升级）、`seed`（种子事务）、`revert`（在线或离线 revert）、`fallback`（崩溃循环自动回退） |
| `from`、`to` | R；`from.id ≠ to.id` |
| `phase` | `requested`、`trial`、`committed`、`rolled-back`、`rejected` |
| `reason` | `null` 或原因码；S0 在 `rolled-back`/`rejected` 时必须填 |
| `createdAt`、`updatedAt` | 时间；每次写入更新 `updatedAt` |
| `trialStartedAt` | 进入 `trial` 时由 S0 填，否则 `null` |
| `payload` | JSON 对象，对 S0 不透明；S0 改写其他字段时必须原样保留它（可重新序列化）以及所有未知顶层字段 |

**谁写哪个 phase**（任何一方都必须用 W/D，不得原地改文件）：

| 动作 | 写者 | 前提 |
|---|---|---|
| 创建，phase=`requested`，kind ∈ {`upgrade`,`seed`,`revert`} | S1（from 版本的 S1，即正在运行的 current） | `transition.json` 不存在；所有组件已停、快照已拍；写完后才能 `exit 75` |
| 创建，phase=`trial`，kind=`fallback` | S0 | §I1.14 |
| 创建，phase=`trial`，kind=`revert`（离线） | S0（`revert` 子命令） | §I1.18.3 |
| `requested` → `trial` | S0 | 先 W selection `pending=to` |
| `trial` → `committed` | S0 | 先 W selection `current=to` |
| `requested`/`trial` → `rolled-back` | S0 | 先 W selection `pending=null` |
| `requested` → `rejected` | S0 | selection `pending=null`（必要时先 W） |
| 删除（D），phase=`committed` | to 的 S1（业务清理完毕后，如 `commitHub`） | — |
| 删除（D），phase=`rolled-back`/`rejected` | from 的 S1（`rollbackHub` 等完成后） | — |
| 删除（D），离线 revert 成功 | S0 | settle 已退出 0 |

S1 不得删除 phase 为 `requested`/`trial` 的 transition，不得改写已有的 transition。

**与 selection 的一致性**（S0 每次读到 transition 都必须核对；不满足即「失效」）：

| phase | selection 必须满足 |
|---|---|
| `requested` | `current = from`，`pending ∈ {null, to}` |
| `trial` | (`current = from` 且 `pending = to`) 或 (`current = to` 且 `pending = null`)（后者 = 提交写到一半断电） |
| `committed` | `current = to`，`pending = null` |
| `rolled-back`、`rejected` | `current = from`，`pending = null` |

失效（解析失败、schema/kind/phase 未知、字段非法、与 selection 不一致）的 transition：S0 把它 `rename` 成 `transition.stale.json`（覆盖）并 fsync `<c>`，记日志 `transition-stale`，然后按「没有 transition」继续。典型来源：卷曾被老镜像接手。

### I1.6 boot-state.json（只有 S0 写）

```json
{"schema":1,"abi":1,"image":{"version":"0.3.0-dev.26","level":1,"seed":"0.3.0-dev.26"},
 "pid":7,"startedAt":"2026-12-03T01:00:00.000Z","state":"running",
 "running":{"id":"5f0c6a2e-1b7d-4c3e-9a51-0d8e2f4b6c71","version":"0.3.0-dev.26","mode":"normal","foster":false,
            "pid":31,"since":"2026-12-03T01:00:01.000Z","ready":true,"readyAt":"2026-12-03T01:00:09.400Z","transition":null},
 "legacy":["0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d"],
 "seedCandidate":null,
 "seedRejected":[],
 "crash":null,
 "lastOutcome":{"transition":"9d4c1f7a-2b3e-4c5d-8e6f-7a8b9c0d1e2f","kind":"seed","outcome":"upgraded",
                "from":{"version":"0.3.0-dev.25","id":"0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d"},
                "to":{"version":"0.3.0-dev.26","id":"5f0c6a2e-1b7d-4c3e-9a51-0d8e2f4b6c71"},
                "reason":null,"notes":[],"at":"2026-12-03T01:00:24.500Z"}}
```

| 字段 | 规定 |
|---|---|
| `schema`、`abi` | `1`、`1` |
| `image` | 本镜像 `base.json` 的 `version`、`level`，种子版本 `seed` |
| `pid`、`startedAt` | S0 `boot` 进程 |
| `state` | `starting`（已 spawn，未 READY）、`running`（已 READY）、`trial`（候选在跑、尚未提交）、`backoff`（崩溃后等待重启）、`hold`（§I1.15）、`stopping`（收到 SIGTERM）、`reverting`（离线 revert 持锁中）、`stopped`（S0 正常退出前写入） |
| `running` | 当前 stage 1 进程或 `null`。`mode` ∈ `normal`/`trial`/`revert`/`fallback`/`rollback`；`transition` = 本次启动的 `PF_BOOT_TRANSITION` 或 `null` |
| `legacy` | 可信的无签名 release 的 uuid（§I1.17），≤ 64 项；**只在首次 M 启动时写入一次，此后只删不加** |
| `seedCandidate` | 已装好、等 S1 接受的种子 release（R）或 `null`（§I1.16） |
| `seedRejected` | 本镜像不再提供的种子版本，≤ 32 项（超出丢最旧的） |
| `crash` | `null` 或 `{"id":U,"failures":[时间…],"fallbackTried":bool}`，`failures` 最多 5 个、按时间升序（§I1.15） |
| `lastOutcome` | 最近一次切换结果或 `null`。`outcome` ∈ `upgraded`（kind upgrade/seed 提交）、`reverted`、`fallback`（kind fallback 提交）、`rolled-back`、`rejected`；`reason` = transition 的 reason；`notes` = 该 transition 相关的 stage 1 经 `REASON` 报上来的码（去重，≤ 8） |

持久性：`legacy`、`seedCandidate`、`seedRejected`、`crash`、`lastOutcome` 是决策数据，改变时必须 W。`state`、`running` 每次变化也用 W 写（不为 ALIVE 写盘）。boot-state 不存在 = 首次 M 启动（§I1.17）；存在但无效 → S0 记 `boot-state-invalid`，用全新的 boot-state（`legacy:[]`）继续，**不得**重做接管。

### I1.7 release 校验 V(R)

S0 在以下时刻必须对 R 做**完整校验**（步骤 1–7）：每次 spawn stage 1 之前（current、候选、rollback 目标、fallback 目标）、运行 settle 之前、首启安装种子前（对 `seed/`）与安装后（对新目录）、`self-check`（对 `seed/`）。CLI 转发与 `run-pf` 只做**轻校验**（步骤 1–5 与 7，不算树摘要）。

| 步 | 检查 | 失败码 |
|---|---|---|
| 1 | `<c>/releases/<R.id>` 存在且 `lstat` 为目录（不是符号链接） | `release-missing` |
| 2 | 没有 `.release.json`：若 `R.id ∈ boot-state.legacy` 且 `bin/pf` 是非空普通文件 → **legacy release，校验通过，跳过 3–7**，由 foster 代管（§I1.8）；否则失败 | `release-unsigned` |
| 3 | `.release.json` 是普通文件、≤ 80 KiB、严格 UTF-8 JSON，键正好 `schema`、`envelope`，`schema === 1` | `release-manifest-invalid` |
| 4 | 把 `envelope` 对象重新序列化后按 `channel/envelope.mjs` 的 `verifyEnvelope` 语义验证：键正好 `key`/`payload`/`signature`，`key` 等于 `channel.json.keyId` 且确实是该公钥的 key id，Ed25519 对 payload **原始字节**验签 | `release-signature-invalid` |
| 5 | payload（`checkPayload` 通过之后）：`kind === "bundle"`；`schema` 为 ≥ 2 的整数；`channel` 是选定频道或镜像频道之一（附录 H）；`platform === "linux/<arch>"`；`version === R.version`（逐字符）；`requires.base` 为正整数；`components` 是正好 4 项的数组，`name` 集合正好 `{pf, station, web, workflows}`，每项 `tree` 为 64 位小写十六进制 | `release-manifest-invalid` |
| 5b | `requires.base > base.json.level` | `base-too-old` |
| 6 | 布局与树摘要（§I2.1、§I2.3）：顶层正好 `bin/ station/ web/ workflows/ .release.json`；`bin/` 只有普通文件 `pf`；无符号链接和特殊文件；每个组件的 `tree` 等于重算值 | `release-layout-invalid` / `release-tree-mismatch` |
| 7 | `station/launcher/supervise.mjs`、`cli.mjs`、`settle.mjs` 是普通文件 | `release-layout-invalid` |

payload 里的其他字段（`published`、组件 `sha256`/`size`/`expanded`、`origins` 等）S0 不解释。校验失败必须记日志 `release-rejected id=<uuid> code=<码>`。

### I1.8 启动 stage 1

设 `D = <c>/releases/<R.id>`。launcher 目录 `L = D/station/launcher`；R 是 legacy 时 `L = /opt/polyforge/bootstrap/seed/station/launcher`（**foster**，种子的 stage 1 代管老 release）。

| 项 | 规定 |
|---|---|
| 常驻进程 argv | `[process.execPath, "--disable-warning=ExperimentalWarning", "<L>/supervise.mjs"]` |
| settle argv | `[process.execPath, "--disable-warning=ExperimentalWarning", "<L>/settle.mjs"]`（离线 revert，§I1.18.3） |
| CLI 转发 argv | `[process.execPath, "--disable-warning=ExperimentalWarning", "<L>/cli.mjs", <原始子命令及参数…>]`（`execve`，§I1.18.4） |
| cwd | `D`（foster 时也是老 release 的 `D`） |
| fd | 常驻：0 = `/dev/null`，1/2 = 继承 S0 的（容器日志），3 = 双向 UNIX socketpair（Node `stdio[3] = 'pipe'`）。settle：0 = `/dev/null`，1/2 继承，无 fd 3。CLI 转发：0/1/2 原样（execve） |
| 进程组 | 常驻与 settle：`detached: true`（新会话、新进程组，pgid = 子进程 pid）。S0 的信号只发给 `-pgid`。用 `setsid` 主动脱离的后代不受影响（有意为之，例如主机更新 CLI） |
| 用户 | 与 S0 相同（S0 已是 station 用户，§I1.18） |
| umask | 022（附录 G） |

**环境变量**：继承 S0 的环境，先删除所有以 `PF_BOOT_` 开头的继承变量，再设：

| 变量 | 值 | 常驻 | settle | CLI 转发 |
|---|---|---|---|---|
| `PF_BOOT_ABI` | `1` | ✓ | ✓ | ✓ |
| `PF_STATION_LAUNCHER` | `m1`（= `m` + ABI，§I6.1） | ✓ | ✓ | ✓ |
| `PF_BOOT_MODE` | `normal`/`trial`/`revert`/`fallback`/`rollback`；settle 为 `settle`；转发为 `cli` | ✓ | ✓ | ✓ |
| `PF_BOOT_FD` | `3` | ✓ | — | — |
| `PF_BOOT_RELEASE` | R.id（兜底到种子且无 selection 时为空串） | ✓ | ✓ | ✓ |
| `PF_BOOT_RELEASE_DIR` | `D` 的绝对路径（兜底到种子时 `/opt/polyforge/bootstrap/seed`） | ✓ | ✓ | ✓ |
| `PF_BOOT_VERSION` | R.version | ✓ | ✓ | ✓ |
| `PF_BOOT_FOSTER` | `1`（legacy）或 `0` | ✓ | ✓ | ✓ |
| `PF_BOOT_TRANSITION` | 存在且引用此 R（`from` 或 `to`）的 transition 的 id，否则空串 | ✓ | ✓ | ✓ |
| `PF_BOOT_SEED_RELEASE`、`PF_BOOT_SEED_VERSION` | 种子候选的 uuid、版本（只在 §I1.16 提供种子时，且 mode=`normal`） | 条件 | — | — |
| `PF_BOOT_BASE_LEVEL` | `base.json.level` | ✓ | ✓ | ✓ |
| `PF_BOOT_IMAGE_VERSION` | `base.json.version` | ✓ | ✓ | ✓ |
| `PF_BOOT_STATE_DIR` | `<c>` 的绝对路径 | ✓ | ✓ | ✓ |

除 `run-pf`（删 `PF_STATION_PASSWORD`）外，S0 不得删改其他继承变量。

**mode 的取值**：

| mode | 何时 |
|---|---|
| `normal` | 没有引用此 R 的 transition；或 transition `committed` 且 `to = R` |
| `trial` | kind `upgrade`/`seed` 的候选（`to = R`，phase `trial`） |
| `revert` | kind `revert` 的目标（`to = R`，phase `trial`） |
| `fallback` | kind `fallback` 的目标（`to = R`，phase `trial`） |
| `rollback` | phase `rolled-back`/`rejected` 且 `from = R` |

### I1.9 fd 3 行协议

- 编码 UTF-8；行以单个 LF（0x0A）结束；一行（不含 LF）≤ 256 字节。
- **合法行**：`^[A-Z][A-Z0-9-]{0,31}( [\x21-\x7E]{1,200})?$`。动词未知的合法行必须忽略。不合法的行（超长、含 CR、控制字符、不匹配）丢弃到下一个 LF 为止，记日志 `line-invalid`（同一进程最多记 10 次）。
- **任何合法行**都重置看门狗（§I1.10）。

| 方向 | 行 | 语义 |
|---|---|---|
| 1→0 | `READY` | 已对外服务（daemon、station、ingress 都健康，即 dev.25 的 `publish()` 之后）。每个进程只算第一次，之后的忽略 |
| 1→0 | `ALIVE` | 心跳 |
| 1→0 | `FAIL <code>` | 本进程已失败，原因 `<code>`（原因码语法）；S1 随后必须自行退出（非 0）。S0 收到后立即按失败处理：试运行中 = 试运行失败，reason = `<code>`；否则按崩溃处理（§I1.15） |
| 1→0 | `REASON <code>` | 附加说明码。若本进程的 `PF_BOOT_TRANSITION` 等于 `lastOutcome.transition`，S0 把 `<code>` 加入 `lastOutcome.notes`；否则只记日志。例：回滚后 AIHub 恢复失败 → `REASON aihub-restore-required` |
| 0→1 | `COMMITTED <transition-id>` | S0 已把该 transition 写成 `committed`。S1 收到后做提交清理（`commitHub`）并删 transition。S0 只在提交那一刻发一次；S1 启动时看到 phase `committed` 也必须做同样的事 |

`<code>` 不合语法的 `FAIL`/`REASON` 行按 `FAIL stage1-protocol`/忽略处理。进程退出后才到达的行一律忽略。S0 判断 S1 结束只看进程退出，不看 fd 3 的 EOF。

示例（1→0）：

```text
ALIVE
ALIVE
READY
ALIVE
```

### I1.10 时限（常量，ABI 1 冻结）

| 名称 | 值 | 规则 |
|---|---|---|
| ALIVE 节奏 | 5 s | S1 必须在启动后 10 s 内发出第一行，之后相邻两行间隔不超过 5 s（定时器在事件循环里，任何阻塞工作之前启动） |
| 看门狗 | 60 s | 从 spawn 起，任何模式下连续 60 s 没有合法行 → 失败，原因 `watchdog` |
| READY 上限 | 1800 s | 任何模式下从 spawn 到 READY 超过 1800 s → 失败，原因 `ready-timeout`（试运行中为 `trial-timeout`）。含 AIHub 迁移（pf 单步上限 900 s） |
| 提交稳定期 | 15 s | 候选 READY 后必须再存活 15 s（期间无 FAIL、未退出、看门狗未触发）才提交 |
| 停止宽限 | 85 s | 停止过程 P：向 `-pgid` 发 SIGTERM；轮询 `kill(-pgid, 0)` 直到 ESRCH，最多 85 s；仍有存活则向 `-pgid` 发 SIGKILL，再等最多 5 s。compose `stop_grace_period: 90s` |
| 「启动失败」窗口 | 60 s | READY 之后 60 s 内的异常退出算启动失败（§I1.15） |
| 稳定运行 | 600 s | READY 后连续运行 600 s 清零退避与 `crash` |
| 重启间隔 | 1 s | 退出码 76 后重启前等待 |
| hold 重试 | 300 s | §I1.15 |

S1 主进程（leader）退出后，S0 必须先对其进程组执行 P，再做下一步。实现可以用 `PF_BOOT_TEST_SCALE`（正数，缺省 1）把以上所有时长统一乘以该系数，**仅供测试**，镜像与启动方不得设置。

### I1.11 stage 1 退出码

| 码 | 含义 | S0 动作（非试运行） | 试运行中（未提交） |
|---|---|---|---|
| 0 | 收到 S0 的 SIGTERM 后正常停止 | 若 S0 确实发过 SIGTERM：继续自己的停止流程；否则按崩溃（原因 `exit-0-unrequested`） | 若是 S0 停止流程所致：中断 → 回滚（`trial-interrupted`）；否则失败（`trial-exit`） |
| 75 | 请求切换：transition 已以 `requested` 落盘、所有组件已停 | §I1.13 切换；若没有 phase `requested` 且 `from = 当前运行 R` 的 transition → 按崩溃（`switch-without-transition`） | 失败（`trial-exit`） |
| 76 | 请求重启同一 release | 等 1 s 后以同样的 R 重启，mode 按 §I1.8 重新判定；不计崩溃 | 失败（`trial-exit`） |
| 其他 / 被信号终止 | 崩溃 | §I1.15 | 失败（`trial-exit`；看门狗/上限触发的为 `trial-watchdog`/`trial-timeout`） |

S0 收到的 `FAIL <code>` 总是优先作为 reason。

### I1.12 boot 主循环

`bundle.mjs boot`（无其他参数）。步骤：

| 步 | 动作 |
|---|---|
| B0 | 镜像检查（§I1.1）。失败 → exit 4 `image-invalid` |
| B1 | 锁探测：另开 `supervisor.lock` 尝试非阻塞排他 `flock`；**能**拿到说明调用方没持锁 → 立即释放，exit 3 `lock-not-held` |
| B2 | 建 `<c>/releases`（0700）；日志 `boot-start abi=1 image=<v> level=<n>` |
| B3 | 读 boot-state（缺失 → 记为「首次 M 启动」；无效 → §I1.6） |
| B4 | 读 selection。缺失 → **首启**（§I1.16.1）后跳到 B9。无效 → 进入 `hold`（原因 `selection-invalid`），每 300 s 重读 |
| B5 | 首次 M 启动 → 接管（§I1.17），W boot-state |
| B6 | 种子等同补签（§I1.17） |
| B7 | transition 恢复，见下表 |
| B8 | 没有 transition 且 `pending ≠ null` → W selection `pending:null`，日志 `pending-cleared` |
| B9 | 启动时修剪：删除 `<c>/releases/` 下名字是 uuid、且不在 {current, previous, pending, transition.from, transition.to, seedCandidate} 中的目录；删除 `<c>` 下 `.stage-*`、`.selection-*`、`.transition-*`、`.boot-state-*`、`.release-*`。不碰 `downloads/`。**只在这里**（S1 尚未运行时）做全面修剪 |
| B10 | 种子提供判定（§I1.16.2） |
| B11 | 对要启动的 R 做 V(R)，按 mode spawn；失败 → §I1.15「current 校验失败」 |

B7 transition 恢复（transition 已通过一致性核对）：

| phase | 动作 |
|---|---|
| `requested` | 走切换（§I1.13 X1 起） |
| `trial`，`current = to` | 补完提交：W transition `committed`，写 lastOutcome，以 `normal` 启动 `to` |
| `trial`，`current = from` | 中断的试运行：回滚（X8），reason `trial-interrupted`；kind 为 fallback 时随后按 §I1.15 进入 hold 规则 |
| `committed` | 以 `normal` 启动 `to`（`PF_BOOT_TRANSITION` = 该 id） |
| `rolled-back`、`rejected` | 以 `rollback` 启动 `from` |

### I1.13 切换（S0 视角）

进入条件：S1 以 75 退出且 transition `requested` 一致，或 B7 遇到 `requested`。

| 步 | 动作 | 失败 |
|---|---|---|
| X1 | 对旧进程组执行 P（如果还没做）；`state = trial` | — |
| X2 | 核对 transition：kind ∈ {`upgrade`,`seed`,`revert`}；`upgrade`/`seed` 要求 `newer(to.version, from.version)`；`seed` 要求 `to = boot-state.seedCandidate`；`revert` 要求 `to = selection.previous` | 拒绝：`version-not-newer` / `seed-mismatch` / `revert-target-invalid` |
| X3 | V(to) 完整校验 | 拒绝：校验失败码 |
| X4 | W selection `pending = to`；W transition phase `trial`、`trialStartedAt` | W 失败 → 拒绝 `state-write-failed` |
| X5 | 以 mode `trial`/`revert`/`fallback` spawn `to` | spawn 失败 → X8 `trial-spawn-failed` |
| X6 | 等 READY + 15 s 稳定期 | 任一失败条件 → X8 |
| X7 | **提交**：W selection（`upgrade`/`seed`：`{current:to, previous:from, pending:null}`；`revert`/`fallback`：`{current:to, previous:null, pending:null}`）；W transition `committed`；W boot-state：lastOutcome（`upgraded`/`reverted`/`fallback`）、`crash:null`、kind=`seed` 时 `seedCandidate:null`；kind 为 `revert`/`fallback` 且 `newer(seed, to.version)` 时把种子版本加入 `seedRejected`（同一镜像不再把刚撤下的版本重新提供）；向 fd 3 写 `COMMITTED <id>`；最后删除提交前的 `previous` 目录（若它不再被 selection、transition 或 seedCandidate 引用） | W 失败 → 日志 `state-write-failed`，保持现状，候选继续运行（下次启动按 B7 补完） |
| X8 | **回滚**：对候选进程组执行 P；W selection `pending:null`（`current` 若已是 `to`，则不回滚，按 X7 补完）；W transition `rolled-back` + reason；W lastOutcome `rolled-back`；kind=`seed` 时种子版本加入 `seedRejected`、`seedCandidate:null`；然后以 `rollback` spawn `from` | — |
| 拒绝 | 确保 `pending:null`（必要时 W）；W transition `rejected` + reason；W lastOutcome `rejected`；kind=`seed` 时同 X8 处理种子；以 `rollback` spawn `from` | — |

试运行失败条件（X6）：READY 前退出；READY 后 15 s 内退出；收到 `FAIL`；看门狗；READY 上限；S0 收到 SIGTERM（中断）。reason：`FAIL` 的码 > `trial-watchdog` / `trial-timeout` / `trial-interrupted` / `trial-exit`。

rollback 模式的 `from` 若也起不来，按 §I1.15 处理；transition 一直保留，直到 `from` 的 S1 清理并删除它。

### I1.14 fallback（崩溃循环自动回退，Q1）

触发：§I1.15 判定 current 崩溃循环（或 current 校验失败），且**不存在 transition**（有未清理的 transition 时只能 hold），且 `crash.fallbackTried = false`，且 `selection.previous ≠ null`，且 V(previous) 完整校验通过。

1. W boot-state `crash.fallbackTried = true`。
2. W selection `pending = previous`。
3. W transition `{"kind":"fallback","from":current,"to":previous,"phase":"trial","reason":"<触发原因>","payload":{}}`（新 id，S0 创建）。
4. 走 X5–X8（mode `fallback`）。提交 = `{current:previous, previous:null, pending:null}`，lastOutcome `fallback`。to 的 S1 负责恢复 AIHub 快照，期间新数据移入 quarantine，不删（S1 义务）。
5. 失败 → X8 回到原 current（rollback 模式），之后崩溃按 hold 处理（不再 fallback）。

每个 current 最多自动 fallback 一次；`crash` 被清零（稳定运行 600 s 或任何提交）后才可能再次触发。

### I1.15 崩溃循环与 hold

- **崩溃**（非试运行时）= 以下任一：未经 S0 请求的退出码 0；退出码 75 但没有合法的 `requested` transition；0/75/76 以外的退出码；被信号终止；看门狗或 READY 上限触发；发出 `FAIL`。
- **启动失败**：崩溃发生在 READY 之前，或 READY 后 60 s 内。只有启动失败记入 `crash.failures`（`crash.id ≠` 当前 R.id 时先重置为 `{"id":R.id,"failures":[],"fallbackTried":false}`），保留最近 5 个。
- **退避**：第 k 次连续崩溃（k 从 1 起，稳定运行 600 s 清零）后等待 `min(2^(k-1), 60)` 秒再以同一 R 重启，即 1, 2, 4, 8, 16, 32, 60, 60, … ；等待期间 `state = backoff`。
- **崩溃循环**：`failures` 有 5 项且最新减最旧 ≤ 900 s。判定后：满足 §I1.14 条件 → fallback；否则进入 **hold**。
- **current 校验失败**（B11 V(current) 不通过）：视同崩溃循环（日志 `release-rejected`），满足条件则 fallback，否则 hold。
- **hold**：`state = hold`，每 300 s 重新校验并以 `normal`（或按 transition 判定的 mode）启动 current 一次；不 fallback、不退出（Linux 的 Docker 不会被反复拉起；Mac 的健康门判定失败后由镜像级回退接手）。某次启动 READY 后稳定 600 s → 清零 `crash`，回到正常状态。
- 计数在 boot-state 中持久，跨容器重启累计。

### I1.16 种子

#### I1.16.1 首启（selection 不存在）

1. 完整校验 `seed/`（等同 `self-check`）。失败 → exit 4，最后一行 stderr `seed-invalid`（日志带具体码）。
2. 安装（§I2.4）为 `releases/<新 uuid>`，安装后对新目录完整校验。
3. W selection `{current:seed, previous:null, pending:null}`。
4. boot-state 不存在则 W boot-state（`legacy:[]`）。
5. 以 `normal` 启动。

断电：3 之前重来（未引用目录被 B9 删）；3 与 4 之间 → 下次按首次 M 启动接管，无无签名目录，`legacy:[]`。

#### I1.16.2 种子提供（Q5）

B10 条件全部满足时提供种子：没有 transition；`newer(seed.version, current.version)`；`seed.version ∉ seedRejected`；种子校验通过。

1. 若 `seedCandidate` 版本等于种子版本且 V(seedCandidate) 通过 → 复用；否则安装新目录（§I2.4），W boot-state `seedCandidate`。
2. 以 `normal` 启动 current（legacy 时 foster），带 `PF_BOOT_SEED_RELEASE`/`PF_BOOT_SEED_VERSION`。
3. S1 自己决定接受（写 kind=`seed` 的 `requested` transition、`to = seedCandidate`、exit 75 → §I1.13）或拒绝（照常启动，不写 transition；下次启动再提供）。
4. 种子试运行失败或被拒绝（X8/拒绝）→ 种子版本加入 `seedRejected`，本镜像不再提供（Q5）。

条件不满足而 `seedCandidate ≠ null` → W boot-state `seedCandidate:null`，并删除该目录（若未被引用）。

### I1.17 首次 M 启动：接管 dev.22–25 的卷（Q6）

判定：boot-state.json 不存在且 selection.json 存在。

| 步 | 动作 | 断电后 |
|---|---|---|
| A1 | 列出 `<c>/releases/` 下名字是 uuid、`lstat` 为目录、且没有 `.release.json` 的条目，作为 `legacy`（≤ 64，超出时只保留 selection 引用的） | 重做 |
| A2 | W boot-state（`legacy` 定稿；此后只删不加） | — |
| A3 | 继续 B6 | — |

**信任规则**：无签名 release 只有在 `legacy` 中才能运行；之后才出现的无签名目录一律 `release-unsigned`。legacy release 离开卷（被修剪）时从 `legacy` 删除。

**种子等同补签**（B6，每次启动都做，不限首次）：对 selection（current/previous/pending）与 transition（from/to）引用的、没有 `.release.json` 的 release，若 `R.version === 种子版本` 且其四个组件的树摘要等于种子 payload 的 `tree` → 把 `seed/.release.json` 的字节复制为该目录的 `.release.json`（临时文件 `<c>/.release-<uuid>`，fsync，rename 进目录，fsync 该目录），从 `legacy` 删除该 id，日志 `release-adopted`。覆盖的情形：老启动器从 dev2 装上的 M 包（字节与种子相同）、卷在 M 之后又被老镜像接手过。

**兼容约束**：M 及以后的 stage 1 必须能以 foster 身份运行 dev.22 及以后的 release 布局；同一个卷交还给老镜像时，因 selection 格式不变可以直接运行（transition/boot-state 被老镜像忽略，回到 M 后按 §I1.5 判失效或继续）。

### I1.18 stage 0 子命令

所有子命令（包括转发）开始时：若进程是 root 且 `PF_STATION_USER` 为非 0 的 `UID:GID`，先 `execve /usr/bin/setpriv --reuid UID --regid GID --clear-groups -- <node> <bundle.mjs> <原 argv>`（同 `runtime.mjs:1801-1806`）；然后 umask 022（附录 G）、镜像检查（§I1.1）。

| 子命令 | 锁 | 输出 / 行为 |
|---|---|---|
| `boot` | 必须由调用方持有（B1） | 常驻主循环（§I1.12） |
| `run-pf [args…]` | 无 | `execve <D>/bin/pf`，argv `["pf", args…]`，环境删 `PF_STATION_PASSWORD`。目标 = 「转发目标」（§I1.18.4） |
| `status` | 只探测 | §I1.18.1 |
| `revert --expect-current <uuid> --to <uuid>` | 空闲时自取 | §I1.18.3 |
| `self-check` | 无 | §I1.18.2 |
| `supervise` | — | 保留字：exit 2 `usage`（老入口名，防止被转发） |
| 其他任何子命令 | 无 | 转发给 stage 1 `cli.mjs`（§I1.18.4） |
| （无子命令） | — | exit 2 `usage` |

**stage 0 退出码**（转发后的退出码归 stage 1）：

| 码 | 含义 |
|---|---|
| 0 | 成功 / boot 正常停止 |
| 2 | 用法错误（`usage`） |
| 3 | 拒绝，未改任何东西：`lock-not-held`、`revert-busy`、`revert-expect-mismatch`、`revert-no-previous`、`revert-target-invalid` 等 |
| 4 | 镜像坏：`image-invalid`、`seed-invalid` |
| 5 | `revert-settle-failed`（已回到原 current，见 §I1.18.3） |
| 70 | 内部错误 `stage0-internal` |

失败时最后一行 stderr 总是原因码本身（单独一行，无前缀），与 `runtime.mjs:1860-1865` 相同。

#### I1.18.1 `status`

只读，不写任何文件，可在 `--network none`、容器已停（离线 `docker run`）时运行。`live` = 以只读方式另开 `supervisor.lock`、非阻塞排他 `flock` 探测失败（有人持锁）；探测成功则立即释放。`supervisor.lock` 不存在时 `live = false`。输出一行 JSON，exit 0（即使 selection 缺失或无效）：

```json
{"abi":1,"image":{"version":"0.3.0-dev.26","level":1,"seed":"0.3.0-dev.26"},"live":true,"state":"trial",
 "running":{"id":"7e6d5c4b-3a29-4810-9f8e-7d6c5b4a3928","version":"0.3.0-dev.27","mode":"trial","foster":false,"pid":88,
            "since":"2026-12-03T01:00:05.200Z","ready":false,"readyAt":null,"transition":"9d4c1f7a-2b3e-4c5d-8e6f-7a8b9c0d1e2f"},
 "selection":{"current":{"version":"0.3.0-dev.26","id":"5f0c6a2e-1b7d-4c3e-9a51-0d8e2f4b6c71"},"previous":null,
              "pending":{"version":"0.3.0-dev.27","id":"7e6d5c4b-3a29-4810-9f8e-7d6c5b4a3928"}},
 "transition":{"id":"9d4c1f7a-2b3e-4c5d-8e6f-7a8b9c0d1e2f","kind":"upgrade","phase":"trial","from":{"version":"0.3.0-dev.26","id":"5f0c6a2e-1b7d-4c3e-9a51-0d8e2f4b6c71"},"to":{"version":"0.3.0-dev.27","id":"7e6d5c4b-3a29-4810-9f8e-7d6c5b4a3928"},"reason":null,"trialStartedAt":"2026-12-03T01:00:05.120Z"},
 "lastOutcome":null,"seedRejected":[],"legacy":[],"crash":null,"error":null}
```

| 字段 | 规定 |
|---|---|
| `live` | 见上 |
| `state` | `live = false` 时恒为 `stopped`、`running` 恒为 `null`；否则取 boot-state |
| `selection` | 原样，缺失为 `null` |
| `transition` | 摘要（`id kind phase from to reason trialStartedAt`），缺失为 `null` |
| `error` | `null`，或 `selection-invalid` / `boot-state-invalid` / `transition-invalid`（读不出来的那一个，其余字段尽力填） |

启动方（Mac `start.mjs`、Linux 安装器）只依赖 `live`、`state`、`running.ready`、`selection`、`lastOutcome`：健康 = `state = "running"` 且 `running.ready = true`；`state = "trial"` 时健康门必须顺延（上限 2000 s）。

#### I1.18.2 `self-check`

完整校验 `seed/`（V 的步骤 3–7，key 与 channel 取自 channel.json，版本要求 `payload.version === base.json.version`）。成功 exit 0，输出：

```json
{"status":"ok","abi":1,"image":{"version":"0.3.0-dev.26","level":1},"seed":{"version":"0.3.0-dev.26","trees":{"pf":"<64hex>","station":"<64hex>","web":"<64hex>","workflows":"<64hex>"}}}
```

失败 exit 4，stderr 倒数第二行起是日志行，最后一行是具体失败码（如 `release-tree-mismatch`）。

#### I1.18.3 `revert --expect-current <uuid> --to <uuid>`

两个参数都必须给、都是 uuid，否则 exit 2。**锁被占用**（`live`）→ 在线：按 §I1.18.4 转发给运行中 release 的 `cli.mjs revert --expect-current … --to …`（由 S1 完成 §I1.13 的 kind=`revert` 流程）。**锁空闲** → 离线（S0 自己做；取锁方式由实现决定，例如 `execve /usr/bin/flock --nonblock --conflict-exit-code 3 <c>/supervisor.lock <node> <bundle.mjs> revert --locked …`，`--locked` 为内部参数、不属于契约）：

| 步 | 动作 | 失败 |
|---|---|---|
| O1 | 取锁失败 → exit 3 `revert-busy` | — |
| O2 | W boot-state `state = reverting`（缺失则按首次 M 启动先接管） | — |
| O3 | 存在 transition → exit 3 `revert-busy`；`selection.current.id ≠ --expect-current` → exit 3 `revert-expect-mismatch`；`previous = null` → exit 3 `revert-no-previous`；`previous.id ≠ --to` 或 V(previous) 不通过 → exit 3 `revert-target-invalid` | 未改任何东西 |
| O4 | W selection `pending = previous`；W transition `{kind:"revert", from:current, to:previous, phase:"trial", trialStartedAt:…}`（S0 创建） | — |
| O5 | 运行 to 的 settle（§I1.8；legacy 时用种子的 settle，`PF_BOOT_FOSTER=1`），上限 1800 s | 超时 → 对进程组执行 P，按失败 |
| O6 | settle 退出 0：W selection `{current:to, previous:null, pending:null}`；D transition；W lastOutcome `reverted`；若 `newer(seed, to.version)` 则种子版本入 `seedRejected`；exit 0 | — |
| O7 | settle 非 0 / 超时：W selection `pending:null`；W transition `rolled-back`，reason `settle-failed`；W lastOutcome `rolled-back`；exit 5 | 下次 boot 由 from（C1）按 rollback 模式清理 |

O2 之后无论成功失败，退出前 W boot-state `state = stopped`。

输出（在线与离线**相同**，在线时由 S1 的 `cli.mjs` 输出并遵守相同退出码 0/3/5）：一行 JSON

```json
{"status":"reverted","mode":"offline","reason":null,"current":{"version":"0.3.0-dev.25","id":"0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d"}}
```

`status` ∈ `reverted`（exit 0）、`refused`（exit 3，`current` = 未变的 current，可为 `null`）、`failed`（exit 5，`current` = 回到的 current）；`mode` ∈ `offline`/`online`；`reason` 为原因码或 `null`。refused/failed 时最后一行 stderr 也是 reason。

成功后卷可以直接交给老镜像（老启动器读得懂 selection）。

#### I1.18.4 子命令转发

- **转发目标** T：若 `live` 且 boot-state `running ≠ null` → `running` 的 R；否则 selection 有效 → `selection.current`；否则 → 种子（`D = /opt/polyforge/bootstrap/seed`，`PF_BOOT_RELEASE=""`）。
- T 轻校验失败（§I1.7）→ 改用种子的 launcher（`PF_BOOT_FOSTER=1`，`PF_BOOT_RELEASE` 仍为 T.id、`PF_BOOT_RELEASE_DIR` 仍为 T 的目录）；种子也失败 → exit 4 `seed-invalid`。
- `execve`（不是 spawn）：argv 见 §I1.8，**原始 argv 从子命令起原样传递**（例：`bundle.mjs aihub start` → `cli.mjs aihub start`；`bundle.mjs check` → `cli.mjs check`）；env 见 §I1.8（mode `cli`），cwd = T 的目录。之后的输出与退出码完全由 stage 1 决定（I4）。
- 现有调用方（`local-workstation.ts`、`install-workstation.sh:736`、`service/supervisor.ts:13`、`settings-service.ts:542`、`host-update.ts`）因此不用改路径。

### I1.19 日志

- 每个事件一行，同时写 stderr 与 `<c>/boot.log`：`<时间> bootloader <code>[ <k>=<v>…]`。`<v>` 只含 `[A-Za-z0-9._:/+-]`，不含空格和用户数据（原因码、版本、uuid、退出码、信号名、毫秒数、计数）。
- `boot.log` 以追加方式写，不 fsync；写入前大小 ≥ 1 MiB 时先 `rename` 为 `boot.log.1`（覆盖）。
- stage 1 的 stdout/stderr 直接进容器日志，S0 不转写。
- 码表（只增不改，见变更策略）：

| 码 | 键 |
|---|---|
| `boot-start` | `abi image level` |
| `image-invalid`、`seed-invalid` | `code` |
| `lock-not-held` | — |
| `seed-install` | `id version` |
| `legacy-adopted` | `n` |
| `release-adopted` | `id version` |
| `release-verified` | `id ms` |
| `release-rejected` | `id code` |
| `boot-state-invalid`、`selection-invalid` | — |
| `transition-stale` | `id` |
| `pending-cleared` | `id` |
| `prune` | `id` |
| `start` | `id version mode foster pid` |
| `ready` | `id ms` |
| `line-invalid` | `id` |
| `exit` | `id code signal uptime` |
| `stop` | `id ms killed` |
| `switch` | `transition kind to` |
| `trial-commit` | `transition` |
| `trial-rollback` | `transition reason` |
| `transition-rejected` | `transition reason` |
| `crash` | `id n delay` |
| `fallback` | `transition from to` |
| `hold` | `reason` |
| `seed-offer`、`seed-rejected` | `id version` |
| `state-write-failed` | `file` |
| `revert-offline` | `from to` |
| `settle-exit` | `code ms` |
| `shutdown` | `signal` |
| `stage0-internal` | — |

### I1.20 停止

S0 收到 SIGTERM 或 SIGINT：`state = stopping`；对运行中的进程组执行 P；若试运行未提交 → X8 的磁盘写入（`pending:null`、`rolled-back`、reason `trial-interrupted`），但不再 spawn；W boot-state `state = stopped`、`running = null`；exit 0。再次收到信号忽略。SIGHUP 忽略。整个过程必须在 90 s 内结束。

### I1.21 断电保证

**写入顺序**（每一步都是 W 或 D；任一时刻断电，卷上都是下表左列之一）：

| 流程 | 顺序 |
|---|---|
| 在线切换（S1 → S0） | ① S1 W transition `requested` → ② S1 exit 75 → ③ S0 W selection `pending=to` → ④ S0 W transition `trial` → ⑤ S0 W selection `current=to,previous,pending=null` → ⑥ S0 W transition `committed` → ⑦ S1(to) D transition |
| 回滚 | ④ 之后 → S0 W selection `pending=null` → S0 W transition `rolled-back` → S1(from) D transition |
| fallback / 离线 revert | S0 W selection `pending=to` → S0 W transition（`trial`）→ … 同上 ⑤⑥；离线成功为 ⑤ 后直接 S0 D transition |
| 首启 | 安装目录 rename + fsync releases → W selection → W boot-state |
| release 安装 | `.stage-*` 中写完并逐个 fsync → rename 到 `releases/<uuid>` → fsync `releases/`；这之后才能被任何状态文件引用 |

**不变量**（S0 测试必须在每个写入点前后各断电一次后断言）：

1. selection 总是可解析且合法（rename 原子）。
2. 重启后运行的只会是 `from` 或 `to`，且与 B7 表一致；不会出现两个 S1 同时运行。
3. transition 的 phase 与 selection 满足 §I1.5 一致性表；否则被判失效且不影响启动。
4. selection 或 transition 引用的 release 目录完整存在（引用写在安装 rename 之后）。
5. `legacy` 不会在首次 M 启动之后增加。
6. 不会有已 `committed` 的切换被回滚，也不会有未 `committed` 的切换在重启后保持（中断 = 回滚）。

### I1.22 stage 1 义务（S1 路的验收清单）

1. 启动后 10 s 内经 `PF_BOOT_FD` 发出第一行，之后每 ≤ 5 s 一行 `ALIVE`；对外服务后发一次 `READY`。
2. 按 §I1.8 的 mode 与 `PF_BOOT_TRANSITION` 读 transition 并处理：`trial`/`revert`/`fallback` 且 `to = 自己` → 候选（revert/fallback 先恢复快照）；`rollback` → 清理后 D transition；`committed` 且 `to = 自己` → 提交清理后 D transition。
3. 只在所有组件已停、快照已拍、transition `requested` 已 W 之后 `exit 75`；kind=`seed` 时 `to` 必须是 `PF_BOOT_SEED_RELEASE`。
4. 不得写 selection.json、boot-state.json、boot.log、已存在 release 的任何文件；不得 flock `supervisor.lock`。
5. 收到 SIGTERM：停止所有组件，80 s 内 exit 0。
6. 失败时可先写 `FAIL <code>` 再非 0 退出；回滚后的遗留问题用 `REASON <code>` 报告。
7. 组件进程留在自己的进程组（不 setsid），除非有意让它在切换后存活。
8. 把 `PF_STATION_LAUNCHER` 原样传给 station 与 pf daemon；不应把 fd 3 传给子进程。
9. `cli.mjs revert` 遵守 §I1.18.3 的输出与退出码；`cli.mjs upgrade` 在连接因切换断开后轮询 boot-state 的 `lastOutcome.transition`，按 dev.25 的格式输出结果。
10. 安装新 release 时遵守 §I2.4，写 `.release.json` 前在 `.stage-*` 中自行重算树摘要并与签名 payload 比对。

---

## I2 release 格式

### I2.1 目录布局

```text
<c>/releases/<uuid>/
├── .release.json            §I2.2
├── bin/pf                   sh 包装，普通文件，可执行（附录 I4）
├── bin/pf.mjs               TS pf，普通文件
├── runtime/bin/node         本 release 的 Node，普通文件，可执行；runtime/LICENSE
├── station/                 station 生产文件；station/launcher/{supervise,cli,settle}.mjs 为 stage 1
├── web/                     Web 入口与资源
└── workflows/               内置 Workflow
```

- 顶层**正好**这 6 项，多一项或少一项 → `release-layout-invalid`。`bin/` 正好是普通文件 `pf` 与 `pf.mjs`。
- 组件名与根目录的对应：`pf → bin`，`runtime → runtime`，`station → station`，`web → web`，`workflows → workflows`（stage 0 第 3 版起五个，附录 I3；此前四个，没有 `runtime`）。
- 整棵树只允许目录和普通文件；符号链接、FIFO、socket、设备一律 `release-layout-invalid`。硬链接视为普通文件。
- 条目名必须是合法 UTF-8，不是 `.`/`..`，不含 0x00–0x1F 与 0x7F 字节。
- 空目录允许，不影响树摘要。

### I2.2 `.release.json`

```json
{"schema":1,"envelope":{"key":"dev-1a312310322d2bf5","payload":"<base64(payload 原始字节)>","signature":"<base64(64 字节 Ed25519)>"}}
```

- 键正好 `schema`（整数 `1`）与 `envelope`。`envelope` = 该版本、该架构 Bundle 清单信封（`bundle/<arch>/manifest-<v>.json`）的**原文对象**，不得改动 `payload` 与 `signature` 字符串。文件以 `\n` 结尾，≤ 80 KiB。
- payload = Bundle 清单 payload（I3，PK 路所有）。本契约要求它至少含：`schema`（≥ 2）、`kind:"bundle"`、`channel`、`version`、`published`、`platform`、`requires.base`、正好 5 项的 `components`（附录 I3），每项含 `name` 与 `tree`。其余字段（`sha256`、`size`、`expanded`、`origins`）由 I3/I6 定义。
- 示例（测试密钥，见 `test/vectors/vectors.json` 的 `release`）：

```json
{"schema":2,"kind":"bundle","channel":"test","version":"0.3.0-test.1","platform":"linux/amd64","published":"2026-12-03T00:00:00Z","requires":{"base":5},"components":[{"name":"pf","sha256":"aaaa…","size":1002,"expanded":2002,"tree":"1b10ad76c44526ae93e028d18a9d5d69bd626cdbde5d79d1eb0e2836c4a358df"},{"name":"runtime","sha256":"eeee…","size":1007,"expanded":2007,"tree":"59b4efedac2701a8e3c8ac36762dcfc1d5c12e8c8cc679b32297a28e2b0a3630"},{"name":"station","sha256":"bbbb…","size":1007,"expanded":2007,"tree":"bc4cffcb3898ce934d6d7b8ec0ebb687588b1bc528cfd1e4262a63bcfb7a5a49"},{"name":"web","sha256":"cccc…","size":1003,"expanded":2003,"tree":"2ee98dd204436866c739a7b2abc294e88bedcce0621f235f96ac43f063939ddc"},{"name":"workflows","sha256":"dddd…","size":1009,"expanded":2009,"tree":"ad10c021872f5fd12813303adf2bf17baa42a21aa4c0f6fdbfaa3189ee7ba9f1"}]}
```

- **签名覆盖什么**：签名只覆盖 payload 字节；payload 通过 `tree` 覆盖五个根目录下每个普通文件的路径、内容、大小与可执行位。`.release.json` 本身、空目录、目录权限、文件时间戳、属主不受保护（也不影响运行）。

### I2.3 树摘要 `pf-tree-v1`

对 release 目录 `D` 与根目录名 `r`（`bin`/`runtime`/`station`/`web`/`workflows`）：

1. `D/r` 必须 `lstat` 为目录，否则 `release-layout-invalid`。
2. 递归遍历 `D/r`（用 `lstat`，不跟随符号链接）。目录：继续遍历，不产生行。普通文件：产生一行。其他类型：`release-layout-invalid`。名字不合 §I2.1：`release-layout-invalid`。
3. 每个普通文件的 **path** = `r` + `/` + 自 `D/r` 起的相对路径，分隔符 `/`，按 UTF-8 字节（如 `bin/pf`、`station/launcher/cli.mjs`）。
4. 每行（字节）= `<sha256(内容)，64 位小写十六进制>` + `" "` + (`x` 若 `st_mode & 0o111 ≠ 0`，否则 `-`) + `" "` + `<内容字节数，十进制，无前导零；空文件为 0>` + `" "` + `<path>` + `"\n"`。
5. 所有行按 path 的**字节序**（`memcmp`，前缀短者在前）升序排列，拼接成 **manifest**。注意是整条路径比较：`station/a-b` < `station/a.txt` < `station/a/b`；不是按 UTF-16 比较。
6. `tree = sha256(manifest)` 的 64 位小写十六进制。没有普通文件时 manifest 为空，`tree = e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`。

示例（向量 `bin-pf`）：`bin/pf` 内容为 `"\x7fELF not really\n"`（16 字节），模式 0700：

```text
manifest = "6e847842bc45d582b611a1454d213058dafc211174bcff3ba92c50c2bca4ea0a x 16 bin/pf\n"
tree     = 58dfed8af51c19fa92ce6a17657dc32cea0ad8974c77965dd0483a8ee3712b6e
```

### I2.4 安装规则（S0 装种子、S1 装下载）

1. 在 `<c>/.stage-<随机>/tree` 中构造完整目录（解压或复制，复制种子时 `dereference`）。
2. 统一权限：目录 0700；普通文件按源的可执行位 → 有任一 exec 位为 0700，否则 0600（树摘要只看 `& 0o111`，因此不变）。
3. 写 `.release.json`（S1：签名信封原文；S0：复制 `seed/.release.json` 的字节）。
4. 对 tree 完整校验（§I1.7 步骤 3–7，版本取 payload 自身）。
5. 每个文件与目录 fsync（同 `runtime.mjs:186-202` 的 `syncTree`），`rename` 到 `<c>/releases/<新 uuid v4>`，fsync `<c>/releases`。
6. 之后才可以把它写进 selection、transition 或 boot-state。

### I2.5 测试向量

| 文件 | 作用 |
|---|---|
| `test/vectors/tree-digest.mjs` | 参考实现（无依赖）。`node tree-digest.mjs <release-dir>` 输出五个 tree 的 JSON；`--manifest <dir> <root>` 输出 manifest 字节；树无效 exit 1，用法错误 exit 2 |
| `test/vectors/vectors.json` | 自包含向量：`tree[]`（条目清单、期望 manifest 原文、期望 tree）、`treeErrors[]`、`release`（完整 release 条目、五个 tree、测试公钥、payload 原文、`.release.json` 原文）、`releaseErrors[]` |
| `test/vectors/make-vectors.mjs` | 生成 `vectors.json`；`--check` 检查漂移。其中的 Ed25519 私钥**仅用于测试向量**，不得出现在任何镜像的 channel.json 中 |
| `test/vectors/zip-vectors.json` | 组件 ZIP 的正反例（附录 I11）：stage 0 与 stage 1 的解包器都要给出同一判断；`make-zip-vectors.mjs` 生成 |
| `test/vectors/tree-digest.test.mjs` | `node --test workstation/boot/test/vectors/tree-digest.test.mjs`：参考实现 vs 向量；不走文件系统的第二实现 vs 向量；coreutils `sha256sum` 交叉核对；信封用 `channel/envelope.mjs` 验签 |

期望值（`vectors.json` 为准）：

| 向量 | tree |
|---|---|
| `station-ordering-and-names` | `4283a136d1a050f08eb239c7484c4885837b76834dc20ce5f70f590c6b72caaf` |
| `bin-pf` | `58dfed8af51c19fa92ce6a17657dc32cea0ad8974c77965dd0483a8ee3712b6e` |
| `empty-root` | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |
| `exec-bit-off` | `2ee98dd204436866c739a7b2abc294e88bedcce0621f235f96ac43f063939ddc` |
| `exec-bit-on` | `1a726d7fc1608d3b1bc19398c3b382dfeba428e30be75eb610b05a19c66fd2b4` |
| `release`（pf / runtime / station / web / workflows） | `1b10ad76…4a358df` / `59b4efed…b0a3630` / `bc4cffcb…b7a5a49` / `2ee98dd2…3939ddc` / `ad10c021…e7ba9f1` |

**一致性要求**：stage 0（`internal/bootloader`，`bootloader_test.go`）、`package.mjs`、stage 1 各自的实现都必须在自己的测试里加载 `vectors.json`，对每个 `tree`/`release` 向量得到相同的 manifest 与 tree，对每个 `treeErrors`/`releaseErrors` 向量报 `release-layout-invalid`。

---

## I6 station 环境与 channel.json

### I6.1 station 环境

| 变量 | 来源 | 规定 |
|---|---|---|
| `PF_STATION_LAUNCHER` | S0 设置（§I1.8），S1 原样传给 station 与 pf daemon | 值 `m<ABI>`，M 为 `m1`。**存在且匹配 `^m[1-9][0-9]*$`** = 运行在两级启动器下；**不存在** = 老启动器（dev.22–25 镜像经 dev2 跑 M 的 station）→ station 显示迁移横幅（install-mac.sh 一行命令 / Linux `--upgrade` 命令）。其他值按「存在」处理 |
| `PF_STATION_PASSWORD`、`PF_STATION_HOST`、`PF_STATION_PORT`、`PF_STATION_WEB`、`PF_STATION_PF` | S1（同 `runtime.mjs:1049-1050`） | 含义不变 |
| `PF_STATION_STATE`、`PF_STATION_USER`、`PF_STATION_ORIGIN`、`PF_STATION_AIHUB_DEFAULT`、`PF_STATION_OWNER_*`、`HOME`、`POLYFORGE_DATA_DIR`、`XDG_CONFIG_HOME` | 容器环境，经 S0、S1 继承 | 含义不变 |
| `PF_BOOT_*` | S0 → S1 私有 | station 不得依赖它们；S1 可以不传给 station |

station 判断能力时只能用 `PF_STATION_LAUNCHER` 与 stage 1 的 CLI（I4），不得读 `<c>` 下 S0 的文件来推断启动器版本（`status` 输出除外）。

### I6.2 channel.json 两种格式（`/opt/polyforge/bootstrap/channel.json`）

**老格式**（dev.22–25 镜像，冻结，只读）：正好 3 个键。

```json
{"origin":"http://198.51.100.30:30081","path":"/bundle/dev2","publicKeyPem":"-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAMeU+v9J1JDrrLaf8wxqYqyK61NycOcQ6MymhNv8KeHo=\n-----END PUBLIC KEY-----\n"}
```

**新格式**（M 起，S0 与 S1 读）：正好 5 个键。

```json
{"channel":"dev","origins":["https://dl.polyforge.silgrid.ai"],"root":"/channels/dev","keyId":"dev-1a312310322d2bf5","publicKeyPem":"-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAMeU+v9J1JDrrLaf8wxqYqyK61NycOcQ6MymhNv8KeHo=\n-----END PUBLIC KEY-----\n"}
```

| 键 | 规定 |
|---|---|
| `channel` | `^[a-z][a-z0-9-]{0,31}$`；未选频道时，下载的 payload 的 `channel` 必须等于它（附录 H） |
| `origins` | 1–8 项，互不相同；每项是纯 origin（`new URL(x).origin === x`：只有 scheme、host、可选端口，无路径、无结尾 `/`），scheme 为 `https:`，或 `http:`（只用于本地冒烟与测试频道，Q3） |
| `root` | `^/(?:[a-z0-9_-]+/)*[a-z0-9_-]+$`，如 `/channels/dev`；文件 URL = `<origin><root>/<相对路径>` |
| `keyId` | `^[a-z][a-z0-9]{0,15}-[0-9a-f]{16}$`，且必须等于 `envelope.mjs` 的 `keyIdFor(publicKeyPem, <keyId 的名字部分>)` |
| `publicKeyPem` | Ed25519 SPKI PEM |

区分：有 `origin` 键 = 老格式；有 `origins` 键 = 新格式；两者都有或都没有 = 无效。S0 只接受新格式（老格式 → `image-invalid`）。station 两种都必须能读：老格式只用于判断「需要迁移」和显示老地址；横幅以 `PF_STATION_LAUNCHER` 缺失为准（§I6.1）。

### I6.3 origins 覆盖（Q2）

- Bundle 清单 payload（I3）可以带可选字段 `"origins":["https://…", …]`（1–8 项，规则同 §I6.2，但**只允许 `https:`**；含任何 `http:` 项或不合规则 → 整个字段忽略，不影响 release 本身的有效性）。
- **有效源列表** = current release 的 `.release.json` 中已验签 payload 的 `origins`（若合法）在前、镜像 `channel.json.origins` 在后，去重。current 是 legacy 或 payload 没有该字段时只用镜像列表。不另存覆盖文件：每次使用时都随 `.release.json` 重新验签。
- 公钥、`keyId` 永远以镜像为准；`channel`、`root` 只随 owner 的频道选择变（附录 H），Bundle 都不能覆盖。
- 所有源上的同一路径字节必须相同；下载器（segfetch.mjs）按列表顺序尝试，每个文件都核对已签名的 sha256。
- `http:` 只在它出现在镜像 `channel.json.origins` 中时才被 segfetch 使用（Q3）。
- 运维须知：带新 `origins` 的 Bundle 必须在旧源仍可用时发布（客户端要先从旧源取到它）。

---

## 变更策略

**ABI 1 冻结范围（M 起不得改语义）**：§I1 全部（镜像路径、状态卷文件名与格式、W/D 写入顺序、selection 格式、transition 的字段/kind/phase/写权与一致性表、boot-state 已定义字段、校验步骤与失败码、argv/cwd/fd/进程组、`PF_BOOT_*` 与 `PF_STATION_LAUNCHER`、fd 3 语法与 5 个动词、时限常量、stage 1 退出码 0/75/76、崩溃与 hold 规则、子命令名与 `status`/`self-check`/`revert` 的输出字段和退出码、日志行格式）；§I2 全部（组件名↔根目录、`.release.json` schema 1、`pf-tree-v1`）；§I6（`PF_STATION_LAUNCHER`、两种 channel.json、origins 覆盖规则）。

**以后的镜像（stage 0 ABI n > 1）可以兼容地扩展**：

1. 必须完整保留 ABI 1 的行为：任何 `requires.base ≤ 自身 level` 的 Bundle 都必须能按本文原样运行（level 只增不减，所以 M 之后的镜像必须能跑所有 level-1 Bundle）。
2. 只能**增加**：新的 `PF_BOOT_*` 变量（`PF_BOOT_ABI` 改为 n）、新的 fd 3 动词（S1 必须忽略未知的 0→1 行；S0 必须忽略未知的 1→0 行）、JSON 文件的新可选字段（读者忽略未知字段；selection.json 除外，永不加字段）、新的子命令、新的日志码、新的原因码。已有名字不得改义、不得删除。
3. 不能用 ABI 1 表达的 Bundle（新根目录或新组件、新树摘要算法、`.release.json` schema 2、需要新动词才能工作的 stage 1）必须在 payload 中声明 `requires.base` ≥ 首个支持它的镜像 level；M 的 stage 0 会以 `base-too-old` 拒绝它，S1 的 `check` 返回 `base-required`。新算法以新字段并存（如组件 `tree2`），不得改变 `tree` 的含义。
4. 新镜像写出的状态文件必须仍能被 M 的 stage 0 读取：selection 格式永不变；transition 只写 schema 1 已有的 kind/phase（新 kind 需要新文件名）；boot-state 保留全部 ABI 1 字段（`legacy` 只删不加的规则继续有效）。
5. 时限常量只能通过新的 ABI 由 S1 显式协商放宽，不能改 ABI 1 的默认值。

**不冻结**：stage 0 的内部实现与模块划分；stage 1 的一切（控制套接字、`cli.mjs` 除 §I1.18.3 外的命令与输出（另见 I4）、AIHub/tailscaled 逻辑、`downloads/` 与 `.stage-*` 的内部布局、transition 的 `payload` 内容）；测试旋钮 `PF_BOOT_TEST_*`。

**修改本文**：M 发布后只能追加（新 ABI 一节或对未定义情形的澄清），已有条款不得改义；澄清必须附带测试。

## 附录 A：M 冻结前的澄清（2026-12-02，主会话据 MS0 实现确认）

以下各条是对正文的澄清，不改变任何已定行为；与正文冲突时以本附录为准。A5–A7 据 MS1 的提议 P1–P3 追加（集成清理，2026-12-02），测试见 `bootloader.test.mjs` 末尾「附录 A5–A7」。

- **A1（日志码）**：stage 1 发出的 `REASON` 行若未计入本次 outcome，stage 0 记日志码 `reason`，字段为 `id`、`code`。
- **A2（transition 校验）**：`requested` 的 transition 若 `kind` 为 `fallback`，stage 0 拒绝，按 X2 记为 `transition-invalid`（fallback 只由 stage 0 自己发起）。
- **A3（stdout 归属）**：`settle.mjs` 继承 stage 0 的 stdout，而离线 revert 的结果是 stdout 上唯一一行 JSON；因此 stage 1 义务追加一条：**`settle.mjs` 不得向 stdout 写任何内容**（日志写 stderr 或日志文件）。
- **A4（离线 revert 前置检查）**：离线 revert 在 selection 缺失或无效时，以退出码 3 拒绝，且不写任何文件（不先把 boot-state 写成 `reverting`）。
- **A5（测试旋钮不进 stage 1）**：`PF_BOOT_TEST_SCALE`（§I1.10）只缩放 stage 0 自己的时长。按 §I1.8 先删继承的 `PF_BOOT_*`，它不会传给 stage 1（常驻、settle、CLI 转发都没有）；stage 1 的心跳节奏不随之缩放。测试 stage 1 时它应使用不大于「缩放后看门狗时长 / 3」的固定节奏（MS1 的实现为 2 s）。
- **A6（`release-verified` 何时记）**：stage 0 只在启动一个**非试运行**的 release 之前（normal、rollback 等每次启动前的完整校验，§I1.7）通过校验时记 `release-verified`。switch 时对候选的校验（§I1.13 X4）与 fallback 前对 previous 的校验（§I1.14）通过时不记，失败时记 `release-rejected`。候选在被 stage 1 下载、解包时已由 stage 1 校验。
- **A7（试运行期间的 `check`）**：转发目标（§I1.18.4）取 boot-state 里正在运行的 release，试运行期间即候选：转发的 `check` 得到候选的 `PF_BOOT_RELEASE`/`PF_BOOT_VERSION` 和本次 transition 的 `PF_BOOT_TRANSITION`，cwd 为候选目录。因此 stage 1 的 `check`（I4）在试运行期间把候选报为当前版本；station 在这段时间读到的就是候选版本（`launcher/README.md` 已写明）。

## 附录 B：stage 0 第 2 版——无种子的单一引导（2026-12-03，owner 批准「去种子单一引导」）

以下各条只追加、不改 ABI 1 的任何已有条款；未提到的行为与正文、附录 A 相同。适用于 `base.json.stage0 = 2` 的镜像（`bootloader.mjs` 的 `STAGE0`）。测试：`bootloader.test.mjs`（「附录 B2」「§I1.17 … 附录 B3」「§I1.16.2 … 附录 B3」与子命令组）、`bootloader.powerloss.test.mjs`（两条新流程 + 下载中断电）、`test/mutate.mjs`（变异检查，22 项必须全部变红）。这些测试在 `unshare -n`（lo up）或 `--network none` 容器中运行，频道是 127.0.0.1 上的测试频道。

- **B1（ABI 与 stage 0 版本分开）**：stage 0 ↔ stage 1 的协议不变，`PF_BOOT_ABI` 仍为 `1`、`PF_STATION_LAUNCHER` 仍为 `m1`（dev.26 的 stage 1 严格要求 `PF_BOOT_ABI === '1'`，`launcher/common.mjs` `underStage0`；变更策略第 2 条中「`PF_BOOT_ABI` 改为 n」只在协议本身改变时适用，否则违反第 1 条）。镜像能力另用 **stage 0 版本** 表达：`base.json` 新增键 `stage0`（本实现 = `2`，必须存在且等于实现的版本，否则 `image-invalid`）；`status`、`self-check` 的输出与 boot-state 新增 `stage0`。镜像检查（IMGUPD）读 `base.json.stage0`，缺省按 1。
- **B2（镜像文件；首启从频道下载）**：镜像不再有 `seed/`；`bundle.mjs` 旁边新增 `segfetch.mjs`（`launcher/segfetch.mjs` 的逐字节副本，测试比对）。`base.json.version` 是镜像自己的版本（构建它的那次发布），与卷上任何 Bundle 无关。§I1.16.1 改为：selection 不存在时，
  1. 按 `channel.json.origins` 的顺序 GET `<origin><root>/bundle/<arch>/manifest.json`（每源 10 s，≤ 64 KiB，不跟随重定向）；
  2. 按 §I1.7 步骤 4–5b 验证信封（镜像内置公钥验签，钉 `keyId` 与 `channel`，`platform`、`kind`、`requires.base ≤ level`），另要求每个组件的 `sha256`（64 hex）、`size`（≥ 1）、`expanded`（≥ 0），总和 ≤ 256 MiB / 512 MiB；
  3. 用 segfetch 下载 4 个 ZIP（`<origin><root>/blobs/sha256/<sha256>`）：10 个连接、Range 分段、跨重启续传（`<c>/boot-downloads/`，只有 stage 0 写，安装成功后删除）、30 s 空闲超时、4xx（408/429 除外）不重试；大小与 sha256 来自已验签的 payload；
  4. 在 `<c>/.stage-*/tree` 中用 `launcher/release.mjs` 的解包器（逐字节相同，测试比对）加 `unzip -tq` 解包，写 `.release.json` = `{"schema":1,"envelope":<信封原文对象>}`，按 §I2.4 第 2、4、5 步统一权限、**完整** V(R)（签名、布局、四个树摘要），fsync、rename 到 `releases/<uuid>`、fsync `releases/`；
  5. W selection `{current:R, previous:null, pending:null}`，W boot-state，以 `normal` 启动。
  任一步失败：boot-state `state = backoff`、`install = {"reason":<码>,"attempts":n,"at":<时间>}`，日志 `install-failed code=<码> n=<n>`，按 §I1.15 的退避（1, 2, 4 … 60 s）重试，直到成功；SIGTERM 立即中止下载并正常退出。下载期间 `state = installing`（新值；启动方只把 `running` 当作健康）。空卷没有版本下限（已知风险：重放一个更旧的已签名清单只会装上旧版，stage 1 的在线升级随后照常前进）。离线首装不支持（owner D2）；已有卷离线启动不受影响。
- **B3（dev.22–25 卷：下载的候选代管 legacy）**：§I1.17 接管不变（首次启动登记 `legacy`，此后只删不加）。§I1.8 中 legacy R 的 launcher 改为 `L = <c>/releases/<seedCandidate.id>/station/launcher`（foster）。启动 legacy release 之前，stage 0 每次 boot 取一次频道清单（同 B2 第 1–4 步）：没有候选、或频道版本**新于**候选 → 安装为新的 `seedCandidate`（旧候选目录随后删除）；版本相同或更旧 → 保留现有候选（单调，不降级）；离线或被拒 → 有候选就继续用它，没有候选就退避重试（不启动没有 launcher 的 legacy release）。候选启动前做完整 V(R)，不通过即丢弃。§I1.16.2 种子提供改为：被启动的 R 是 legacy、mode `normal`、没有 transition、`newer(seedCandidate.version, R.version)` 且候选版本不在 `seedRejected`。候选只在 selection 或 transition 仍引用某个 legacy release 时保留，否则 boot 时清掉（W boot-state `seedCandidate:null` 并删除未被引用的目录）。kind=`seed` 的 X8/拒绝把 `to.version` 加入 `seedRejected`，但**不再**清空 `seedCandidate`（它继续代管 legacy）。B6 种子等同补签的比较对象改为候选（版本相同、四个树摘要相同 → 复制候选的 `.release.json`）。
- **B4（切到 legacy release 时保留代管者）**：从已签名 release 切到 legacy release（在线 revert X4、离线 revert O4、fallback 第 1 步）且没有候选时，把 `from` 记为 `seedCandidate`（与该切换的第一笔 W 一起或紧挨在它之前写）；提交（X7、O6）时把 `from.version` 加入 `seedRejected`，代替正文「`newer(种子, to.version)` 时把种子版本加入」一句。离线 revert 的目标是 legacy 而既没有候选也不能保留 `from` 时，拒绝 `revert-target-invalid`。
- **B5（子命令）**：`status` 新增键 `stage0`、`install`（boot-state 的 `install` 或 `null`），`image.seed` = 候选版本或 `null`。`self-check` 只检查镜像（base.json、channel.json、`segfetch.mjs` 存在），输出 `{"status":"ok","abi":1,"stage0":2,"image":{"version":…,"level":…},"seed":null}`；缺 `segfetch.mjs` → exit 4 `image-invalid`。§I1.18.4 转发：目标是 legacy 或轻校验失败 → 用候选的 launcher（`PF_BOOT_FOSTER=1`，其余同正文）；没有可用候选 → exit 4 `foster-missing`；selection 不存在（空卷，首装未完成）→ exit 4 `no-release`（`run-pf` 同）。boot-state 新增键 `stage0`、`install`（读者忽略未知字段）。
- **B6（断电）**：首启写入顺序不变：安装 rename + fsync `releases/` → W selection → W boot-state；下载期间 boot-state 可能已存在（`installing`/`backoff`），selection 不存在时不做接管。候选安装：rename + fsync → W boot-state `seedCandidate` → 删除旧候选目录。新增不变量：7. selection 与 `seedCandidate` 只指向完整安装、已签名的 release（引用总在 rename 之后写）；8. legacy release 只由候选的 launcher 启动；下载中断电后重启，已下完的 ZIP 不再下载（`boot-downloads/` 续传），卷上只有「未选择」或「已安装并选择」两种状态。
- **B7（日志码）**：新增 `release-install`（`id version`）、`install-failed`（`code n`）。`seed-install`、`seed-invalid` 不再出现。
- **B8（测试开关不进 stage 1，TESTA 2026-12-03）**：§I1.8 的环境变量规则追加：除删 `PF_BOOT_*` 外，stage 0 还删除所有名字匹配 `^PF_\w*TEST` 的继承变量，常驻、settle、CLI 转发与 `run-pf` 都如此。唯一例外是 `PF_LAUNCHER_TEST_BOOTSTRAP` 的值（realpath）等于 stage 0 自己所在目录时原样保留（它只能指向本镜像的 bootstrap，不能换成别的信任锚；`launcher/test` 的测试镜像依赖它）。测试：`bootloader.test.mjs`「附录 B8」。

## 附录 C：AIHub 回退时按需恢复快照（2026-12-03，owner 裁定 AHREV D1–D4）

以下各条只追加、不改 ABI 1 的任何条款：AIHub 的快照与恢复属于「变更策略」中**不冻结**的 stage 1 逻辑，本附录只更正正文里对它的描述；与正文冲突时以本附录为准。

- **C1（revert / fallback 只在必要时恢复快照）**：§I1.14 第 4 步「to 的 S1 负责恢复 AIHub 快照」与 §I1.22 第 2 条「revert/fallback 先恢复快照」改为「仅当目标 pf 判为更新的库时恢复」。具体地，to 的 S1（在线 revert、fallback）或 to 的 `settle.mjs`（离线 revert，§I1.18.3 O5）在 hub 对外服务之前，先用**自己的** pf 对库执行只读的 `pf aihub migrate --check`：
  1. 退出码 0 或 3（接受）：保留数据，不恢复快照，不移入 quarantine；
  2. 退出码 1 且 stderr 含 `aihub-schema-newer`（库的 `schema.json` 记录了它不认识的版本）：照旧恢复 `<UTC>-<to>-to-<from>` 快照，替换下来的库移入 quarantine，不删；
  3. 其他失败（没有或读不出 `schema.json`、锁被占、pf 崩溃）：判不出，按 2 处理。
  2、3 没有快照时 hub 保持停止（`aihub-restore-required`），与正文相同。在线 revert 的 from 端不再在静默之前因为没有快照而拒绝：它在停掉全部组件之后才用 to 的 pf 判定，不接受且没有快照时重新启动自己的组件，拒绝 `revert-no-snapshot`（§I1.18.3 的输出与退出码 3 不变）。执行回退的是**目标 release 自己的** stage 1，所以本条只在目标 ≥ 0.3.0-dev.28 时生效；回退到 dev.26 / dev.27 仍是「有快照就恢复」（owner D2，不写过渡代码）。测试：`launcher/test/units.test.mjs`「revertHub: …」（表驱动 11 例）、`cli.test.mjs`「settle keeps the store …」、`supervise.test.mjs`「an online revert …」3 例、`two-stage.test.mjs`（在线与离线保留数据、fallback 保留数据）、`two-stage-revert-loss.test.mjs`（revert 中断电矩阵 6 例）。

## 附录 D：TS 版 pf 的 Bundle（dev.29，polyforge#286；plan-arch §4.4）

以下各条只追加，ABI 1 的任何条款都不改，`requires.base` 仍为 1，主机不用换镜像。适用于 dev.29 起的 Bundle：pf 改为 TS 版，执行引擎并入工作站服务（station），AIHub 仍是 Go。

- **D1（`bin/pf` 可以是单文件 JS）**：`bin/pf` 可以是首行为 `#!/opt/polyforge/node/bin/node` 的单文件 JavaScript。它仍是 `bin/` 下唯一的普通文件（§I1.7 第 6 步、§I2.1 不变），`run-pf` 的 execve（§I1.18）照常可用：内核按首行起镜像的 Node，pid 不变，参数保持，脚本看到的 `process.argv[1]` 是 `<D>/bin/pf`。打包器（`bundle/package.mjs`）对它的检查从 ELF 改为「首行正是上面的 shebang，并且通过 `node --check`」，dev.28 及以前的 ELF `pf` 被拒；它还运行一次 `pf --json version`，用其中的 version、commit 给 station 盖戳。测试：`bootloader.test.mjs`「附录 D1/D2」、`bundle/package.test.mjs`「bin/pf must be the TS pf…」。
- **D2（内置 AIHub 在 `station/aihub/aihub`）**：内置 AIHub 是 Go 静态 ELF `station/aihub/aihub`。它的 exec 位计入 station 的树摘要，安装时按 §I2.4 第 2 步得到 0700。stage 1 照旧调用 `bin/pf aihub <参数…>`，TS 版 pf 用 `process.execve` 交给它：同一 pid，argv 为 `aihub` 之后的部分，环境原样。因此 stage 1 对 hub 的全部调用，以及跨 release 的「目标 pf `migrate --check`」（附录 C1）都不变。打包器的 ELF 架构校验和固定 sha256（`--aihub-sha256`）都针对这个文件。不采用 `bin/aihub`：它违反 §I1.7 第 6 步，需要 `requires.base=2` 和新镜像；即使这样，dev.28 的 stage 1 解包器（`launcher/release.mjs`，`bin/` 只容 `pf`）也会拒绝。测试：`bootloader.test.mjs`「附录 D1/D2」（run-pf → `bin/pf` → `station/aihub/aihub` 同一 pid）、`launcher/test/two-stage.test.mjs`「G5」。
- **D3（义务 8 的澄清）**：§I1.22 义务 8 写的是「传给 station 与 pf daemon」。没有 daemon 的 release，把 `PF_STATION_LAUNCHER` 传给 station 和 hub 即可。这是对未定义情形的澄清。测试：`launcher/test/supervise.test.mjs`「stage 1 talks on fd 3…」（station、hub 都是 `m1`，都没有 `PF_BOOT_*`）。
- **D4（stage 1 的组件）**：stage 1 监管三个组件：station（执行引擎在其中）、hub、tailscaled，不再启动 `pf supervise`。station 的启动方式是 `node --disable-warning=ExperimentalWarning <D>/station/station.mjs --config <cli.toml> --data-dir <数据目录> --workflows-dir <D>/workflows`，cwd 为 `<D>/station`。空闲判断和 drain 都走 station 的 pf 套接字（`<数据目录>/daemon.sock`）上的 `/status`、`/ops/drain`，键名与原因码同 dev.28。义务 7 不变，station 留在 stage 1 的进程组里，所以 §I1.20 的停止 SIGTERM 也会直接到达 station；stage 1 不再给它补发第二个 SIGTERM，因为引擎的信号处理只触发一次，第二个会立即结束它的关停。stage 1 代管 dev.22–25 的 legacy release 时（附录 B3），仍按 dev.28 的方式起它的 `pf supervise` 和 `station/src.ts`（`launcher/legacy.mjs`，过渡代码，没有 dev.22–25 的卷还要接管时删除）。测试：`launcher/test/supervise.test.mjs`、`two-stage-switch.test.mjs`（G5：dev.28 → dev.29 升级、试运行失败回滚）、`two-stage.test.mjs`（在线与离线 revert）。
- **D5（Node 跟镜像走）**：pf 绑定镜像里的 Node（`base.json` 的 `node`，base level 1 为 24.22.2）。TS 代码只能用这个 Node 提供的 API（例如 `process.execve`）。要换 Node，必须出新镜像并提高 base level。
- **D6（`station/src.ts` 占位，过渡）**：dev.29 起的 Bundle 在 `station/src.ts` 放一个非空占位（`bundle/station-src.ts`），station 本身从 `station.mjs` 运行。原因：dev.28 及以前的 stage 1 在安装下载前要求非空的 `station/src.ts`（`launcher/release.mjs` 的 verifyLayout），dev.28 主机要靠它才能装上 dev.29。dev.29 起的 stage 1 改为要求 `station/station.mjs`。删除条件：没有主机还在运行 dev.29 以前的 stage 1。另外，dev.22–25 的运行时会直接执行 Bundle 里的 `station/src.ts` 和 `pf supervise`，所以 dev.29 起的 Bundle 不能再发到 `/bundle/dev2`，发布前必须先冻结 dev2（R 的 preflight 会拒绝）。测试：`bundle/package.test.mjs`（老解包器解出的成员含非空 `station/src.ts`）、`launcher/test/two-stage.test.mjs`「G5」（dev.28 的 stage 1 装下 dev.29）。

## 附录 E：读代理变量（dev.31，polyforge#286）

以下只追加，不改 ABI 1 的任何条款：代理属于 stage 0 与 stage 1 的内部实现（变更策略「不冻结」）。

- **E1（stage 0）**：附录 B2 第 1 步取清单与第 3 步的 segfetch（镜像的 `segfetch.mjs` 仍是 `launcher/segfetch.mjs` 的逐字节副本）都读进程环境里的 `HTTPS_PROXY`、`HTTP_PROXY`、`NO_PROXY`（及小写形式，小写优先），规则就是 Node 自带 `http(s).Agent` 的 `proxyEnv`（附录 D5：各 base level 都是 Node 24.22.2）：https 源经代理的 CONNECT 隧道，http 源以绝对 URL 请求代理，`NO_PROXY` 命中（`*`、主机、`主机:端口`、`.后缀`、`*.后缀`、IPv4 区间）时直连，不是 http(s) 的代理地址被忽略。B2 的其余规则不变（每源 10 s、≤ 64 KiB、不跟随重定向，重定向与连不上同为 `download-network`）。代理地址 Node 解析不了时 `install-failed` 的码是 `download-proxy-invalid`，按 §I1.15 退避重试；代理地址（含 user:pass）不进日志、boot-state 与任何输出。
- **E2（stage 1）**：§I1.8 给 stage 1 的环境照旧含这些变量（只去掉 `PF_BOOT_*` 与测试旋钮），stage 1 的 `check`、`upgrade` 用同样的规则（`launcher/README.md`「下载」）。
- **E3（新旧组合）**：stage 0 只随镜像更新。没有本附录的镜像，首启下载和附录 B3 的候选仍然直连；其上运行的新 Bundle 的 stage 1 照样读代理。stage 0 与 stage 1 之间的协议没变，所以新旧镜像与新旧 Bundle 任意组合，各自的行为都与以前相同。
- 测试：`bootloader.test.mjs`「附录 E」（经代理首启、`NO_PROXY` 直连、解析不了的代理）、`launcher/test/two-stage-switch.test.mjs`「behind a proxy」（真 stage 0 加真 stage 1：首启、`check`、`upgrade` 都只能经代理到达频道）、`launcher/test/segfetch.test.mjs` 与 `release.test.mjs` 的 b5 各例。
- **E4（代理拒绝，rc.1，polyforge#306）**：代理回 407（Proxy Authentication Required，凭据缺或错），或以 408、429 以外的 4xx 拒绝 CONNECT 隧道时，码是 `download-proxy-refused`，不再按 `download-network` 重试：segfetch 每段只请求一次、不换源，B2 第 1 步取清单的这一源记这个码。stage 0 的 `install-failed` 与 boot-state 的 `install.reason` 是它，按 §I1.15 退避后再试；stage 1 的诊断行是 `launcher download-proxy-refused`，对外的升级码与 `check` 码不变（`archive-download-failed`、`channel-unavailable`）。代理以 5xx 拒绝隧道仍是 `download-network`。没有本条的镜像（dev.31）读到别的码都不认识也无妨：`install.reason` 只是给人看的文字，安装器与 Mac 的启动只原样转述。测试：`bootloader.test.mjs`「附录 E」（407 一例）、`launcher/test/segfetch.test.mjs` 的 b5 两例（隧道 407、绝对 URL 请求 407，各只请求一次）。

## 附录 F：主机只用 root，HOME 是 /root（rc.1，polyforge#321，owner 12-06 批准）

以下只追加，不改 ABI 1 的协议、状态文件与退出码；改的是 §I1.1 `enter-station.sh` 一行和 §I1.18 开头那条降权所针对的情形，与正文冲突时以本附录为准。

- **F1（只有 root）**：主机只以 root 运行（Linux 安装器与 Mac 的 `kiri/start.mjs` 都给 `PF_STATION_USER=0:0`）。`enter-station.sh` 以 root 进入、设了 `PF_STATION_USER` 时，值不是 `0:0` 就报错退出（`the host runs as root only: …`，退出 1），不再改写 `node` 的 UID/GID，也不降权；是 `0:0` 时照旧（特权容器先起 `engine-gate.mjs --owner 0:0`，root 的 passwd 家目录改为 `HOME`，然后以同一进程运行命令）；没有 `PF_STATION_USER` 或不是 root 进入时原样运行命令。
- **F2（stage 0 不再降权）**：§I1.18 开头的 `setpriv` 降权从 stage 0 去掉：`PF_STATION_USER` 为 `0:0` 时它本来就不发生；入口拒绝其他值以后，它只剩手工 `docker exec -e PF_STATION_USER=…` 这一种触发，那时 stage 0 照样以 root 运行。umask 077 与镜像检查照旧。
- **F3（HOME）**：长期运行的主机容器设 `HOME=/root`，并把 `<state>/home` 绑定到 `/root`（Linux：`install.override.yaml`；Mac：`start.mjs` 对状态卷 `home/` 的 bind），所以 `/root` 与 `<state>/home` 是同一个目录。镜像里 `HOME`、`PATH` 的字面值不变（base 不变）；§I6.1 的 `HOME` 「含义不变」：它仍是主机用户的家目录，经 S0、S1 继承。
- **F4（新旧组合）**：本附录之前的镜像遇到 `PF_STATION_USER=0:0` 的行为与本附录相同；本附录的镜像遇到 dev.31 的 override（没有 `HOME` 与 `/root` 绑定）时，`HOME` 是镜像的字面值，照常运行。退回 dev.31 的安装器或应用时容器按它们的参数重建，家目录里的文件都在 `<state>/home`，旧路径照样可见。失败的升级自动退回上一个镜像时（Linux 安装器的 `roll_back`，Mac 的 `reverted`、`held`），启动参数不带 `HOME=/root` 和 `/root` 绑定，`PF_STATION_USER=0:0`、`IS_SANDBOX=1` 照带：上一个镜像可能是 dev.31 的，它的 station 启动前提只认状态目录里的 `HOME`。
- **F5（同一个目录，两个前缀）**：`/root` 与 `<state>/home` 是两个挂载点上的同一个目录，二者之间 `rename` 报 `EXDEV`；同一次操作只用一种前缀。station 的启动前提（`service/station-preflight.ts`）与 stage 1 的旧 Harness 配置搬迁（`launcher/legacy-home.mjs`）按设备号加 inode 认出这个 `HOME`。
- 测试：`kiri/enter-station.test.mjs`（root 才接受、其他值拒绝且什么都不输出到 stdout）、`launcher/test/two-stage-switch.test.mjs`「run as root, bundle.mjs stays root and runs pf as root」（`PF_STATION_USER` 未设、`0:0`、`1001:1002`、`node` 时 stage 0 与 `run-pf` 都是 root）、`kiri/start.test.mjs`「HOME: …」与退回用例（`reverted`、`held` 不带两项）、`test-install-workstation.sh`（override 的 `HOME` 与 `/root` 绑定，老主机 `--upgrade` 后加上，退回上一个镜像时去掉）、`service/test/station-preflight.test.ts`（绑定别名不报镜像过旧）、`launcher/test/units.test.mjs`（绑定别名下的搬迁不跨挂载点）。

## 附录 G：主机进程的 umask 是 022（rc.2，polyforge#340）

- **G1**：S0（`boot-station.sh` exec 之前、`bundle.mjs` 的每个子命令）和 S1 的三个入口（`supervise.mjs`、`cli.mjs`、`settle.mjs`）都把 umask 设为 022，主机里由它们启动的进程（station、pf daemon、会话、工单步骤、浏览器终端、内置 AIHub、tailscaled）随之继承：新建文件 0644、目录 0755，别的用户和容器读得到。此前是 077。
- **G2**：私有的东西不依赖 umask：S0 与 S1 自己写的状态文件 0600、目录 0700（显式 mode），`boot-station.sh` 自己建的 `components/`、监督锁与 `HOME` 仍在 umask 077 下创建；状态根 `<state>` 是 0700。附录 F2 里「umask 077」一句由本附录取代。
- **G3（新旧组合）**：S1 自己设 umask，不依赖 S0 给的值：本附录的 S1 在旧镜像上也是 022（只是旧镜像的 `pf` 转发仍是 077）；旧 S1 在本附录的镜像上自己设回 077。已有文件的权限不变。
- 测试：`kiri/boot-station.test.mjs`（调用方 077 时 boot 与 `pf` 两条路径都是 0022、锁 0600）、`boot/bootloader.test.mjs`（常驻、转发、settle、run-pf 都是 0022）、`launcher/test/supervise.test.mjs`。

## 附录 H：主机的开发版身份、更新频道与后台预下载

以下不改 ABI 1 的任何条款；S0 只多读一个文件（H5）。

- **H1（主机信息文件）**：`<c>/host-info.json` = `{"schema":1,"dev":<bool>,"channel":"release"|"rc"|"dev"}`（正好这三个键，`dev` 为 false 时 `channel` 不能是 `dev`，≤ 256 字节），只有 station 写：station 每次启动时文件缺失或无效就按容器环境写一次（`dev` = `PF_STATION_DEV` 等于 `1`；`channel` = 开发版主机 `dev`，否则镜像频道是 `release` 时 `release`，再否则 `rc`），之后只有 设置 › 主机（`POST /api/settings/host-info`）改它，原子替换。镜像频道不是 `release`、`rc`、`dev` 之一（演练的 test 频道）时不写。S1 只读；S0 不读。
- **H2（频道集合，取最新）**：S1 的 `check`/后台检查读所选频道和比它稳定的频道：`dev` → `dev`、`rc`、`release`；`rc` → `rc`、`release`；`release` → 只有 `release`。每个频道的 `channel` = X、`root` = `/channels/X`，`origins`、`keyId`、公钥仍取镜像的；三个频道由同一把镜像公钥签名，各自清单的 payload `channel` 必须等于 X。没有 Bundle 的频道（清单 404）跳过，其余任何失败使整次检查失败；取发布顺序（`release-order`）最新的一个，`check` 的输出带上它所在的频道 `channel`。没有可读的 `host-info.json`，或镜像频道不在三个之中时，只读镜像频道。
- **H3（已安装的 release）**：§I1.7 核对本地 release 时，payload 的 `channel` 可以是 `release`、`rc`、`dev` 或镜像频道中的任何一个：从别的频道装上的 release 换频道之后照样启动、照样可回退。S1 的有效源（§I6.3）同样接受这些频道签的 current。
- **H4（只向前）**：改身份或频道不安装任何东西；`check` 仍用 `newer()`，集合里的最新版不比当前新就没有更新，从不降级。最新版的 `requires.base` 高于镜像等级时回答 `blocked: base-required`，不退而选较旧的版本。
- **H5（一条检查与下载路径，`<c>/staged.json`）**：运行中且没有切换进行中的 S1 只有一个检查：主机定时（启动或转正后立即一次、之后每 6 小时，失败 30 分钟后重试）、页面「检查更新」（`check --now`）、改了 H1（station 发起 `check --now`）是它的三种触发。发现可装的新版本就下载（segfetch 的一种速度，10 条连接）、校验、按 §I2.4 安装成 `releases/<uuid>`，不写 selection、不写 transition，然后原子写 `<c>/staged.json` = `{"version":…,"id":…}`（正好两个键）。校验与解压在一个子进程里以最低 CPU、磁盘优先级运行（`nice -n 19`，有 util-linux 时 `ionice -c 2 -n 7`）；开始前看状态卷剩余空间，不够（各组件 ZIP 与展开大小之和加 256 MiB）就不下，回答带 `space`。下载、升级切换、回退同一时刻只有一个：切换与回退持有 S1 的操作锁，持锁时检查不开始下载，回退先停下正在进行的下载。B9 修剪的保留集合加上 `staged.json` 指向的 release（无效或缺失 = 无），所以容器重启不删它。最多一个：更新的版本装好后，S1 改写 `staged.json` 并删除它上一次预装、且不被 selection 与 transition 引用的目录。「更新到 X」= 下载好就切换：已装好就直接从「引擎空闲」开始走切换；还在下载就等它下完（不重来）再切换；还没下载就先走同一个检查与下载。`staged.json` 指向的版本不比运行中的新时，S1 启动时删除该文件。
- 测试：`boot/bootloader.test.mjs`（三个频道签的已安装 release 都通过；B9 保留 `staged.json` 指向的 release、无效时不保留）、`launcher/test/units.test.mjs`（`host-info.json`、频道集合、根与有效源）、`launcher/test/prefetch.test.mjs`（取最新、base 门、安装与替换、「更新到 X」接手、离线重试、低优先级子进程、空间不够不下、下载与切换和回退互斥）、`launcher/test/supervise.test.mjs`（supervisor 自己检查、预下载后切换）、`service/test/host-info.test.ts`。

## 附录 I：stage 0 第 3 版——Go 静态程序 `bootloader`，Bundle 自带 Node（rc.4，polyforge#529）

适用于 `base.json` 为 `level` 5、`stage0` 3 的镜像（`internal/bootloader` 的 `Level`、`Stage0`）。stage 0 ↔ stage 1 的协议仍是 ABI 1：`PF_BOOT_ABI` 为 `1`、`PF_STATION_LAUNCHER` 为 `m1`，状态文件的格式与 W/D 写入顺序、fd 3 行协议、时限、stage 1 退出码 0/75/76、切换/回滚/fallback/hold、子命令的退出码与「stderr 最后一行是原因码」都不变。本附录**有意不兼容**旧镜像与旧 Bundle，是变更策略第 1、4 条的例外（v0.3.0 GA 之前只有一个使用者，owner 裁定不做兼容）：第 3 版只运行五个组件的 Bundle，旧镜像以 `base-too-old` 拒绝新 Bundle；一个主机从旧镜像换到本版要按 `docs/upgrade.md` 手工切换一次。与正文和附录 A–H 冲突时以本附录为准。

- **I1（镜像文件，取代 §I1.1 的表与 Node 一段）**：`/opt/polyforge/bootstrap/` 正好四个文件：`bootloader`（0555，Go 静态 ELF，`CGO_ENABLED=0`，没有程序解释器）、`enter-station.sh`（ENTRYPOINT；特权容器里以 root 进入时先 `setsid -f /opt/polyforge/bootstrap/bootloader engine-gate --state <state> --owner 0:0`）、`channel.json`（§I6.2 新格式）、`base.json` = `{"level":5,"version":"<镜像版本>","platform":"linux/<arch>","stage0":3}`（`printf` 写出，不用解释器）。容器 CMD 是 `["/opt/polyforge/bootstrap/bootloader","boot"]`；`/usr/local/bin/pf` 是指向 `bootloader` 的符号链接，以 `pf` 为 argv[0] 的 basename 调用时等于 `run-pf`。没有 `bundle.mjs`、`segfetch.mjs`、`release-order.mjs`、`boot-station.sh`、`engine-gate.mjs`、`seed/`。stage 0 不调用镜像里的任何解释器或工具（Node、Python、unzip、flock、setpriv）。下层基础镜像 B 只有 Ubuntu 24.04、`ca-certificates`、用户 `node` 与状态目录（`kiri/base/README.md`）：镜像里没有 Node、Python、unzip、git 或编译器；stage 1 与 station 用 release 自己的 `runtime/bin/node`，其余工具由 station 起来后在后台按默认系统软件包列表安装（`service/system-packages.ts`）。镜像检查（每个子命令开始时，`engine-gate` 除外）：`level` 必须**等于** 5、`stage0` 必须等于 3、`platform`、`version` 合法，`channel.json` 合法，否则 exit 4 `image-invalid`。stage 0 不读 `<c>/host-info.json`：首启只用镜像 `channel.json` 的频道（附录 H1、H2；H3 的「三个频道签的已安装 release 都能启动」不变）。
- **I2（每个 release 自带 Node）**：§I1.8 的三种 argv 里的 `process.execPath` 改为**被启动的 release 自己的** `<D>/runtime/bin/node`：常驻 `[<D>/runtime/bin/node, "--disable-warning=ExperimentalWarning", "<L>/supervise.mjs"]`，settle、CLI 转发同理。候选的 stage 1 跑在候选的 Node 上，回滚后的 from 跑在 from 的 Node 上；stage 1 与 station 再起的 Node 子进程用 `process.execPath`，就是这个 Node。附录 D5「Node 跟镜像走」作废：换 Node 只是发一个新 Bundle。
- **I3（release 布局与校验，取代 §I1.7 第 2、5、6、7 步中的对应部分）**：payload 的 `components` 正好 5 项，`name` 集合正好 `{pf, runtime, station, web, workflows}`；`requires.base` ≥ 5（打包器写 5）。顶层正好 `.release.json bin/ runtime/ station/ web/ workflows/`；`bin/` 正好普通文件 `pf`、`pf.mjs`；第 7 步加 `runtime/bin/node` 是有执行位的普通文件（否则 `release-layout-invalid`）。第 2 步不再有 legacy：没有 `.release.json` 一律 `release-unsigned`。四个组件的旧 Bundle 在第 5 步得到 `release-manifest-invalid`。
- **I4（`bin/pf` 是 sh 包装，取代附录 D1）**：`bin/pf` 的字节固定（`bundle/package.mjs` 的 `PF_WRAPPER`）：

  ```sh
  #!/bin/sh
  case $0 in /*/bin/pf) ;; *) echo "pf: run by an absolute path ending in /bin/pf, not $0" >&2; exit 70 ;; esac
  exec "${0%/bin/pf}/runtime/bin/node" "${0%/pf}/pf.mjs" "$@"
  ```

  `bin/pf.mjs` 是 TS pf（`pf --json version` 照旧盖戳）。`run-pf` 照旧 `execve <D>/bin/pf`（argv `["pf", args…]`，内核把绝对路径交给 sh 作 `$0`），不 fork，pid 不变；附录 D2 的 `pf aihub` → `station/aihub/aihub` 不变。
- **I5（取锁与 HOME，取代 §I1.12 B1 与 `boot-station.sh`）**：`boot` 自己用 flock(2) 非阻塞排他地取 `<c>/supervisor.lock`（`O_CLOEXEC`，stage 1 拿不到这个 fd），拿不到 → 日志 `lock-held`、exit 3 `lock-held`（不再有 `lock-not-held`）。取锁前建 `<c>`（0700）和 `HOME`（绝对路径时，0700）。离线 revert 同样自己取锁（锁被占时照 §I1.18.3 转发给在线的 stage 1），不再 execve `/usr/bin/flock`。umask 022（附录 G）由 stage 0 自己设。
- **I6（删除种子与 legacy，取代 §I1.16.2、§I1.17、附录 B3、B4、B6 的候选部分）**：stage 0 不接管 dev.22–25 的卷、不代管 legacy release、不提供种子：boot-state 不再有 `legacy`、`seedCandidate`、`seedRejected`；`running` 不再有 `foster`；`PF_BOOT_FOSTER` 恒为 `0`；`PF_BOOT_SEED_RELEASE`、`PF_BOOT_SEED_VERSION` 不再设置；transition 的 kind 只有 `upgrade`、`revert`、`fallback`：kind=`seed` 的记录按 §I1.5 判为不一致，移成 `transition.stale.json`。§I1.18.4 转发：目标 = 运行中的 release，否则 `selection.current`；没有 selection → exit 4 `no-release`；轻校验失败 → exit 4，最后一行是校验失败码（不再改用候选或种子）。`status` 输出键正好 `abi stage0 image live state running selection transition lastOutcome crash install error`，`image` 为 `{version, level}`；`self-check` 只检查镜像，输出 `{"status":"ok","abi":1,"stage0":3,"image":{"version":…,"level":5}}`。B9 修剪的保留集合是 {current, previous, pending, transition.from, transition.to, `staged.json` 指向的 release（附录 H5）}。
- **I7（首启下载，附录 B2 的实现）**：B2 的步骤与上限不变，stage 0 自己完成：清单与分段下载用 Go 的 HTTP 客户端，代理规则照附录 E1/E4 重新实现（Node `proxyEnv` 的规则，小写优先，`NO_PROXY` 的 `*`、主机、`主机:端口`、`.后缀`、`*.后缀`、IPv4 区间）；ZIP 用 Go 的 `archive/zip` 解开，成员规则与 stage 1 的解包器 `launcher/zip.mjs` 相同（含 `bin/` 只能是 `pf`、`pf.mjs`），CRC 由读取器核对，不再跑 `unzip -tq`；两边的一致由同一份正反例向量 `boot/test/vectors/zip-vectors.json` 保证（附录 I11）。版本比较用与 stage 1 同一个生成器产出的 `internal/bootloader/releaseorder_gen.go`（`tools/release/gen-release-order.mjs --check` 查漂移）。
- **I8（容器引擎启动门）**：`bootloader engine-gate --state DIR --owner UID:GID [--root DIR]` 取代 `engine-gate.mjs`，请求、回答、套接字（`/run/polyforge/engine.sock`，0600，属 `--owner`）与停止规则（SIGTERM，140 s 后 SIGKILL 进程组）不变；它不做镜像检查，用法错误 exit 2。
- **I9（日志码）**：新增 `lock-held`、`exec-failed`（execve 失败，字段 `code` 为 errno 名）。`release-adopted` 与种子、代管相关的码不再出现。
- **I10（新旧组合）**：level ≤ 4 的镜像（stage 0 第 1、2 版）遇到本版 Bundle 判 `base-too-old`；本版 Bundle 的 stage 1 的 `check` 在别的检查之前先比 `requires.base`，所以以后再提高 level 时旧主机得到 `base-required`。dev.3 及更早的 stage 1 看到五个组件的清单报 `manifest-invalid`（只在这一次切换时出现）。本版镜像遇到旧卷（selection 指向四个组件的 release）时 current 校验失败，按 §I1.15 进入 hold，卷上什么都不改；所以切换前要把旧的 `<c>` 移开，让本版把卷当空卷首装（`docs/upgrade.md`）。
- **I11（stage 1 解包只用 Node，取代附录 B2 第 4 步的「逐字节相同的解包器加 `unzip -tq`」）**：stage 1 用 `launcher/zip.mjs`（Node 标准库：读中央目录、`zlib` 解压、逐项核对大小与 CRC32）解开组件 ZIP，不调用 python3、unzip 或任何外部程序；镜像里没有它们。除与 stage 0 相同的成员规则外，它还拒绝：本地头的名字、标志、方法与中央目录不一致，成员互相重叠或伸进中央目录，ZIP64，结束记录之后还有字节。共用向量 `boot/test/vectors/zip-vectors.json`（`make-zip-vectors.mjs` 生成，ZIP 原文 base64）列出两边都必须接受（连同写出的文件与权限）或都必须拒绝的用例，`internal/bootloader` 的 `TestZipVectors` 与 `launcher/test/zip.test.mjs` 各跑一遍；只有 Node 一边检查的几项在 `zip.test.mjs` 里单独测。`launcher/test/release.test.mjs`「stages with nothing on PATH」在 PATH 为空时安装一个 release。
- **I12（boot 先清掉上一次的 running，补 §I1.12 B3）**：`boot` 取锁、读完 boot-state 后第一件事是 W boot-state `state:"starting"`、`running:null`（`crash`、`lastOutcome` 等决策数据不动），然后才读 selection。没有正常停止的容器（SIGKILL、断电）在 boot-state 里留着它在跑且 ready 的 release；新的 `boot` 一拿到锁 `status` 就是 `live:true`，不先清掉的话，在本次 boot 启动任何 release 之前 `status` 会把那个已经不在的进程报成 running 且 ready（安装器的健康门因此提前放行）。所以 `starting` 也包括「S0 已起、还没 spawn stage 1」，这时 `running` 为 `null`。
- 测试：`internal/bootloader/bootloader_test.go`（向量、release 校验、版本顺序表、代理规则、ZIP 向量）；`boot/bootloader.test.mjs` 与 `bootloader.powerloss.test.mjs` 驱动编好的 `bootloader`（`boot/test/build.mjs`），新增「另一个 Node 的 release 能提交」「Node 坏了的候选回滚到 from」「没有 python3、unzip、flock 与 Node 的镜像能首装到 READY」「boot 自己取锁、HOME 0700」「以 pf 名调用」；`boot/test/mutate.mjs`（`go build -overlay` 对 Go 源码做 18 项变异，必须全部变红）；`kiri/engine-gate.test.mjs`；`launcher/test/two-stage.test.mjs`（真 `bootloader` 加真 stage 1）；`launcher/test/release.test.mjs`（五个组件，硬链接复用：inode 相同、0 次下载）。
