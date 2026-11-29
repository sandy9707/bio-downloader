# 状态色与来源术语收尾

2026-11-21。只修现有主题颜色、动态覆盖及文案，不改队列状态机、来源推荐算法或矩阵结构。沿用本会话已运行的 Impeccable context，无 PRODUCT/DESIGN 重建；重读 craft-floor、detector-review 与 design-review。最终 detector 及 Mac 原生成品构建由父执行，本子任务不运行 detector/GUI。

## 变更

- [index.html](../../../index.html) 新增主题语义文字 token：浅色错误/成功/信息/警告为 `#991b1b / #065f46 / #075985 / #92400e`；暗色为 `#fca5a5 / #6ee7b7 / #7dd3fc / #fcd34d`。队列、完成/失败列表、危险操作与日志状态文字使用 token，不把亮色填充当正文色。
- 徽标红底改用已有 `--danger-grad`。warning toast 使用深琥珀实色 `--warning-fill: #92400e` 配白字，去除最亮端不足的橙色渐变。删除记录和文件按钮也使用已有深红填充。
- [renderer.js](../../../renderer.js) 动态失败浅红覆盖、完成绿色、MD5 警告橙色、插件就绪/异常及上下文危险项全部改语义 token。插件修复按钮使用警告填充；保留原插件半透明背景，测试计算合成背景后对比。
- 来源单元格改“来源检查响应 N ms”，title 明确不代表下载速度或文件 MD5 校验。整列按钮/过程反馈改“来源检查”；推荐解释保持真实既有策略：CNCB 可用优先，否则按首行可用来源检查响应耗时，不声称吞吐测速、全项目最优。真实文件 MD5 文案不改。

## 回归与证据边界

新增 [check-status-contrast.js](../../../scripts/check-status-contrast.js)：先红于缺少语义 token，再绿。以源码实际主题色按 WCAG sRGB 计算，浅/暗四类状态对卡片、队列、主背景、subtle 面以及插件15% tint合成底，小字均 ≥4.5，所测状态文字最低 **6.151:1**。白字在 danger/success/primary/warning 实色底分别断言 ≥4.5。执行实际 `showToast` 函数确认四类动态背景走 token；断言队列状态选择器、动态完成/失败颜色及来源时间说明。没有把源码计算称为截图采样或 WebKit 最终级联结果。

通过：新 contrast、project-sources（只更新两处按钮文案预期）、queue-continuity、project-study-hra 4/4、login-feedback、login-transfer-intent、transfer-resume、queue-fastq-choice、renderer 语法与 scoped diff 检查。

## 保留的误报解释和剩余项

原 [detector-review](detector-review.md) 不改写：隐藏二维码无 src 不等于可见破图；toast 祖先白字/主背景误配不是可达稳定颜色组合；靛色 h3 是否达到大字标准仍须原生计算字号确认。这些解释不以改假二维码、删占位或降低标准来消警。

剩余布局项仍是既有来源矩阵表尾动作可达性、8行内外滚动、小窗换行及设置/插件信息密度，本轮未授权重构，不以颜色修正宣称解决。最终 Mac 原生浅暗状态、键盘与窄窗呈现由父在冻结源码重建后验证；本文不是成品验收通过证明。
