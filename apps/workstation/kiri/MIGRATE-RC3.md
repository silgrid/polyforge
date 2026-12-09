# 单主机 rc.3 → 公共 rc → 开发频道（离线准备）

最终消费路径是开发 `/channels/dev`、预览 `/channels/rc`、正式 `/channels/release`。
**先迁唯一现有主机，再由另外授权的发行操作退休旧 `/channels/dev`。** 未迁主机仍用旧镜像及旧公开 dev pin，不得仅在服务器替换那个地址。新的开发 pin 只有在同镜像的公共 pin 已是 `channel: rc`、`root: /channels/rc` 时有效；旧 public-dev、其他公共根或缺任一前提，不可启用开发消费。

## 准备物与执行路径

执行者为拥有主机状态目录权限的 operator；没有步骤 agent/HTTP 入口。以下全部使用 operator 指定的本地路径，工具不查询网络、不读 CLI 登录配置、不下载或签名：

1. 由另行授权的构建/发行流程提供可信新镜像及其 bootstrap 目录。`channel.json` 指向公共 rc，保持旧公开 Ed25519 公钥和 keyId；`dev-channel.json` 指向 `/channels/dev`，HTTPS origin，独立公钥及精确 `devbundle-<fingerprint>`。正式维护渠道的公共 pin 为 `channel: stable`、`root: /channels/release`，它不启用开发 pin；本轮不新增切换正式频道 UI。
2. 提供公开钥签名、`channel: rc` 的桥接 Bundle 解包目录（包括 `.release.json` 和四个组件）。桥接版本须 `rc.3 < bridge < rc.4.dev.1`，例如 `0.3.0-rc.3.1`。不能直接用 `rc.4`，否则无法再升它的开发版。工具校验签名、版本、平台、base 和所有树摘要；不接受把旧 manifest 直接改写为 rc。
3. 停止旧主机和所有状态写入者。保存旧镜像 ID/摘要、运行参数、旧 bootstrap、原完整状态目录及另行管理的工作空间快照，禁止删除原数据。备份空间须足够复制状态。命名卷须先导出为保留权限的停止状态目录，本工具不操纵 Docker。
4. 从可信 checkout 执行：

   ```sh
   node apps/workstation/kiri/prepare-rc-migration.mjs \
     /absolute/stopped-old-state /absolute/new-state \
     /absolute/old-image-bootstrap /absolute/new-image-bootstrap \
     /absolute/verified-public-bridge-release
   ```

   必须是未占用的全新目标目录。工具先拿旧 supervisor 文件锁，拒绝未完成 transition，验原样旧 `rc.3` release、两代 pin 和桥接，再复制状态；旧运行时 `components` 与 socket 不复制，在新副本写选中的桥接 release。普通用户数据、内置 AIHub 数据与原配置按字节复制，不重写连接/身份。目录落盘后才原子 rename 暴露目标；输出 `prepared-not-installed`，**不会安装或启动镜像**。
5. Operator 在批准窗口把新镜像与 `new-state` 成对启动，工作空间/端口等参数保持既有部署契约，验证冷启动、数据可读以及公共 rc 检查。在本机存在匹配官方 HTTPS、只读 whoami 成功的连接时，新 supervisor 才查询开发清单；用户确认后才升级。
6. 先证明这唯一现有主机已迁成并记录完整回退物，再另行批准 DIST 更换线上旧路径。上线开发包前未迁旧主机不能再依赖冻结 RC 入口继续追新。旧 rc.3 验签会拒绝另一把开发钥，但这只能保证“不误装”，不能把旧 URL 被替换后的断供冒称兼容。

## 中断与回退

工具永不修改原状态；复制失败或测试模拟的激活前异常删除的只是自己的临时副本。SIGKILL/断电可能留 `.new-state-migration-*` 隐藏暂存目录：目标尚未出现则忽略它、保留审计后另用新目标重试，不启动暂存目录。rename 完成后目标要么完整可验、要么操作失败；首次运行前再次核对 release 和镜像。工具不覆盖现有目标。

新镜像首次启动失败时停新进程，恢复**旧镜像＋原状态**，不能把已经升级写过的新副本喂给旧镜像。上线新副本后产生的数据不会自动回并原副本；若已新增数据须另做快照/恢复决定，不能承诺零损失降级。工作空间外部写入需与备份一起处理。

## 本地验证和未验证范围

`prepare-rc-migration.test.mjs` 用 tag `v0.3.0-rc.3` 的未修改 verifier、合成两代文件树和公开桥接签名，验证原状态不动、数据相同、激活前中断与可回旧 verifier。`launcher/test/dev-first-update.test.mjs` 将同一次实际 `dev-bundle-local.sh` 产物映射到临时 HTTPS 的 `/channels/dev`，新公共根 `/channels/rc`，验检查/显式升级/重启/升回 RC，且用原样 rc.3 verifier 确认旧镜像拒绝该开发签名。

这些不是两架构真实 OCI 启动或完整停电介质证明。真实镜像摘要、正式签名钥、可信镜像 bootstrap 来源、数据卷空间/权限、实际停止/启动命令和已部署 pin 需要 operator 在授权窗口核定；工具对传入 bootstrap 的可信性不作网络证明。本轮未碰任何真实主机、登录配置、AIHub、VM 或线上路由。
