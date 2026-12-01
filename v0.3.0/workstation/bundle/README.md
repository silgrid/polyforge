# 工作站签名 ZIP

从 `v0.3.0/` 目录使用 Node 24 和 Python 3.8+（标准库 `zipfile`）。先在 `client/` 运行 `npm ci --ignore-scripts --no-audit --no-fund` 和 `npm run build:web`，生成 `client/out/web/`。为每种架构准备独立的 `pf-artifact/`：

```text
pf-artifact/
├── pf                  固定版本的 Linux ELF 二进制
├── workflows/          构建该二进制的同一提交的 workflows/
└── skills/polyforge/   同一提交的 skills/polyforge/（必须含 SKILL.md）
```

`workflows/` 与 `skills/polyforge/` 可用 `git archive <commit> workflows skills/polyforge | tar -x -C pf-artifact` 取得；目录里的其他文件不进 ZIP。`PF_SHA256` 使用事先记录的对应架构二进制 SHA-256。打包器校验实际归档的 `pf` 字节和 ELF 架构，因此可在同一台机器上为两种架构打包。

```sh
node workstation/bundle/package.mjs 0.3.0-dev.2 dev arm64 \
  /path/to/arm64/pf-artifact "$PF_ARM64_SHA256" client/out/web /path/to/staged/bundle \
  < /private/path/dev-ed25519.pem
node workstation/bundle/package.mjs 0.3.0-dev.2 dev amd64 \
  /path/to/amd64/pf-artifact "$PF_AMD64_SHA256" client/out/web /path/to/staged/bundle \
  < /private/path/dev-ed25519.pem
```

私钥使用 Ed25519 PEM 格式，通过标准输入传入，保存在发布目录和 Web 根目录之外。命令成功时输出完整的架构目录路径，已有架构目录须使用新的暂存根目录重新生成。准备好的 `bundle/` 目录可映射到 `/bundle/`，例如 URL `/bundle/dev/arm64/manifest.json`。

每个 `<channel>/<arch>/` 包含 `bundle-<version>-<arch>.zip`、`manifest.json` 和 `manifest.sig`。清单字段为 `version`、`platform`（`linux/arm64` 或 `linux/amd64`）、`archive`（ZIP 文件名）、`sha256`（整个 ZIP 的小写十六进制 SHA-256）和 `size`（ZIP 字节数）。`manifest.sig` 是直接对 `manifest.json` 原始字节签名的 64 字节 Ed25519 数据。

ZIP 根目录包含可执行的 `bin/pf`、`station/` 下的生产 TypeScript 文件和 `.py`、`.mjs` 适配器、`web/` 下的 Vite 入口及资源，以及 `workflows/`。pf 的 polyforge skill 放在 `station/skills/polyforge/`：镜像里的 Bundle 运行时只解压 `bin/`、`station/`、`web/`、`workflows/` 四个根目录，新的根目录会让已部署的镜像拒绝整个 Bundle。工作站每次启动（含 Bundle 切换后的启动）把它链接到 `~/.claude/skills/polyforge` 与 Pi 默认 agent 目录的 `~/.pi/agent/skills/polyforge`；目标已是运维自己的目录或指向别处的链接时不替换，并在设置 → Polyforge → Cells 提示。`station/package.json` 来自生产服务，其 `type: module` 将 `station/src.ts` 明确标记为 ESM。工作站的两个 Pi 扩展放在 `station/pi-extensions/`（`bg-tasks/`、`subagents/`、共用的 `common.ts`，以及许可证说明 `SOURCE.md` 和协议 `PROTOCOL.md`）：取自 `service/pi-extensions/` 整棵树，去掉 `test/` 目录和 `*.test.ts`；其余文件只能是 `.ts` 或 `.md`，否则打包失败，两个 `index.ts` 缺一也失败。主机只在原生 Pi 会话上用 `pi -e station/pi-extensions/<id>/index.ts` 加载它们，不装进 `~/.pi/agent`，所以随 Bundle 切换与回退。种子和升级使用同一份签名 ZIP。打包固定文件顺序、时间戳及权限，同一套工具对相同输入和私钥生成相同字节。

本地 fixture 需要 `unzip`，覆盖双架构、原始签名、归档内容与权限（含 skill、Pi 扩展与四个根目录）、缺少 skill 的制品被拒、生产 ESM 导入（含解压后的两个 Pi 扩展）、可重复构建和失败清理。

```sh
node --test workstation/bundle/package.test.mjs
```
