# 文档规范

> 读者：改代码或改文档的人（维护者、贡献者、写文档的 agent）

Remote Claude Browser（RCB）和 remote-cc 共用「术语」一节，两边逐字相同，同一天改；其余各节按仓库写。

文档检查（RCB 的 `pnpm docs:check`，remote-cc 的 `go test ./internal/docs`）在 CI 里运行，覆盖链接和锚点、孤立文件、读者行、长度、禁用词、版本历史和临时标记，以及文中的变量、文件、命令和界面标签是否存在。下面是要人判断的部分。

## 规则

- **一事一处。** 每个主题只在它的归属文件里完整写一次，其他文件最多写一句概括，再加一个链接。数值、默认值、命令参数和路由不在别处复述，否则几处说法迟早互相矛盾。
- **一个文件只给一类读者**，只写这类读者要做的事。使用者的文档不写部署，部署者的文档不写逐步点击的界面操作。一个主题少于约 80 行时写成某个文件里的一节。
- **只写当前版本能走通的路径。** 直接改原文，不按版本往后追加。走不通的路径从文档里删掉，对应的代码要么修好，要么删掉。历史、迁移办法和破坏性变更只写进 `CHANGELOG.md`。
- **说明、记录和实现细节分开放。** 带日期的评测、复盘和计划放在 `docs/records/YYYY-MM-DD-主题.md`，开头写清状态和对应的版本，写成后不再修改。设计取舍写在 `docs/architecture.md` 的「决策」一节，每条不超过三句。函数名、协议帧编号、调参经过和测试日志写在代码注释里。
- **以代码为准。** 数值旁边注明它来自哪个文件。命令的参数让读者看它自己的帮助，文档只写任务示例。
- **跨仓库各写各的一侧。** RCB 写 `/api/remote-cc/v1` 接口契约、令牌、授权和撤销，以及工作台里的操作；remote-cc 写 CLI 流程、出口主机的部署、出网机制和它的用户名规则。提到对方时写一句话，再用绝对 URL 链接到对方 `main` 分支上的固定英文锚点。锚点改名或删除视同接口变更。接口有变化时，两边的 CHANGELOG 都写明需要对方的哪个版本。
- **正文用中文，一个概念只用一个词**，以「术语」表为准。命令、变量、路径和标识符保持英文，写在反引号里；界面上的标签照抄原文，写在「」里，菜单路径写成「管理后台 → 用户」。占位符写成 `<服务器>`、`<用户名>`，示例域名用 `browser.example.com`。
- **文档和代码在同一个 PR 里改。**

## 例外

法律文件、社区惯例文件（`SECURITY.md`、`CODE_OF_CONDUCT.md`）和冻结的 `UPSTREAM.md` 可以用英文，不进 README 的「文档」表。代码里的文字用英文：帮助文字、注释、安装脚本的提示。`.github/` 下的模板不进「文档」表。

## 归属表

