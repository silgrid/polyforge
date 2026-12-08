# Polyforge 主机 v0.3.0

Mac 和 Linux 使用同一个主机镜像（本目录名仍为 `workstation/`）：先用 `workstation/kiri/base/Containerfile` 构建基础镜像 B（每个 level 构建一次），再用 `workstation/kiri/Containerfile` 在 B 上叠加 stage 0（`boot/bootloader.mjs`）、启动脚本、`segfetch.mjs`、`channel.json` 和 `base.json`。镜像不带 Bundle（stage 0 第 2 版起无种子，[契约附录 B](boot/CONTRACT.md)）：空卷首启时 stage 0 从频道下载并验签最新 Bundle（含 `pf` 与 stage 1，`launcher/`），所以首次启动需要联网。Mac 由 Kiri 以 `linux/arm64` 运行（见 [Kiri 本机主机镜像](kiri/README.md)；dev.31 起镜像不随 Mac 应用，应用从分发频道的 `base/arm64` 下载），Linux 由本目录的 `install-workstation.sh` 以 `linux/amd64` 运行。构建参数和 `pf` 制品要求见 Kiri 说明，Linux 版本把平台换成 `linux/amd64`。

## 持久化与 harness

主机只以 root 运行，Linux 和 Mac 都是（rc.1 起，polyforge#321，见「[主机用户](#主机用户)」），`HOME` 是 `/root`。两者的主机容器都以特权方式启动（dev.31，见「[容器引擎](#容器引擎)」）。Linux 安装把两个宿主机目录绑定进容器，不再使用 `state`、`workspace` 两个命名卷；`station/` 里的 `home/` 另外绑定到 `/root`：

