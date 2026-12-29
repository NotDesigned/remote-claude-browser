# 参与开发

> 读者：改代码的开发者和发布版本的维护者

小而可测、带来明确兼容性或部署收益的改动最容易审阅。漏洞请按 [SECURITY.md](SECURITY.md) 私下报告，不要开公开 issue。提交贡献即表示你同意按 Apache License 2.0 授权。

## 开发环境

Node 的版本见 `.nvmrc`，pnpm 由 corepack 按 `package.json` 安装：

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm build
```

`package.json` 里的脚本经 `scripts/limited-run.sh` 运行。装了 `deploy/remote/claude-maintenance.slice` 的主机上，它限制 CPU 和内存，并且一次只运行一个任务，达到限额时任务变慢或失败；其他机器上它直接运行命令。

### 本地运行

```bash
# 终端 1：网关，127.0.0.1:3000
MIRROR_E2E=1 CHROME_PATH=/path/to/chrome pnpm --filter @mirror/gateway dev
# 终端 2：查看器，127.0.0.1:5173，把请求转发给网关
pnpm dev
```

`MIRROR_E2E=1` 让没有绑定节点的浏览器配置也能打开，同时**关闭全部访问控制**，只能用于本机开发。网关使用构建好的采集脚本，改了 `packages/agent` 后要重新构建。要连同出口和 CPA 一起调试，用 Docker：

```bash
docker compose -f compose.yml -f compose.runtime.yml up -d --build
```

变量的含义见 [docs/configuration.md](docs/configuration.md)。

## 测试

| 命令                 | 内容                                                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm check`         | 不用构建的检查：格式、文档、版本和更新记录、CI 覆盖、rrweb 版本和补丁、lint、包之间的边界、没有用到的代码和循环依赖                                          |
| `pnpm test`          | 各包、`deploy/` 和 `scripts/` 的单元测试                                                                                                                     |
| `pnpm run ci`        | 以上两项，加上构建、类型检查和两项浏览器测试；需要 `CHROME_PATH`                                                                                             |
| `test:` 开头的脚本   | 真实浏览器里的测试，用本地模拟服务和测试页，先构建。`test:remote` 例外：它登录并操作 `SMOKE_ORIGIN` 指定的已部署服务，只在没有人使用时运行                   |
| `smoke:` 开头的脚本  | 部署的端到端检查，需要 Docker；宿主机的 Docker 使用 AppArmor 时先运行 `sudo scripts/install-apparmor.sh`，`smoke:cpa-tenancy` 要先构建 CPA 镜像（命令见 CI） |
| `pnpm check:compose` | 对[部署文档](docs/deployment.md#可用的-compose-组合)列出的每个 compose 组合执行 `docker compose config`                                                      |

CI（`.github/workflows/ci.yml`）运行每一项测试；不在 CI 里的列在 `scripts/check-repo.mjs`，写有原因。参数和变量见各个脚本。改动时先运行对应的那几项：

| 改了什么                   | 运行                                                                                                                                                                                                                                                                         |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 采集脚本、注入、浏览器启动 | `pnpm test:stealth`、`pnpm test:accept`、`packages/agent/test/` 下的验收、`pnpm bench:cold-start`；另见 [AGENTS.md](AGENTS.md)                                                                                                                                               |
| 实时树                     | `pnpm test:live-tree-accept`、`pnpm bench:live-tree`                                                                                                                                                                                                                         |
| 输入框和输入法             | `pnpm test:composer-input`、`pnpm test:composer-layout`、`pnpm test:input-races`、`pnpm test:forms`、`pnpm test:ime-middle`、`pnpm test:chat-sim`                                                                                                                            |
| 滚动、触摸、画面模式       | `pnpm test:scroll`、`pnpm test:mobile-input`、`pnpm test:tap-target`、`pnpm test:pixel-ui`、`pnpm test:picture-scroll`、`pnpm test:picture-read`、`pnpm test:picture-tabs`、`pnpm test:picture-rest`、`pnpm test:frame-colours`、`IME_MIDDLE_PICTURE=1 pnpm test:ime-middle` |
| 会话、标签页、断线         | `pnpm test:connection`、`pnpm test:tab-switch`、`pnpm test:two-client`、`pnpm test:tab-rest`、`pnpm test:temporary-tabs`、`pnpm test:renderer-recovery`                                                                                                                      |
| 工作台的界面               | `pnpm test:client-ui`、`pnpm test:bars`、`pnpm test:network-ui`、`pnpm test:users-ui`、`pnpm test:profiles-ui`                                                                                                                                                               |
| 网页自己的动画             | `pnpm test:cross-fade`、`pnpm test:mobile-input`                                                                                                                                                                                                                             |
| 页面刚打开时的样子         | `pnpm test:first-look`                                                                                                                                                                                                                                                       |
| 网页的对话框               | `pnpm test:page-dialogs`                                                                                                                                                                                                                                                     |
| 通行密钥                   | `pnpm test:passkey`                                                                                                                                                                                                                                                          |
| Claude 扩展的面板          | `pnpm test:claude-extension`                                                                                                                                                                                                                                                 |
| 声音和视频                 | `pnpm test:voice-echo`、`pnpm test:rtc-media`                                                                                                                                                                                                                                |
| 镜像、出口、CPA            | `pnpm smoke:compose`、`pnpm smoke:profile-egress`、`pnpm smoke:cpa-tenancy`、`scripts/proxy-smoke.sh`                                                                                                                                                                        |

浏览器测试使用 `CHROME_PATH` 指定的 Chrome，没有设置时找本机的 Chrome。

**仿真的聊天页面**：`scripts/fixtures/chat-sim/` 是一个小网站，行为照着使用者常用的聊天页和编程会话页做，文字和样子是自己的。它像什么、不像什么、网址能带哪些参数，写在它的 `index.html` 里。

- `pnpm sim` 在本机提供它，用浏览器打开看。
- `pnpm test:chat-sim` 在工作台里用它打字、发送，逐帧比较这边和网页的输入框；加 `--picture` 则在画面模式里做同样的事。它找到而还没有修的问题列在脚本的 `OPEN` 里，修好一个就删掉一个。
- 改了它的输入框，运行 `pnpm sim:check --product <0.19.4 的目录>`：真实页面上每一帧的记录是用 0.19.4 做的。`--faults` 说出某个版本里几个已知问题各持续多久。

改了界面，运行 `pnpm gallery`，看 `artifacts/gallery/`：每个界面的浅色和深色、桌面和手机截图。

## 改动准则

- 保留语义 DOM 路径，不要换成纯画面的远程桌面。
- 行为改动要配确定性的单元测试或测试夹具。
- 宁可发新快照、做有上限的恢复，也不要无上限的队列或脆弱的修补逻辑。
- 只格式化你改过的文件：`pnpm exec prettier --write <文件>`。
- 文档和代码在同一个 PR 里改，写法见 [docs/documentation.md](docs/documentation.md)。无关的重构分开提交。

## 依赖更新

Dependabot（`.github/dependabot.yml`）每天检查 `deploy/` 下的基础镜像，每周检查其他依赖。只把 CPA 换成同一主版本里新版本的 PR，由 `.github/workflows/cpa-auto-merge.yml` 开启自动合并；其他更新由人审阅。自动合并需要仓库开启「Allow auto-merge」，并且 main 要求 CI 的检查通过（至少 `containers` 和 `runtime`）。`GITHUB_TOKEN` 完成的合并不触发 main 上的 CI 和镜像工作流，这样的更新随下一次推送或版本发布进入预构建镜像。

## 发布

1. 看一遍「未发布」：升级步骤和已知限制写全了；接口有变化时写明需要的 remote-cc 版本，并更新 [docs/remote-cc.md](docs/remote-cc.md#compatibility)。它就是发布说明的正文。
2. 在最新的 main 上运行 `pnpm release <版本>`。它改好全部版本号和 `CHANGELOG.md`，检查后提交到分支 `release-<版本>`。
3. 推送分支、开 PR。只含版本信息的 PR 只运行静态检查，因为它的代码已经在 main 上测过。
4. 合并后给 main 上的这个提交打 tag 并推送。`Images` 工作流等这个提交的 CI 通过，发布镜像，再建 GitHub 发布。

改了安装、升级或数据格式的版本，发布前在干净的 Linux 主机上照 [README 快速开始](README.md#快速开始)走一遍，再从上一个版本升级一次：配置能打开，用户和浏览器配置都还在。新增依赖或随镜像分发的程序时，确认许可证并更新 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