| 主题                                                                                              | 归属                                                     |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| 可用的 compose 组合                                                                               | `docs/deployment.md`「可用的 compose 组合」              |
| 公网入口需要转发的路径                                                                            | `docs/deployment.md`「公网入口」                         |
| 备份清单（各 sqlite 文件、`proxy-sources.json`、runtime 密钥、浏览器配置数据、每个用户的 CPA 卷） | `docs/deployment.md`「备份」                             |
| 超时与上限（登录有效期、会话宽限、每人离线保留、空闲关闭、休眠、每人配置数、内存准入、PID）                     | `docs/deployment.md`「资源与超时」                       |
| 环境变量和构建参数                                                                                | `docs/configuration.md`                                  |
| 浏览器配置、页面模式和画面模式、「设置出口」「检查出口」、当地时间、系统身份                      | `docs/usage.md`                                          |
| 网页的对话框                                                                                      | `docs/usage.md`「网页的对话框」                          |
| 通行密钥的使用                                                                                    | `docs/usage.md`「通行密钥」                              |
| Claude 扩展：安装、使用、移除 / 权限和网站能否察觉 | `docs/usage.md`「Claude 扩展」 / `docs/security.md`「Claude 扩展」 |
| CPA 的使用、调用 Key、原生管理面板                                                                | `docs/usage.md`「CPA」                                   |
| 启用 CPA、cpa-broker、CPA 卷                                                                      | `docs/deployment.md`「CPA」                              |
| 收件箱：使用 / 域名和地址 / Resend 配置                                                           | `docs/usage.md` / `docs/admin.md` / `docs/deployment.md` |
| 停用和删除用户的效果、会话上限、资源归属                                                          | `docs/admin.md`                                          |
| 批准电脑、登录横幅「打开授权页」                                                                  | `docs/usage.md`「remote-cc」                             |
| 批准出口主机                                                                                      | `docs/admin.md`「出口主机」                              |
| remote-cc 接口契约、电脑和 RCB 账号的对应关系                                                     | `docs/remote-cc.md`                                      |
| 威胁模型、信任边界                                                                                | `docs/security.md`                                       |
| 漏洞报告                                                                                          | `SECURITY.md`                                            |
| 组件、数据流、不变量、决策                                                                        | `docs/architecture.md`                                   |
| 版本历史和升级步骤                                                                                | `CHANGELOG.md`                                           |
| 开发、测试、发布                                                                                  | `CONTRIBUTING.md`                                        |
| 带日期的评测、复盘和计划                                                                          | `docs/records/`                                          |
| 第三方许可                                                                                        | `THIRD_PARTY_NOTICES.md`                                 |
| 文档规则、术语                                                                                    | `docs/documentation.md`                                  |
| remote-cc 的 CLI 流程、出口主机的部署、出网机制、remote-cc 用户名规则                             | 只放链接，指向下文「对外锚点」里的 remote-cc 锚点        |

## 对外锚点

本仓库的这些锚点会被 remote-cc 链接，不能随意改名：

| 文件                | 锚点            | 所在的节                              |
| ------------------- | --------------- | ------------------------------------- |
| `docs/remote-cc.md` | `identity`      | 电脑和 RCB 账号的对应关系             |
| `docs/remote-cc.md` | `approval`      | 批准流程：连接码的有效期和上限        |
| `docs/remote-cc.md` | `tokens`        | 客户端令牌和主机令牌的权限            |
| `docs/remote-cc.md` | `grants`        | 会话授权的签发、兑换和复查            |
| `docs/remote-cc.md` | `login`         | 登录横幅                              |
| `docs/remote-cc.md` | `revocation`    | 撤销和对运行中会话的影响              |
| `docs/remote-cc.md` | `api`           | `/api/remote-cc/v1` 和工作台接口      |
| `docs/remote-cc.md` | `storage`       | 存储                                  |
| `docs/remote-cc.md` | `compatibility` | 兼容版本                              |
| `docs/usage.md`     | `remote-cc`     | 「remote-cc」页签：批准电脑、登录横幅 |
| `docs/admin.md`     | `egress-hosts`  | 批准出口主机                          |

remote-cc 一侧提供下面这些锚点，本仓库链接 remote-cc 的主题时用这些 `main` 分支上的绝对 URL：

- 连接 RCB（客户端一侧）：<https://github.com/NotDesigned/remote-cc/blob/main/docs/usage.md#rcb>
- 启动时的检查：<https://github.com/NotDesigned/remote-cc/blob/main/docs/usage.md#rcb-checks>
- 出口主机的部署和节点上限：<https://github.com/NotDesigned/remote-cc/blob/main/deploy/README.md#egress-host>
- 用户名规则：<https://github.com/NotDesigned/remote-cc/blob/main/deploy/README.md#user-names>
- 出网机制和复查：<https://github.com/NotDesigned/remote-cc/blob/main/docs/architecture.md#egress>

## 术语

