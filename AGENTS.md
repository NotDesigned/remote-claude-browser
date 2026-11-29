# 编程助手工作规范

> 读者：在本仓库改代码的编程助手

参与 Remote Claude Browser（RCB）开发与安全加固时，必须遵守本文的对手模型、验证要求与工程纪律。通用开发命令、文档规范与术语表分别见 [CONTRIBUTING.md](CONTRIBUTING.md) 和 [docs/documentation.md](docs/documentation.md)。

## 对手模型与防护边界

**只针对对手模型以内的风险做防护，不做无谓的折腾或过度工程。**

### 需要防护的对手方

- **Anthropic 及边缘防线**：`claude.ai`、`claude.com`、`anthropic.com` 及其前方的 Cloudflare / Turnstile 风险检测。
- **支付与登录合作方**：`js.stripe.com` 以及 Google 等 OAuth 登录链路。
- **「收件箱」外部发件人**：防跟踪像素、外链回环/私网跳转、样式外连、脚本注入与双向控制符伪装。

### 必须守住的核心防线

- **出口与 IP 隔离**：每个浏览器配置使用独立 Mihomo 网络命名空间，禁止静默直连回退，禁止跨配置复用音视频分段直连代理连接池，阻断私网/回环/保留网段与 WebRTC 本地地址泄露。
- **身份与跨帧一致性**：内核（AliasMode）的系统身份、出口时区、`Accept-Language`、`Sec-CH-UA-*` 高熵头、Worker 与顶层页面、顶层页面与跨源验证/支付子帧（`screen`、`outerWidth`/`outerHeight`、DPR）必须一致；手机端触控模拟保持 `maxTouchPoints: 1`，避免与 `macOS` 身份组合触发 iPadOS 误判。
- **录制代理隐蔽性**：严禁在生产路径启用 `Runtime.enable`、`Debugger.enable`、`Console.enable`、`Log.enable` 或 `Profiler.*`；主世界不留 CDP 绑定或可见全局标记；所有替换的内置函数与访问器必须保留原生品牌校验、零参数错误语义、同源空白与 `srcdoc` 子帧的跨 realm `toString` 掩码，且在主 realm 中不得暴露裸 `Proxy`（需通过 `Object.setPrototypeOf(fn, fn)` 环检测）。
- **「收件箱」隔离**：排版视图严禁任何外部资源加载、脚本执行与危险 CSS 函数，保留明确的外链确认与未通过 DMARC 提示。

### 明确不在防护范围内（不要浪费精力）

- **远端出口机的 TCP 栈特征**：目标站点看到的 TCP SYN / JA4T（窗口大小、选项顺序、MTU 等）由远端代理服务器的操作系统内核决定，RCB 容器与浏览器侧无法也无需伪造（例如 `who.1ms.dog` 的 `Connection fingerprint` 提示）。
- **依赖修改 V8 / Chromium 源码的栈帧深度检测**：JS 层替换 `Function.prototype.toString` 不可避免会多出包装调用帧（见 `packages/gateway/src/browser/stealth-baseline.json` 中的 `stack.shape`），不要为了迎合 `CreepJS` 的 `Object.create(fn).toString()` 栈帧规则（`hasToStringProxy` / 误报的 `webDriverIsOn`）或 `fpscanner` 过时的 `"webdriver" in navigator` 规则引入脆弱的侵入式改造。

## 指纹与反检测验证要求

凡改动 `packages/agent`、浏览器启动参数、视口/触控模拟、出口网络、代理请求头或 `claude.ai` 注入逻辑，除常规单测与 `pnpm run test:stealth`（修复基线内泄露时须同步删减 `packages/gateway/src/browser/stealth-baseline.json` 对应条目）外，**必须使用生产同款配置（headful AliasMode + 真实录制代理注入、零 `Runtime.enable`）对下列检测站点完成实测核验**（严禁自动点击或绕过任何验证码/人机挑战）：

| 检测站点                                   | 验收基线                                                                                                                                                                                                                    |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `https://who.1ms.dog/`                     | 评级 `A` 或 `A+`；`Tampered environment`、`Anti-detect browser traces`、`Automation`、`User agent vs system`、`WebRTC leak`、`DNS leak` 全通过，跨帧 `lies` 为 0（允许忽略由远端出口机内核导致的 `Connection fingerprint`） |
| `https://bot-detector.rebrowser.net/`      | `runtimeEnableLeak`、`navigatorWebdriver`、`cdpBindingGlobals`、`headless`、`workerConsistency`、`platformMismatch`、`mobileEmulation`、`nativeTampering`、`storagePartitioning` 全部绿灯（0 红 0 黄）                      |
| `https://bot.sannysoft.com/`               | 全部检测项绿灯（0 失败 0 警告）                                                                                                                                                                                             |
| `https://www.browserscan.net/`             | 指纹真实度 `100%`；`/bot-detection` 页面判定 `Normal`（`WebDriver`、`CDP`、`Navigator`、`User-Agent` 均正常）                                                                                                               |
| `https://pixelscan.net/bot-check`          | `Navigator`、`Webdriver`、`CDP`、`User Agent` 各项参数全 `Clear`                                                                                                                                                            |
| `https://bot.incolumitas.com/`             | `New Detection Tests` 与 `Intoli` 全部 `OK`（忽略 `fpscanner.WEBDRIVER` 过时检测）                                                                                                                                          |
| `https://browserleaks.com/webrtc`          | `WebRTC Leak Test` 为 `No Leak`，无本地内网 IP 泄露                                                                                                                                                                         |
| `https://tls.peet.ws/api/all`              | TLS JA4 与 HTTP/2 Akamai 特征与当前内核版本一致                                                                                                                                                                             |
| `https://abrahamjuliot.github.io/creepjs/` | Worker / WebGL / Screen / Audio 一致，且 `hasIframeProxy: false`、`hasBadChromeRuntime: false`、`hasBadWebGL: false`（已知 `stack.shape` 引起的 `hasToStringProxy` / `webDriverIsOn` 误报不阻断）                           |

## 提交与验证纪律

- 改动后仅格式化修改过的文件：`pnpm exec prettier --write <文件>`；提交前跑通 `pnpm run docs:check`、`pnpm run build`、`pnpm run typecheck` 与 `pnpm run test`。
- 严禁提交 `.env`、`local/`、真实凭据、私人页面截图、浏览器数据或临时脚本；代码注释、提交信息与发布说明保持规范的工程与安全表述。
- 涉及版本发布时按 [CONTRIBUTING.md](CONTRIBUTING.md#发布) 同步更新全部 `package.json`、`CHANGELOG.md`，等 `main` 上 CI 全绿后再打 tag 并等待镜像工作流发布。
