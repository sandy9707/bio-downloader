# HRA Provider Stop Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 明确上游拒绝时终止 HRA 单次查询，撤回候选并保留官方页及重试指引。

**Architecture:** 在 HRA 解析器统一识别拒绝信号，以带终态元数据的异常跨越所有可恢复错误捕获边界。普通网络失败/404 仍沿原部分结果路径。仅改 HRA 模块及独立测试，不改共享规则、Pro、main/renderer/Tauri，不提交发布。

**Tech Stack:** Node.js、assert、离线注入 page/head、既有 Cheerio 解析。

---

### Task 1: 离线红测试
- Create: `scripts/check-hra-provider-stop.js`。
- 项目、第二分页、第二 Run、工作簿、归档、manifest、第二子目录、第二 HEAD 注入 challenge、403/429、JSON拒绝（对象/文本/Buffer）。每项断言拒绝步骤抵达、后续请求零、unknown、零候选、官方页和重试。
- Run: `NODE_PATH="$PWD/desktop-tauri/src-tauri/resources/app/node_modules" node scripts/check-hra-provider-stop.js`，旧源码应 exit 1。

### Task 2: 最小实现
- Modify: `src/main/hra-project.js`。统一拒绝分类、query-local terminal error；所有元数据及 HEAD 捕获点拒绝立即 rethrow，清空 byRun；不得触发后备入口。
- 相同命令预期通过，并跑共享 `provider-stop.cjs lite "$PWD" --json`（不改共享脚本）。

### Task 3: 回归与回执
- Modify: `scripts/check-hra-project.js` 中旧的 challenge 后继续、HEAD 429 保留候选期待，明确改为终态断言；原合法 workbook/manifest 回归改用普通网络临时失败而非拒绝。
- Run: check-hra-project、check-project-study-hra、cncb 相关离线测试。
- Create: `docs/reviews/2026-11-21-0.2.3/provider-remediation.md` 及离线回执。准确记录红绿、仅源码测试、未成品验证。
- 不执行提交：共享工作树中存在其他 agent 与用户改动。
