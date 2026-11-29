# Reliability and Queue Continuity Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.
> 当前环境没有上述子技能，按以下步骤执行并保留红/绿测试证据，不声称加载不可用技能。用户已在审查后选择本会话实施，无需再询问执行模式。

**Goal:** 修复0.2.3已证实的可靠性缺陷，优先打通待下载队列与传输列表，供用户检查，不自动发布或覆盖日用安装。

**Architecture:** 在现有完整Pro裁剪工作树内修补，不另起薄壳。后台保持原件保护和任务所有权，界面保留两阶段队列但提供清晰连接。现有大量未提交修改是发布输入，不另开丢失修改的裸worktree、不批量提交；本轮改动单独追踪。

**Tech Stack:** Node.js IPC/worker、现有HTML/renderer、Tauri Rust/WKWebView、原有回归脚本。

---

## 已确认授权与验收边界

用户选定可靠性整改+关键体验修复，界面优先队列/传输衔接。保留二代布局。不发布、不改生产会员/订单、不覆盖日用安装、不动Pro工作树。隔离成品测试遵守本机无活动任务才正常退出、独立profile及清理规则。只做模块测试时标源码已验证；未来候选成品复验另写，不改0.2.3历史结果。跨代规则放共享目录，保留其他会话记录，编辑前重新读。

## Task 1：后台错误跳过与暂停任务恢复

**Files:** Modify `main.js`、按需要修改`src/main/download-files.js`；Create `scripts/check-review-reliability.js`；参考 `docs/reviews/2026-11-21-0.2.3/functional-ipc-repro.cjs`。

1. 将审查真实IPC脚本转为断言型回归，加载当前工作树而非固定安装包；仅临时文件、合成身份和回环HTTP。
2. 红测试：WRONG/RIGHT同5字节，明确期望MD5，旧文件不得completed且内容不受破坏；无MD5无来源绑定同大小也不得认定正确。
3. 实现跳过必须有可信归属/摘要证据，不依赖深度校验开关；冲突保留原件并返回可操作结果。不得为修假完成取消原件保护或全部强制重下载。
4. 红测试：并发2、三文件，一文件活跃，一个快结束，一个排队暂停后立即恢复，必须可恢复且无重复worker。
5. 逐任务释放/转移已终止worker的ID所有权，保留旧worker活跃/暂停时的防重复边界。加入取消、批次终结和迟到消息回归。
6. Run `node scripts/check-review-reliability.js`；预期全部断言PASS且临时进程/目录清理。再跑现有`check-transfer-resume.js`、`check-lite-transfer-control-owner.js`、`check-download-integrity.js`。

## Task 2：队列合并和传输连接

**Files:** Modify `renderer.js`、`index.html`；Create `scripts/check-queue-continuity.js`；共享 `../BioDownloader-Shared/cases/2026-11-21-transfer/check-products.cjs` 当前错误替换预期需读后修订。

1. UI编辑前读取impeccable craft-floor，遵守现有布局。
2. 红测试：项目A改名/取消勾选后追加B，A对象/本地名/选择仍在；相同源相同文件不重复；不同格式不能混合成同一对象；编号不与活动任务冲突。
3. 实现明确的追加/去重行为，采用稳定文件身份；不默认更换用户已选协议/来源。需更换来源时明确反馈。
4. 红测试：待下载8项且未开始，传输空态必须显示待开始8项并能返回原队列；全取消选择时开始按钮禁用；数量体积按已选而非全表计算。
5. 增加“待开始”常驻摘要/回到队列动作；开始按钮显示当前所选数量与大小，未知大小如实展示；查询失败后明确原队列未变。不能自动下载。
6. Run `node scripts/check-queue-continuity.js`、`node scripts/check-project-sources.js`和`node scripts/check-login-transfer-intent.js`，实际DOM交互另验，VM不冒充成品。

## Task 3：上游拒绝终态

**Files:** 根据`../BioDownloader-Shared/cases/2026-11-21-transfer/provider-stop.cjs`定位现有HRA解析模块；不复制Pro整个工作树。

1. 先运行既有7项，保存0.2.3红结果。
2. 读取共享规则和Pro已实现的拒绝分类，迁移最小可复用逻辑，停止后续请求、清除部分候选、返回官方入口及可重试状态。
3. 保留公开/受控正常项目行为；验证验证码、403、429与网络暂时失败的区别。
4. Run `node ../BioDownloader-Shared/cases/2026-11-21-transfer/provider-stop.cjs lite "$PWD" --json`，预期7/7；再跑`check-hra-project.js`与`check-project-study-hra.js`。

## Task 4：更新暂停契约和文件定位

**Files:** `desktop-tauri/updater/settings.js`、`desktop-tauri/src-tauri/src/main.rs`、`desktop-tauri/src-tauri/src/update.rs`、`renderer.js`及现有updater测试。

1. 优先保留互斥安全，不直接绕过TRANSFERS锁。明确在暂停仍持worker时不得安装。
2. 短期必须给可执行路径：提示保存暂停状态、正常退出重开后更新；若实施安全drain，需真实worker结束/断点保存确认后释放锁，不能仅清isDownloading。
3. 文件定位支持真实文件reveal或打开parent，对目录保持原行为；不存在/相对路径拒绝，界面catch错误可见。
4. 覆盖文件/目录/不存在，暂停→安全重开→更新检查；不实际发布新feed。

## Task 5：关键体验和错误文案

**Files:** `index.html`、`renderer.js`、`src/main/lite-identity-session.js`；必要官网说明仅本地修改、不部署。

1. 未登录我的提供确有目标的官方注册路径与准确Pro共用账号说明；没有找回服务则不得造假入口。
2. 身份错误码白名单保留拒绝/暂不可用；界面区分凭据和连接问题，不泄露原始响应。
3. 区分来源检查和MD5校验，推荐依据不暗示吞吐。按选择范围先做队列连接，其余插件/矩阵大调整留待本轮结果。
4. 修确证状态色对比，不追隐藏占位/大字阈值误报。检测器只在UI改完后跑一次。

## Task 6：集成与交付

1. 跑专项测试与全套已有测试，失败逐项定位，不用减少断言换绿。
2. 在共享记录写实际源码状态/复现，安装包栏不提前填版本。保留0.2.3旧失败记录。
3. 构建本地隔离候选；窗口实测待开始连接、保留队列、错误状态、登录入口、文件定位，后台真实回环复验暂停/恢复/原件。
4. macOS实际截图/AX；Windows/Linux需要可用现场时复验，不声称平台全覆盖。所有后台job收集，测试副本清理、日用恢复核对。
5. 给用户变更、前后证据、剩余限制和本地候选结果。不推tag、不上传、不改官网/更新feed。未经用户确认不发布。
