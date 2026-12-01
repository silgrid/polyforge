# Polyforge 主机 v0.3.0

Mac 和 Linux 使用同一个主机镜像（本目录名仍为 `workstation/`）：先用 `workstation/Containerfile` 构建 `runtime` 目标，再用 `workstation/kiri/Containerfile` 叠加 `pf`、Bundle 启动器和启动脚本。Mac 由 Kiri 种子以 `linux/arm64` 运行（见 [Kiri 本机主机种子](kiri/README.md)），Linux 由本目录的 `install-workstation.sh` 以 `linux/amd64` 运行。构建参数和 `pf` 制品要求见 Kiri 说明，Linux 版本把平台换成 `linux/amd64`。

## 持久化与 harness

容器以 `node` 用户（UID/GID `1000`）运行。Linux 安装把两个宿主机目录绑定进容器，不再使用 `state`、`workspace` 两个命名卷：

| 宿主机目录 | 容器路径 | 内容 |
| --- | --- | --- |
| 数据目录 `--data-dir` 下的 `station/` | `/var/lib/polyforge/station` | 组件版本（`components/`）、pf 配置（`polyforge-config/`）、pf daemon 数据（`polyforge-data/`）、会话与主机数据，以及 `node` 的家目录 `home/`（含 Pi、Claude Code 的登录） |
| 工作空间目录 `--workspace-dir` | `/workspace` | 工作空间根目录，每个一级子目录是一个工作空间 |

数据目录的 `.pf-station/` 放安装配置，不进容器。`station/` 属 UID `1000`、权限 `0700`，其中有密钥，备份时按密钥对待。容器内路径与旧版本相同，会话、pf 映射和 `~/.claude*` 都不需要改写。

镜像把 `HOME` 和 `node` 的 passwd 家目录都设为 `/var/lib/polyforge/station/home`，`PATH` 末尾包含 `/var/lib/polyforge/station/home/.local/bin`。启动脚本在启动组件前以 `0700` 创建 `HOME`。服务、浏览器终端、pf daemon 和工单步骤使用同一个 `HOME`，git、ssh 和 harness 状态随数据目录保留。