| 宿主机目录 | 容器路径 | 内容 |
| --- | --- | --- |
| 数据目录 `--data-dir` 下的 `station/` | `/var/lib/polyforge/station` | 组件版本（`components/`）、pf 配置（`polyforge-config/`）、pf daemon 数据（`polyforge-data/`）、内置 AIHub（`aihub/`，见「[内置 AIHub](#内置-aihub)」）、对外访问（`tailscale/`，见「[对外访问](#对外访问)」）、容器引擎（`containers/`，见「[容器引擎](#容器引擎)」）、系统软件包清单（`system-packages.json`，见「[系统软件包](#系统软件包)」）、会话与主机数据，以及主机用户的家目录 `home/`（含 Pi、Claude Code 的登录） |
| 工作空间目录 `--workspace-dir` | `/workspace` | 工作空间根目录，每个一级子目录是一个工作空间 |
| `station/home`（上一行 `station/` 里的同一个目录） | `/root`（`HOME`），同时仍是 `/var/lib/polyforge/station/home` | 主机的家目录：Pi、Claude Code 的登录，pf 的 `~` 配置，git、ssh 的状态，`~/.local` 里装的工具 |

数据目录的 `.pf-station/` 放安装配置，不进容器。`station/` 和 `station/home` 属 root、权限 `0700`，其中有密钥，备份时按密钥对待。容器内路径与旧版本相同，会话、pf 映射和 `~/.claude*` 都不需要改写。

镜像把 `HOME` 设为 `/var/lib/polyforge/station/home`，`PATH` 末尾包含 `/var/lib/polyforge/station/home/.local/bin`，mise 的四个目录也写这个字面路径（基础镜像不变，自检照旧核对）。主机长期运行的两种方式（Linux 安装器写的 `install.override.yaml`、Mac 的 `kiri/start.mjs`）都把 `station/home` 绑定到 `/root`、设 `HOME=/root`，挂载和 `HOME` 写在同一处；入口 `enter-station.sh` 把 root 的 passwd 家目录改成 `HOME`（已经是就不改）。所以 `~` 是 `/root`，旧路径照样有效：两条路径是同一个目录（同一个 inode），已经记着旧路径的配置、`PATH` 末尾那一项、mise 的目录都不用改写，写在任何一边的文件另一边都看得到。只有 `home/` 绑到 `/root`，`station/` 的其余内容（AIHub、容器引擎、组件）不进 `~`。绑定的源目录必须存在：安装器和 `start.mjs` 在建容器前以 `0700` 建好 `station/home`（是符号链接时拒绝），缺了它容器起不来，不会出现空的 `/root`。npm 的全局前缀是 `~/.local`，`npm i -g` 装进 `HOME`。服务、浏览器终端、pf daemon 和工单步骤使用同一个 `HOME`，git、ssh 和 harness 状态随数据目录保留，换镜像、重建容器都不丢。

镜像不预装 Pi 和 Claude Code。设置页的「安装 / 更新」把它们正常安装到 npm 前缀 `~/.local`，可执行文件在 `~/.local/bin`，daemon 从 `PATH` 找到它们。配置使用默认位置 `~/.pi/agent`、`~/.claude` 和 Claude Code 的主状态文件 `~/.claude.json`。从旧镜像升级时，启动脚本只在默认位置不存在时把旧目录 `<state>/pi`、`<state>/claude` 移过去一次，并把旧目录中的 `.claude.json` 移到 `~/.claude.json`；旧的 `<state>/harnesses` 不迁移，需要在设置页重新安装。迁移细节见 [Kiri 启动脚本](kiri/README.md#启动脚本)。

## Linux 安装

在目标 Linux amd64 机器上，从安装包解开的目录 `polyforge-host-installer/` 运行（`package-installer.sh` 生成，见下文「安装包」）：其中有 `install-workstation.sh`、`compose.linux.yaml`、`Caddyfile.linux`、`segfetch.sh`、`image.json` 和 `channel.json`。需要 Bash、GNU Coreutils、`flock`、`curl`、能访问本机 `/var/run/docker.sock` 的 Docker CLI（Docker Engine 23 或更新）和 Docker Compose v2。以 root 运行（或经 `sudo`）：主机只以 root 运行，见「[主机用户](#主机用户)」。主机镜像由安装包的 `image.json` 按 sha256 钉住，见「[主机镜像](#主机镜像)」。

主页只提供应用，不给主机安装命令。手工安装时从下载站的 installer 目录取安装包，先按同目录频道签名清单 `installer/manifest.json`（base64 的 `payload` 是含 `file`、`sha256` 的 JSON）核对 sha256，再解包运行（plan-distribution v2 §3.1、§4.2）：

```bash
curl -fsSLo pfi.tgz https://dl.polyforge.silgrid.ai/channels/dev/installer/polyforge-host-installer-v0.3.0-dev.26.tar.gz \
  && echo '<sha256>  pfi.tgz' | sha256sum -c && tar -xzf pfi.tgz && cd polyforge-host-installer
set +x
read -rsp '主机密钥: ' ws_key
printf '\n' >&2
printf '%s\n' "$ws_key" | ./install-workstation.sh \
  --scheme https --host office.example.com --port 8443 \
  --data-dir ~/polyforge/data --workspace-dir ~/polyforge/workspace --key-stdin
unset ws_key
```

已装好的主机用新安装包升级（见「[升级与回退](#升级与回退)」）：

```bash
printf '%s\n' "$ws_key" | ./install-workstation.sh --upgrade --data-dir ~/polyforge/data --key-stdin
```

| 参数 | 用途 |
| --- | --- |
| `--scheme https\|http` | HTTPS 由 Caddy 发布并转发到主机服务；发布在非回环地址上的主机只能用 HTTPS。HTTP 由主机服务直接发布，只用于回环地址（绑定地址在 `127.0.0.0/8` 内或为 `::1`），其他绑定地址报错（见「HTTPS 与外层代理」）。 |
| `--host HOST`、`--port PORT` | 浏览器访问的域名、IPv4 地址或 IPv6 地址（不带协议和端口；IPv6 的方括号可带可不带，按浏览器的写法规整为小写、压缩的形式，不接受 zone 和内嵌 IPv4），以及宿主机端口（1–65535）。主机的 origin 为 `scheme://HOST[:PORT]`，IPv6 写在方括号里（`https://[2001:db8::1]:8443`），HTTP 的 `80` 和 HTTPS 的 `443` 省略端口。 |
| `--preview-port PORT` | 主机的预览端口（见下文「网页标签与预览端口」）：默认 `--port` 为 443 时是 8443，其余是 `--port`＋1；不能等于 `--port` 和协议的默认端口。与 `--port` 发布在同一地址上。`--upgrade` 不给时沿用上一次的，上一次没有就取默认。 |
| `--bind IP` | 发布端口的宿主机监听地址（IPv4 或 IPv6），HTTP 和 HTTPS 都适用。默认 `localhost`、`*.localhost` 绑定 `127.0.0.1`，`127.0.0.0/8` 字面量和 `::1` 绑定该地址，其余 IPv6 `--host` 绑定 `::`（所有 IPv6 接口），其余绑定 `0.0.0.0`。外层代理在同一台机器时可用 `--bind 127.0.0.1`。 |
| `--data-dir /PATH` | 必填，数据目录。`station/` 挂到容器的 `/var/lib/polyforge/station`，`.pf-station/` 放安装配置和目录锁。Compose 项目名由它的规范路径决定，重装、升级或迁移已有主机时必须沿用原来的值。 |
| `--workspace-dir /PATH` | 必填，工作空间目录，整个挂到容器的 `/workspace`。 |
| `--key KEY` 或 `--key-stdin` | 主机登录密钥。手动执行时用 `--key-stdin` 读取一行，避免进入 shell 历史和进程参数。 |
| `--upgrade` | 不带值。协议、主机名、端口、绑定地址和工作空间目录沿用 `--data-dir` 里上一次安装的值，不能再给 `--scheme`、`--host`、`--port`、`--bind`、`--workspace-dir`、`--image`；`--preview-port`、`--cpus`、`--memory`、`--aihub`、`--aihub-owner` 照常可用。上一次是绑定在非回环地址上的 HTTP 安装时改为同主机、同端口的 HTTPS。见「升级与回退」。 |
| `--image REF` | 用 Docker 里已有的一个镜像代替 `image.json` 钉住的主机镜像（冒烟测试用），引用须带显式标签或 `@sha256:…`。从不拉取，按解析出的镜像 ID 启动。 |
| `--offline` | 不联网：主机镜像（HTTPS 还有 Caddy 镜像）只取 Docker 里已有的，或安装器旁边的同名文件。 |
| `--cpus N` | 主机容器的 CPU 上限，整数核，1 到服务器核数。不传时见下文「资源上限」。 |
| `--memory MIB` | 主机容器的内存上限，单位 MiB，也可写 `6144m`、`6g`；不小于 `2048` MiB，不超过服务器内存。不传时见下文「资源上限」。 |
| `--aihub` | 不带值。主机启动后同时启动内置 AIHub（见下文「内置 AIHub」）。不传时保持现状：已启动的继续运行，未启动的不启动，和 `--cpus`、`--memory` 不传即沿用一样。 |
| `--aihub-owner NAME` | 内置 AIHub 第一次启动时建的管理员的显示名：不能为空白，不含控制字符，最多 256 字节。默认是 `root`（主机的登录名）。SSH 安装传这台 Mac 的账户全名。重跑时不传，就沿用上次安装给过的显示名（与上次的登录名不同才算给过），override 不变，Compose 不会因此重建容器、打断会话。 |

`--mount` 已删除，出现时安装器报错并指向下文「迁移」。`--version` 随 ghcr 一起删除，镜像由安装包的 `image.json` 决定。

### 主机镜像

安装包的 `image.json` 钉住两个镜像：`base` 是主机镜像（`polyforge-base-<版本>-amd64.tar.zst`，基础镜像 B 加两级启动器的 stage 0，不带 Bundle），`caddy` 是 HTTPS 前端（`docker save` 出来的 Caddy 官方镜像）。每项有文件名、`size`、`sha256`、`rawSize`、`imageId`（镜像配置的 digest）和 `manifestDigest`；`base` 另有 `version`、`level`，`caddy` 另有审计用的 `source`。`image.json` 随安装包本身受信：主页和客户端从签名的 installer 清单取安装包的 sha256，安装命令先核对它，所以服务器上不需要签名工具。安装器只接受 `package-installer.sh` 写出的那一种格式。

安装器对每个要用的镜像（HTTP 只要主机镜像，HTTPS 加上 Caddy）：

1. Docker 里已有 `imageId` 或 `manifestDigest` 对应的镜像就直接用。经典镜像存储按配置 digest 报镜像 ID，containerd 镜像存储（Docker 29 新装的默认值）按 manifest digest 报，两个钉值任一命中即可。
2. 否则安装器旁边有同名文件时用它（离线安装包：把两个 `.tar.zst` 和安装器放在一起），先核对 size 和 sha256。
3. 否则（`--offline` 时报错）用 `segfetch.sh` 从 `channel.json` 的下载源取 `<源><root>/base/amd64/<文件>`（Caddy 是 `deps/amd64/`）：10 条 HTTP/1.1 连接分段下载，下到 `<data-dir>/.pf-station/downloads/`，按 sha256 核对整个文件；下载中断（包括 Ctrl-C）后重跑同一条命令接着下。只接受 https 源；4xx（408、429 除外）不重试。磁盘至少要有文件大小两倍的空间（分段和拼好的文件同时存在）。
4. `docker load`（zstd 压缩的 tar，Docker Engine 23 起能直接载入；更早的 Docker 在动手前就以中文原因退出），载入后再按钉值找到它，核对 `linux/amd64`（主机镜像还要核对入口 `enter-station.sh`），删掉下载的文件。
5. 打标签 `polyforge-base:<版本>`、`polyforge-caddy:<Caddy 标签>`。`docker load` 不保留 repo digest，所以 Compose 按镜像 ID 引用：主机镜像经 `WORKSTATION_IMAGE`，Caddy 写进 `install.override.yaml` 的 `caddy.image`，`compose.linux.yaml` 不再写 Docker Hub 的引用，也从不拉取。

`<data-dir>/.pf-station/host-image.json` 记录主机镜像和 Caddy 镜像各自的当前和上一个 ID：`{"schema":1,"base":{"current":…,"previous":…},"caddy":{"current":…,"previous":…}}`。安装或回退结束时删掉 `polyforge-base`、`polyforge-caddy` 两个仓库里其余的镜像，以及记录里不再保留的镜像（例如老安装器从 ghcr 拉的镜像），但从不删任何容器（不论哪个项目）正在用的镜像。输出 `Removed N older image(s) this host no longer keeps: …`。同一台服务器上装了多个主机时，别的主机记录的镜像（当前和上一个）也保留：安装器从每个别的 `pf-station-*` 项目的容器读它的 Compose 目录（label `com.docker.compose.project.working_dir`，即那台主机的 `<data-dir>/.pf-station/`），取其中 `host-image.json` 记录的 ID。某台主机的 `host-image.json` 读不了（例如另一个用户装的、目录是 `0700`）时，这次一个镜像也不删，输出 `Kept every older image: cannot read the host-image.json of another host on this server (<目录>).`。

### 升级与回退

用新安装包运行 `--upgrade`（或带全部参数重跑，效果相同）：取镜像同上，然后：

1. 记下本项目 station 容器（没有就取 `host-image.json`）的镜像，以及 `station/components/selection.json` 里当前的 Bundle release（C0）。老镜像没有两级启动器也能读，格式自 dev.22 起不变。
2. `compose up -d station`，再等健康：在容器里以 root 运行 stage 0 的 `bundle.mjs status`（`boot/CONTRACT.md` I1.18.1），`live`、`state` 为 `running` 且当前 release `ready` 才算健康。最多等 300 秒；`state` 为 `trial`（新镜像的种子 Bundle 正在试运行，含 AIHub 迁移）时顺延到从开始算起 2000 秒；`hold`（崩溃循环）或容器停止、反复重启时立即判失败。HTTPS 随后再起 Caddy（Compose 健康检查，180 秒）。健康后输出 `Bundle: <版本> (the image carries <种子版本>)`。
3. 不健康且有不同的上一个镜像时回退：停掉新容器；`selection.json` 当前的 release（C1）已不是 C0（dev.22–25 的旧卷经新镜像的 stage 0 换成了从频道下载的 Bundle，附录 B3）时，用新镜像离线运行 `bundle.mjs revert --expect-current C1 --to C0`（`--network none`，以主机用户，只挂 `station/`），输出 `Bundle revert: reverted|refused <原因>|failed <原因>`；然后按 ID 用上一个主机镜像（和 Caddy 镜像）再起，过 Compose 的健康检查。成功时最后一行是 `install-workstation: the new host image <ID> did not start (<原因>); the host runs the previous image <ID> again. The new image stays for a retry.`，**退出码 10**；新镜像保留为「上一个」，重跑时不必再下载。上一个镜像也起不来时以退出码 1 失败。没有不同的上一个镜像时，不健康就以退出码 1 失败，主机原样留着（容器、配置、数据都不动），新装的主机由 stage 0 自己退避重试；只有新装主机的 Caddy 在端口检查之后仍起不来（`front-start-failed`）时先撤掉，见「同一台服务器上的多台主机」的「检查之后仍失败」。新装主机没有可回的镜像。首启下载被代理拒绝（`download-proxy-refused`、`download-proxy-invalid`）时健康门立即以 `first-start-needs-network` 失败，不等满 300 秒（见「代理」）。原因码：`compose-up-failed`、`health-timeout`、`bundle-hold`、`container-stopped`、`front-start-failed`。
   起上一个镜像时 override 不写 `HOME: /root` 和 `station/home` 到 `/root` 的绑定（`PF_STATION_USER=0:0`、`IS_SANDBOX=1` 照写）：上一个镜像可能是 dev.31 的，它的 station 见到状态目录外的 `HOME` 就当作镜像过旧、锁住设置；镜像自己的 `HOME` 就是同一个目录。下一次成功的安装或 `--upgrade` 再写回。
4. `--upgrade` 的设置来源：origin（协议、主机名、端口）在 `.pf-station/origin`（每次安装都写）；这个文件出现之前装的主机，从 station 容器的环境变量里只取 `PF_STATION_ORIGIN`（不碰旁边的密钥）。绑定地址和工作空间目录取自 `install.override.yaml`。资源上限照常沿用容器现值。密钥不落盘，所以仍要 `--key-stdin`。
5. 自动改为 HTTPS：上一次安装是 HTTP、绑定地址又不是回环地址（dev.31 之前的安装器允许这样装）时，`--upgrade` 改用 HTTPS：同主机、同端口（`http://h:8080` → `https://h:8080`，`http://h` → `https://h:80`），由 Caddy 发布该端口，station 不再直接发布；先输出 `Moving the host from <旧 origin> to <新 origin>: a host published on <绑定地址> is HTTPS only (Caddy in front).`。两个目录、会话、内置 AIHub、主机密钥和登录 Cookie 都原样保留，变的只有地址；回到上一个镜像（退出码 10）时也留在 HTTPS。访问方要信任 Caddy 的内部 CA：Mac 应用经 SSH 升级镜像后自动取回 CA、改好保存的地址并重连（[apps/client/README.md](../client/README.md)「远程主机自动改用 HTTPS」）；浏览器见「HTTPS 与外层代理」。绑定回环地址的 HTTP 安装保持 HTTP。

老安装器（ghcr 镜像，dev.22–25）装的主机直接用新安装包 `--upgrade` 即可接管：数据目录布局相同，首次 M 启动由 stage 0 接管卷上的老 release（`boot/CONTRACT.md` I1.17）。

### 资源上限

安装器把 CPU 和内存上限写进 `install.override.yaml` 的 station 段（`cpus`、`mem_limit`、`memswap_limit`）。服务器的核数和内存总量取自 `docker info`（`NCPU`、`MemTotal`，后者与 `/proc/meminfo` 的 MemTotal 相同）。`--cpus`、`--memory` 各自独立，没有传的那一项按顺序取：

1. 本数据目录的主机容器已有上限（例如装好后用 `docker update` 调过；Mac 应用里远程主机的「资源上限」设置也是这样改的，见 [client 说明](../client/README.md)）时，沿用现值，重装和升级都不会把它冲掉。CPU 按 0.01 核取整，超过服务器核数时按核数。
2. 否则取服务器的 70%，向下取整：CPU 至少 1 核；内存先换算成整 MiB 再乘 0.7，至少 `2048` MiB（服务器内存不足 2048 MiB 时，这个上限实际不起作用）。

内存是硬上限，swap 上限与它相同，容器不会额外使用 swap。容器内存用满时，内核会结束容器内占用内存最多的进程，通常是正在运行的会话（Harness 进程），这一轮随之中断。上限设得太低时会话会反复被结束，此时调高内存。

参数不合法或超出服务器总量时，安装器在改动任何东西之前退出，并输出中文原因，例如 `install-workstation: CPU 上限须为 1 到 8 之间的整数。`。安装成功时最后一行是 `Resources: cpus=N memory=Mm`（`M` 单位为 MiB）。

装好后调整不用重装，立即生效、不重启容器。`--memory-swap` 要与 `--memory` 取相同的值：

```bash
station=$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=station)
docker update --cpus 4 --memory 8g --memory-swap 8g "$station"
```

之后不带参数重装时沿用这组值。因为配置变了，这次重装会按这组值重建一次容器。

### 内置 AIHub

主机容器里可以运行一个只给本主机用的 AIHub（`pf aihub`，只监听容器内的 `127.0.0.1:8420`，容器外连不到）。在 pf 里它是 `default` Cell，界面上叫「内置 AIHub」。由 Bundle 启动器监管，与 daemon、主机服务并列。Linux 主机默认不启动。

- 启动：安装时带 `--aihub`，或以后在设置页启动。带 `--aihub` 时，安装器在健康检查通过后执行 `docker exec --user 0:0 <station> node /opt/polyforge/bootstrap/bundle.mjs aihub start`，再输出 `AIHub: running` 或 `AIHub: failed <代码>`，这一行紧挨在最后一行 `Resources:` 之前。代码取自启动器 stderr 的最后一行；如果最后一行不是固定代码，或者找不到 station 容器，就记为 `aihub-start-failed`。内置 AIHub 启动失败不算安装失败：主机照常可用，可以之后在设置页重试。
- 不带 `--aihub` 时，安装器不碰内置 AIHub。开关状态由启动器保存在 `station/aihub/state.json` 里，重装和升级都沿用；停止也不删数据。
- 管理员：内置 AIHub 第一次启动时创建。显示名取 `--aihub-owner`，默认是登录名 `root`；重跑不带 `--aihub-owner` 时沿用上次给过的显示名。安装器把显示名和登录名分别写进 `install.override.yaml` 的 `PF_STATION_OWNER_NAME` 和 `PF_STATION_OWNER_LOGIN`。管理员建好之后再改这两个值不会影响他（显示名可以用 `pf users patch` 改）。安装器还写入 `PF_STATION_STATE_HOST`，即 `station/` 在宿主机上的路径，设置页据此显示数据位置。Linux 上不写 `PF_STATION_AIHUB_DEFAULT`，所以容器第一次启动时内置 AIHub 是关的。
- 数据在 `<data-dir>/station/aihub/`：`data/` 是 AIHub 的数据库和 git 仓库，`snapshots/` 是升级前拍的快照，`quarantine/` 是恢复、回退、升级失败或删除时挪开的旧数据（从不自动删除，只能在设置页清空），`trash/` 是正在清空的条目。
- 设置 → AIHub → 内置 AIHub 的「详情」页签末尾「危险操作」（dev.31）：「从快照恢复…」（选一份快照；当前数据挪进隔离区，快照之后写入的内容不在恢复后的数据里；有工单在跑时拒绝）、「删除数据…」（项目、工单、记忆和快照全部挪进隔离区，之后是同一管理员的空 AIHub；原来运行就在空库上重启，停着就继续停）、「清空隔离区…」（永久删除）。删除和清空要输入页面显示的主机名。隔离区那一行有「知道了」和「清理…」。
- 非正常停止后的检查：内置 AIHub 被 kill -9、崩溃或主机断电后，下次启动前启动器先跑 `pf aihub check`（SQLite 的 quick_check，最多 10 分钟）。查出损坏就保持停止（`aihub-integrity-failed`），设置页直接给「从快照恢复…」（没有快照时给「删除数据…」）；不自动恢复，也没有「仍然启动」。超过 10 分钟照常启动并给一行提示。正常停止的启动不检查。
- 密钥被拒时自动重发：每次启动后和运行中每 10 分钟，启动器经主机的 pf 套接字以 `default` Cell 查一次身份；内置 AIHub 拒绝这把 key（401）时，停下它、用同一管理员重发同名 key 并重新绑定。一天最多 3 次、两次至少隔 10 分钟；仍被拒就显示「故障」（`aihub-key-rejected`），停止再启动会重新计数。key 只在 `cli.toml` 和临时的 `.issue/key`（0600），不进日志。
- 换了 key 而主机上还有停着的 job（等答复、暂停）时（dev.31）：重发或删除数据之后，内置 AIHub 已经拒绝旧 key，主机在几秒内改用新 key，不再等这些 job 结束。重发时库没变，job 照常继续，等答复的照样可以答复。删除数据之后，这些 job 的工单在新库里不存在：主机把它们从 job 列表里去掉（本地 job 释放；胶囊改名为 `<胶囊>.quarantined.<时间>` 留在原处，内容不删；不向 AIHub 发任何请求，也不重试），主机日志写一行 `has no work item <工单>`，该工单的事件日志记一条 `work_item_gone`。
- 不换 key、AIHub 却没有了某个 job 的工单时（rc.1，polyforge#305）：例如内置 AIHub 恢复到较早的备份（备份之后建的工单不在了），或这把 key 已经读不到那个项目。主机照上面的方式释放这个 job：从 job 列表去掉、胶囊改名隔离、日志写 `has no work item <工单>`、事件日志记 `work_item_gone`（`pf watch <wi_…> --once` 看得到），它占的并发名额随即空出。发现的时机：下次主机启动时；暂停中的 job，以及收尾被 AIHub 拒绝而停住的 job，30 秒内的会话校验就会发现。以前这种 job 会一直停在 end_pending，占着名额，`pf cancel` 回 409，每次重启都再停一次。

备份（其余数据见下文「重装、停机与故障」）：

- 最简单：先 `docker stop` 主机容器，复制整个数据目录，再重跑安装命令启动。
- 在线备份（内置 AIHub 运行中）：`docker exec "$station" pf backup` 只备份数据库：经 `default` Cell 请内置 AIHub 用 `VACUUM INTO` 写一份一致的副本 `station/aihub/data/backups/aihub-<UTC>.db`，只留最新 3 份（dev.31 在真实主机上核对过：容器的默认用户执行即可，输出 `snapshot written: aihub-<UTC>.db`）。之后再复制同目录下的 `git/`。删除数据时 `backups/` 随 `data/` 一起进隔离区。
- 不要直接复制运行中的 `aihub.db`：数据库开着 WAL，复制出来的文件可能是撕裂的。`snapshots/` 不必备份。

从快照恢复（dev.31 起设置页「危险操作」里就有，下面是主机终端里的同一件事）：

- 快照由启动器拍，在 `station/aihub/snapshots/`：升级 Bundle 前拍 `<UTC>-<旧版本>-to-<新版本>`，在 Bundle 切换之外迁移数据前拍 `<UTC>-enable-<版本>`；升级提交或迁移成功后只留最新两份。
- 恢复也由启动器做，不必先停内置 AIHub：`default` Cell 还有待办或运行中的工单时拒绝；否则停下内置 AIHub，把当前的库移到 `station/aihub/quarantine/<UTC>-before-<快照名>/`（不删除），换回快照。内置 AIHub 原本开着就接着启动（快照比当前版本旧时先迁移），原本关着就保持关。

在服务器上（Linux 主机）：

```bash
project=pf-station-替换为安装输出的项目名
station=$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=station)
docker exec "$station" node /opt/polyforge/bootstrap/bundle.mjs aihub status
docker exec "$station" node /opt/polyforge/bootstrap/bundle.mjs aihub restore <快照名>
docker exec "$station" node /opt/polyforge/bootstrap/bundle.mjs aihub delete
docker exec "$station" node /opt/polyforge/bootstrap/bundle.mjs aihub purge <隔离区条目>...
```

- 两条命令以 root 执行（主机用户就是 root，见「主机用户」），都在 stdout 输出一行状态 JSON。`aihub status` 的 `snapshots` 列出可用快照 `[{name, createdAt, kind, from?, to?}]`（`kind` 为 `upgrade` 或 `enable`），`<快照名>` 填其中一个 `name`；数据库未通过完整性检查时选最新一份。
- 恢复成功退出 0，输出的就是恢复后的状态：`state` 为 `running`（原本开着）或 `stopped`（原本关着），`aside` 是这次挪开的条目（`<UTC>-before-<快照名>`，同一秒已有同名时是 `<UTC>-2-before-…`），`quarantine` 里多了它。以后随时可用 `aihub status` 再看。`aihub delete` 同样输出状态和 `aside`（`<UTC>-deleted`）；`aihub purge` 收 1–20 个 `quarantine` 里的名字，永久删除。
- 失败退出 1，stderr 最后一行是原因码：`aihub-busy`（前一行是 `{"running":n,"pending":m}`，等这些工单结束再试）；`daemon-idle-unconfirmed`（读不到引擎状态，稍后再试）；`aihub-snapshot-invalid`（没有这份快照或它不完整）；`aihub-snapshot-newer`（这份快照来自更高版本，当前 pf 读不了，数据未改动）；`aihub-snapshot-space`（磁盘放不下恢复，数据未改动）；`aihub-restore-failed`（pf 在动数据之前失败，数据未改动，看 `station/aihub/aihub.log`）；`aihub-quarantine-invalid`（purge 的名字不是隔离区条目）；`aihub-delete-unfinished`（删除的改名没做完，内置 AIHub 保持停止；已挪走的部分在 `quarantine/<UTC>-deleted.partial/`，下次 `aihub start` 先把删除做完）；`operation-in-progress`（另一项启停或更新还在进行）；`restart-required`（上一次更新还没恢复完，先重启主机，见「重装、停机与故障」）；`aihub-restore-required`（恢复没做完，内置 AIHub 保持停止，数据保留未动；`station/aihub/restore.json` 记着这次恢复，内置 AIHub 下次启动前，启动器用同一快照把它续完）。

从隔离区手工找回数据（设置页没有这个入口，OD-AR D-7）：隔离区的每个条目都是一个完整的数据目录（删除的条目里是 `data/` 和 `snapshots/`）。在服务器上：

```bash
docker exec "$station" node /opt/polyforge/bootstrap/bundle.mjs aihub stop
docker exec "$station" node /opt/polyforge/bootstrap/bundle.mjs aihub status   # 记下 quarantine 里要找回的名字
# 把当前 data/ 挪开（不要删），再把条目换回来；删除的条目用 <名字>/data，其余条目就是 <名字> 本身
docker exec "$station" sh -c 'cd /var/lib/polyforge/station/aihub && mv data quarantine/$(date -u +%Y%m%dT%H%M%SZ)-before-manual && mv quarantine/<名字>/data data'
docker exec "$station" node /opt/polyforge/bootstrap/bundle.mjs aihub start
```

- 只在内置 AIHub 停着时换目录；`start` 会照常检查 schema（数据比当前 pf 旧就先迁移，比当前 pf 新就拒绝 `aihub-schema-newer`）。管理员要和 `state.json` 记的是同一个用户 id（同一台主机删除出来的条目都是），否则启动报 `aihub-identity-mismatch`。
- dev.31 删除过数据之后回退到 dev.30：dev.31 带 dev.30 不认识的 `deploy/sql` 版本（v0.3.1），删除前的库和删除后的空库都已是这个版本，升级前拍的快照又随删除进了 `quarantine/<UTC>-deleted/snapshots/`。所以内置 AIHub **开着**时在线回退直接被拒（`revert-no-snapshot`，什么都不改）；**停着**时回退能成功，但在 dev.30 上启动内置 AIHub 会拒绝（`aihub-schema-newer`）。只把隔离区里的 `data/` 换回来也不行：它同样是 v0.3.1。要回到 dev.30 并带上升级前那一刻的数据，先在 dev.31 上 `aihub stop`，回退，然后在 dev.30 上把快照挪回、去掉默认 Cell 里删除时签发的 key（快照里没有它）、恢复并启动——dev.30 启动时为同一管理员重发一把 key 并绑定（按 dev.30 启动器读码，未在真主机上演练）：

  ```bash
  docker exec --user <主机用户 UID:GID> "$station" sh -c 'cd /var/lib/polyforge/station/aihub && mkdir -p snapshots && mv quarantine/<UTC>-deleted/snapshots/<UTC>-<dev.30 版本>-to-<dev.31 版本> snapshots/'
  docker exec --user <主机用户 UID:GID> "$station" pf config unset api_key
  docker exec "$station" node /opt/polyforge/bootstrap/bundle.mjs aihub restore <UTC>-<dev.30 版本>-to-<dev.31 版本>
  docker exec "$station" node /opt/polyforge/bootstrap/bundle.mjs aihub start
  ```

  快照之后（升级后到删除前）写的内容不在里面，它们留在隔离区的 `data/` 里，只有 dev.31 读得了。
- 删除被打断（挪完数据、还没建空库时被杀）之后，先让 dev.31 启动一次再回退：dev.31 每次启动先把删除做完，做不完就让内置 AIHub 保持停止（`aihub-delete-unfinished`），绝不在剩下的东西上启动。要是没经过 dev.31 启动就离线回退了：dev.30 看到 hub 开着会自己启动它，在空目录上建一个新 id 的管理员并改写 `state.json`，绑定被拒（`aihub-identity-failed`）；再升回 dev.31 时删除做不完（`data/` 已被 dev.30 新建），内置 AIHub 停在 `aihub-delete-unfinished`。数据不丢——原来的库在 `quarantine/<UTC>-deleted.partial/data/`——但要手工处理：停 hub，把 dev.30 建的 `data/` 挪进隔离区，把 `state.json` 的 `identity.userId` 改回原来的管理员 id（`quarantine/<UTC>-deleted.partial/data/` 里那个库的用户），再 `aihub start`，dev.31 会做完删除并为原管理员建空库。
- dev.31 因 401 重发过 key（删除也会签发新 key）之后再回退 dev.30、且回退恢复了升级前的快照时，快照里没有这把新 key：dev.30 上内置 AIHub 照常运行，但拒绝 `default` Cell 的 key（`AUTH-401`），dev.30 不会自动重发；再升到 dev.31 后第一次启动就会重发恢复，或在 dev.30 上 `pf config unset api_key` 后停止再启动内置 AIHub，让 dev.30 重发。

### 对外访问

设置 › 主机 ›「对外访问」把主机接入你自己的 tailnet（Tailscale 的私有网络）。手机装 Tailscale 并登录同一账号后，用 `https://<主机名>.<tailnet>.ts.net` 打开主机，不需要域名、公网端口或自己的证书。

- **运行方式**：tailscaled 由 Bundle 启动器在容器里以用户态网络运行，不需要 `NET_ADMIN` 或 `/dev/net/tun`。
- **安装**：Tailscale 客户端在第一次打开时从 pkgs.tailscale.com 下载，校验 Tailscale 的签名和 sha256 后装进 `station/tailscale/bin/`，不进 `PATH`。更新由设置页手动触发。
- **主机名**：默认 `polyforge-<服务器名>`。安装器取 `uname -n` 的第一段，转小写，`a-z0-9-` 以外的字符换成 `-`，最长 53 个字符，写进 `install.override.yaml` 的 `PF_STATION_MACHINE_NAME`；取不到时为 `polyforge`。第一次登录前可以在设置页改。主机名和 tailnet 名会写进公开的证书透明日志，不要带个人信息。
- **谁能打开**：默认只有主机登录的那个 Tailscale 账号，设置页可以放宽到 tailnet 的所有成员。主机密码仍是登录门槛。
- **关闭与退出登录**：关闭只停 tailscaled，登录保留，再打开时直接连上；退出登录让这台设备在 Tailscale 上过期。状态在 `station/tailscale/`，重装和升级都沿用。
- **镜像要求**：需要带这项功能的镜像。旧镜像的启动器不认识它，设置页显示「需要更新主机镜像」。
- **计划**：Tailscale 免费的 Personal 计划只限非商业使用。

### 容器引擎

设置 → 主机 → 开发环境 →「容器引擎」打开后，主机里可以运行容器：浏览器终端和 agent（包括工单步骤）直接用 `docker` 和 `docker buildx`。

- **引擎**：Kiri（引擎本体加 Kiri 自带的 docker CLI 和 buildx）。第一次打开时从 Kiri 的 GitHub 发布下载 `kiri_<版本>_<arch>.deb`（0.3.0：amd64 约 58 MB、arm64 约 47 MB），按仓库里钉住的大小和 sha256 校验（`service/container-engine-install.ts`），只取 `kiri`、`kiri-init`、`docker`、`docker-buildx` 四个文件装进 `station/containers/bin/<版本>/`。`~/.local/bin/docker` 和 `~/.docker/cli-plugins/docker-buildx` 是指向那里的符号链接（docker 指向同一目录里的包装脚本 `docker-pf`，见下面「`docker save`」）；那两处已有别的文件时不覆盖。
- **运行方式**：引擎以 root 运行，主机里其余进程也是 root（见「主机用户」）。主机容器以特权方式启动（Linux：`compose.linux.yaml` 的 `privileged: true`；Mac：`start.mjs` 的 `--privileged`）、以 root 进入且设了 `PF_STATION_USER=0:0` 时，入口 `enter-station.sh` 先起镜像里的 `engine-gate.mjs`（root，套接字 `/run/polyforge/engine.sock` 属 root、`0600`），再运行启动脚本。Bundle 启动器把引擎当第五个组件：经这个门运行它，崩溃后退避重启，Bundle 切换时停下、由接下来运行的 release 再起（与 tailscaled 相同）。开关在 `station/containers/engine.json`，只有启动器写。
- **套接字**：引擎在 `/run/kiri/docker.sock`，组是主机用户（root）的组；`/var/run/docker.sock` 指向它（docker CLI、Testcontainers 等的默认位置），不用另配 `DOCKER_HOST`。
- **数据**：镜像层在 `station/containers/lib/`（容器里的 `/var/lib/kiri` 是指向它的链接），镜像与卷在 `station/containers/home/`，都属 root、`0700`；Kiri 不能把数据放在容器自己的 overlay 根上。关闭只停引擎（它运行的容器随之停止），数据保留，再打开即可继续；重装和升级都沿用。引擎的输出在 `station/containers/engine.log`。
- **特权的含义**：`privileged` 让主机容器拿到全部内核能力和设备，容器引擎因此能挂载、建网络和 cgroup。同时，主机容器里的 root，以及能用引擎套接字的主机用户和 agent，都等同于能控制宿主机（Mac 上是 Kiri 的虚拟机）。不开引擎时主机照常运行，特权只是让引擎可用。
- **升级到特权**：已装好的 Linux 主机在下一次重装或 `--upgrade`（含设置页的「升级镜像」）时以新的 `compose.linux.yaml` 重建容器，之后才是特权的；只更新 Bundle 不重建容器，设置页一直显示「主机容器没有以特权方式启动…」。Mac 更新应用后，下一次启动本机就用新参数。安装器把 `station/` 交给 root 时，`station/containers/home` 与 `lib` 不随之改属（引擎的镜像层有自己的属主）。
- **网络**：默认的 bridge 网络（含 `-p` 端口映射）要宿主机内核载入 nftables 的 `nft_masq` 和 `nft_nat`。主机容器里没有 `/lib/modules`，关掉了内核模块自动加载的服务器（`/proc/sys/kernel/modprobe` 为空）也不会按需载入，所以由 Linux 安装器在服务器上处理（见下面「内核模块」）。两个模块都没载入时只有 `--network host` 和 `--network none` 能用。rc.1 起「健康检查」在引擎运行时实测一次，用不了时报「容器网络」一行，并给出要在服务器上以 root 执行的修法（`modprobe nft_masq nft_nat`，同时写进 `/etc/modules-load.d/`）。buildx 的 `docker-container` 构建器同理可加 `--driver-opt network=host`。
- **内核模块**（Linux 安装器，每次安装、重装和 `--upgrade`）：已载入或编进内核（`/proc/modules`、`modules.builtin`）的不动，不输出；内核带了（`/lib/modules/<uname -r>/modules.dep` 里有）但没载入的，用 `modprobe` 载入，并写 `/etc/modules-load.d/polyforge-kiri.conf`（`0644`，列出两个模块里已载入、不是编进内核的那些；用 systemd 的服务器重启后据此载入，别的 init 系统未必读它），输出 `已加载容器引擎需要的内核模块 <模块>，并写入 /etc/modules-load.d/polyforge-kiri.conf（用 systemd 的服务器重启后据此自动载入）。`；已经手工载入、但那个文件里没有的（owner 12-06 裁定），也补写这个文件，输出 `容器引擎需要的内核模块 <模块> 已载入，但没写进 /etc/modules-load.d：已补写 /etc/modules-load.d/polyforge-kiri.conf（…）。`；文件里已列出的不再改写。那个文件写不了时输出 `…，但写不了 …：服务器重启后要再加载一次（重跑安装器即可）。`。`modprobe` 失败时（安装器总以 root 运行；内核锁定、模块签名等），输出 `内核模块 <模块> 没能加载（以 root 运行 modprobe 也失败了，可能是内核锁定或模块签名不符，见 dmesg）：容器引擎的网络用不了（容器的 bridge 网络和端口映射）。安装照常继续。`；内核没有这些模块时输出 `这台服务器的内核没有模块 <模块>：容器引擎的网络用不了（容器的 bridge 网络和端口映射）。安装照常继续。`。这几种情况安装都照常进行。Mac 本机的 Kiri 虚拟机不经这个安装器。
- **不可用时**：没有 `engine-gate.mjs` 的旧镜像，设置页显示「主机镜像太旧…」；主机容器不是以特权方式启动的，显示「主机容器没有以特权方式启动…」。两种情况开关都打不开。
- **`docker save`**：Kiri 的 `docker save` 只写 `manifest.json` 和 `blobs/sha256/*`，没有 `index.json`、`oci-layout` 和 OCI manifest（上游如此），只认 OCI 镜像布局的工具（buildx 的 `oci-layout://`、发布工具的存档核对）读不了。所以 `~/.local/bin/docker` 是一个包装脚本（`docker-pf`，station 每次链接时与 `oci-fixup.mjs` 一起写进 `station/containers/bin/<版本>/`，station 启动时也刷新）：`docker save` 和 `docker image save`（前面可带 `--context`、`-H` 等全局参数）先由 Kiri 的 docker CLI 导出，再补齐这三样，`-o 文件`（含 `-o=文件`、`--output=文件`）就地补齐；写到标准输出时先存临时文件、补齐后整份输出（临时文件在 `$TMPDIR`，没有就在 `/tmp`，约要存档两倍大小的空间）。原有成员逐字节不动、`manifest.json` 保留，镜像 ID 不变，`docker load` 照常可用；`index.json` 里的镜像名写成 Docker 自己 save 时的规范全名（`busybox:1.37` 写成 `docker.io/library/busybox:1.37`）：Docker 29 的 containerd 镜像存储载入短名后列得出、却按名字找不到（`docker run` 报本地没有、去拉取）；已经带 `index.json` 的存档原样通过。存档不是 Kiri 的布局（例如经 `-H` 连到别的引擎）时原样交还 docker 的输出，stderr 提示一行「未补齐 OCI 布局：<原因>」，退出码与 docker 相同。存档损坏（摘要与文件名不符等）时报错、非零退出，`-o` 的文件删掉，标准输出上不写任何内容。Ctrl-C 或被 kill 时立刻停下，不留临时文件（退出码 130 / 143）。其余命令、以及认不准的 save 命令行原样交给 Kiri 的 docker CLI（`exec`，退出码、输入输出与信号都是它自己的）。直接调用 `station/containers/bin/<版本>/docker`（Kiri 自带的 CLI）时没有补齐；要在构建时就拿到带 `index.json` 的存档，用 buildx 的 `--output type=docker,dest=<文件>`（或 `type=oci,dest=<文件>`）直接写出（发布的 images 步就是这样，polyforge#299）。

#### 在主机里用容器：和 Docker 的差异

Kiri 兼容 Docker 的命令，但下面几处行为不同。照 Docker 的习惯写的脚本和测试在主机里会碰到。`kiri/compat-probe.sh --image <本地镜像> [--prefix <前缀>] [--dind-image <DinD 镜像>]` 逐条探一遍，每条输出一行 JSON：`same` 表示和 Docker 一样，`differs` 表示这里列的差异，`untested` 表示没测。它只建以前缀命名的容器、网络和卷，退出时按名字删掉。

| 差异 | 碰到的情形 | 处理 / 替代写法 |
|---|---|---|
| `docker save` 不带 `index.json`（Kiri 自带的 CLI） | 只认 OCI 布局的工具读不了存档 | 已修：`~/.local/bin/docker` 包装补齐（见上一条「`docker save`」）。直接调用 Kiri 自带的 CLI 时不补齐 |
| 载入别的 Docker（如 DinD 里的 Docker 29，containerd 镜像存储）后按名字找不到 | `docker load` 显示成功、`docker images` 也列得出，`docker run <名字>` 却报本地没有、去拉取 | 已修：包装补齐时把镜像名写成规范全名（`docker.io/library/…`）。镜像 ID 的口径也不同：Kiri 和经典存储用配置摘要，containerd 存储用清单摘要。跨引擎核对镜像时用配置摘要，或两个都认 |
| 新建的网络在第一个容器加入前没有网桥 | 建好网络后马上在主机侧绑定或连接它的网关，报 `EADDRNOTAVAIL`（Errno 99） | 先起一个一次性容器把网桥带起来（`docker run --rm --network <网络> <镜像> true`；之后网桥一直在，直到 `docker network rm`），或者改连容器的 IP、用 `-p` |
| `ps` 看得到主机自己的引擎进程 `…/kiri daemon`（容器里的进程也在同一张进程表里） | 扫进程表找「别的容器引擎」的程序或测试，会把它当成别人的引擎 | 这类测试放进自己的 pid 命名空间：`unshare -p -f --mount-proc …` |
| 用户命名空间只映射 uid 0 时进不了工作空间目录 | Linux 主机的工作空间目录原本就有、属非 root 用户（如 `750 1000:1000`），`unshare --map-root-user` 或 rootless 容器读不到 `/workspace`。安装器新建的目录属 root，Mac 主机也属 root，都不受影响 | 主机不改这个目录的属主和权限（安装器从不改它）。在主机里直接以 root 运行，不加 `--map-root-user`；或者把目录属主的 uid 也映射进去；或者由属主自己在服务器上 `chmod o+x` 这个目录 |
| `docker run --init` 的 PID 1 是 `kiri-init`，不是 `docker-init` | 检查 PID 1 名字的脚本 | 两个名字都认 |
| `docker build` 在一个 BuildKit 容器里构建（`buildx_buildkit_kiri-build0`，第一次构建时自动起），`docker ps -a` 列得出 | 清理「所有容器」或断言 `docker ps -a` 为空的脚本，会删掉它或因它失败 | 按自己的名字或标签清理，不要清全部 |

卷（具名卷按镜像内容预填）、容器里的 umask（0022）、`--add-host …:host-gateway`、`docker build`、`-p` 和出网都和 Docker 一致。

### 系统软件包

设置 › 主机 › 开发环境 › 系统软件包（dev.31 HEALTH）用 apt-get 把 Ubuntu 软件包（gcc、libssl-dev 等）装进主机容器本身，不装到数据卷：容器重建后（升级镜像、重装等；只更新 Bundle 不重建容器）它们就没了。留在数据卷上的只有用户点名装过的包名清单 `station/system-packages.json` 和「主机启动后自动重装」开关（默认开）：开着时，station 启动后在后台把清单里缺的包装回去一次，不在启动路径上、不影响健康门，装不上不重试，只在开发环境和「健康检查」里提示；也可以随时点「全部重装」。下载源跟随开发环境的「下载源」（国内镜像用中科大的 Ubuntu 镜像，官方源用 archive.ubuntu.com，arm64 用 ports.ubuntu.com），由 apt 按镜像里的 Ubuntu 签名校验；容器里没有代理变量时只能直连。

只有以 root 运行的主机能装；主机都以 root 运行（见「[主机用户](#主机用户)」）。station 不是 root 时（rc.1 之前以别的用户装的 Linux 主机），页面只说明怎样切换：在服务器上以 root（或经 `sudo`）用同一个 `--data-dir` 重跑 `install-workstation.sh --upgrade`，主机改以 root 运行，`station/` 改属一次，会话和数据都保留。不提供提权助手。基础镜像（level 4 起）自带 build-essential，清单里不需要它。接口与实现见 [service/README.md](service/README.md#系统软件包)。

在终端里或由 agent 直接 `apt install` 的包不会自动进清单。rc.1 起，以 root 运行的主机会在这一节和「健康检查」里列出「清单外的包」：容器建好后用 apt 点名装过、现在还在、清单里没有的包（读容器里的 apt 历史 `/var/log/apt/history.log`；镜像构建时已清空 apt 日志，所以里面只有容器建好后装的；主机自己的安装不算）。点「加入清单」只把包名写进清单，不再跑 apt，下次容器重建后会一起自动装回。用 `dpkg -i` 装的 .deb、pip 和 npm 的包不在其中。

### 重建环境

工作空间行的「⋯ → 重建环境」（polyforge#319）按这个工作空间里各仓库自己的环境声明把开发环境装齐：从 0 新建一个工作空间、绑定项目之后，和导入数据之后，走的是同一步。声明写在仓库里：工具链用仓库根目录的 `.mise.toml`，其余（系统软件包、测试和发版用的容器镜像、Harness、skill、Pi 包、Claude 插件、自由的 setup 命令、需要的凭据名单）写在 `.polyforge/environment.json`，格式见 [docs/reference/config.md](../../docs/reference/config.md#polyforgeenvironmentjson--the-environment-declaration)。

打开时页面列出清单：先是工作空间绑定的 AIHub 项目里、`.repo/` 下还没有的仓库（用主机自己的 git 凭据克隆；`.repo/<名>` 已在但 origin 不对的只提示，不覆盖），再按 系统软件包 → 工具链 → setup → 镜像 → Harness → skill → Pi 包 的顺序列出各仓库声明的每一项，逐项写明「已有，跳过」「要装」「版本不同」或「不能自动」及原因（按 ID 钉死的 carry 镜像要从旧主机原样搬；Claude 插件在 Claude Code 里用 `/plugin` 装；不以 root 运行的主机装不了系统软件包；容器引擎没开时镜像这一组都不能做）。导入过数据包时，每项旁边还显示旧主机快照里的版本。默认全选，可以取消单项；setup 的检查命令和执行命令原样显示，列清单时不运行任何声明里的命令：`.mise.toml` 按不信任读，要信任才能读的内容（模板、`[env]`、钩子）不读，这个仓库显示一条原因；以前 `mise trust` 过也一样。克隆地址里的用户名和口令显示为 `***`。凭据只列名字和用途，要自己登录或另行搬运。

点「执行」后主机按上面的顺序一次做一项（setup 排在镜像前面，因为构建镜像可能要用 setup 建好的 buildx builder），每一步都交给原本管它的模块：系统软件包走「系统软件包」的同一个安装任务（名字会加进它的清单，「主机启动后自动重装」也覆盖它们）；工具链用 `mise install` 只装不设全局（仓库目录里由 `.mise.toml` 选中版本，全局默认仍归「开发环境」管）；Harness 走「Harness」的安装。克隆、`docker pull`/`tag`/`build`、复制 skill（到 `~/.claude/skills/<名>` 和 `~/.pi/agent/skills/<名>`，不覆盖主机自带的同名 skill）、`pi install` 和 setup 命令由重建自己以主机用户在仓库目录里运行，环境变量是固定的一组（不带主机的密钥）。克隆先进隐藏的临时目录、完成后再改名，中途被杀不会留下半个仓库。做完自动跑一次健康检查，没成功的重建项和检查里需要处理的行都逐条列出。这次新克隆的仓库里的声明不会在同一次里执行，页面会提示再看一遍清单。SSH 克隆时主机还不认识对方服务器的主机密钥，这一项失败并写明服务器和命令：先在终端里执行一次 `ssh -T git@<服务器>`，核对、确认密钥后再执行；重建自己不接受新的主机密钥。重建可以随时取消：正在做的那一步马上停下，交给系统软件包、工具链、Harness 的那一步也一样，但只停重建自己发起的任务，你在设置页里自己点的安装照常进行；后面的项都标为已取消，再执行时已有的会跳过。重建中途被杀留下的克隆和 skill 临时目录，下次执行时先清掉。一台主机同时只跑一次重建。

接口是 `GET /api/host/rebuild?workspace=<路径>`（清单）和 `POST /api/host/rebuild`（`{action:'run', workspace, plan, skip}`，`plan` 是页面看到的清单摘要，清单之后变了就拒绝执行，409 `plan-changed`；`{action:'cancel'}`）。只认主机登录 cookie，步骤 agent 拿不到，所以访问不了；POST 还要求本主机的 Origin，算一次写入。运行中的命令的 pid 记在 `station/rebuild/rebuild.pid`，主机被杀后下一次启动会结束它。

### SSH 自动安装

Mac 应用可以经 SSH 登录远程 Linux 服务器，自动完成本安装。第一期必须以 root 登录。

1. 预检：root、Linux amd64、Docker 与 Compose v2、端口、磁盘、两个目录等，并显示容器用户（与 SSH 登录用户一致，第一期为 root）。服务器没有 Docker 时，用户确认后由应用用官方脚本安装。
2. 安装：服务器下载安装包，应用以 `--key-stdin` 把密钥经 SSH 通道的 stdin 交给本安装器。对话框里填写的 CPU、内存上限作为 `--cpus`、`--memory` 传入，不填时按上一节的规则取值。勾选「同时启动内置 AIHub」（默认不勾）时传 `--aihub`。应用每次都把这台 Mac 的账户全名（取不到时用登录名）作为 `--aihub-owner` 传入，以后在设置里启动内置 AIHub 时也用它当管理员。
3. 完成：应用实时显示安装日志，成功后自动添加并打开这台主机。HTTPS 主机先经同一个 SSH 会话取回 Caddy 内部 CA 的根证书，只在这台主机的页面里信任（见「HTTPS 与外层代理」）；对话框的协议默认是 HTTPS；HTTP 只能配 localhost、127.0.0.0/8 或 `::1`（其他地址安装器只装 HTTPS），地址可以是 IPv6。内置 AIHub 没能启动时，主机照常添加但不自动打开：对话框停在「完成」，给出警告（不是错误）、中文原因和「可以稍后在 设置 → AIHub 中启动」，点「打开主机」再打开。

应用按以下约定读取安装器的输出：

- 进度行：`Downloading the host image …`、`Downloading the HTTPS front image (Caddy) …`（`segfetch.sh` 的进度在 stderr）、`Checking the … next to the installer...`、`Loading the … into Docker...`、`Copying the old volumes …`、`Starting the host …`；
- 进度行还有 `Starting the built-in AIHub...`（只在 `--aihub` 时）；
- 成功时：`Host image: <版本> …`、`Bundle: <版本> …`、`Workstation available at <origin>/app/`；带 `--aihub` 时倒数第二行是 `AIHub: running` 或 `AIHub: failed <代码>`；最后一行是 `Resources:`；
- 回到上一个镜像时：退出码 10，最后一条 `install-workstation: the new host image … did not start …`（主机仍可用，跑的是上一个镜像）；
- 失败时：其他非零退出，最后一条 `install-workstation: <原因>`；新装主机的 Caddy 起不来而被撤掉时前面有 `The new host did not start (front-start-failed); removing its containers...`，最后一条以 `workstation startup failed (front-start-failed)` 开头、含 `the new host was removed`；撤掉本身失败时含 `removing the new host failed too` 和手工删除的命令；
- 只供人看、应用不解析的行：`The host gets the proxy settings of this shell: …`、`Dropping the proxy settings this shell does not set: …`（见「代理」）与内核模块的几行中文（见「容器引擎」的「内核模块」）。

对话框里的「手动安装」仍然生成上文「Linux 安装」开头那样的命令，可复制到服务器上运行；勾选了内置 AIHub 时命令带 `--aihub`，不带 `--aihub-owner`：首次安装的管理员是 `root`，SSH 装过的主机沿用当时传入的显示名。

### 两个目录

安装器先校验，全部通过才动手：

1. 两个路径都是绝对路径，不是 `/`，不含控制字符和 `:`，没有 `//`、`.` 或 `..` 段；规范化（`realpath -m`）后再校验一次。
2. 两个规范路径不同，且互不包含。
3. 都不与 `/run`、`/proc`、`/sys`、`/dev` 重叠。
4. 数据目录不存在时以 `0700` 创建；已存在时须属安装用户、权限 `0700`。
5. 工作空间目录已存在时须是目录，属主不限，属主和权限都不变，内容不限；不存在时连同上级目录由安装器（root）创建，权限 `0750`。安装输出它的属主，仅供参考：主机用户不随它变（见下节）。
6. `<data-dir>/station` 不存在时由安装器创建；已存在时须是目录、不是符号链接。它交给 root、权限 `0700`。原先属别的用户（以前按另一个属主安装过，或迁移来的旧卷副本）时，连同全部内容改属 root（`chown -R`，不跟随符号链接），只做一次，安装输出 `Handed <station> and its content to root`。
7. 改属主由一次性辅助容器完成（同一镜像，`--user 0:0 --network none`，只挂 `station/`）；`station/` 已属 root 时不启动辅助容器。工作空间目录从不改属主。
8. `station/home` 不存在时以 `0700` 创建；已存在时须是目录、不是符号链接。它绑定到容器的 `/root`（见「[持久化与 harness](#持久化与-harness)」）。

主机服务从环境变量 `PF_STATION_WORKSPACE_HOST` 得知工作空间目录在宿主机上的规范路径，界面据此显示「主机位置」。

### 主机用户

主机只以 root 运行（rc.1 起，polyforge#321；Linux 和 Mac 都是）。安装器只接受 root 运行：直接以 root 登录，或经 `sudo`（`sudo` 前是谁都一样，主机都是 root）；不是 root 时它在改动任何东西之前退出，输出 `主机只用 root 运行：请用 root 或 sudo 运行安装器。这次没有改动任何东西。`。经 SSH 安装时 SSH 登录用户就是 root。工作空间目录属谁不影响主机用户，安装器也不改它的属主：例如工作空间属 `ubuntu`（`1000`）时，主机照样以 root 运行，容器在工作空间里写的文件属 root；宿主机上的 git 只在仓库属同一用户时才不报 dubious ownership。安装输出 `The host runs as root, its HOME /root (<data-dir>/station/home); the workspace directory belongs to …`。

- 镜像的默认用户仍是 `node`（基础镜像不变），只有不带入口的一次性辅助容器用它。`compose.linux.yaml` 给 station 加 `privileged: true`，安装器写的 `install.override.yaml` 给 station 加 `user: "0:0"`、`PF_STATION_USER=0:0`、`IS_SANDBOX=1`、`HOME: /root` 和 `station/home` 到 `/root` 的绑定；Mac 的 `kiri/start.mjs` 以 `--privileged --user 0:0`、同样三个变量和状态卷 `home/` 到 `/root` 的绑定启动（[Kiri 本机](kiri/README.md)）。容器以 root 启动，入口 `enter-station.sh` 起容器引擎的门、把 root 的 passwd 家目录改为 `HOME`（已是就不改），再以同一进程运行 `boot-station.sh`；`init: true` 的 tini 仍是 PID 1，信号照常转发。没有 `PF_STATION_USER` 时入口原样运行命令（一次性辅助容器）；`PF_STATION_USER` 不是 `0:0` 时入口报错退出。
- `IS_SANDBOX=1`：否则 Claude Code 拒绝在 root 下绕过权限确认（主机的 Claude 会话默认如此）。服务、Pi Web 和浏览器终端继承它；pf daemon 只带白名单变量，工单步骤的 Claude 用 `dontAsk`，不受这项检查影响。Pi 没有 root 限制。
- **umask 022**：主机里的进程（终端、会话、工单步骤、工具安装、内置 AIHub）都在 umask 022 下运行，新建文件 644、文件夹 755，构建镜像、打包、交给容器的文件别的用户读得到。启动器自己设这个值（`boot/CONTRACT.md` 附录 G），更新 Bundle 即生效；放凭据和主机状态的地方不靠 umask，自己显式设权限：状态目录和家目录 0700，station 与启动器的状态文件、模型连接的密钥、pf 的配置文件和套接字 0600。设置 › 主机 › 健康检查的「新建文件的权限」一行报当前的 umask。以前建的文件权限不变。
- `docker exec` 默认就是 root（容器以 root 启动），`node /opt/polyforge/bootstrap/bundle.mjs check|upgrade`、`pf` 和其他命令都不用加 `--user`。
- 老主机自动加上 `/root` 挂载：Linux 上重跑安装器或 `--upgrade`（含设置页的「升级镜像」）时整份重写 `install.override.yaml`，Compose 随之重建 station；Mac 更新应用后下一次启动时，`start.mjs` 的启动参数变了，旧容器被替换。家目录里的东西原样都在（同一个目录）。
- `/root/…` 和 `/var/lib/polyforge/station/home/…` 是同一批文件，但是两个挂载点：在两种前缀之间 `rename` 会报 `EXDEV`。同一次操作里只用一种前缀（镜像的 `PATH`、`MISE_*_DIR` 用旧前缀，`~` 是 `/root`）；station 的启动前提和 stage 1 搬旧 Harness 配置时按「同一个目录」（设备号加 inode）认出 `/root`。
- 经 `sudo` 运行安装器时，`sudo` 默认清掉 `http_proxy` 等代理变量，安装器会输出 `Dropping the proxy settings …` 并把它们从 override 去掉；要保留就用 `sudo -E` 或 `sudo --preserve-env=https_proxy,no_proxy`。
- 安装器要求镜像带这个入口；更早的镜像报 `the workstation image has no enter-station.sh entrypoint`，请用与安装器同版本的镜像。

### 代理

服务器只能经代理出网时，在运行安装器的 shell 里设好代理变量再运行（经 SSH 安装时是那次 SSH 会话的环境）。安装器读 `http_proxy`、`HTTP_PROXY`、`https_proxy`、`HTTPS_PROXY`、`no_proxy`、`NO_PROXY` 中非空的几个，名字和值原样写进 `install.override.yaml` 的 station 环境（引号转义同其他值），于是：

- 安装器自己的镜像下载（`segfetch.sh`，curl）直接读这些变量；
- 主机里 stage 0 首启下载 Bundle、stage 1 的检查与升级经同一个代理（`launcher/README.md`「下载」、`boot/CONTRACT.md` 附录 E）；容器引擎从主机容器的环境拿到同样的变量（`kiri/engine-gate.mjs`）。代理回 407（凭据缺或错）时下载立即失败为 `download-proxy-refused`，不再按网络失败重试约 61 秒。代理变量只有重跑安装器才能改，所以首启时 stage 0 报 `download-proxy-refused` 或 `download-proxy-invalid`，安装器的健康门立即失败（`first-start-needs-network`），输出 `The host's first start downloads the latest Bundle through the proxy this installer passed in, and the proxy did not let it through (stage 0: <码>). Fix the proxy variables (or their credentials) in this shell and run the installer again.`。
- 输出 `The host gets the proxy settings of this shell: <变量名…> (values not shown).`，只列名字，值（可能含 user:pass）不进任何输出。值含控制字符时安装器在改动任何东西之前以 `install-workstation: <变量名> contains a control character; fix it in this shell and rerun` 退出。

每次运行都按这次的环境重写：变量变了（包括去掉），Compose 会重建 station 容器，正在进行的会话随之中断；上次传入、这次 shell 里没设的变量会被去掉，输出 `Dropping the proxy settings this shell does not set: <变量名…> (Compose recreates the station without them).`。`sudo` 默认不保留代理变量（`env_keep` 另配，或用 `sudo -E`）。

### HTTPS 与外层代理

发布在非回环地址上的主机只用 HTTPS（dev.31 起），Caddy 前端是独立的容器（`compose.linux.yaml` 的 `caddy`，镜像由 `image.json` 钉住），不在主机镜像里。HTTP 只用于回环地址：绑定地址在 `127.0.0.0/8` 内或为 `::1` 时，只有这台服务器上的程序（外层代理、SSH 隧道、本机冒烟）连得到它；其他地址给 `--scheme http` 时安装器报错，`--upgrade` 则自动改为 HTTPS（见「升级与回退」）。

Caddy 用内部 CA 为 `--host` 签发证书，原样转发浏览器的 Host 和 Origin。浏览器访问 IP 地址时不发 SNI（RFC 6066），而经 Docker 发布端口后连接的本端地址是容器的，所以 `Caddyfile.linux` 用 `default_sni` 把没有 SNI 的握手也交给 `--host` 的证书；dev.28 及更早的安装包没有这一行，以 IPv4 `--host` 装的 HTTPS 主机在浏览器和 Mac 应用里握手失败，用新安装包 `--upgrade` 一次即可。IPv6 `--host` 以不带方括号的地址交给 Caddy（`WORKSTATION_HTTPS_HOST`）：站点地址和 `default_sni` 都这样写，证书把它签成 IP 地址；origin 和浏览器里的地址仍带方括号。

Mac 应用经 SSH 安装或连接 HTTPS 主机时，经同一个 SSH 会话读取这张根证书（`docker exec … cat`，不读私钥），只在这台主机的页面里信任由它签发、且与主机地址相符的证书：不写入系统钥匙串，其他主机和本机不受影响；设置 → 主机 →「重新取回证书」可再读一次（例如 Caddy 的 CA 卷被删、CA 换了新的）。浏览器或其他访问方式须自行信任该 CA，可从 Caddy 容器导出：

```bash
project=pf-station-替换为安装输出的项目名
caddy=$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=caddy)
docker exec "$caddy" cat /data/caddy/pki/authorities/local/root.crt > workstation-ca.crt
```

手机（dev.31）：经「对外访问」的 ts.net 地址用 Tailscale 签发的公网受信证书（`tailscale serve --https=443`），手机什么都不用装。直连 IP 时，安卓 App 扫「添加手机」的码：码里带这张根证书的 SHA-256，App 配对前从主机下载根证书（`GET /api/devices/ca`）、核对指纹，之后只对这台主机信任由它签发、与主机地址相符、在有效期内的证书，系统信任库和其他主机不受影响（安卓 App 说明「主机自己签发的证书」）。主机经 Caddy 拿到根证书：`Caddyfile.linux` 在 compose 网络里另开一个明文监听 `:8079`，任何路径都只回 `root.crt`（同目录的私钥永远不出），安装器不发布这个端口；station 的 `PF_STATION_HTTPS_CA_URL`（`compose.linux.yaml`）指向它。这两处都由安装器写入，dev.31 之前装的主机要用 0.3.0-dev.31 或更新的安装包 `--upgrade` 一次，否则「添加手机」提示主机没有给出证书指纹。手机浏览器直连仍须先手动信任上面导出的根证书，或改走 ts.net 地址。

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

风险：HTTP 明文传输密钥和登录 Cookie，所以只在回环地址上提供。

### 网页标签与预览端口

页面的「网页」标签从主机的**预览来源**载入开发服务器的页面：同一个主机名换一个端口（`--preview-port`），所以开发页与主机页不同源，开发页脚本碰不到主机页面的窗口（Mac 应用的应用桥在上面），也不能用主人的登录调主机的 API（polyforge#333）。安装器把预览端口与 `--port` 发布在同一地址上、接到同一个入口：HTTP 发布到主机服务的 `30141`，HTTPS 发布到 Caddy 的 `8443`（`Caddyfile.linux` 的第二个站点，同一张证书；`WORKSTATION_PREVIEW_SITE` 是 `--host` 加 `:8443`，IPv6 带方括号），并把 `PF_STATION_PREVIEW_ORIGIN`（如 `https://office.example.com:8443`）写进 override；station 按请求的 Host 区分它，在那里只答开发页和网页标签的外壳页，见[主机服务说明](service/README.md)「预览来源」。override 里主机端口那一行写在前面，旧版安装器 `--upgrade` 读第一行，回退后预览端口随之去掉。安装完成时输出多一行 `Preview origin (网页 tab): <地址>`。

- **端口检查**：预览端口和 `--port` 一样在改动任何东西之前检查（见「同一台服务器上的多台主机」）。新装时被占就退出：`install-workstation: 预览端口 <N> 已被…，请用 --preview-port 换一个（或换一个 --port）。这次没有改动任何东西。`。`--upgrade`（含 Mac 应用的「升级镜像」）没给 `--preview-port` 时只打印一行原因，这次不发布预览端口，主机照常升级；之后的页面不开网页标签，端口改在新页面打开，直到换一个空闲端口重跑 `--upgrade --preview-port <端口>`。
- **防火墙与外层代理**：预览端口和主机端口一样要放行；经外层代理（「HTTPS 与外层代理」）或 SSH 隧道访问时也要多转一个端口，且两边端口号相同（浏览器带的 Host 要与 `PF_STATION_PREVIEW_ORIGIN` 一致，主机端口本来就有同样的要求），例如 `ssh -L 3027:127.0.0.1:3027 -L 3028:127.0.0.1:3028 服务器`。没转时网页标签里会说预览端口连不上，并给「在新窗口打开」。
- **对外访问**：ts.net 地址的预览来源是同名的 `:8443`（`tailscale serve` 的 HTTPS 只能用 443、8443、10000），由主机自己发布，不经安装器。
- **Mac 本机主机**：Kiri 多发布 `127.0.0.1:30144`（见 [Kiri 说明](kiri/README.md)）。
- 更早装的主机没有预览端口：在新版安装包上 `--upgrade` 一次即可（Mac 应用升级镜像时会跑）；在那之前，桌面浏览器里也不开网页标签，端口改在新页面打开。

### 同一台服务器上的多台主机

一台服务器上可以装多台主机：每台有自己的数据目录、工作空间目录和对外端口，也就是自己的 Compose 项目（项目名由数据目录决定，见下文「重装、停机与故障」）。Mac 应用「添加远程主机 › 新建 Docker 主机」按名称给出默认目录 `~/polyforge/<名称>/data` 和 `~/polyforge/<名称>/workspace`（见 [Mac 应用说明](../client/README.md)「远程主机」）：名称不同就是另一台主机，同名就是同一台（再装一次＝重装或升级）。手工安装时照这个布局，给每台不同的 `--data-dir`、`--workspace-dir` 和 `--port`。

- **端口**：安装器在改动任何东西之前检查 `--port`。别的容器发布了它（任何 Compose 项目，在运行或已停止，不论绑定在哪个地址），或者装有 `ss` 时已有程序在监听它，安装器就退出（退出码 1），最后一行是 `install-workstation: 端口 <N> 已被 Compose 项目 <项目> 的容器 <容器> 占用（不论它是否在运行），请换一个 --port。这次没有改动任何东西。`（不是 Compose 容器时没有「Compose 项目 <项目> 的」），或 `install-workstation: 端口 <N> 已有程序在监听（用 ss -tlnp 'sport = :<N>' 查看），请换一个 --port。这次没有改动任何东西。`。这个项目自己的容器占着这个端口（重跑、升级）不算。v0.3.0 之前的 `pf-ws-*` 项目不查：同一数据目录的旧安装会被安装器连同端口一起清理（见「旧安装」）；这个例外是过渡代码，随旧安装的清理一起在 v0.3.0 正式版发布时删除。
- **检查之后仍失败**：检查和启动之间端口被别的程序占走、或 Caddy 自己起不来时，装过的主机按「升级与回退」回到上一个镜像；同一镜像重跑的已有主机以 `workstation startup failed (front-start-failed)` 失败，原样留着。新装的主机（这次之前本项目没有容器、`host-image.json` 和安装配置，或者还留着 `.pf-station/new-host` 标记且没有 `host-image.json`）没有可回的镜像，它的 Caddy 在端口检查之后仍起不来（`front-start-failed`）时先撤掉：输出 `The new host did not start (front-start-failed); removing its containers...`，`docker compose down` 删掉它的容器和网络（Caddy 的 CA 卷、载入的镜像保留），再删掉这次写的安装配置（`.pf-station/` 下的 `compose.linux.yaml`、`Caddyfile.linux`、`install.override.yaml`、`origin`）和标记，两个目录（含 `station/`）保留；最后一行是 `install-workstation: workstation startup failed (front-start-failed) in project <项目>; the new host was removed (nothing of it runs) and both directories were retained. Fix the cause (a port: ss -tlnp 'sport = :<N>') and run the same command again.`，退出码 1。之后重跑同一命令仍是新装。新装主机的其他失败（`health-timeout`、`first-start-needs-network` 等）照旧：station 留着，由 stage 0 自己退避重试。标记 `new-host` 在新装发布配置之前写下，安装成功时（写 `host-image.json` 之前）或撤掉时删除；所以新装的第一次运行被杀（kill -9、Ctrl-C、SSH 断开）或失败后，重跑仍按新装处理；`host-image.json` 只在安装成功后才写，标记与它同在时是过期的（例如新装因别的原因失败、主机后来自己好了，或退回 dev.31 的安装器装成功了），按已有主机处理。`down` 本身失败时最后一行是 `… and removing the new host failed too; remove it with: docker compose --project-name <项目> --project-directory <data-dir>/.pf-station down`，安装配置和标记留着供它使用。
- **对外访问**：每台主机的默认 tailnet 主机名都是 `polyforge-<服务器名>`。同一台服务器上的多台主机开启对外访问时，Tailscale 会给后登录的同名设备自动加数字后缀（依据的是 Tailscale 文档的说明，本项目未实测）；第一次登录前可以在设置里改主机名（见「对外访问」）。
- **浏览器登录**：同一地址、不同端口的两台主机在同一个浏览器里各自保持登录，互不顶掉：浏览器的登录 Cookie 按端口另存一份（见[主机服务说明](service/README.md)）。

### 重装、停机与故障

- Compose 项目名为 `pf-station-` 加 `--data-dir` 规范路径的 SHA-256 前 24 位。用同一个 `--data-dir` 重跑会复用项目和两个目录，只重建配置有变化的容器；移动或改名数据目录会得到新项目。安装器用目录锁拒绝并发安装。
- 安装配置在 `<data-dir>/.pf-station/`（`0700`），包括 `compose.linux.yaml`、`Caddyfile.linux`、生成的 `install.override.yaml`（端口、两个目录的绑定和 `station/home` 到 `/root` 的绑定、`HOME`、`PF_STATION_WORKSPACE_HOST`、`PF_STATION_STATE_HOST`、主机用户（`0:0`）、内置 AIHub 的管理员、对外访问的默认主机名 `PF_STATION_MACHINE_NAME`、代理变量（见「代理」，可能含代理的 user:pass）、资源上限和 HTTPS 的 Caddy 镜像 ID）、`origin` 和 `host-image.json`，均为 `0600`，不含密钥；下载中的镜像在 `downloads/`。密钥经容器环境传入，能查看容器配置的用户可以读取它。
- 安装器在 stage 0 报告健康（见「升级与回退」）后报告成功，并输出 `Data directory:` 和 `Workspace directory:` 两行，最后一行是 `Resources:`。失败时返回非零，两个目录原样保留，纠正后用同一命令重跑；新装主机的 Caddy 起不来时先撤掉它的容器（见「同一台服务器上的多台主机」）。从 HTTPS 改为 HTTP（只限回环地址）时先移除 Caddy 容器，保留其 CA 卷。
- 从 HTTP 改为 HTTPS：绑定在非回环地址上的 HTTP 安装，用新安装包 `--upgrade` 一次即自动改好（见「升级与回退」）；也可以用同一个 `--data-dir`、`--workspace-dir`、`--host`、`--port`（用过 `--bind` 的也照给）和原密钥加 `--scheme https` 重跑一次安装。会话、工作空间、内置 AIHub、模型连接与凭据、主机密钥和登录 Cookie 都原样保留（dev.29 实测），变的只有主机地址：旧的 `http://` 地址不再可用。Mac 应用经 SSH 升级镜像时自动取回 CA、改好保存的地址并重连；在服务器上手动升级的，在 Mac 应用里经 SSH 连接这台主机一次（「添加远程主机 › 新建 Docker 主机」登录，在已有主机里选「直接连接」，不重装），应用取回 CA 并改好原来那条的地址。Caddy 的 CA 卷一直保留，以后升级时 CA 不变。改回 HTTP 只能在回环地址上。Compose 自己的健康检查仍是 `/api/web-auth`（回到上一个镜像时用它）。
- 停机用 `docker stop`（`stop_grace_period` 为 90 秒），恢复时重跑安装命令。备份时保存两个目录（数据目录含密钥）和 Caddy 的 CA 卷；内置 AIHub 运行时按上文「内置 AIHub」的备份说明处理，不要直接复制运行中的数据库。

```bash
docker ps -a --filter "label=com.docker.compose.project=$project"
docker inspect --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$container"
```

### 迁移

v0.3.0 开发版的安装把主机数据放在 Compose 卷 `<项目>_state` 和 `<项目>_workspace` 里，用 `--mount /源:/workspace/NAME:ro|rw` 挂宿主机目录。用新安装器、**同一个 `--data-dir`** 重跑即迁移，容器内路径不变：

1. 前检，全部通过才动手：旧 station 容器的每个 `--mount` 源须已经是 `<workspace-dir>/NAME`（或已被移走、而 `<workspace-dir>/NAME` 已在）；`workspace` 卷里的一级名称不能与工作空间目录里已有的重名（旧挂载点留下的空目录不算）；磁盘空间够复制。不满足时停下并说明，例如逐条打印 `mv -T -- /旧源 <workspace-dir>/NAME`，源都在同一个上级目录且名字相同时，提示改用 `--workspace-dir 该上级目录`。
2. 停旧 station 容器，用一次性辅助容器（同一镜像，root，`--network none`，旧卷只读）复制：`state` 卷到 `<data-dir>/station.migrating`，`workspace` 卷的条目到 `<workspace-dir>/.polyforge-migrating/`。不复制套接字。逐项比较类型、大小、权限、属主、链接目标和文件 SHA-256，一致后才改名为 `station` 和各工作空间。
3. 写 `.pf-station/migrated.json`，以两个目录启动。旧卷一律保留，成功后打印 `docker volume rm <项目>_state <项目>_workspace`，确认主机正常后自行删除。

中断（Ctrl-C、断电、进程被杀）后重跑同一条命令即可：已改名的步骤跳过，未完成的副本删掉重做。只杀掉安装器进程时，它的 Docker 客户端和辅助容器继续运行并占着目录锁，重跑会报目录锁被占用，等复制结束再跑；安装器和 Docker 客户端都被杀、辅助容器还在运行时，重跑先等它结束。迁移成功后重跑就是普通重装。原来以 `ro` 挂载的目录不再只读挂载，能否写入取决于属主：不属主机用户的在「添加工作空间」里显示为不可写。迁移来的 `station/` 和工作空间条目原属 `node`（`1000`），主机用户不是 `1000` 时由安装器改属主机用户。回滚：用旧版安装器和同一个 `--data-dir` 重装，旧卷里是迁移前的数据，迁移之后的新数据不在其中。迁移代码是过渡代码，v0.3.0 正式 tag 发布、且 owner 的机器都迁完之后删除；`--mount` 的报错属于这段过渡代码，随它一起删除。

### 旧安装

v0.3.0 之前的安装器使用项目名 `pf-ws-<同一哈希>`，带本地 AIHub，并把 `--data-dir` 绑定到容器的 `/root/.local/share/polyforge`。下面这段清理是过渡代码，v0.3.0 正式版发布时删除。新安装器检测到同一 `--data-dir` 的旧项目，或绑定了该目录的其他 `pf-ws-*` 项目时，不经确认就停止并删除它们的容器、网络和命名卷。删除的卷中有两个装着无法重建的数据：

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

主机 Bundle（服务、Web 页面、pf、workflows 与 polyforge、output-format 两个 skill）在容器内更新，与 Mac 相同。主机上的 Pi 和 Claude 会话随 Bundle 带上 output-format（对 owner 说话的输出规范），主机每次启动时把它和 polyforge skill 一起链接到 `~/.claude/skills/`、`~/.pi/agent/skills/`。维护租约使用安装时的 origin，HTTP 和 HTTPS 安装都可用。

应用（远程主机窗口）和浏览器里，版本弹窗（侧栏品牌、设置 → 主机）的「更新」调用主机的 `POST /api/host/update`（见 `service/README.md`），主机自己执行下面的 `upgrade`；页面显示进度，等服务重启后重新连接并刷新到新版本。需要时也可在服务器上执行：

```bash
station=$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=station)
docker exec "$station" node /opt/polyforge/bootstrap/bundle.mjs check
docker exec "$station" node /opt/polyforge/bootstrap/bundle.mjs upgrade 0.3.0-dev.14
```

## 从 v0.2 迁移

v0.2.4 工作站（内置 AIHub 或团队 AIHub 两种模式都支持）、裸机 pf（pf 和 daemon 直接跑在机器上，没有工作站容器）和另一台 v0.3 主机的数据，按工作空间迁进 v0.3：数据按记录并入（id 会变，原作者、原时间写在正文开头），导入前已有的东西不动，导入可以一键撤销。导出和导入都是会话里的 AI 执行 Bundle 自带、钉了 sha256 的脚本（`station/migrate-v02/`，源码 `migrate-v02/`），AI 只讲解、逐项问、汇报；写入只经 pf 动词和主机的会话导入接口，不直写数据库。

1. **把导出工具装进旧环境**：在新主机左侧要迁到的工作空间行点「⋯ → 导入」打开「数据迁移」（还没有工作空间时，添加工作空间时勾选「从旧环境导入数据」，建好后直接打开）。页面没有单独的导出一步：在 ①「数据从哪里来」照第 4 步登录来源机器（或选 Mac 本机 Docker 里的旧容器），选中要导出的地方，点它下面的按钮，工具来自这台主机（与它的导入端同一个 Bundle）：运行中的 v0.2.4 旧容器点「把导出工具装进这个容器」，目标主机经它的 SSH（Mac 本机 Docker 由 Mac 应用）把工具解到容器里默认用户的 `~/.pi/agent/skills/export-v02/`（设了 `PI_CODING_AGENT_DIR` 时用它下面的 `skills/`）和 `~/.claude/skills/export-v02/`；裸机 pf 选「机器本身的目录」点「把导出工具装进这台机器」，装进 SSH 登录用户自己家目录下的这两处；Mac 上的裸机 pf 选「这台 Mac 本身的目录」点「把导出工具装进这台 Mac」，由 Mac 应用装进当前用户的；另一台 v0.3 主机的容器（compose 服务 `station`）不用装，页面提示到那台主机从要导出的工作空间的「⋯ → 导出」开始（第 7 步）。都是先解到旁边的临时目录、核对后再改名替换旧版本，失败时旧版本原样保留；那边要有 `tar`。装好后页面按来源说下一步（v0.2.4：给要导出的工作空间新建会话；裸机 pf：进入要导出的工作空间目录开会话，daemon 要在跑），并提醒数据包只保留 3 天。装不进去时页面说原因（容器没运行、默认用户或登录用户写不了自己的家目录、目标主机或 Mac 应用的版本还没有这条路），旁边的「下载导出工具，手动装」下载 `export-v02-kit.tar.gz` 并给出 sha256；kit 里的 `export-v02/使用说明.txt`（来自 `migrate-v02/export-guide.json`）按旧环境（v0.2.4 的 Pi Web、裸机 pf、另一台 v0.3 主机）列出手动装和导出的步骤，要粘贴的话里已填好 sha256。
2. **v0.2.4 上导出**：工具装进容器后，在 Pi Web 里给要导出的那个工作空间新建一个会话，说「用 export-v02 skill 导出」。手动装时照使用说明：在 Pi Web 文件浏览器里把工具上传到要导出的那个工作空间（该工作空间会话的工作目录；文件浏览器只能在会话工作目录和项目根里上传，家目录通常不行），在这个工作空间开一个会话让 AI 核对 sha256、解压到 `/root/.pi/agent/skills/`（Claude Code 用 `/root/.claude/skills/`），并把工作空间里的这个压缩包删掉（免得它被当成工作空间文件一起导出），再说「用 export-v02 skill 导出」。AI 先列出各类数据（会话、工作空间文件、仓库的未推送分支与改动、工单、记忆、团队消息、未完成工单的进度，scratch 逐项）逐类问要不要，再打包；Claude 的工作空间自动记忆、用户级规则（`~/.claude/AGENTS.md`、`~/.claude/CLAUDE.md`、`~/.pi/agent/AGENTS.md`）和用户自装的 skill 也逐项问（三种来源都一样；主机自带的 skill、`settings.json` 不带）。凭据文件（模型 key、AIHub key、ssh、GitHub token、OAuth）一律不进包；聊天记录、scratch 里夹带的密钥不检测。包和 `.sha256` 在这个会话工作目录下的 `pf-v02-export/<时间>-<8 位>/`，AI 会给出完整路径；包留在原处，回到「数据迁移」点「重新查找」，第 4 步由新主机来取。
3. **裸机 pf 上导出**：工具装进这台机器后（手动装时照使用说明把它拷过去——`scp`，或机器上的 v0.2 Pi Web 文件浏览器上传——让 AI 核对 sha256、解压到 `~/.pi/agent/skills/`，Claude Code 用 `~/.claude/skills/`），进入要导出的工作空间目录开一个 Pi 或 Claude Code 会话（v0.2 Pi Web 没有导出按钮，Pi Web 里就以这个工作空间为工作目录新建会话），说「用 export-v02 skill 导出」。脚本经只读的 `pf cell list`、`pf config list` 认出会话所在的已登记工作空间和它绑定的团队 AIHub 项目（daemon 要在跑；绑了多个项目时 AI 会问），只带 cwd 在这个工作空间里的 Pi 和 Claude 会话（cwd 正好是某个 capsule 根目录的 Claude 会话是步骤的转录，和其他目录的会话一样只计数、不进包），凭据文件照样不进包。AIHub 一律按团队 AIHub 处理：工单、记忆、工单进度不进包，未完成的工单先 `pf pause`，导入后照第 5 步续跑。包和 `.sha256` 在工作空间的 `scratch/raw/<时间>-v02-export-<8 位>/`（只保留 3 天，请尽快迁移），包留在原处，回到「数据迁移」点「重新查找」，第 4 步由新主机来取。
4. **v0.3 上迁移并导入**：「数据迁移」迁到打开它的那台主机、那个工作空间（页面顶部只读显示，侧栏没有单独的入口；Mac 应用里其他主机上的任务在「历史」里查看和继续），选数据从哪里来（已连接的主机、本主机所在的机器、Mac 本机 Docker 里的旧容器，或经 SSH 添加的其他机器；其他机器用一次性密码或在那台机器上执行一行命令装上 24 小时内有效的临时钥匙），选容器和数据包（容器里在 `/workspace`、`/root`、`/home` 下，机器本身在登录用户的家目录和这三处下，往下找十层，跳过 `node_modules`、`.git`、`.cache`；每个包读它的 manifest，写明导出时的工作空间、环境和时间，Mac 本机 Docker 里的旧容器和 Mac 本机的文件由 Mac 应用读，不是导出包的同名文件不列出；列不出时输入导出时给出的路径），开始传输。迁到的工作空间的目录不在了时，「迁到」处直接说明并给出重建命令，连接和开始传输都不可点。目标主机自己经 SSH 取包，断线按已收字节续传；源和目标在同一台机器、工作空间是普通目录时直接在机器上复制（中断就从头再来）。传完核对 sha256，点「导入」，主机在会话列表新建「导入 v0.2 数据 · <8 位>」对话。AI 先讲来源、数量、冲突和能否续跑，逐项问冲突（保留现有 / 另存 `.v02` / 覆盖），再执行。带来的本地记忆放到新工作空间对应的 Claude 项目目录，规则和 skill 放到新主机家目录的 `~/.claude/`、`~/.pi/agent/`：已有的一律保留，导入的另存 `.v02`；落点是链接（例如主机自带 skill）就不往里写，只留参考副本。
5. **续跑未完成的工单**：内置模式的包带着工单进度，AI 用导入脚本的 `resume`（`pf submit --adopt-capsule`）接到新工单上，从中断的步骤继续，已完成的步骤不重跑；团队 AIHub 模式和裸机 pf 的工单本来就在服务器上，照 `v02-import/<8 位>/RESUME.md` 由维护者 `pf ops end-session`，再在新主机 `pf submit`。
6. **撤销**：对导入对话说「撤销 v0.2 导入」。删掉本次导入且没被改动过的会话、文件、本地记忆/规则/skill（含 `.v02` 副本）、仓库、scratch，取消还没开始的登记工单，redact 导入的记忆（不可恢复）；导入后续聊过的会话、已续跑的工单、改过的文件保留并逐条列出。撤销后可以再导入同一个包。
7. **v0.3 → v0.3**：「⋯ → 导出」新建导出对话，导出当前工作空间（同一种包，在工作空间的 `scratch/raw/<时间>-v02-export-<8 位>/`），再到另一台主机打开「数据迁移」，来源选这台主机，照第 4 步迁移并导入。

路径对照（rc.1 起，polyforge#321）：v0.3 主机的 `HOME` 是 `/root`，和 v0.2.4 工作站容器里的 `HOME` 是同一个路径。旧环境里写成 `/root/…` 的东西（导出工具的位置 `/root/.pi/agent/skills/`、`/root/.claude/skills/`，规则和 skill）在新主机上就落在 `~` 下的同一处；新主机上 `/var/lib/polyforge/station/home/…` 仍然有效，和 `/root/…` 是同一个目录，记着任一条路径的配置都不用改。第 4 步在 v0.3 源主机容器里查 `/root`，查的就是它的 `HOME`。

数据包只带必须迁移的（格式 `pf-v02-export/2`，rc.1 起；旧版导出工具写的 `pf-v02-export/1` 照样能导入，它的仓库带整份历史）：

- **仓库**只记远端地址、分支和提交号，加上远端没有的提交和打在它们上面的 tag（bundle，连同它依赖的前置提交号；没有远端的仓库仍带整份历史）。stash 不带，AI 会按仓库报出条数。「远端有没有」按旧环境记下的远端分支判断，导出不联网，导出前先在各仓库 `git fetch` 一次。`capsules/`、`scratch/` 下的仓库只带未推送的提交，不带改动和未跟踪文件；同一个仓库挂多个 worktree 时只带一份。导入时缺的 `.repo/<名>` 从记下的远端克隆，其余远端也加上并取一次，再套上 bundle、恢复各分支和 HEAD，克隆用新主机的 git 凭据；远端在导出后前进、和旧主机分叉的分支，克隆保留远端的版本，旧主机的版本放在 `refs/heads/v02/<原路径>/<分支>`；远端前进了而旧主机没有新提交的分支，停在远端更新的提交上，导入结果写明两边的提交号。`capsules/`、`scratch/` 下仓库的提交取到它所属 `.repo/<名>` 的 `refs/heads/v02/<原路径>/*`，不重建 worktree。「原路径」里以 `.` 开头的段改成 `_`：`.repo/app` 的 `main` 是 `refs/heads/v02/_repo/app/main`。指向不在任何分支上的提交的 tag 无法离线判断是否已推送，一律随包带上，AI 会报出条数和大小。仓库没导入成功不算导入失败：导入结果和 `RESUME.md` 逐个列出原因和未推送提交的 bundle 在哪；网络、凭据、远端不可达的，修好后让 AI 再运行一次导入，只重试这些；缺依赖提交的重试没用，照 `RESUME.md` 手工从 bundle 取回。
- **scratch** 每项可选全带、只带文档（md、html、svg、图片、pdf、txt、csv、json、yaml、toml、drawio）或不带，`raw/` 下的批次建议只带文档。能重建的一律不带，选「全部带」也一样：依赖（`node_modules`、`.venv`）、构建产物（`dist`、`build`、`target`、`.next`、`go-build`）、缓存（`.cache`、`__pycache__`、`.gradle`、`ms-playwright`）、镜像和归档、测试临时目录、日志（`*.log`，`logs/` 里除报告类文档 md、html、图片、pdf 之外的文件）、scratch 里的仓库目录、仓库 `.polyforge/capsule-gc.conf` 声明的 `rebuild_dir`；AI 会报出按原因排除了多少。
- **环境快照**：旧主机实际装了什么（mise 管的工具版本，node、go、python、rust、java 和 Harness 的版本，系统软件包，镜像的标签、ID 和 digest），只读命令取得，进包后导入到 `v02-import/<8 位>/environment-snapshot.json`。导入的最后一步是「⋯ → 重建环境」（见上文「重建环境」）：环境按仓库的声明重建，页面在各项旁边显示快照里旧主机的版本，只作对照。
- **凭据**只带名字和用途：仓库 `.polyforge/environment.json` 声明的，加上旧机器上找到的凭据文件种类。`RESUME.md` 末尾列出要在新主机重新登录的。
- 打包前 AI 先用 `build --dry-run` 报预计大小（未压缩，和按抽样估的压缩后大小），用户同意才打包。

已知限制：

- dev.28 之前在「设置 → AIHub」新增的团队 AIHub 没有声明模型凭据来源，工单不能执行（`pf submit` 报 `DAEMON-409 … no model-credential source declared`）：照提示 `pf --profile <名字> config set model.source shared-default` 后重启主机。dev.28 起新增的自动声明 `shared-default`。
- 续跑的工单需要主机有 git 身份（`git config --global user.name/user.email`），和普通工单一样。

端到端验证（真实的 v0.2.4 工作站镜像、Pi Web、Pi、Claude、pf 与 AIHub，v0.3 由本树打包的 Bundle 经 stage 1 启动，「数据迁移」经 SSH 从运行中的 v0.2.4 容器取包；模型是本机替身，步骤 agent 是 G 的 fake harness，不连外网）：

```bash
sudo workstation/migrate-v02/e2e/run.sh --g-repo <polyforge 检出> --team-hub-image <团队 AIHub 镜像> [--only kit,local,external,v03] [--work <目录>]
```

`--team-hub-image` 是外部模式里 v0.2.4 先连的团队 AIHub 镜像，只从本机取、不拉取；选了 external 阶段就必须给（不给退出 2）。它要是 v0.2.4 还能用的最后一版 AIHub，不是上一版（之后的库新票先进 draft，v0.2.4 不认）；发版工具传的是 `tools/release/lib/common.sh` 钉住的 `MIGE_TEAM_HUB_IMAGE`。

内置、外部两种模式各走一遍验收 ①–④（导出 → Pi Web 下载核对 → 「数据迁移」取包 → 导入 → 续聊、文件、recall、续跑 → 撤销 → 重导），再走一遍 v0.3 → v0.3。v0.3 主机跑在网络/挂载/pid 命名空间里，旧机器是命名空间里起的本机 sshd（root 登录，家目录换成一次性目录，不碰真实的 `~/.ssh`）；Bundle 的 `bin/pf` 的 shebang 指向镜像里的 `/opt/polyforge/node/bin/node`，本机没有时命名空间里的 `/opt` 换成临时 tmpfs（本机 `/opt` 的内容原样绑回，再放一个指向本机 node 的 `polyforge/node/bin/node`），不写本机的 `/opt`。需要 root、Docker（含 compose）、Node 24、Go、`unshare`、`sshd`（openssh-server），以及本机的 `pi` 与 `claude`（`docker`、`pi`、`claude` 先从 `PATH` 找，找不到再看 `$HOME/.local/bin`；docker 不在 sshd 的 `PATH` 里时，一次性家目录的 `.local/bin/docker` 链到它，和 v0.3 主机上容器引擎的放法一样）；导入阶段命名空间里的 `/srv` 换成 v0.2.4 容器里的 `/srv`（仓库推送到的远端），像团队的 git 服务器一样从新主机可达；`--work` 要放在 Docker 守护进程看得到的同一路径下（v0.2.4 容器挂载它）。Docker 资源都以 `MIGE_PREFIX`（默认 `pf-migrate-e2e-`）开头，结束时删除（`--keep` 保留）。报告在 `<work>/report.txt`，`KNOWN` 行是迁移之外、按产品提示绕过的缺陷。

传输本身（两台容器「机器」之间，对本树的 station；断点续传、断网、取消、拒钥、IPv6、同机直写与命名卷退回；导出工具装进机器本身的目录，用它在那台机器上导出的 v2 包在第 7 层被找到、传过来导入后仓库从 file:// 远端克隆到同一提交并套上 bundle，目标工作空间目录被删后回 409；同机的旧容器里第 7 层的包也能找到；同机的第三台主机上「重建环境」第一次装上声明的镜像、skill 和 setup，第二次全部「已有，跳过」，健康检查通过，从 0 克隆同一仓库的第二个工作空间清单逐项相同、全部跳过）：

```bash
sudo workstation/migrate-v02/e2e/migx/run.sh [--only cross|machine] [--prefix <前缀>]
```

镜像由 `migx/images/build.sh` 构建（没有才建，需要联网装 apt 包；Containerfile 一改就升 tag，现在是 2）；容器在 `--internal` 网络上，Docker-in-Docker 机器的 `/var/lib/docker` 挂命名卷。需要 root、Docker（能跑 `--privileged`）、Node 24 和本机的 `pi`。

页面本身（本树构建的页面在 Chromium 里对本树的 station 走完「数据迁移」四步：迁到、本主机所在的机器（一行命令装钥匙、机器本身的目录）、传输、导入并打开对话；网络/挂载/pid 命名空间里跑，不碰 Docker；本机的 `/workspace`、`/root`、`/home` 在命名空间里换成空目录，只绑回本树、node、Pi 和浏览器，查找数据包时看不到本机自己的包）：`sudo workstation/migrate-v02/e2e/migx/browser.sh [--output <证据目录>]`，需要 root、Node 24、`sshd`、`pi` 和 Playwright 的 Chromium。

## 本地验证

```bash
./test-install-workstation.sh
WORKSTATION_TEST_REAL_COMPOSE=1 ./test-install-workstation.sh
TMPDIR=<守护进程可见的目录> unshare -n sh -c 'ip link set lo up && exec "$@"' netns ./test-install-workstation.sh --real
TMPDIR=<守护进程可见的目录> ./test-install-workstation.sh --dind 23,24,27,29
unshare -n sh -c 'ip link set lo up && exec "$@"' netns ./channel/test/run-tests.sh
./smoke-local.sh polyforge-workstation-kiri:amd64
./smoke-local.sh --https polyforge-workstation-kiri:amd64
./smoke-local.sh --http-remote polyforge-workstation-kiri:amd64
```

第一条用记录命令的 Docker 替身，无需 Docker daemon；替身按挂载把安装器的辅助容器换成宿主机路径直接执行，安装器从测试用的安装包运行（`image.json`、`channel.json` 钉两个替身镜像，`segfetch.sh` 换成记录参数的替身）。另覆盖主机镜像（Docker 已有、从每个下载源下载、载入后按钉值核对、打标签、containerd 存储按 manifest digest、离线安装包、坏的 `image.json`/`channel.json`）、Docker 低于 23 时的中文原因、`--upgrade`（设置沿用、试运行顺延健康门、离线 revert 以 root 运行、回到上一个镜像退出 10、只保留两个镜像、从老容器取 origin、HTTPS 前端、非回环地址上的 HTTP 安装改为 HTTPS 且两个目录保留）。覆盖复制的 `compose.linux.yaml` 里 station 是 `privileged: true`（`WORKSTATION_TEST_REAL_COMPOSE=1` 时也核对渲染结果）、生成的 override（三个绑定含 `station/home` 到 `/root`、`HOME: /root`、`PF_STATION_WORKSPACE_HOST`、内置 AIHub 的三个变量、资源上限）、origin（HTTP 只在回环地址、其他地址拒绝 HTTP、IPv6 字面量与方括号、`80`/`443` 省略端口、`--bind`，含 IPv6）、各类拒绝（路径规则、目录重叠、`--mount`、无入口的旧镜像、`--cpus`/`--memory` 的格式与范围、`--aihub`/`--aihub-owner`）、资源上限（70% 默认值与取整、给定值与单位、沿用容器现值）、内置 AIHub（`--aihub` 在健康检查之后以 root `docker exec`、`AIHub:` 行在最后一行之前、失败不影响安装、`--aihub-owner` 的引号处理、重跑不带它时 override 不变）、对外访问的默认主机名（`uname -n` 由替身回答：清洗、截断、取不到时不写）、两个目录的属主、重跑、故障路径（新装主机的 Caddy 起不来时撤掉，含首跑被杀后的重跑；只有容器、只有 `host-image.json`、只有 override 的已有主机，以及标记与 `host-image.json` 同在的已有主机都不撤；其他失败不撤）、代理变量（按名传入 override、值不进输出、含控制字符时拒绝、重跑不带时去掉）、容器引擎的内核模块（`PF_INSTALL_TEST_KMOD_ROOT` 指向替身根目录、`modprobe` 是记录参数的替身，仅测试用：已载入并已写文件、手工载入未写文件时补写、编进内核、可载入并写 modules-load.d、写不了 modules-load.d、`modprobe` 失败、内核没有）、代理拒绝时健康门立即失败和旧安装清理；还覆盖主机用户（root 安装到属 `1000` 的工作空间仍以 root 运行，经 sudo 从 `1000` 安装也是 root 主机，以别的用户运行时安装器拒绝且什么都不改，属别人的 `station/` 交给 root 一次，`station/home` 是符号链接时拒绝，老主机的 override 在 `--upgrade` 时加上 `HOME` 和 `/root` 绑定，容器引擎的 `station/containers/home`、`lib` 不改属）和卷迁移（绑定前检、重名、空间不足、复制校验、中断续做、幂等重跑、旧卷保留，迁来的内容改属 root）。测试要以 root 运行（安装器只接受 root），以别的用户运行时立即失败。第二条另用本机 Compose 渲染配置。后三条在本机 Docker 上用缓存的 `linux/amd64` 镜像安装，检查 `/app/`、登录、跨源拒绝、`HOME`（`/root`，与 `station/home` 是同一个目录）、主机用户（root：tini 下的启动进程、`IS_SANDBOX`、`id`、`getent`、git、ssh、`npm i -g` 装进 `HOME`、在工作空间写的文件在宿主机上属 root）、两个目录（属主、双向读写、`PF_STATION_WORKSPACE_HOST`、数据目录上的套接字）、Bundle 状态（`bundle.mjs status`：running 且 ready，发布前频道为空也能查）、重复安装不替换容器和重建后数据保留，以及容器 `HostConfig` 的 `NanoCpus`、`Memory`、`MemorySwap`（默认 70%、`docker update` 后重装沿用、给定值）和 `Privileged`（dev.31，并核对镜像的启动门 `/run/polyforge/engine.sock` 在监听，所以要用带 `engine-gate.mjs` 的镜像）；HTTPS 还检查 Caddy CA；端口发布只能是主机端口和预览端口（下一个端口，443 时是 8443）两项，都只绑 127.0.0.1：HTTP 由 station 发布，HTTPS 由 Caddy 发布（`443`、`8443`），station 不发布。`--http-remote` 用非回环主机名走 HTTP（`--bind 127.0.0.1`），需要接受任意地址 HTTP 的主机服务。测试使用独立项目、临时目录和回环端口，结束后清理。可用 `TMPDIR` 指定临时目录，`SMOKE_PORT` 指定端口，冒烟以 root 运行；`SMOKE_SUDO_USER=UID:GID` 像经 sudo 从该用户那样运行安装器（主机照样是 root），`SMOKE_WORKSPACE_OWNER=UID:GID` 先建好属该用户的工作空间目录（默认由安装器新建），`SMOKE_AIHUB=1` 让第一次安装带 `--aihub` 并检查倒数第二行的 `AIHub:`，`SMOKE_UPGRADE=VERSION` 另以 root 的 `docker exec` 升级 Bundle 并检查 `station/` 里没有不属 root 的文件（以 root 的 `docker exec` 运行 `bundle.mjs status` 和 `pf` 之后每次都查）。`--real`（root）在本机 Docker 上用 busybox 做的替身镜像（stage 0 的 `boot`/`status`/`revert` 按契约行为）走一遍真实流程：`package-installer.sh` 打三个安装包（并核对可复现、清单、拒绝无入口镜像和 http 源），本地 HTTPS 频道经 `segfetch.sh` 10 连接下载、`docker load` zstd、override 里的镜像 ID、重跑不重建、`--upgrade`、坏镜像离线 revert 并退出 10、只留两个镜像、IPv6 `--host`（前端发布在 `[::1]`）、发布在网桥网关上的 HTTP 安装经 `--upgrade` 改为 HTTPS 且数据保留；要在 `unshare -n` 里跑（本地 HTTPS 频道）。`--dind` 在各版本的一次性 Docker-in-Docker 引擎里断网后用离线安装包跑同一流程（Docker 23、24、27 是经典存储，29 是 containerd 存储）。所有名字以 `pf286-d26-lnx-` 开头（与别的测试共用本机 Docker 时用 `PF_INSTALL_TEST_REAL_PREFIX` 换一个；经 `PF_INSTALL_TEST_NAME_PREFIX` 交给安装器，仅测试用），结束后全部删除。Mac 路径（Kiri 方式启动，root，`HOME=/root`）见 [Kiri 说明](kiri/README.md#linux-fixture-验证)。绑定源按 Docker 守护进程看到的路径解析，在容器里运行冒烟、守护进程看不到本机 `/tmp` 时，`TMPDIR` 要指向两边共享的目录。

### 安装包

```bash
./package-installer.sh v0.3.0-dev.26 /path/to/output \
  --base polyforge-base-0.3.0-dev.26-amd64.tar.zst --caddy caddy-2.10.2-alpine-aac61abc4024-amd64.tar.zst \
  --caddy-source docker.io/library/caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d \
  --channel channel.json
```

生成 `polyforge-host-installer-v0.3.0-dev.26.tar.gz`、同名 `.sha256` 和 `polyforge-host-installer-v0.3.0-dev.26.manifest.json`。包内只有顶层目录 `polyforge-host-installer/`（客户端的安装命令依赖这个名字），含 `install-workstation.sh`、`compose.linux.yaml`、`Caddyfile.linux`、`segfetch.sh`（取自 `channel/`）、`image.json`、`channel.json` 和一份简短的 README。

- `image.json` 从两个 zstd 压缩的镜像存档本身算出，两者都要带 `index.json`（主机镜像的是发布 images 步构建时由 BuildKit 写出的存档，Caddy 的是 Docker 25 起的 `docker save`）：size、sha256、`rawSize`、`imageId`（配置 digest）、`manifestDigest`；主机镜像的版本取自文件名，level 取自标签 `ai.silgrid.polyforge.base.level`，必须是 `linux/amd64`、入口为 `enter-station.sh`。
- `channel.json` 是主机镜像的 `channel.json`（`boot/CONTRACT.md` I6.2），核对 key id 后重写成一行；只接受 https 源（`segfetch.sh` 只走 https）。
- `.manifest.json` 是 installer 清单的 payload（plan-distribution v2 §4.2），少 `channel` 和 `published`：`schema`、`kind`、`version`、`file`、`size`、`sha256` 和与 `image.json` 相同的 `base`、`caddy`。发布工具加上这两项后签名。

条目排序，属主、权限和时间固定（`SOURCE_DATE_EPOCH`，默认 0），同样的输入得到同样的字节。需要 GNU tar、zstd 和 Node 24。脚本只生成，不发布。

### 浏览器端到端测试

在仓库根目录使用 Node 24 和 OpenSSL，安装 npm workspaces 依赖及 Playwright Chromium headless shell 后运行（`test:e2e` 在只有回环网卡的网络命名空间里跑，需要 root）：

```bash
npm ci
npx playwright install chromium --only-shell
npm run test:e2e
```

测试每次构建生产 React 页面，在回环 HTTPS 后启动独立 `service/src.ts`：带 launcher 给的引擎启动参数（`--config`、`--data-dir`、`--workflows-dir`），引擎在同一进程内。测试生成临时密码、TLS 证书、工作区、会话状态，以及 pf 的 Host 与 Cell 文件、引擎数据目录和内置 lane；三个 Cell 各连测试内的一个假 AIHub。Pi RPC 与 Claude `stream-json` fixture 模拟模型回复、权限请求及工具输出，无需远程凭据。
