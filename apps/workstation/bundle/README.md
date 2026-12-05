# 工作站 Bundle

## 打包（package.mjs，接口 I3）

`package.mjs` 一次只打包一种架构。同一份字节同时产出两样东西：

1. 新频道用的 4 个组件 ZIP，加签名的 Bundle 信封（payload schema 2）。
2. `/bundle/dev2` 用的老格式单 ZIP。

release 布局、`.release.json` 和树摘要 `pf-tree-v1` 以 `../boot/CONTRACT.md` §I2 为准（已冻结）。本节定义 payload（I3），消费方是 R 的 stage、stage 1 的 `check`/安装，以及 stage 0 的首启下载（镜像不再带种子，CONTRACT 附录 B）。

### 输入与命令

从 `apps/` 运行，需要 Node 24、Python 3.8+（标准库 `zipfile`）和仓库根的依赖（`npm ci`：station 用 esbuild 打包）。先在 `client/` 运行 `npm run build:web`，生成 `client/out/web/`。然后为每种架构准备一个 `pf-artifact/`：

```text
pf-artifact/
├── pf                  TS pf：`npm run build:pf` 打出的单文件 JS，首行 `#!/opt/polyforge/node/bin/node`（两种架构同一份字节）
├── aihub               内置 AIHub：本架构的 Go 静态 ELF（`CGO_ENABLED=0 GOARCH=<arch> go build ./cmd/aihub`）
├── workflows/          构建它们的同一提交的 workflows/
└── skills/
    ├── polyforge/      同一提交的 skills/polyforge/（必须含 SKILL.md）
    └── output-format/  同一提交的 skills/output-format/（必须含 SKILL.md）
