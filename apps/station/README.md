# Polyforge 主机 v0.3.0

Linux 原生包由主机包自带的看管进程启动并看管 AIHub 和 station：客户端经 SSH 从 `current` 拉起 `hostop supervise`，`hostop status`/`start-host` 供「检查 › 启动」读取状态和拉起看管进程，不依赖 systemd、不写 sudoers，普通账户不需要 sudo；运行目录、看管进程文件、回环端口和就绪探针见 [station 服务说明](service.md#native-linux-bundle) 与 [配置参考](../../docs/reference/config.md#native-linux-station)。服务器重启后主机不会自己起来：打开已保存主机，或在「添加远程主机」的「通过 SSH」里登录并点「连接这台主机」时，客户端经 SSH 自动启动（在跑则报端口映射/防火墙），手机连不上只报连不上；客户端「检查」窗口仍可查看状态并手动「启动」。主机升级期间使用 `pf pause --host` 和 `pf resume --host` 管理接活，不改变工单暂停状态。

Mac 原生包由 Mac 应用拉起 AIHub 和 station（见 [客户端说明](../desktop/README.md)）；同一个 hostop 在 Mac 上做本账户的安装、升级、回滚和卸载：停/起服务 = 建/删 `<状态>/host/hold` 并等应用停掉或起来，`station.env` 写 `LANG=en_US.UTF-8`；卸载只删 `pf` 入口和安装目录，`<状态>` 由应用在用户勾选时最后删除，工作空间永不删。

原生 hostop 在迁移前用候选包的 `pf aihub migrate --check` 检查数据库，只看退出码：0 已是当前 schema，3 需要迁移，1 且标准错误含 `aihub-schema-newer` 表示库比候选包更新；库锁占用时等待；其他结果一律失败、不触发迁移。

升级、安装或手动回退提交成功后只留当前版和上一版：更旧的版本目录和 `releases/.dl` 里的安装包一起删除，当前版和上一版只删 `.tar`，保留 `.status` 和 `.lock`。更新前的数据快照（`<状态>/aihub/snapshots`）一份都不删；退回、失败或取消的操作什么都不删。

保留数据卸载由配套桌面启动 `hostop uninstall`（以安装账户脱离会话运行，root 与普通账户都不需要 sudo）：暂停、停看管进程和它拉起的服务（`hold` + 等看管进程停完服务并退出）后，只关闭指向本机端口的 Serve 映射，删 `pf` 入口和安装目录。若安装目录已删、脚本跑不起来，客户端直接 `rm -rf` 补完并归档操作记录。状态和 AIHub 数据默认不动；带 `--delete-data` 时，写完 `committed` 之后最后一步删掉整个状态目录（操作记录随之消失，状态目录和记录都不在即卸载完成）。工作空间永远不删。

内置 AIHub 的恢复、删除、清空是同一个 hostop 的三种操作（`aihub-restore --snapshot <名>`、`aihub-delete`、`aihub-clear`，都用当前版本的包），同一把锁、同一份事件日志：暂停（station 没在跑就跳过）→ 建 `hold`、停看管进程的全部服务（AIHub 恢复/删除/清理期间 station 也停；Mac 上应用见 `hold` 停两个服务，删 `hold` 后再拉起）→ 恢复快照（当前库进隔离区）/ 把库和快照整体挪进隔离区的一个条目再 `pf aihub init --user-id <默认 Cell 现在的 user_id>` 一个同一管理员的空库（只重发密钥，经设置服务写回 `config.toml` 的 `hub.default` 节，`server`、`user_id` 不变） / 永久删除隔离区 → 删 `hold`、由看管进程启动 AIHub、等就绪 → `pf resume --host`。从快照恢复后总会用当前版的 `pf aihub migrate` 把恢复的库升到当前数据格式；迁移失败恢复就算失败，重试同一次恢复只补迁移、不重新恢复。停服务之前失败什么都没改；之后失败操作停在 `stuck`、主机保持 `hold`，对同一操作 `--resume` 从失败的那步重试。

回滚失败停在 `stuck` 时，可以对同一操作重试，也可以启动一个新的 `hostop install`：它接过锁并沿用原操作的快照，目标版本不认现有库（`aihub-schema-newer`）时用那份快照恢复，被换下的库进隔离区。

## Harness

Bundle 不带 Pi 和 Claude Code。设置页的「安装 / 更新」把它们正常安装到 npm 前缀 `~/.local`，可执行文件在 `~/.local/bin`，daemon 从 `PATH` 找到它们。配置使用默认位置 `~/.pi/agent`、`~/.claude` 和 Claude Code 的主状态文件 `~/.claude.json`。

## 开发工具

主机不安装语言工具链。Go、Node.js 的其他版本、Rust、Java 等由用户自己或让 AI 装到 `~/.local`；`~/.local/bin` 排在终端、会话和工单步骤的 PATH 最前面（`packages/kernel/src/user-bin.ts`），同名工具以这里的为准。设置 › 主机 › 开发环境的「开发工具」卡片给出一段可复制给 AI 的提示（装到 `~/.local`、不用 apt 装语言工具链、不在 `~/.npmrc` 写 `prefix`）。仓库构建和测试要的主机工具写在仓库的 `.polyforge/verify-scope.conf`（`host_requires=<名字>|<探测命令>|<安装提示>`），健康检查逐项核对。

## 网页标签与预览端口

页面的「网页」标签从主机的**预览来源**载入开发服务器的页面：同一个主机名换一个端口，所以开发页与主机页不同源，开发页脚本碰不到主机页面的窗口（Mac 应用的应用桥在上面），也不能用主人的登录调主机的 API（polyforge#333）。预览来源由 hostop 写进 `station.env` 的 `PF_STATION_PREVIEW_ORIGIN`：原生 Linux 主机是同一对外地址的页面端口＋1（见 [docs/reference/config.md](../../docs/reference/config.md) 的 Native Linux station）；Mac 本机主机开了对外访问后是 ts.net 地址的 `:8443`。station 按请求的 Host 区分它，在那里只答开发页和网页标签的外壳页，见[主机服务说明](service.md)「预览来源」。

预览端口和主机端口一样要在防火墙放行；经 SSH 隧道访问时也要多转一个端口，且两边端口号相同（浏览器带的 Host 要与 `PF_STATION_PREVIEW_ORIGIN` 一致）。没转时网页标签里会说预览端口连不上，并给「在新窗口打开」（安卓应用里没有这个按钮，只有「重试」）。

## 浏览器端到端测试

在仓库根目录使用 Node 24 和 OpenSSL，安装 npm workspaces 依赖及 Playwright Chromium headless shell 后运行（`test:e2e` 在只有回环网卡的网络命名空间里跑，需要 root）：

```bash
npm ci
npx playwright install chromium --only-shell
npm run test:e2e
```

测试每次构建生产 React 页面，在回环 HTTPS 后启动独立 `src/src.ts`：带 launcher 给的引擎启动参数（`--config`、`--data-dir`、`--workflows-dir`），引擎在同一进程内。测试生成临时密码、TLS 证书、工作区、会话状态，以及 pf 的 Host 与 Cell 文件、引擎数据目录和内置 lane；三个 Cell 各连测试内的一个假 AIHub。Pi RPC 与 Claude `stream-json` fixture 模拟模型回复、权限请求及工具输出，无需远程凭据。