| 概念                 | 用词                                                                                                                                              | 英文 / 代码                         | 不要写                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------ |
| 本项目               | Remote Claude Browser（RCB）                                                                                                                      | `remote-claude-browser`             | Remote Browser（上游名，只出现在 UPSTREAM/NOTICE/THIRD_PARTY）、remote-browser |
| remote-cc 程序       | remote-cc                                                                                                                                         | `remote-cc`                         | 把程序名写成 rcc（`rcc-*` 二进制名和目录名照写）                               |
| 浏览器配置           | 浏览器配置（上下文清楚时可简称「配置」）                                                                                                          | browser profile；代码里叫 `account` | 正文里的 profile、浏览器账号、browser account                                  |
| 工作台               | 工作台                                                                                                                                            | workbench                           | workspace（代码名除外）、前端                                                  |
| 工作台用户           | 用户                                                                                                                                              | user                                | 前端用户、service users                                                        |
| 管理界面             | 「管理后台」，下设「用户」「会话」「资源」                                                                                                        | admin                               | 用户管理、admin panel                                                          |
| 网络面板             | 「网络与接入」面板，页签「代理来源」「CPA 授权与 Key」「remote-cc」；菜单项「网络与接入」                                                      | network panel                       | 「工作台 → 代理」「工作台 → API」「代理与 API」|
| 菜单 | 「⋯」菜单（页面入口、设置、当前用户和「退出登录」） | `#shell-menu`、`WorkspaceMenu` | 「工作台菜单」「工作台」菜单、「更多」 |
| 节点来源             | 代理来源                                                                                                                                          | proxy source                        | 代理池                                                                         |
| 节点                 | 节点                                                                                                                                              | node                                | 代理节点、出口节点                                                             |
| 出口                 | 出口：配置实际出网的 IP。配置（或 CPA 凭据）绑定的节点在界面上叫「网络出口」，绑定的操作叫「设置出口」 | exit | 部署默认出口、deployment default exit、绑定出口 |
| 两种查看方式         | 页面模式、画面模式                                                                                                                                | page mode、pixel mode               | 图像模式、picture mode                                                         |
| 会话                 | 会话                                                                                                                                              | session                             | 远程窗口                                                                       |
| CPA 实例             | CPA 实例（私有 / 共享）                                                                                                                           | CPA instance                        | 专用实例、共享账号池                                                           |
| 调用 Key             | 调用 Key（`rcpa_`）                                                                                                                               | calling key                         | 外部 API Key、个人 Key、inference key                                          |
| 部署的机器           | 入口机、服务端                                                                                                                                    | entry host、server                  | A/B、浏览器宿主机                                                              |
| 网关                 | 网关                                                                                                                                              | gateway                             | Agent                                                                          |
| 系统身份             | 系统身份；操作是「设置系统」                                                                                                                      | persona                             | 指纹身份                                                                       |
| 浏览器内核           | 内核（AliasMode）                                                                                                                                 | engine                              | 指纹浏览器                                                                     |
| 通行密钥             | 通行密钥（Windows、Apple 和 Google 的界面都这样叫）                                                                                                       | passkey                             | passkey（正文里）、密钥（单独使用时）、无密码登录                              |
| Claude 扩展 | Claude 扩展；它显示的侧边栏叫「Claude 面板」 | Claude in Chrome、side panel | 插件、Claude 插件、侧边栏（指工作台里的标签页时） |
| 标签页组 | 标签页组 | tab group | 标签组、分组 |
| 部署者               | 部署者：有服务器和数据卷权限的人                                                                                                                  | deployer                            | 运维者、operator                                                               |
| remote-cc 的两端     | 电脑（运行 remote-cc 的那台）、服务器（运行网关和容器）                                                                                           | this computer、server               | A、B、本机（用于泛指时）                                                       |
| remote-cc 的两种主机 | 容器（命令里写作 `HOST`：`server setup` 或 `device join` 写好的 ssh 别名）、宿主机（命令里写作 `SERVER`：以 root 或 sudo 账号连接的 Docker 主机） | HOST、SERVER                        | 混用 host、主机、服务器指代这两者                                              |
| remote-cc 服务器用户 | 服务器用户，对应容器 `rcc-<用户名>`                                                                                                               | user                                | 账号                                                                           |
| Claude 登录身份      | Claude 账号（`--account`）                                                                                                                        | account                             | 用户                                                                           |
| 对话历史             | 历史档案（`--profile`）                                                                                                                           | history profile                     | profile、配置                                                                  |
| 出口主机             | 出口主机（`rcc-egress` 容器）                                                                                                                     | egress host                         | 出口（指主机时）                                                               |
| 三种码               | 邀请码（remote-cc）、连接码（RCB 批准）、授权码（Claude 登录）                                                                                    | invite / user code / auth code      | 混用                                                                           |
| RCB 令牌             | 客户端令牌（`rcck_`，界面「已连接的电脑」）、主机令牌（`rcch_`，界面「出口主机」）                                                                | client token、host token            | —                                                                              |
| 会话授权             | 会话授权                                                                                                                                          | grant                               | 会话许可、授权（单独使用时）                                                   |