```

`workflows/` 和两个 skill 可以用 `git archive <commit> workflows skills/polyforge skills/output-format | tar -x -C pf-artifact` 取得，目录里的其他文件不打包。打包器检查 `pf`：首行必须是上面的 shebang，并且通过 `node --check`（dev.28 及以前的 ELF `pf` 被拒）；再运行一次 `pf --json version`，取它的 version 和 commit 给 station 盖戳。`aihub` 核对实际写入的字节与 `--aihub-sha256`，并检查 ELF 架构，所以一台机器可以给两种架构打包（CONTRACT 附录 D1、D2）。

station 由打包器当场构建（`build-station.mjs`，A1 H1）：esbuild 把 `service/src.ts` 连同引擎和全部 `@polyforge/*` 包打成 `station/station.mjs`，把 `service/hub-key.ts` 打成 `station/hub-key.mjs`（launcher 绑定内置 AIHub 的 key 时 import 它，O-a）。两者都只依赖 `node:` 内置模块，Bundle 里没有 `node_modules`。也可以单独构建：`node workstation/bundle/build-station.mjs --out DIR [--version V] [--commit C]`。

```sh
node workstation/bundle/package.mjs --version 0.3.0-dev.29 --channel dev --arch arm64 \
  --pf-artifact /path/to/arm64/pf-artifact --aihub-sha256 "$AIHUB_ARM64_SHA256" --web client/out/web \
  --out /path/to/staged/bundle --published 2026-12-20T03:00:00Z --requires-base 1 \
  --key-name dev --expect-key-id dev-1a312310322d2bf5 < /private/path/dev-ed25519.pem
```

| 选项 | 规定 |
|---|---|
| `--version` | `X.Y.Z[-pre]`：不带 `v` 前缀，不带 build 元数据，预发布段的数字没有前导零（同 `channel/envelope.mjs`） |
| `--channel` | `^[a-z][a-z0-9-]{0,31}$`，写进 payload 的 `channel` |
| `--published` | `YYYY-MM-DDTHH:MM:SSZ`。由调用方给定（R 用本次发布的时间），这样输出可复现 |
| `--requires-base` | 正整数，写进 `requires.base`。M 的取值是 `1` |
| `--stage0` | 可选，正整数，缺省 `2`：随本次发布的镜像的 stage 0 版本（`base.json.stage0`），写进 payload `stage0`（只供主机的镜像检查参考，门槛仍是 `requires.base`） |
| `--security` | 可选，`true`/`false`，缺省 `false`：写进 payload `security`（发布标记的安全更新，IMGUPD） |
| `--key-name` | 信封 key id 的名字部分（dev 频道为 `dev`）。私钥 Ed25519 PEM **只从 stdin 读**，不进 argv、环境变量或文件 |
| `--expect-key-id` | 可选。stdin 的私钥算出的 key id 必须等于它，否则什么都不写 |
| `--origin` | 可选，可重复 1–8 次，值互不相同。必须是纯 `https://` origin（没有路径，结尾不带 `/`）。写进 payload 的 `origins`（CONTRACT §I6.3） |
| `--launcher` | 可选，stage 1 源码目录，缺省为 `workstation/launcher/` |
| `--migrate` | 可选，v0.2 迁移工具源码目录，缺省为 `workstation/migrate-v02/` |

退出码：0 表示成功，stdout 是架构目录的完整路径；1 表示输入无效或打包失败，此时不留任何输出；2 表示用法错误。`<out>/<arch>` 已存在时拒绝（换一个新的暂存根目录）。

### 输出 `<out>/<arch>/`（文件 0644，目录 0755）

| 文件 | 内容 | 发到 |
|---|---|---|
| `manifest-<v>.json` | 签名信封 `{"key","payload","signature"}\n`（`envelope.mjs` 的 `createEnvelope`） | `<root>/bundle/<arch>/manifest-<v>.json` |
| `payload-<v>.json` | 被签名的 payload 原始字节（紧凑 JSON，没有换行） | 不发；供核对 |
| `components/{pf,station,web,workflows}.zip` | 4 个组件 | `<root>/blobs/sha256/<sha256>` |
| `legacy/bundle-<v>-<arch>.zip`、`legacy/manifest.json`、`legacy/manifest.sig` | 老格式 | `/bundle/dev2/<arch>/` |

**R 的 stage 必须原样上传 `manifest-<v>.json`，不得重新组 payload 或重新签名**：stage 0/stage 1 安装时写的 `.release.json` 就是频道上的信封（stage 0 的「候选等同补签」比的就是它）。Ed25519 签名是确定性的，同一个 payload 用同一把钥匙签出来的字节相同。

### payload（I3，schema 2）

```json
{"schema":2,"kind":"bundle","channel":"dev","version":"0.3.0-dev.26","platform":"linux/arm64","published":"2026-12-20T03:00:00Z",
 "requires":{"base":1},
 "components":[{"name":"pf","sha256":"<64hex>","size":12583012,"expanded":31457280,"tree":"<64hex>"},
               {"name":"station",…},{"name":"web",…},{"name":"workflows",…}],
 "origins":["https://dl.polyforge.silgrid.ai"]}
```

| 字段 | 规定 |
|---|---|
| 顺序 | 顶层字段按上面的顺序排列；`origins` 只在给了 `--origin` 时出现，放在最后。组件字段的顺序是 `name sha256 size expanded tree` |
| `requires.base` | 正整数。基础镜像 `base.json.level` 小于它时，stage 0 判 `base-too-old`，stage 1 的 `check` 返回 `base-required` |
| `stage0`、`security` | 整数、布尔（dev.27 起）。读者忽略未知字段，所以 M 的 stage 0/stage 1 照常接受 |
| `components` | 正好 4 项，顺序与名字固定为 `pf → bin/`、`station → station/`、`web → web/`、`workflows → workflows/` |
| `sha256`、`size` | 组件 ZIP 文件本身的 sha256 和字节数（也就是 blob 地址） |
| `expanded` | 组件内全部成员解压后的字节数之和 |
| `tree` | 组件根目录的 `pf-tree-v1`（CONTRACT §I2.3），按 ZIP 里写入的字节和模式计算（模式里有 `& 0o111` 就记 `x`）。解压后重新计算必须得到相同的值 |
| 上限 | 4 个 ZIP 合计 ≤ 256 MiB，展开合计 ≤ 512 MiB，成员 ≤ 20000 个，成员名 ≤ 512 字节、≤ 32 段（与老解压器相同） |

### 组件内容（打包清单，显式规则）

| 组件 | 成员 |
|---|---|
| `pf` | 只有 `bin/pf`（TS pf，单文件 JS），模式 0755 |
| `station` | `station/station.mjs`、`station/hub-key.mjs`（`build-station.mjs` 的产物）；`station/aihub/aihub`（pf 制品的 `aihub`，模式 0755）；`station/package.json`（取自 `service/package.json`，`type: module` 给 Pi 扩展的 TypeScript 用）；`station/src.ts`（过渡占位，见下）；`service/adapters/*.{mjs,py}`（station 按路径交给 node 或 pi 加载的文件；只能 import `node:` 模块或彼此）<br>`station/pi-extensions/`：`service/pi-extensions/` 整棵树，去掉 `test/` 目录和 `*.test.ts`/`*.spec.ts`，其余文件只能是 `.ts` 或 `.md`<br>`station/skills/polyforge/`、`station/skills/output-format/`：取自 pf 制品<br>`station/launcher/`：stage 1，规则见下<br>`station/migrate-v02/`、`station/skills/import-v02/`：v0.2 迁移工具，规则见下 |
| `web` | `web/index.html`；`web/assets/` 下的 Vite 资源（扩展名白名单） |
| `workflows` | pf 制品的 `workflows/` 整棵树（至少有一个 `workflows/<lane>/workflow.yaml`） |

**stage 1（`workstation/launcher/` → `station/launcher/`）的收录规则**：

- 收录任意深度的 `*.mjs` 和 `*.md`，模式 0644。
- 跳过名为 `test`、`fixtures` 的目录，以及 `*.test.mjs`。
- 遇到其他文件、符号链接或不合规的文件名，打包失败。
- 顶层必须有 `supervise.mjs`、`cli.mjs`、`settle.mjs`（CONTRACT §I1.7 第 7 步）。
- 每个收录的模块只能 import `node:` 内置模块，或者用相对路径 import 另一个收录的 launcher 模块。Bundle 里没有 `node_modules`，`../` 出了 launcher 目录也找不到东西（例如 `../channel/envelope.mjs`），这两种情况都会让打包失败。

**v0.2 迁移工具（`workstation/migrate-v02/`）的收录规则**（`migrateEntries`）：

- `skills/import-v02/**` → `station/skills/import-v02/**`（工作站把它链接成 `import-v02` skill；SKILL 按 `../../migrate-v02/import-v02.mjs` 找脚本）；其余 → `station/migrate-v02/**`（导出 skill 留在脚本旁：工作站链接 `migrate-v02/skills/export-v02`，「下载导出工具」取 `export-v02.mjs` 与这份 SKILL.md）。
- 收录任意深度的 `*.mjs`、`*.md`、`*.json`，模式 0644；跳过名为 `test`、`e2e` 的目录和 `*.test.mjs`；其他文件、符号链接或不合规的文件名，打包失败。
- 必须有 `export-v02.mjs`、`import-v02.mjs`、`manifest.schema.json`、`skills/export-v02/SKILL.md`、`skills/import-v02/SKILL.md`。
- import 规则同 launcher：只能是 `node:` 内置模块或另一个收录的迁移文件。

pf 的 skill（polyforge、output-format）和两个 Pi 扩展只在 Bundle 里，镜像不带。工作站每次启动时，把 `station/skills/<名字>` 链接到 `~/.claude/skills/<名字>` 和 `~/.pi/agent/skills/<名字>`：目标已经是运维自己的目录，或者是指向别处的链接时，不替换，并在设置 → Polyforge → Cells 给出提示；新 Bundle 不再带某个 skill 时，工作站删掉自己为它建的链接，运维自己的不动。Pi 扩展只在原生 Pi 会话里用 `pi -e station/pi-extensions/<id>/index.ts` 加载，随 Bundle 一起切换和回退。`station/package.json` 的 `type: module` 让 `station/src.ts` 按 ESM 加载。

`service/*.ts` 不再单独进 Bundle：station 的代码都在 `station.mjs` 里。`station.mjs` 里每个 service 模块的 `import.meta.url` 仍指向它在 `station/` 下原来的位置（例如 `adapters/pi.ts` 找 `../pi-extensions/`），所以上面这些按路径打开的文件留在原处。

`station/src.ts` 是过渡占位（`bundle/station-src.ts`）：dev.28 及以前的 stage 1 在安装下载前检查非空的 `station/src.ts`（`launcher/release.mjs` 的 verifyLayout），没有它，dev.28 主机就装不上 dev.29。dev.29 起的 stage 1 改查 `station/station.mjs`。删除条件：没有主机还在运行 dev.29 以前的 stage 1。

整份清单必须满足以下检查，否则打包失败（`checkEntries`）：顶层正好是这 4 个根目录，而且每个都不为空；`bin/` 下只有 `pf`；名字不重复；`bin/pf`、`station/station.mjs`、`station/hub-key.mjs`、`station/src.ts`、`station/aihub/aihub`、`web/index.html` 和 3 个 launcher 入口都在。

### 老格式（`/bundle/dev2`，给 dev.22–25 镜像）

- `legacy/bundle-<v>-<arch>.zip` 由 4 个组件 ZIP 的全部成员合成，按路径字节序排列。每个成员的字节、CRC、大小、压缩数据和模式都与组件里的那份相同（同一次运行，同一个写入器）。两者不一致时打包失败。
- stage 1 在 `station/launcher/` 下，所以老启动器的根目录白名单（`bin station web workflows`）照样放行。老启动器只把它当普通文件，不会执行。
- `legacy/manifest.json` 正好 5 个键：`{version, platform, archive, sha256, size}`，用 2 空格缩进，以换行结尾，≤ 8192 字节。`manifest.sig` 是同一把私钥对 `manifest.json` 原始字节的 64 字节 Ed25519 签名。
- 过渡代码：dev2 冻结后（plan-v2 S4，preflight 断言 `DEV2_FROZEN=M`），删除 `legacy/` 输出和测试里的老解压器副本。

### 可复现

输入、`--published` 和私钥相同时，输出逐字节相同：成员按路径字节序排列；时间戳固定为 1980-01-01；文件模式统一为 0755（有任一执行位）或 0644；Ed25519 签名是确定性的。只改 `--published` 时，只有 `manifest-<v>.json`、`payload-<v>.json` 两个文件变化。注意，DEFLATE 的字节取决于 Python 所链接的 zlib，跨机器复现要用同一个 Python/zlib。

### 测试

```sh
node --test workstation/bundle/build-station.test.mjs workstation/bundle/package.test.mjs
```

测试需要 `unzip`、`python3` 和仓库根的依赖（esbuild；package 测试从解出的 Bundle 起一次 station，本地 HTTP，在网络命名空间里跑），覆盖：

- `build-station.mjs`：service 模块的 `import.meta.url` 指向 `station/` 下的位置；`import.meta.main` 只在入口为真；版本戳；拒绝 service 以外的 `import.meta.url`、`import.meta.dirname`、计算出的动态 import、找不到的模块；真实 station 两个文件能单独加载。
- `bin/pf` 必须是 TS pf：ELF、别的首行、`node --check` 不过、`--json version` 不答都拒绝，缺 `aihub` 也拒绝，什么都不写。

- `boot/test/vectors/vectors.json` 的全部 tree、treeErrors、release、releaseErrors 向量（与参考实现一致）。
- 双架构的信封用 `envelope.mjs` 验签。
- payload 字段与顺序；组件的 sha256、size、expanded 和根目录前缀。
- 解压后用本实现和 CONTRACT 参考实现分别重算 tree。
- 老格式：manifest 规则、原始签名、dev.25 解压器的逐字副本、`verifyLayout` 的成员；解压结果与组件逐文件一致，成员记录也一致。
- 可复现。
- origins 校验。
- launcher 缺失、缺入口、多余文件、越界或 npm import、符号链接都被拒；多余根目录和 `bin/` 多余文件被拒。
- 迁移工具：真实 `migrate-v02/` 逐字节进 `station/migrate-v02/` 与 `station/skills/import-v02/`，不带 `test/`、`e2e/`，两个脚本能从 Bundle 加载；缺必需文件、多余类型、越界或 npm import、符号链接都被拒。
- 参数、私钥和 pf 制品校验。
- 生产 ESM 导入（`hub-key.mjs`、两个 Pi 扩展和 launcher），以及 station 只靠解出的 Bundle 启动并应答（launcher 的启动参数）。
- `workstation/launcher/` 存在时，用真实目录打包一次；不存在时跳过。

## 运行时（stage 1）

Bundle 的运行时（dev.22–25 镜像里的 `runtime.mjs`）在迁移版 M 拆成两级：

- 镜像只保留 stage 0（`../boot/bootloader.mjs`，契约见 `../boot/CONTRACT.md`）；
- 下载更新、内置 AIHub、tailscaled、工作站服务（含执行引擎）、控制套接字和回退清理，都由 Bundle 自带的 stage 1 负责，源码在 `../launcher/`，打包进 `station/launcher/`。

运行时的文档在 [`../launcher/README.md`](../launcher/README.md)，包括：

- 启动序列与切换；
- 下载（segfetch）；
- 接口 I4（`check`、`upgrade`、`revert`、`aihub`、`tailscale`）与 I6 的消费；
- 内置 AIHub 的开关、身份、切换事务、恢复日志与原因码；
- tailscaled；
- 测试。
