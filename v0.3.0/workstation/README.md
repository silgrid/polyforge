# Polyforge Workstation v0.3.0

Mac 和 Linux 使用同一个工作站镜像：先用 `workstation/Containerfile` 构建 `runtime` 目标，再用 `workstation/kiri/Containerfile` 叠加 `pf`、Bundle 启动器和启动脚本。Mac 由 Kiri 种子以 `linux/arm64` 运行（见 [Kiri 本机工作站种子](kiri/README.md)），Linux 由本目录的 `install-workstation.sh` 以 `linux/amd64` 运行。构建参数和 `pf` 制品要求见 Kiri 说明，Linux 版本把平台换成 `linux/amd64`。

## 持久化与 harness

容器以 `node` 用户（UID/GID `1000`）运行，挂载两个卷。

| 卷 | 容器路径 | 内容 |
| --- | --- | --- |
| `state` | `/var/lib/polyforge/station` | 组件版本（`components/`）、pf 配置（`polyforge-config/`）、pf daemon 数据（`polyforge-data/`）、工作站数据，以及 `node` 的家目录 `home/` |
| `workspace` | `/workspace` | 工作空间根目录。`--mount` 的宿主机目录挂在它的子目录 |

镜像把 `HOME` 和 `node` 的 passwd 家目录都设为 `/var/lib/polyforge/station/home`，`PATH` 末尾包含 `/var/lib/polyforge/station/home/.local/bin`。启动脚本在启动组件前以 `0700` 创建 `HOME`。服务、浏览器终端、pf daemon 和工单步骤使用同一个 `HOME`，git、ssh 和 harness 状态随状态卷保留。

