# 页面 JS 安全与 Overlay 生命周期修复计划

> 基线：`main` @ `8c56b7dca68fd09df1f946a2a60ac5039e858c24`
> 范围：网页翻译期间的页面保护、Overlay 过滤与 HTML 快照；不涉及 PDF 翻译或小说文学翻译。

## 已确认的问题

1. `src/entrypoints/content/styles.ts` 存在全局选择器，将任意 class/id 含 `notification`、`subscribers`、`push-notification` 的页面元素直接设为隐藏；没有检查它是否真是弹窗，也不依赖翻译状态。
2. `src/entrypoints/utils/blockExtractor/rules.ts` 对 `notification`、`subscribers` 使用过宽正则，普通通知中心/订阅状态组件也可能被识别为 Overlay。
3. `createOverlayHider().stop()` 只断开 MutationObserver，没有撤销自己添加的 `data-fanyi-remove`；`prepareDocument()` 的 `hideBodyOverlays()` 还会在正文抽取期间直接修改真实 DOM，失败时也可能留下隐藏标记。
4. `prepareHtmlForServer()` 在 HTML 超过 4 MB 时删除全部 `script`，会连 `application/json`、`application/ld+json`、Next/Nuxt 数据岛一起删除，影响结构化数据和服务端快照。
5. 尚未发现翻译流程主动禁用网页 JavaScript、拦截脚本请求或修改 CSP 的实现。CDP 网络捕获使用 `Network.enable` 收集网络元数据/响应体；页面读取使用只读 `Runtime.evaluate` 获取 `outerHTML`。这与页面脚本禁用不同。

## 修改清单

- [x] **P0 — 移除全局通知隐藏 CSS**：删除按 class/id 子串隐藏 notification/subscribers 的规则，只保留扩展自己添加的显式标记样式。
- [x] **P0 — 收紧 Overlay 判定**：不再将普通 `notification`、`subscribers` 元素作为弹窗；只识别有明确 popup/modal/overlay/prompt/banner/dialog 语义的通知弹层。
- [x] **P0 — 尊重访问门禁**：识别明显的 paywall / subscriber-only / metered / subscription-gate 等访问门禁节点，不将它们标记隐藏、不从隐藏数据或网络响应中提取受限正文。只翻译当前页面正常展示且用户有权访问的内容。
- [x] **P0 — 恢复页面 DOM**：Overlay Hider 只清理自己添加的 `data-fanyi-remove` 标记；停止时恢复节点。避免 `prepareDocument()` 在文本抽取阶段产生不可撤销的页面副作用；抽取成功后再启动 Overlay Hider。
- [x] **P1 — 安全压缩快照**：大 HTML 只删除可执行 JavaScript 类型的 `script`，保留 `application/json`、`application/ld+json`、Next/Nuxt 数据岛等非执行数据块。
- [x] **P1 — 回归测试**：覆盖正常通知组件保留、明确弹窗识别、访问门禁不隐藏、Hider stop 恢复 DOM、大 HTML 中可执行脚本移除但 JSON 数据脚本保留、原页面 DOM 不被快照处理修改。
- [x] **P1 — 验证与合并**：运行相关 Vitest、TypeScript compile、构建；检查 GitHub Actions 结果，通过后合并到 `main` 并更新本计划。

## 安全边界

不实现绕过订阅验证、伪造付费状态、读取未授权的隐藏正文、调用站点内部接口获取受限文章等功能。用户已正常登录并获得访问权限、且页面实际展示的正文可以正常提取翻译；付费墙/访问门禁继续由网站控制。

## 执行记录

- 2026-12-03：完成基线代码检查；开始按本计划实施。

- 2026-12-03：完成代码修改与回归测试补充；初次 CI 类型检查通过，Vitest 发现测试夹具中的超大 JS 字符串不是合法脚本，已改为合法 JS 注释；等待最新提交的完整 CI 复验。

- 2026-12-03：CI #1299 全部通过（共享模块检查、TypeScript、868+ 单元测试、Chrome 构建、Firefox 构建）；PR #26 已 squash merge 到 `main`，合并提交 `71f4030db907b4f602a6a147198230b464f02fcf`。
