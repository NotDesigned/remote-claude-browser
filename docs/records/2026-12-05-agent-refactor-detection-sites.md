# 采集脚本整理后的检测站点核验

> 读者：维护者

> 状态：存档。2026-12-05 在分支 `refactor/rcb-agent` 的 `1b7b1df` 上测得，对照组是同一天 `main` 构建的服务端镜像；写成后不再修改。核验要求见仓库根目录的 `AGENTS.md`。

## 结论

分支对 `packages/agent` 的改动（采集脚本包进闭包、加固模式的 `FontFace` 和 `FontFace.prototype.constructor`、替换函数改用启动时取好的原生函数、`permissions.query` 的通知权限答 `prompt`、发送队列的时机）在 `AGENTS.md` 列出的九个检测站点上没有让任何一项比 `main` 变差。两边不一样的地方只有每个账号随机的系统身份（显卡、屏幕、线程数）和 sannysoft 的通知权限一行（`main` 是权限 API 里不存在的 `default`，分支是 `prompt`，和真实 Chrome 一致）。

## 环境

- 两个服务端镜像：分支和 `main` 各自用 `deploy/Dockerfile.server` 构建，按 `compose.yml` 和 `compose.fingerprint.yml` 启动，AliasMode 155.0.8059.85，Xvfb 有窗口运行，新账号是 Windows 身份。
- 注入走生产路径：网关从文档开头注入加固模式的采集脚本，不调用 `Runtime.enable`。
- 和生产不同的地方：为了用测试路由打开账号和读页面文字，两边都设了 `MIRROR_E2E=1`，也就没有接出口运行时，浏览器直接用本机网络出站。所以两边都有同样的、和采集脚本无关的扣分：时区（UTC）和 IP 所在地不一致，DNS 解析器在本机所在地。

## 结果

两边结果相同的项：

| 检测站点                    | 结果                                                                                                                                                                                                  |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| who.1ms.dog                 | 评级 B，扣分只有「时区和 IP 不一致」「时区在中国」「语言指向中国」和人人都有的「可追踪指纹」；`Tampered environment`、`Anti-detect browser traces`、`Automation`、`User agent vs system`、`WebRTC leak` 通过；Lie detection 54 项未发现改写，iframe 一致 |
| bot-detector.rebrowser.net  | 0 红 0 黄；`runtimeEnableLeak`、`navigatorWebdriver`、`cdpBindingGlobals`、`headless`、`workerConsistency`、`platformMismatch`、`mobileEmulation`、`nativeTampering`、`storagePartitioning` 绿灯 |
| bot.sannysoft.com           | 31 项通过，0 失败 0 警告                                                                                                                                                                              |
| browserscan.net             | 指纹真实度 90%（两边相同，扣分来自时区和 IP）；`/bot-detection` 的 `WebDriver`、`WebDriver Advance`、`CDP`、`Navigator`、`User-Agent` 均为 `Normal`                                                     |
| pixelscan.net/bot-check     | `Navigator`、`Webdriver`、`CDP`、`User Agent` 全部 `Clear`                                                                                                                                            |
| bot.incolumitas.com         | `New Detection Tests` 和 `Intoli` 全部 `OK`；唯一的 `FAIL` 是可忽略的 `fpscanner.WEBDRIVER`                                                                                                           |
| browserleaks.com/webrtc     | 没有本地内网地址，只有出站的公网地址                                                                                                                                                                  |
| tls.peet.ws                 | JA4 `t13d1517h2_8daaf6152771_cb7bf5808d99`，HTTP/2 Akamai 指纹 `52d84b11737d980aef856699f885ca86`，两边一致                                                                                            |
| CreepJS                     | `hasIframeProxy`、`hasBadChromeRuntime`、`hasBadWebGL`、`hasHighChromeIndex` 均为 `false`，Worker 没有矛盾；`hasToStringProxy` 为 `true`，属于已知误报，两边的 lies 列表和哈希完全相同                 |

没有覆盖的：出口运行时接上后的时区、DNS 和 WebRTC 结果。这几项由出口和浏览器启动参数决定，分支没有改动。