镜像不预装 Pi 和 Claude Code。设置页的「安装 / 更新」把它们正常安装到 npm 前缀 `~/.local`，可执行文件在 `~/.local/bin`，daemon 从 `PATH` 找到它们。配置使用默认位置 `~/.pi/agent`、`~/.claude` 和 Claude Code 的主状态文件 `~/.claude.json`。从旧镜像升级时，启动脚本只在默认位置不存在时把旧目录 `<state>/pi`、`<state>/claude` 移过去一次，并把旧目录中的 `.claude.json` 移到 `~/.claude.json`；旧的 `<state>/harnesses` 不迁移，需要在设置页重新安装。迁移细节见 [Kiri 启动脚本](kiri/README.md#启动脚本)。

## Linux 安装

在目标 Linux amd64 主机上，从含 `install-workstation.sh`、`compose.linux.yaml` 和 `Caddyfile.linux` 的目录运行。需要 Bash、GNU Coreutils、`flock`、能访问本机 `/var/run/docker.sock` 的 Docker CLI 和 Docker Compose v2。默认镜像为 `ghcr.io/silgrid/polyforge-workstation:v0.3.0`。只运行可信镜像，只挂载工作站可以访问的目录。

```bash
set +x
read -rsp 'Workstation key: ' ws_key
printf '\n' >&2
printf '%s\n' "$ws_key" | ./install-workstation.sh \
  --scheme https --host office.example.com --port 8443 \
  --data-dir /srv/polyforge/station \
  --mount /srv/projects/polyforge:/workspace/polyforge:rw --key-stdin
unset ws_key
```

| 参数 | 用途 |
| --- | --- |
| `--scheme http\|https` | HTTP 只接受 `--host localhost` 或 `127.0.0.1`，并只发布到 `127.0.0.1`。其他主机名或地址使用 HTTPS，由 Caddy 发布并转发到工作站。 |
| `--host HOST`、`--port PORT` | 浏览器访问的主机名或 IPv4 地址，以及宿主机端口（1–65535）。工作站的 origin 为 `scheme://HOST[:PORT]`，HTTPS 的 `443` 省略端口。 |
| `--bind IPV4` | 仅 HTTPS。指定 Caddy 的宿主机监听地址。默认 `localhost`、`*.localhost` 绑定 `127.0.0.1`，`127.0.0.0/8` 字面量绑定该地址，其余绑定 `0.0.0.0`。外层代理在同一主机时可用 `--bind 127.0.0.1`。 |
| `--data-dir /PATH` | 安装目录。决定 Compose 项目名，保存安装配置和目录锁。不存在时创建；已存在时须归安装用户所有、权限 `0700`。工作站数据在 `state` 卷中，不在此目录。 |
| `--mount /SOURCE:/workspace/NAME:ro\|rw` | 可重复。把宿主机目录挂成工作空间 `/workspace/NAME`，`NAME` 由字母、数字、`.`、`_`、`-` 组成。见下文。 |
| `--key KEY` 或 `--key-stdin` | 工作站登录密码。手动执行时用 `--key-stdin` 读取一行，避免进入 shell 历史和进程参数。 |
| `--version vX.Y.Z` 或 `--image REF` | `--version` 选择默认仓库的版本标签（含 `-dev.N`、`-gmi.N`）。`--image` 接受带显式标签或 `@sha256:…` 的引用。优先使用本地镜像，并按解析出的镜像 ID 启动。 |
| `--offline` | 只用本机缓存的镜像。HTTPS 还需要缓存 `compose.linux.yaml` 固定的 Caddy 镜像。 |

### 挂载工作空间

宿主机目录须已存在，不能与 `--data-dir` 或 `/run`、`/proc`、`/sys`、`/dev` 重叠。`rw` 的源目录须属 UID `1000`（容器中的 `node`），例如 `sudo chown -R 1000:1000 /srv/projects/polyforge`；`ro` 的源目录须能被 UID `1000` 读取。互相重叠的源目录只能都以 `ro` 挂载。挂载后在工作站主页面「添加工作空间」选中 `/workspace/NAME`，工作站随后执行 `pf init`，需要 `rw`。不挂载的工作空间建在 `workspace` 卷中，宿主机上看不到。

### HTTPS 与外层代理

Caddy 用内部 CA 为 `--host` 签发证书，原样转发浏览器的 Host 和 Origin。客户端须信任该 CA，可从 Caddy 容器导出：

```bash
project=pf-station-替换为安装输出的项目名
caddy=$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=caddy)
docker exec "$caddy" cat /data/caddy/pki/authorities/local/root.crt > workstation-ca.crt
```

外层 Caddy 已负责公网 TLS 时，以 `--bind 127.0.0.1` 安装，两层使用同一个域名，外层转发 Host 和 Origin 并用该域名做 SNI。

```caddyfile
office.example.com {
  reverse_proxy https://127.0.0.1:8443 {
    header_up Host {http.request.hostport}
    transport http {
      tls_server_name office.example.com
      tls_trust_pool file /absolute/path/workstation-ca.crt
    }
  }
}
```

HTTP 的登录密码以明文传输，只适合本机访问。

### 重装、停机与故障

- Compose 项目名为 `pf-station-` 加 `--data-dir` 规范路径的 SHA-256 前 24 位。用同一个 `--data-dir` 重跑会复用项目和两个卷，只重建配置有变化的容器；移动或改名目录会得到新项目。安装器用目录锁拒绝并发安装。
- 安装配置在 `--data-dir/.pf-station/`（`0700`），包括 `compose.linux.yaml`、`Caddyfile.linux` 和生成的 `install.override.yaml`（端口与 `--mount`，均为 `0600`），不含密码。密码经容器环境传入，能查看容器配置的用户可以读取它。
- 安装器在 `/api/web-auth` 健康检查通过后报告成功。失败时返回非零并保留卷，纠正后用同一命令重跑。从 HTTPS 改为 HTTP 时先移除 Caddy 容器，保留其 CA 卷。
- 停机用 `docker stop`（`stop_grace_period` 为 90 秒），恢复时重跑安装命令。备份时保存两个命名卷和 `--mount` 的源目录。

```bash
docker ps -a --filter "label=com.docker.compose.project=$project"
docker inspect --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$container"
```

### 旧安装

v0.3.0 之前的安装器使用项目名 `pf-ws-<同一哈希>`，带本地 AIHub，并把 `--data-dir` 绑定到容器的 `/root/.local/share/polyforge`。新安装器检测到同一 `--data-dir` 的旧项目，或绑定了该目录的其他 `pf-ws-*` 项目时，不经确认就停止并删除它们的容器、网络和命名卷。删除的卷中有两个装着无法重建的数据：

| 旧卷 | 旧容器路径 | 删除后丢失 |
| --- | --- | --- |
| `<旧项目>_pf-home` | `/root`（整个家目录） | pf 配置 `/root/.config/polyforge/cli.toml`（默认 Cell 及其 AIHub 密钥）、`/root/.ssh` 中的 ssh 密钥、Pi 登录 `/root/.pi/agent`、Claude Code 登录 `/root/.claude` 和 `/root/.claude.json`，以及其他存放在 `/root` 的配置（如 git 配置） |
| `<旧项目>_aihub` | `/var/lib/polyforge/aihub` | 旧本地 AIHub 的 SQLite 库和 git 仓库：用户与密钥、本地项目的工单和记忆 |

另外删除 `components`、`podman-storage` 和 HTTPS 前端的 `caddy-data`（旧 Caddy CA，客户端曾信任的根证书随之失效）。旧的 `workspace` 卷不为空时保留，并提示复制其中的工作空间后用 `docker volume rm` 删除。任何宿主机路径都不删除：`--data-dir` 中旧安装的 daemon 数据和 `.workstation-install/` 保持原样，可在确认不再需要后自行清理。旧项目的工作空间目录用 `--mount /旧目录:/workspace/NAME:rw` 接回。旧本地 AIHub 的数据不迁移，pf-home 中的内容也不会进入新工作站。

需要保留这些数据时，先在运行新安装器之前备份。以下命令按安装器的命名规则算出旧项目名，列出会被一并清理的其他项目，再把两个卷各打成一个 tar 包。备份中有 ssh 私钥和 AIHub 密钥，`umask 077` 让文件只有当前用户可读。`alpine` 可换成任何带 `tar` 的镜像。

```bash
data_dir=$(realpath -m /srv/polyforge/station)   # 与 --data-dir 相同
old=pf-ws-$(printf '%s' "$data_dir" | sha256sum | cut -c1-24)
docker volume ls --filter "label=com.docker.compose.project=$old"
# 其他绑定该目录的 pf-ws-* 项目也会被清理，同样备份（把 old 换成它的名字重跑下面的循环）
docker ps -a --filter "volume=$data_dir" --format '{{.Label "com.docker.compose.project"}}'
(
  umask 077
  for volume in "${old}_pf-home" "${old}_aihub"; do
    # 先确认卷存在：docker run 遇到不存在的卷会新建一个空卷
    docker volume inspect "$volume" >/dev/null || continue
    docker run --rm --network none --mount "type=volume,src=$volume,dst=/from,readonly" alpine \
      tar czf - -C /from . > "$volume.tgz"
  done
)
tar tzf "${old}_pf-home.tgz" --wildcards '*.config/polyforge/cli.toml'   # 核对备份可读且含 cli.toml
```

需要时用 `tar xzf` 从备份取回单个文件或目录（如 `.ssh`）。旧安装后改名或移动过的 `--data-dir` 不会被识别：Docker 记录的仍是旧路径，安装器既按名字也按绑定都找不到它，旧项目原样保留。把上面的 `data_dir` 改成改名前的路径运行同一组命令即可列出和备份，之后用 `docker rm` 和 `docker volume rm` 自行删除。

### Bundle 更新

工作站 Bundle（服务、Web 页面、pf、workflows 与 polyforge skill）在容器内更新，与 Mac 相同。维护租约使用安装时的 origin，HTTP 和 HTTPS 安装都可用。

```bash
station=$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=station)
docker exec "$station" node /opt/polyforge/bootstrap/bundle.mjs check
docker exec "$station" node /opt/polyforge/bootstrap/bundle.mjs upgrade 0.3.0-dev.14
```

## 本地验证

```bash
./test-install-workstation.sh
WORKSTATION_TEST_REAL_COMPOSE=1 ./test-install-workstation.sh
./smoke-local.sh polyforge-workstation-kiri:amd64
./smoke-local.sh --https polyforge-workstation-kiri:amd64
```

第一条用记录命令的 Docker 替身，无需 Docker daemon。覆盖生成的 override、origin、各类拒绝（`--mount` 目标、非 UID `1000` 的 `rw` 源、非本机 HTTP）、重跑、故障路径和旧安装清理（不删除宿主机路径、保留非空 `workspace` 卷、不碰改名目录留下的旧项目）。第二条另用本机 Compose 渲染配置。后两条在本机 Docker 上用缓存的 `linux/amd64` 镜像安装，检查 `/app/`、登录、跨源拒绝、`HOME`、`--mount`、Bundle 检查、重复安装不替换容器和重建后数据保留，HTTPS 还检查 Caddy CA 与端口发布。测试使用独立项目、临时目录和回环端口，结束后清理。可用 `TMPDIR` 指定临时目录。

## 浏览器预览

`runtime` 目标单独运行 TypeScript 服务和 `/app/` 页面，不含 pf 与 Bundle 启动器，用于界面验收。在仓库外准备权限为 `0600` 的 env 文件，设置 HTTPS 的 `PF_STATION_ORIGIN`（例如 `https://preview.example.com`）和 `PF_STATION_PASSWORD`。

```bash
docker build --platform linux/amd64 --target runtime \
  -t polyforge-workstation-browser:286-preview -f workstation/Containerfile .
preview_env=/absolute/path/to/browser-preview.env
docker compose --env-file "$preview_env" -f workstation/compose.browser-preview.yaml up -d
```

Compose 把容器的 `30141` 发布到宿主机 `127.0.0.1:30142`（`PF_STATION_PREVIEW_PORT` 可改），由预览域名的 HTTPS 反代转发整个 origin 并保留 Host 和 Origin。`harnesses` 目标预装 Pi `1.4.0` 和 Claude Code `2.1.326`，用于原生运行时回归：

```bash
docker build --platform linux/amd64 --target harnesses \
  -t polyforge-workstation-browser:286-harnesses -f workstation/Containerfile .
docker run --rm --network none --entrypoint sh polyforge-workstation-browser:286-harnesses \
  -ec 'node --version; pi --version; claude --version; git --version'
```

### 浏览器端到端测试

在 `v0.3.0/` 使用 Node 24 和 OpenSSL，安装客户端依赖及 Playwright Chromium headless shell 后运行：

```bash
npm --prefix client ci
npm --prefix client exec -- playwright install chromium --only-shell
npm --prefix client run test:e2e:workstation
```

测试每次构建生产 React 页面，在回环 HTTPS 后启动独立 `service/src.ts`，并生成临时密码、TLS 证书、工作区和会话状态。Pi RPC 与 Claude `stream-json` fixture 模拟模型回复、权限请求及工具输出，无需远程凭据。
