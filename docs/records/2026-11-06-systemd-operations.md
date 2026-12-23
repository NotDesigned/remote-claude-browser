# 双机 systemd 部署运维记录

> 读者：维护者

> 状态：存档。记录的是 2026-11-06 至 2026-11-21 期间维护者自己的双机 systemd 部署（`deploy/remote/`），对应 0.2.0 之前的 `main` 分支，写成后不再修改。当前版本的部署见 [docs/deployment.md](../deployment.md)；没有 `compose.runtime.yml` 的部署打不开任何浏览器配置。

通过服务器 A 的网页操作服务器 B 上的 Claude 浏览器。这份文档记录这种部署方式的日常使用和运维细节；Docker 部署见 [deployment.md](../deployment.md)。

本项目基于 [Remote Browser](https://github.com/mystxcal/remote-browser) 修改，固定上游版本记录在 [UPSTREAM_COMMIT](../../UPSTREAM_COMMIT)，原始介绍保留在 [UPSTREAM.md](../../UPSTREAM.md)。

## 实际部署

- **A**：Caddy 提供 HTTPS，SSH 隧道将请求转发到 B 的本机端口；A 不运行 Claude 页面。
- **B**：独立非 root 用户运行 Chromium、页面采集与控制 Agent，保留浏览器沙箱。
- **客户端**：接收受约束的 DOM 或文本增量，不执行 Claude 原始脚本；登录态留在 B。
- 浏览器控制使用进程内 CDP 管道，不开放公网 CDP；B 的 Agent 监听 `127.0.0.1:3010`。
- B 的 Profile 位于 `/var/lib/claude-browser/profile`，部署替换运行目录时保留它。

隐私目标是将站点可观察的浏览器环境迁移到 B；这不保证匿名，也不保证通过站点验证。

## 使用

1. 打开 <https://claude.example.com>，输入工作台的用户名和密码。
2. 选择自己的浏览器配置并打开 Claude，复用该配置在 B 的登录状态；需要时在远程页面手动登录。
3. 顶部的“页面 / 画面”在同一页面内切换视图：日常用“页面”，听写、朗读和语音模式在两者中都可用，声音和麦克风都在你自己的设备上。
4. 登录、验证码或复杂页面显示不全时，切到“画面”查看 B 的实际浏览器图像并手动操作，完成后切回即可；所有视图共用 B 上同一会话。

首次启动且用户数据库为空时，使用 **B 的 `/etc/claude-browser/agent.env`** 中的 `MIRROR_ACCESS_PASSWORD` 创建管理员；默认用户名为 `admin`。A 上的同名文件是维护脚本使用的副本。此后用户和密码保存在 SQLite 中，修改环境变量不会重置现有密码；这些凭据与 Claude 账户不同，不要把配置文件提交到仓库。

用户在「我的账号」修改自己的密码；管理员在「用户管理」重置指定用户的密码。改密会立即撤销该用户所有设备的工作台登录并断开当前连接，需要重新登录，无需重启服务。浏览器配置和 Claude 登录数据保留。

管理员禁用用户会撤销其全部工作台登录、关闭其远程会话和浏览器进程，并暂停其私有 CPA；浏览器配置数据保留。重新启用后用户需重新登录。`MIRROR_AUTH_SECRET` 用于设备和会话归属签名，应保持稳定，不用于撤销用户登录。

会话不设固定数量上限，新开和休眠恢复都按可用内存准入。其他客户端直接访问同一入口，同一设备打开多个窗口会分别创建会话，在线设备数按设备身份统计。各自拥有独立窗口、标签页、输入、滚动、视口和视图模式。同一会话新打开的页面自动接管，旧页面停止输入与重连并显示提示。

资源状态在右上角 ⋯ 菜单的“服务状态”里：在线设备数、已登记会话数（含休眠会话）、CPU（按 B 全部逻辑核折算为 0–100%）、整机内存（用量／总量）、服务内存（浏览器服务用量／上限）和延迟。数据超过 10 秒未更新时显示为“—”。内存紧张时，服务状态菜单里会显示提示。

网页切到后台会断开连接，切回时自动重连。断开全部连接 15 分钟后，自动关闭远程窗口释放内存；正在生成回复或进行 CPA 授权时暂缓。短暂切换保留原页面和草稿；休眠后重连会恢复标签页网址及当前标签，未发送草稿不会保留。无运行会话的浏览器进程空闲 15 分钟后关闭。连续休眠满 24 小时后自动结束会话，保留浏览器配置和登录状态。也可以手动选择“结束会话”。

同一浏览器配置下的会话共用 Claude 登录、历史、设置和额度；不同配置保持独立。任一会话登录或刷新令牌后，约 5 秒内同步到同配置的其他会话，停在登录页的会话会自动回到 Claude。

会话准入按 B 的实际 cgroup 内存硬上限计算，预留至少 300 MiB 或配额的 10% 给新页面。整机可用内存低于 256 MiB 时也会提示资源紧张。16 路真实长对话与生成负载的峰值尚未压测。

各会话可同时使用图像模式。图像编码按会话独立登记和释放，切回其他视图、关闭远程页、切换标签页或断开全部观看连接后停止该会话的采集。

页面和画面视图默认显示标签栏和地址栏，可在标签栏右侧或 ⋯ 菜单隐藏；隐藏后顶栏显示紧凑的后退、刷新和网址，远端打开新窗口时标签栏自动出现。⋯ 菜单还可以另开独立会话、结束本会话、切换外观（跟随系统／浅色／深色）。

页面显示正在同步时，等待同步完成再输入。

两种页面均支持本机中文输入法。图像模式先点击远端输入框，再切换本机输入法；候选窗口在本机显示，确认后的完整文本写入 B。操作者在文字页面使用本机系统光标，观看者仍可看到远端回放光标。

地址栏右侧 `RTT` 是客户端经 A 到 B 网关的网络往返采样，不包含网页执行和回放。展开后显示实际采用的 DOM 回放缓冲；图像模式不使用此缓冲。

网关连通与网页进程健康分别检查。网页崩溃时会清除旧缓存、丢弃待处理输入，并在原标签页自动重载。一分钟内最多自动恢复两次，失败后显示刷新提示。图像模式启动及首帧均有时限，缺首帧时只补一次受限截图，失败自动退回 DOM。新开和休眠恢复按可用内存准入，每个会话首次打开 `MIRROR_START_URL=https://claude.ai/`，保留原 Profile。会话登记存于 Profile 下的 `client-sessions.json`，需要稳定的 `MIRROR_AUTH_SECRET` 维持设备身份。

当前 B 设置 `MIRROR_CANVAS_SNAPSHOTS=0`，关闭采集器可选的画布位图 Worker，避免其临时 Blob 资源初始化触发 Chrome 的来源校验崩溃。图标字体、DOM 和原生图像模式不依赖该 Worker；复杂画布请使用图像模式。

图像模式的清晰度在 ⋯ 菜单选择，按设备记住：高（最大 2560×1440，JPEG 质量 80，每 2 帧取 1 帧，默认）、中（1600×900，质量 65，每 2 帧取 1 帧）、低（960×540，质量 50，每 3 帧取 1 帧）。帧以二进制 JPEG 传输，并按客户端确认控制在途帧数，网速慢时显示最新画面而不是积压旧帧。

## 单核 A 的资源约束

CPU 百分比按一个逻辑 CPU 计算，内存额度覆盖所在 cgroup 的所有子进程。

| 主机与范围                 | CPU 上限       | 内存硬上限 |
| -------------------------- | -------------- | ---------- |
| A：`claude.slice` 项目合计 | 50%            | 1 GiB      |
| A：维护任务                | 35%            | 960 MiB    |
| A：SSH tunnel              | 15%            | 64 MiB     |
| B：浏览器与显示合计        | 380%（3.8 核） | 3584 MiB   |
| B：浏览器及 Agent          | 350%（3.5 核） | 3328 MiB   |
| B：Xvfb 显示               | 20%            | 128 MiB    |

B 已升级为 4 个逻辑 CPU、4 GB 内存，浏览器的内存软上限为 3072 MiB，浏览器与显示合计软上限为 3328 MiB。各会话共用这份资源预算，新增会话仍需通过内存准入检查。

维护入口为 [scripts/limited-run.sh](../../scripts/limited-run.sh)：通过 systemd 施加总额度，并用 `flock` 串行。构建及测试设置单 worker，维护进程降低调度优先级。不要在 A 直接启动上游完整 CI 或并行浏览器验收。

维护任务的线程及进程合计上限为 256，项目合计为 320；旧的 128/192 上限会阻止测试 Chromium 创建必要线程。CPU 和内存额度仍按上表限制。

## 构建、测试与部署

前置条件：A 安装 Node 22.23.1 以上的 22.x、pnpm 9.15.9、systemd、Caddy，并可通过 `ssh <server>` 连接 B。B 已安装 Node 22、Chrome、Xvfb、ffmpeg（画面模式的 H.264 编码，缺失时退回 JPEG）、xdotool 和 xwininfo（画面模式直接读取显示内容并达到设备分辨率，缺失时退回 screencast 和 CSS 尺寸）、字体及网络隔离工具，准备好非 root 服务用户、Profile 目录和 `/etc/claude-browser/agent.env`。

首次使用维护入口前，在 A 安装资源 slice：

```sh
install -m 644 deploy/remote/claude.slice deploy/remote/claude-maintenance.slice /etc/systemd/system/
systemctl daemon-reload
bash scripts/limited-run.sh pnpm install --frozen-lockfile --child-concurrency=1
```

日常命令均经过资源限制，按顺序执行：

```sh
pnpm build
pnpm typecheck
pnpm test
bash deploy/remote/deploy.sh
```

`pnpm test` 仅运行单元测试，不自动启动浏览器。以下端到端测试仅手动、受限执行：

```sh
pnpm test:semantic
pnpm test:remote
```

浏览器测试需要单独准备测试 Chromium。`test:remote` 会控制已部署的远端会话并导航测试页面，只应在未使用正式会话时执行。

`bash scripts/limited-run.sh pnpm exec tsx scripts/renderer-recovery-smoke.mts` 仅在 A 的临时浏览器中模拟网页崩溃，验证原标签页恢复及恢复后的图像帧，不连接正式会话。

`bash scripts/limited-run.sh pnpm exec tsx scripts/input-latency-smoke.mts` 使用一个临时 Chromium 中的两个本地测试页面，验证本机光标，以及两种视图将“分析AI问题”和后续原生中文完整输入到测试远端；不连接正式会话。`scripts/latency-probe.mjs` 仅被动采样 A 到 B 网关的 RTT 与事件频率，不发送控制输入。

`bash scripts/limited-run.sh pnpm exec tsx scripts/two-client-smoke.mts` 使用一个临时 Chrome 和两个客户端，验证输入、视口、模式、弹窗、下载、剪贴板、跨会话拒绝、重连及已结束会话编号复用，不连接正式 Claude。前端会话流程另由 `scripts/client-ui-smoke.mjs` 验证。

部署脚本在 A 构建并打包，将版本化运行目录放入 B 的 `/opt/claude-browser/releases/`，更新 `current` 链接并重启服务。HTTPS 站点配置参考 [deploy/remote/Caddyfile](https://github.com/NotDesigned/remote-claude-browser/blob/v0.6.14/deploy/remote/Caddyfile)，应合并到现有 Caddy 配置。

## 状态与排查

```sh
# A：入口和隧道
systemctl status caddy claude-tunnel --no-pager
journalctl -u claude-tunnel -n 30 --no-pager
systemctl show claude.slice -p CPUQuotaPerSecUSec -p MemoryCurrent -p MemoryMax
curl --fail https://claude.example.com/healthz

# B：浏览器和虚拟显示
ssh <server> 'systemctl status claude-browser claude-display --no-pager'
ssh <server> 'journalctl -u claude-browser -n 30 --no-pager'
```

资源配置位于 [deploy/remote](https://github.com/NotDesigned/remote-claude-browser/tree/v0.6.14/deploy/remote)。达到额度后任务会变慢或失败，应查看服务状态与日志，不要通过移除额度重试。

## 验证状态与授权

受控测试覆盖文本差分、持久化操作回执、独立会话、并发图像和无需导航的连续标题更新。生产 Chromium 验收覆盖真实 Claude 的中文发送、公式、流式同步、停止生成、草稿恢复、附件读取、文件下载、历史切换，以及 DOM 选区替换、发送清空和本机剪贴板。记录保存在 `artifacts/`。

WebKit 26.0 的生产触屏验收通过匿名模式切换、模型菜单、编辑器聚焦、中文输入、发送按钮激活和提交内容一致性检查。用户已确认 iPhone 上的匿名切换与输入后发送按钮正常。较新的 Linux WebKit 测试进程在匿名模式切换后原生崩溃，该引擎的完整回归仍未通过。16 会话满负载压测仍待完成。

保留上游 Apache-2.0 授权及第三方声明：[LICENSE](../../LICENSE)、[NOTICE](../../NOTICE)、[THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)。上游安全边界见 [docs/security.md](../security.md)。

## 附：迁移到 Docker 和在原服务端上发布（原 docs/deployment.md 的两节）

### 从 systemd 部署迁移

`deploy/remote/migrate-to-docker.sh` 把双机 systemd 部署换成 Docker，在入口机上分步执行：

```bash
export REPO_URL=https://github.com/NotDesigned/remote-claude-browser.git
export SERVER_IMAGE=ghcr.io/notdesigned/remote-claude-browser-server:latest
export TUNNEL_IMAGE=ghcr.io/notdesigned/remote-claude-browser-tunnel:latest

bash deploy/remote/migrate-to-docker.sh prepare   # 在服务端安装 Docker，备好镜像，不影响运行中的服务
bash deploy/remote/migrate-to-docker.sh cutover   # 切换服务端，打开的页面会中断，不健康时自动退回
bash deploy/remote/migrate-to-docker.sh tunnel    # 切换入口机的隧道，反向代理不用改
bash deploy/remote/migrate-to-docker.sh rollback  # 随时退回 systemd
```

迁移后服务端使用主机网络（`compose.hostnet.yml`）。迁移会把 Chrome 配置复制给容器里的 Chromium，原配置不会被修改。容器里的 Chromium 版本不能低于原来的 Chrome，否则配置无法打开。网站会看到浏览器品牌变成 Chromium，部分网站可能要求重新验证。退回 systemd 后，在容器里新产生的登录状态不会带回去。

### 资源紧张的双机部署

`deploy/remote/deploy-container.sh` 从入口机发布已经构建、验收过的网关和前端产物。它显式组装浏览器服务、可选主机网络及 Xray 出站的 Compose 文件，不发布入口代理、域名、证书或 CPA 服务；在运行中的服务端镜像上只增加文件层，不在服务端安装依赖或编译源码，保留现有 Chromium 与持久化浏览器资料。这要求基础镜像已提供 Node 22.23.1、`node:sqlite`、`tzdata` 和标准的 `/data/profile` 布局。

```bash
export REMOTE_HOST=server.example.com
export REMOTE_SSH_IDENTITY=/path/to/administrative-ssh-key
export REMOTE_SSH_KNOWN_HOSTS=/path/to/verified-known-hosts
bash deploy/remote/deploy-container.sh
```

SSH 身份必须有部署权限，不能使用只允许端口转发的隧道密钥。脚本默认服务端目录为 `/opt/claude-browser/docker`，可用 `REMOTE_SERVER_DIR` 覆盖。镜像校验通过后，脚本短暂停服，备份用户数据库、会话归属等管理元数据，再切换容器；失败会恢复旧镜像、Compose 配置和这些元数据。发布记录和回滚备份保存在服务端 `/opt/claude-browser/container-releases/`，其中含凭据。