镜像不预装 Pi 和 Claude Code。设置页的「安装 / 更新」把它们正常安装到 npm 前缀 `~/.local`，可执行文件在 `~/.local/bin`，daemon 从 `PATH` 找到它们。配置使用默认位置 `~/.pi/agent`、`~/.claude` 和 Claude Code 的主状态文件 `~/.claude.json`。从旧镜像升级时，启动脚本只在默认位置不存在时把旧目录 `<state>/pi`、`<state>/claude` 移过去一次，并把旧目录中的 `.claude.json` 移到 `~/.claude.json`；旧的 `<state>/harnesses` 不迁移，需要在设置页重新安装。迁移细节见 [Kiri 启动脚本](kiri/README.md#启动脚本)。

## Linux 安装

在目标 Linux amd64 机器上，从含 `install-workstation.sh`、`compose.linux.yaml` 和 `Caddyfile.linux` 的目录运行（`package-installer.sh` 生成的安装包解开后就是这样的目录）。需要 Bash、GNU Coreutils、`flock`、能访问本机 `/var/run/docker.sock` 的 Docker CLI 和 Docker Compose v2，不需要 sudo。默认镜像为 `ghcr.io/silgrid/polyforge-workstation:v0.3.0`。只运行可信镜像。

```bash
set +x
read -rsp '主机密钥: ' ws_key
printf '\n' >&2
printf '%s\n' "$ws_key" | ./install-workstation.sh \
  --scheme https --host office.example.com --port 8443 \
  --data-dir ~/polyforge/data --workspace-dir ~/polyforge/workspace --key-stdin
unset ws_key
```

| 参数 | 用途 |
| --- | --- |
| `--scheme http\|https` | HTTP 由主机服务直接发布；HTTPS 由 Caddy 发布并转发到主机服务。 |
| `--host HOST`、`--port PORT` | 浏览器访问的主机名或 IPv4 地址（不带协议和端口），以及宿主机端口（1–65535）。主机的 origin 为 `scheme://HOST[:PORT]`，HTTP 的 `80` 和 HTTPS 的 `443` 省略端口。 |
| `--bind IPV4` | 发布端口的宿主机监听地址，HTTP 和 HTTPS 都适用。默认 `localhost`、`*.localhost` 绑定 `127.0.0.1`，`127.0.0.0/8` 字面量绑定该地址，其余绑定 `0.0.0.0`。外层代理在同一台机器时可用 `--bind 127.0.0.1`。 |
| `--data-dir /PATH` | 必填，数据目录。`station/` 挂到容器的 `/var/lib/polyforge/station`，`.pf-station/` 放安装配置和目录锁。Compose 项目名由它的规范路径决定，重装、升级或迁移已有主机时必须沿用原来的值。 |
| `--workspace-dir /PATH` | 必填，工作空间目录，整个挂到容器的 `/workspace`。 |
| `--key KEY` 或 `--key-stdin` | 主机登录密钥。手动执行时用 `--key-stdin` 读取一行，避免进入 shell 历史和进程参数。 |
| `--version vX.Y.Z` 或 `--image REF` | `--version` 选择默认仓库的版本标签（含 `-dev.N`、`-gmi.N`）。`--image` 接受带显式标签或 `@sha256:…` 的引用。优先使用本地镜像，并按解析出的镜像 ID 启动。 |
| `--offline` | 只用本机缓存的镜像。HTTPS 还需要缓存 `compose.linux.yaml` 固定的 Caddy 镜像。 |
| `--cpus N` | 主机容器的 CPU 上限，整数核，1 到服务器核数。不传时见下文「资源上限」。 |
| `--memory MIB` | 主机容器的内存上限，单位 MiB，也可写 `6144m`、`6g`；不小于 `2048` MiB，不超过服务器内存。不传时见下文「资源上限」。 |

`--mount` 已删除，出现时安装器报错并指向下文「迁移」。

### 资源上限

安装器把 CPU 和内存上限写进 `install.override.yaml` 的 station 段（`cpus`、`mem_limit`、`memswap_limit`）。服务器的核数和内存总量取自 `docker info`（`NCPU`、`MemTotal`，后者与 `/proc/meminfo` 的 MemTotal 相同）。`--cpus`、`--memory` 各自独立，没有传的那一项按顺序取：

1. 本数据目录的主机容器已有上限（例如装好后用 `docker update` 调过）时，沿用现值，重装和升级都不会把它冲掉。CPU 按 0.01 核取整，超过服务器核数时按核数。
2. 否则取服务器的 70%，向下取整：CPU 至少 1 核；内存先换算成整 MiB 再乘 0.7，至少 `2048` MiB（服务器内存不足 2048 MiB 时，这个上限实际不起作用）。

内存是硬上限，swap 上限与它相同，容器不会额外使用 swap。容器内存用满时，内核会结束容器内占用内存最多的进程，通常是正在运行的会话（Harness 进程），这一轮随之中断。上限设得太低时会话会反复被结束，此时调高内存。

参数不合法或超出服务器总量时，安装器在改动任何东西之前退出，并输出中文原因，例如 `install-workstation: CPU 上限须为 1 到 8 之间的整数。`。安装成功时最后一行是 `Resources: cpus=N memory=Mm`（`M` 单位为 MiB）。

装好后调整不用重装，立即生效、不重启容器。`--memory-swap` 要与 `--memory` 取相同的值：

```bash
station=$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=station)
docker update --cpus 4 --memory 8g --memory-swap 8g "$station"
```

之后不带参数重装时沿用这组值。因为配置变了，这次重装会按这组值重建一次容器。

### SSH 自动安装

Mac 应用可以经 SSH 登录远程 Linux 服务器，自动完成本安装。第一期必须以 root 登录。

1. 预检：root、Linux amd64、Docker 与 Compose v2、端口、磁盘、两个目录等。服务器没有 Docker 时，用户确认后由应用用官方脚本安装。
2. 安装：服务器下载安装包，应用以 `--key-stdin` 把密钥经 SSH 通道的 stdin 交给本安装器。对话框里填写的 CPU、内存上限作为 `--cpus`、`--memory` 传入，不填时按上一节的规则取值。
3. 完成：应用实时显示安装日志，成功后自动添加并打开这台主机。

应用按以下约定读取安装器的输出：

- 进度行：`Pulling image …`、`Pulling the HTTPS front …`、`Copying the old volumes …`、`Starting the host …`；
- 成功时：`Workstation available at <origin>/app/`，最后一行是 `Resources:`；
- 失败时：非零退出，最后一条 `install-workstation: <原因>`。

对话框里的「手动安装」仍然生成上文「Linux 安装」开头那样的命令，可复制到服务器上运行。

### 两个目录

安装器先校验，全部通过才动手：

1. 两个路径都是绝对路径，不是 `/`，不含控制字符和 `:`，没有 `//`、`.` 或 `..` 段；规范化（`realpath -m`）后再校验一次。
2. 两个规范路径不同，且互不包含。
3. 都不与 `/run`、`/proc`、`/sys`、`/dev` 重叠。
4. 数据目录不存在时以 `0700` 创建；已存在时须属安装用户、权限 `0700`。
5. `<data-dir>/station` 由安装器创建，属 `1000:1000`、权限 `0700`。已存在时须属 UID `1000`、权限 `0700`、不是符号链接，否则报错并给出 `sudo chown 1000:1000 … && sudo chmod 0700 …`。
6. 工作空间目录不存在时连同上级目录创建，属 `1000:1000`、权限 `0750`。已存在时须是目录且属 UID `1000`；不属 `1000` 的空目录由安装器改属主，非空目录报错并给出 `sudo chown 1000:1000 DIR`。其下不属 `1000` 的子目录在「添加工作空间」里显示为不可写。
7. 改属主由一次性辅助容器完成（同一镜像，`--user 0:0 --network none`，只挂这一个目录），只改目录本身，不递归。

主机服务从环境变量 `PF_STATION_WORKSPACE_HOST` 得知工作空间目录在宿主机上的规范路径，界面据此显示「主机位置」。安装用户不是 UID `1000` 时，在宿主机上直接编辑工作空间需要 sudo 或把用户加入 GID `1000` 的组。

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

风险：HTTP 明文传输密钥和登录 Cookie，只适合内网或 VPN。

### 重装、停机与故障

- Compose 项目名为 `pf-station-` 加 `--data-dir` 规范路径的 SHA-256 前 24 位。用同一个 `--data-dir` 重跑会复用项目和两个目录，只重建配置有变化的容器；移动或改名数据目录会得到新项目。安装器用目录锁拒绝并发安装。
- 安装配置在 `<data-dir>/.pf-station/`（`0700`），包括 `compose.linux.yaml`、`Caddyfile.linux` 和生成的 `install.override.yaml`（端口、两个目录的绑定、`PF_STATION_WORKSPACE_HOST` 和资源上限，均为 `0600`），不含密钥。密钥经容器环境传入，能查看容器配置的用户可以读取它。
- 安装器在 `/api/web-auth` 健康检查通过后报告成功，并输出 `Data directory:` 和 `Workspace directory:` 两行，最后一行是 `Resources:`。失败时返回非零，两个目录原样保留，纠正后用同一命令重跑。从 HTTPS 改为 HTTP 时先移除 Caddy 容器，保留其 CA 卷。
- 停机用 `docker stop`（`stop_grace_period` 为 90 秒），恢复时重跑安装命令。备份时保存两个目录（数据目录含密钥）和 Caddy 的 CA 卷。

```bash
docker ps -a --filter "label=com.docker.compose.project=$project"
docker inspect --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$container"
```

### 迁移

v0.3.0 开发版的安装把主机数据放在 Compose 卷 `<项目>_state` 和 `<项目>_workspace` 里，用 `--mount /源:/workspace/NAME:ro|rw` 挂宿主机目录。用新安装器、**同一个 `--data-dir`** 重跑即迁移，容器内路径不变：

1. 前检，全部通过才动手：旧 station 容器的每个 `--mount` 源须已经是 `<workspace-dir>/NAME`（或已被移走、而 `<workspace-dir>/NAME` 已在）；`workspace` 卷里的一级名称不能与工作空间目录里已有的重名（旧挂载点留下的空目录不算）；磁盘空间够复制。不满足时停下并说明，例如逐条打印 `mv -T -- /旧源 <workspace-dir>/NAME`，源都在同一个上级目录且名字相同时，提示改用 `--workspace-dir 该上级目录`。
2. 停旧 station 容器，用一次性辅助容器（同一镜像，root，`--network none`，旧卷只读）复制：`state` 卷到 `<data-dir>/station.migrating`，`workspace` 卷的条目到 `<workspace-dir>/.polyforge-migrating/`。不复制套接字。逐项比较类型、大小、权限、属主、链接目标和文件 SHA-256，一致后才改名为 `station` 和各工作空间。
3. 写 `.pf-station/migrated.json`，以两个目录启动。旧卷一律保留，成功后打印 `docker volume rm <项目>_state <项目>_workspace`，确认主机正常后自行删除。

中断（Ctrl-C、断电、进程被杀）后重跑同一条命令即可：已改名的步骤跳过，未完成的副本删掉重做。只杀掉安装器进程时，它的 Docker 客户端和辅助容器继续运行并占着目录锁，重跑会报目录锁被占用，等复制结束再跑；安装器和 Docker 客户端都被杀、辅助容器还在运行时，重跑先等它结束。迁移成功后重跑就是普通重装。原来以 `ro` 挂载的目录不再只读挂载，能否写入取决于属主：不属 UID `1000` 的在「添加工作空间」里显示为不可写。回滚：用旧版安装器和同一个 `--data-dir` 重装，旧卷里是迁移前的数据，迁移之后的新数据不在其中。迁移代码是过渡代码，v0.3.0 正式 tag 发布、且 owner 的机器都迁完之后删除。

### 旧安装

v0.3.0 之前的安装器使用项目名 `pf-ws-<同一哈希>`，带本地 AIHub，并把 `--data-dir` 绑定到容器的 `/root/.local/share/polyforge`。新安装器检测到同一 `--data-dir` 的旧项目，或绑定了该目录的其他 `pf-ws-*` 项目时，不经确认就停止并删除它们的容器、网络和命名卷。删除的卷中有两个装着无法重建的数据：

| 旧卷 | 旧容器路径 | 删除后丢失 |
| --- | --- | --- |
| `<旧项目>_pf-home` | `/root`（整个家目录） | pf 配置 `/root/.config/polyforge/cli.toml`（默认 Cell 及其 AIHub 密钥）、`/root/.ssh` 中的 ssh 密钥、Pi 登录 `/root/.pi/agent`、Claude Code 登录 `/root/.claude` 和 `/root/.claude.json`，以及其他存放在 `/root` 的配置（如 git 配置） |
| `<旧项目>_aihub` | `/var/lib/polyforge/aihub` | 旧本地 AIHub 的 SQLite 库和 git 仓库：用户与密钥、本地项目的工单和记忆 |

另外删除 `components`、`podman-storage` 和 HTTPS 前端的 `caddy-data`（旧 Caddy CA，客户端曾信任的根证书随之失效）。旧的 `workspace` 卷不为空时保留，并提示把其中的工作空间复制进 `--workspace-dir` 后用 `docker volume rm` 删除。任何宿主机路径都不删除：`--data-dir` 中旧安装的 daemon 数据和 `.workstation-install/` 保持原样，可在确认不再需要后自行清理。旧项目的工作空间目录移到 `--workspace-dir` 下即可接回。旧本地 AIHub 的数据不迁移，pf-home 中的内容也不会进入新主机。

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

主机 Bundle（服务、Web 页面、pf、workflows 与 polyforge skill）在容器内更新，与 Mac 相同。维护租约使用安装时的 origin，HTTP 和 HTTPS 安装都可用。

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
./smoke-local.sh --http-remote polyforge-workstation-kiri:amd64
```

第一条用记录命令的 Docker 替身，无需 Docker daemon；替身按挂载把安装器的辅助容器换成宿主机路径直接执行。覆盖生成的 override（两个绑定、`PF_STATION_WORKSPACE_HOST`、资源上限）、origin（HTTP 任意地址、`80`/`443` 省略端口、`--bind`）、各类拒绝（路径规则、目录重叠、`--mount`、非 UID `1000` 的非空工作空间目录、`--cpus`/`--memory` 的格式与范围）、资源上限（70% 默认值与取整、给定值与单位、沿用容器现值）、两个目录的属主、重跑、故障路径和旧安装清理；以 root 运行时还覆盖卷迁移（绑定前检、重名、空间不足、复制校验、中断续做、幂等重跑、旧卷保留）。第二条另用本机 Compose 渲染配置。后三条在本机 Docker 上用缓存的 `linux/amd64` 镜像安装，检查 `/app/`、登录、跨源拒绝、`HOME`、两个目录（属主、双向读写、`PF_STATION_WORKSPACE_HOST`、数据目录上的套接字）、Bundle 检查、重复安装不替换容器和重建后数据保留，以及容器 `HostConfig` 的 `NanoCpus`、`Memory`、`MemorySwap`（默认 70%、`docker update` 后重装沿用、给定值）；HTTPS 还检查 Caddy CA 与端口发布。`--http-remote` 用非回环主机名走 HTTP（`--bind 127.0.0.1`），需要接受任意地址 HTTP 的主机服务。测试使用独立项目、临时目录和回环端口，结束后清理。可用 `TMPDIR` 指定临时目录，`SMOKE_PORT` 指定端口。绑定源按 Docker 守护进程看到的路径解析，在容器里运行冒烟、守护进程看不到本机 `/tmp` 时，`TMPDIR` 要指向两边共享的目录。

### 安装包

```bash
./package-installer.sh v0.3.0-dev.19 /path/to/output
```

生成 `polyforge-host-installer-v0.3.0-dev.19.tar.gz` 和同名 `.sha256`。包内只有顶层目录 `polyforge-host-installer/`（客户端的安装命令依赖这个名字），含 `install-workstation.sh`、`compose.linux.yaml`、`Caddyfile.linux` 和一份简短的 README。条目排序，属主、权限和时间固定（`SOURCE_DATE_EPOCH`，默认 0），同样的输入得到同样的字节。脚本只生成，不发布。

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
