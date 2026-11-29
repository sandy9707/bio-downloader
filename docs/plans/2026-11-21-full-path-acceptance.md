# Full Path Acceptance Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 完成用户授权的后续整改与Mac/Windows140发布前用户路径验收，不发布、不覆盖日用。

**Architecture:** 保留现有工作树和Tauri/Node身份与下载路径，测试用独立profile和临时副本。正常官网创建测试账号使用正常试用，不注入身份或修改生产权益。原生操作与后台请求/磁盘摘要交叉取证；Linux按用户明确要求延期。

**Tech Stack:** Tauri/Rust、Node.js、原生AX、Ego Lite、既有Windows140验收环境。

---

## 执行约定

用户已明确同会话继续直到完成，无需再次选择执行模式。当前工作树包含发行与整改未提交输入，不另建干净HEAD worktree、不批量提交。上述superpowers子技能不在当前目录，按本计划逐项执行，不伪称调用。逐任务保存证据，不上传/发布。

### Task 1: 状态色与术语（UI代理）
- 修改renderer.js、index.html；新增scripts/check-status-contrast.js。
- 先证实旧色对比度失败，再改主题token及动态inline，不改队列状态机。
- 运行node scripts/check-status-contrast.js以及队列/项目回归，期待exit0；报告docs/reviews/2026-11-21-0.2.3/status-color-remediation.md。

### Task 2: 官网本地说明（官网代理）
- 修改website/lite/index.html、download.html；新增scripts/check-website-remediation.js。
- 红断言旧宣传及账号路径缺失，最小改文案，不改定价/权限；运行专项期待9/9。
- 官网不部署。截图历史版本必须明确，不伪造当前素材。

### Task 3: Mac真实账号与传输（原生代理）
- 读docs/reviews/2026-11-21-0.2.3/native-full-path-plan.md、candidate-native-review.md。
- 用户追加授权正常创建测试账号并用完关闭；Ego正常注册，实际核查试用，不改权益，不付款。
- 凭据仅本机安全临时存储，不写项目/截图/日志；不得读取日用token或替换bundle身份transport。
- UI冻结后stage/build原identifier app，inactive才正常退出日用；保存完整history和四集合摘要，独立profile。
- 建限流Range回环文件服务16–32MiB，通过实际UI输入、选目录、登录、下载、暂停、恢复；再次暂停正常退出重开、同账号重登、恢复完成。
- 断言Range offset、最终字节与MD5、完成文件打开父目录；文件保护/队列A后B用UI可行路径验证。任何失败先复现，最小修复后重建。
- 正常退出测试账号/候选，恢复日用，清理本轮副本/登记/服务，记录真实边界。

### Task 4: Windows140（壳代理）
- 用户明确既有140 Windows为本轮环境；先从项目既有记录查连接，不扫描网络、不暴露凭据。
- 固化非秘密查找入口与环境用途，之后使用既有连接方法验证环境。
- 新源码候选与Mac冻结哈希一致；隔离构建安装/测试，不覆正式、不推远端生产。
- 原生/系统行为和CLI/函数回放分别标注。Linux延期，不用旧DEB回执冒称新包通过。

### Task 5: 集成与独立复核（父）
- 重跑共享队列回放和新增独立复现--expect-fixed，补全新helper依赖但不弱化断言。
- 最终detector仅一次，对误报继续保留人工判断。
- 汇总最终源码sha、平台实际覆盖与未覆盖，核所有job完成/临时清理，发布建议不得越过实际证据。
