# Assessment B — 独立源码 detector 审查

Method: isolated Assessment B · source scan only（Tauri macOS WKWebView 明确例外）；A 的设计判断不在本报告内。

## 边界与可复现性

- 日期：2026-11-21。模式：Operate。已加载 skill-guard、impeccable 及 critique.md 的 Assessment B 规则。
- context 已运行，确认无 PRODUCT / DESIGN；遵循现有实现，不创建产品或设计文档。
- 未读取现有 design / functional / website 报告，也未读取 A 输出。没有启动或操作任何原生窗口，没有启动网页替代成品，没有启动服务、注入 overlay 或执行支付/下载操作。
- WKWebView 不提供 CDP，按 critique.md 桌面例外只作源码扫描。浏览器 console / 像素对比度 / overlay 均未执行，也不声称已实测成品视觉效果。
- 工作目录：`/Volumes/lev/Documents/app/闲鱼业务/BioDownloader-Lite-Rebuild`。
- 唯一 detector 命令：`/Volumes/lev/users/lev/.agents/skills/impeccable/scripts/impeccable detect --json index.html`。
- **退出码 2 = 有发现，不是崩溃。** stdout 是完整可解析 JSON，原样保存为 [detector.json](<docs/reviews/2026-11-21-0.2.3/detector.json>)；未修改其字段或补造行号。
- 扫描目标为 [index.html](<index.html>)；[renderer.js](<renderer.js>) 只用于人工核对动态样式、渲染及误报，不计作第二次 CLI 扫描。未读取或执行产品后台。
- 未发现 `.impeccable/critique/ignore.md`。

源码 SHA-256（本轮读取后记录）：

| 文件 | SHA-256 |
|---|---|
| [index.html](<index.html>) | `40f93f07a37cbe98f740d49b4939975bc07f6ce15735ac226230f80becae7995` |
| [renderer.js](<renderer.js>) | `17ca342be7921341332cd83f4f37d48afd0ccf65e446d44cf386f4a3b579b4c4` |

## 原始计数（不是独立 UX 问题数）

| rule / antipattern | warning | advisory | 合计 |
|---|---:|---:|---:|
| `low-contrast` | 4 | 1 | 5 |
| `broken-image` | 1 | 0 | 1 |
| **总计** | **5** | **1** | **6** |

全部原始记录的 file 都是 [index.html](<index.html>)，line 全为 **0**，没有元素 selector。以下位置是人工源码定位，不是 detector 提供的精确定位；同色值可能涉及多个节点，不能把这 6 条等同于 6 个已确认可见故障。

复核分组：**3 条有可信源码实例；2 条可排除为本轮源码上下文误报；1 条临界 advisory 尚无可信失败实例（倾向误报，保留待渲染确认）**。可信条目均是浅色模式小字对比度问题，不能由此宣称暗色模式也不合格。

## 逐条复核

### B1 · `low-contrast` · warning · 白字 / 红底 · 可信

- 原始 snippet：`3.8:1 (need 4.5:1) — text #ffffff on #ef4444`。
- [index.html:1187–1200](<index.html#L1187-L1200>) 的 `.badge` 明确使用红底白字，字体 `0.7rem`；[index.html:1340](<index.html#L1340>) 的传输列表计数徽标使用该类。
- [renderer.js:1581–1587](<renderer.js#L1581-L1587>) 在存在下载任务时写入数量并显示徽标。不是仅有未使用 CSS。
- 独立按 WCAG sRGB 公式计算约 **3.763:1**，低于小字 4.5:1。它是条件显示，不代表空队列初始画面已经呈现问题。
- 建议 P2：换用更深的语义红底；不改变徽标任务状态逻辑。

### B2 · `low-contrast` · advisory · 靛色字 / 白底 · 未证实，倾向阈值/状态误报

- 原始 snippet：`4.47:1 (need 4.5:1) — text #6366f1 on #ffffff`。
- [index.html:1682](<index.html#L1682>) 设置标题是明确的该颜色候选，所在 `.card` 背景为白色（[index.html:376–381](<index.html#L376-L381>)、[index.html:15](<index.html#L15>)）。
- 该节点为 `h3`，未在已检索样式中发现改变此标题字号的规则；通常 UA 的 `h3` 为 1.17em 粗体，即默认 16px 下约 18.72px，满足大字粗体阈值，要求应为 3:1 而非 4.5:1。WKWebView 实际计算字号尚未测量，不能确定此节点违规。
- [index.html:698–708](<index.html#L698-L708>) `.modal-checkout-link` 是小字且有半透明靛色背景，但在两个指定目标中未找到使用该类的元素；不可仅凭遗留 CSS 判为可见缺陷。[index.html:74](<index.html#L74>) 同色变量仅属于暗色主题，不能和浅色白底直接混配。
- **不作为已确认问题计入优先修复清单**。若后续真实运行发现小字实例，再按实际背景与字号核验；计算值 4.467:1 仅说明这组平面颜色接近阈值。

### B3 · `low-contrast` · warning · 红字 / 白底 · 可信，但部分候选定位须纠正

- 原始 snippet：`3.8:1 (need 4.5:1) — text #ef4444 on #ffffff`。
- 队列状态： [index.html:573–581](<index.html#L573-L581>) 使用 `0.8rem` 状态小字、失败色 `#ef4444`；[renderer.js:2908–2915](<renderer.js#L2908-L2915>) 实际赋类给失败/取消状态。
- 该队列真实浅色底来自 [index.html:541–549](<index.html#L541-L549>) 的 `--queue-item-bg: #f8fafc`（[index.html:21](<index.html#L21>)），不是 detector 简化的白底，计算仍仅 **3.597:1**。
- 静态其他候选包括 [index.html:1511](<index.html#L1511>) 批量错误区域与 [index.html:1801](<index.html#L1801>) 危险操作小字，均需在相应状态出现后检查。
- 不应把 [index.html:889–890](<index.html#L889-L890>) 的 `.transfer-item-status.failed` 当作失败列表最终色：实际 [renderer.js:1976](<renderer.js#L1976>) 用 inline `#f87171` 覆盖（见补充风险）。
- 建议 P2：浅色主题以更深的语义错误文字色替代硬编码红；保留文字状态，不仅依赖颜色。

### B4 · `low-contrast` · warning · 绿字 / 白底 · 可信

- 原始 snippet：`2.5:1 (need 4.5:1) — text #10b981 on #ffffff`。
- [index.html:580](<index.html#L580>) 队列完成状态及 [index.html:885–887](<index.html#L885-L887>) 传输完成状态都是硬编码亮绿；[renderer.js:2901–2903](<renderer.js#L2901-L2903>) 与 [renderer.js:1915–1917](<renderer.js#L1915-L1917>) 证明动态状态会使用这些样式。特殊校验状态可由 inline 橙色覆盖，不应概括全部完成项。
- 队列实际 `#f8fafc` 底对比度约 **2.424:1**，小字号下明显不足；detector 的背景简化不改变问题方向。
- 建议 P2：使用适合浅色主题的深绿文字 token，不要用按钮/状态圆点的鲜亮填充色直接充当正文色。

### B5 · `low-contrast` · warning · 白字 / 主背景 · 源码上下文误报

- 原始 snippet：`1.1:1 (need 4.5:1) — text #ffffff on #f4f6f9`。
- 最符合该组合的候选为 [index.html:746–758](<index.html#L746-L758>) `.notification`：白字、CSS 本身无背景、默认 `display:none`，detector 可能沿祖先取到了页面底色。
- 但 [renderer.js:102–115](<renderer.js#L102-L115>) 的 `showToast()` 在同一次同步执行中设置显示及背景：成功/错误/普通分别使用深色主题 token，warning 设置橙色渐变。浏览器不会在该同步函数中途稳定绘制一个“白字无背景 toast”。
- 白字导航和 pill 的背景也分别由 [index.html:176–180](<index.html#L176-L180>)、[index.html:420–423](<index.html#L420-L423>) 的 `--primary-grad` 决定，并非主背景。
- 因 detector 没有 selector，以上是源码交叉排除而非确定内部匹配节点；**未找到可达的白字直接叠在主背景上的稳定状态，不接受 1.1:1 为已确认成品问题**。warning toast 的真实渐变可能另有对比度问题，不能用这条错误颜色组合证明它。

### B6 · `broken-image` · warning · 无 src 图片 · 隐藏占位误报

- 原始 snippet：`<img> with no src attribute`。
- 精确候选是 [index.html:1647](<index.html#L1647>) 的 `#storeQr`：支付二维码槽位，带 `hidden`，没有初始 src。
- [index.html:617](<index.html#L617>) 的 `#storeCheckout [hidden] { display:none !important; }` 明确覆盖图片的 inline `display:block`，因此初始无 src 的节点不会形成可见破图盒。
- 指定的 [renderer.js](<renderer.js>) 不包含此节点的二维码赋值实现；本轮未扩展审计支付模块，也不据此声称支付期间图片加载必然成功。
- **排除“静态缺少 src 就是可见破图”的判断**；真正运行时是否先设置 src 再取消 hidden、URL 加载失败如何恢复，属于另外的功能验证，不在本次结论内。不要为了消除扫描告警填入假二维码或占位 src。

## 人工补充：CLI 未覆盖的动态色值风险（不并入原始 6 条）

只记录与当前 detector 类别直接相关的源码证据，不替代 A 的独立设计审查：

1. **失败记录更浅的红字**：[renderer.js:1976](<renderer.js#L1976>) 的 `#f87171` 覆盖静态错误色；白底计算仅 **2.766:1**，属于需要随 B3 一并修复的真实动态候选，而不是 detector 已精确检测出的红色。
2. **下载中状态青字**：[index.html:579](<index.html#L579>) `#38bdf8` 被 [renderer.js:2894–2896](<renderer.js#L2894-L2896>) 实际使用；浅色队列底计算约 **2.048:1**。这说明扫描未报不等于动态状态色通过。
3. **warning toast 背景**：[renderer.js:111–112](<renderer.js#L111-L112>) 为 `#f59e0b → #d97706` 渐变配白字；最亮端与白字约 **2.148:1**。需按实际文字覆盖的渐变区域测量，不能当作整块均匀底色断言像素值；作为静态候选保留。

计算是源码色值的 WCAG sRGB 相对亮度对比，不是截图采样；半透明、渐变、字号、主题及最终级联仍须成品复核。

## 交接与复用

- 父在 A 冻结后可直接复用本次完整 JSON、rule 计数及人工位置，不必重新运行 detector。
- 合并报告应将浅色状态文字/徽标对比度作为一组可操作问题，不按颜色对数膨胀成多个重大问题；临界标题、隐藏二维码、toast 祖先背景误配不应变成已确认缺陷。
- 本轮仅新增此报告与原始扫描 JSON；没有修改产品源码。
- Questions skipped: 本次仅为隔离的 Assessment B 证据子任务，综合优先级与用户提问由父在 A 完成后处理，且当前明确禁止向消息通道泄露结果。
