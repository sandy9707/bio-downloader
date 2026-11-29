# 队列连续性整改 · 2026-11-21

## 范围与结论

Task 2 已完成源码修改与隔离回归，**未做原生窗口/安装包验收**。保留现有导航、各来源独立队列、分页、改名和两阶段下载流程；入队不自动下载。未改后台、Tauri、共享文档、生产账号、发布或日用安装。沿用父会话的 Impeccable context；已读 skill-guard、impeccable harden 与 craft-floor，不重跑 detector。

## 精确修改

- [renderer.js](../../../renderer.js)：`setProjectQueue` 改为 `appendQueueFiles` 追加；项目、HRA 和所有 `checkSizes` 来源统一采用。原对象、改名、WeakSet 取消勾选和编号保留。不同格式分开；Run＋原文件名＋格式识别同文件，HRA 再带项目范围；没有 Run 的一般直链使用完整 URL（包括 query）、目录、原名和格式，不因同 basename 合并。入队即冻结 `queueIdentity`，改本地名不改变远端身份。
- 同身份重复不追加。不同 URL/来源/transport 不覆盖已有项，明确告知保留原来源/协议；用户需先移除原项再加入新源。HRA 原有成功 toast 已去除，避免把“未换源”误报为“已切换”。
- `allocateTransferId` 同时避开活动任务、当前队列和其它 Tab 队列的 ID；开始下载仍按原协议申请新 transfer ID。登录延迟提交的 clone 绑定回原条目；不按同文件身份错误标记其它 Tab 为已开始。批次已捕获，不因切换来源或追加而被重写。
- `checkSizes` 捕获发起的来源 Tab，返回后只写回该队列，非当前 Tab 不重绘当前列表。补 FTP/SFTP 独立 Tab 状态，解决原先未初始化而沿用上一队列的问题。失败与无结果明确“原待下载队列未变”。项目查询失败也补相同说明。
- `updateQueueSummary` 根据已选文件写开始按钮数量、已知体积和未知大小数，全不选时禁用。取消勾选、追加、移除、恢复 Tab、切入传输、批次结束均刷新。
- 传输页添加轻量常驻“待开始 N 个文件（尚未发起下载）”及按来源返回按钮；已发起条目不再计入待开始。返回准确来源并滚到原队列、聚焦队列区域，不触发下载。允许下载中查看其它来源队列，批次按钮状态继续由全局 `isDownloading` 决定。
- [index.html](../../../index.html)：仅添加摘要容器、可换行按钮和现有主题 token 样式，队列 `tabindex=-1` 与可读名称；未重设计布局、换主题或改变来源矩阵。
- 父追加授权的小修：`openCompletedFile` 改 await/catch，原生返回失败或拒绝时给可见错误，不修改原生实现。

## 测试证据

新增 [check-queue-continuity.js](../../../scripts/check-queue-continuity.js)，先在旧实现执行，失败：`append B must preserve A`，`1 !== 2`，exit 1。修复后全部通过，覆盖：

- A 改名/取消选择后追加 B，原对象与 ID 保持；重复原文件名不重复。
- 同文件换源/协议保持旧 URL 并反馈；不同格式分开；一般直链同名不同 URL 不误并。
- 活动 ID、其它待队列 ID 避让；登录 clone 与原条目 transfer ID 绑定。
- 已选数量/体积/未知数、空选择禁用；8 个未开始条目在摘要显示、回原队列；入队不会启动传输。
- 下载期间追加不改变原任务 ID；异步其它来源返回不污染当前队列；失败保留队列。
- 定位文件异常成为用户可见提示。

父明确扩 scope 后适配四项既有 VM 测试，不减少原有断言：

- [check-project-sources.js](../../../scripts/check-project-sources.js)：补发起 Tab/分配器等真实依赖与 run/URL fixture；替换旧“整队列替换”预期，明确断言旧对象/CNCB SRA/ENA FASTQ 保留、同列去重、新列不默换来源。
- [check-project-study-hra.js](../../../scripts/check-project-study-hra.js)：手选 FTP 后加入 HTTPS/自动，断言原两项 FTP 保留、新文件 HTTPS 追加、自动不覆盖不重复，4/4。
- [check-transfer-resume.js](../../../scripts/check-transfer-resume.js)：补队列 ID 分配依赖，原恢复/迟到控制/历史所有权断言均通过。
- [check-login-transfer-intent.js](../../../scripts/check-login-transfer-intent.js)：补已有 UI 使用的 MutationObserver、dataset 和会员 accountId mock，原登录后仅一次提交、原目录、选择取消、恢复/重试断言均通过；未改产品身份代码。

最终串行命令通过：

```sh
node scripts/check-queue-continuity.js
node scripts/check-project-sources.js
node scripts/check-project-study-hra.js
node scripts/check-transfer-resume.js
node scripts/check-login-transfer-intent.js
node scripts/check-queue-fastq-choice.js
node --check renderer.js
git diff --check -- renderer.js index.html scripts/check-queue-continuity.js scripts/check-project-sources.js scripts/check-project-study-hra.js scripts/check-transfer-resume.js scripts/check-login-transfer-intent.js
```

额外尝试 [check-batch-start.js](../../../scripts/check-batch-start.js)：renderer 前半回归通过，后台 require 因根目录缺 axios 中断（未设 NODE_PATH）；没有执行完整后台回环，不能记为整项 PASS。已通知父由后台/集成回归统一执行，未重复跑。仅留下的本次临时空网络审计目录经绝对路径、唯一内容及零字节核对后清理；无后台 job。

## 边界与交接

- 以上是实际 renderer 函数＋DOM double/模块契约，不是浏览器 DOM 或原生窗口证据。父仍需在隔离成品验证 8 项入队→传输摘要→回原队列、来源切换、全不选、下载中追加、登录跳转、小窗口换行和键盘焦点。
- 原待下载队列仍是各来源 Tab 内存状态，未新加跨应用退出持久化；传输历史恢复维持现有架构。未知文件体积不伪造为已知。
- 保守身份不把任意跨域同名直链当同文件；同 Run 下同原名/格式的不同来源视为冲突并保留旧选择。如果需要并存替代来源，当前交互需移除旧项再采用，不静默替换。
- 共享旧测试和双代说明由父统一维护，未修改共享目录。父需将 `queueFileIdentity`、`appendQueueFiles`、`queueAppendMessage` 纳入函数提取，并提供 `currentDownloadType`、`tabStates`、`allocateTransferId`；`setProjectQueue` 仍调用 `renderQueue` 和 `showToast`。
- dirty 工作树未回退、无提交/发布/安装替换。原生文件定位、三平台结果和 detector 由父后续集成记录。

## 追加 Task 5：登录反馈与真实注册入口

父再次授权后，仅追加 [renderer.js](../../../renderer.js)、[index.html](../../../index.html) 与新 [check-login-feedback.js](../../../scripts/check-login-feedback.js)，未改身份模块（该模块由父维护）。

- 已读取父修改后的身份 session 白名单：`IDENTITY_REJECTED`、`IDENTITY_TIMEOUT`、`IDENTITY_UNAVAILABLE`。界面按白名单 code 显示固定中文；Tauri 丢弃 code 时，仅接受与后台完全相等的三条安全中文 message（也支持字符串 rejection），不按子串猜测、不透传任意响应。未知错误显示服务暂不可用，不再误导检查密码；原无 handler 提示保留。
- 未登录表单加入 Pro 共用账号、Lite 会员/Pro 流量分别计算的说明，以及“前往官网注册”。目标取自本轮 [官网审查](website-review.md#L9)：`https://biodown.ye.aimeals.cn/downloads/lite/user.html`，该页面注册标签曾真实验过。沿用 `window.api.openExternalUrl`，明确在浏览器打开用户中心后选择注册；没有声称自动打开注册标签，没有增加未经证实的找回密码入口。
- 新测试先红：旧实现 timeout 仍显示“登录失败，请检查账号和密码后重试”，exit 1。修复后 code、纯 message/string、未知错误、恶意前后缀、敏感文本不泄漏、清空密码、固定官方外链及外链失败安全提示全部通过。
- `node scripts/check-login-feedback.js`、`node scripts/check-login-transfer-intent.js`、`node scripts/check-queue-continuity.js`、`node --check renderer.js` 和相关 `git diff --check` 通过。
- 无实际登录/注册/账号请求、无生产写入、无 GUI 操作；外链打开和登录失败仅在 VM 合成 api 中回放，原生浏览器唤起与错误文案仍由父集成验收。此追加完成后再次停止编辑界面文件。

## 独立复核阻断后的修正（12:00 后）

父独立 review 发现两处真实遗漏：已开始标记仅用于摘要而未用于提交；跨来源异步查询完成仅解锁当前 DOM，未解锁发起来源保存状态。这说明首轮源码绿不能覆盖全部交叉路径；旧候选不应继续按“已修完”验收。

先在 [check-queue-continuity.js](../../../scripts/check-queue-continuity.js) 增加两项精确复现并运行红：A 完成后追加 B，开始按钮实际仍为 2 项/30 B（预期 B 的 1 项/20 B）；links 查询切 EBI 后 links 完成，保存按钮状态仍为 true。两项均记录 FAIL，exit 1。

修正：

- `isQueuePending` 统一批次实际提交、开始按钮已选计数与体积、队列表头计数、常驻待开始摘要。已发起行禁用复选框/单项下载并指向传输列表；失败与暂停在传输列表恢复，不能靠再次点开始隐式重下。
- 登录 intent 等待授权不标记；真正发起时标记原条目与提交 clone。授权前取消选择仍不提交、仍保留待开始；重复消费同一 intent 也不会再次发起。
- 每源 `tabStates[type].queryGeneration` 及 `checkSizeBtnDisabled` 记录查询所有权，`saveCurrentTabState` 保留 generation；旧响应不入队，旧 catch/finally 不改新查询。有效 finally 解锁发起源保存状态，仅该源仍可见时改 DOM；恢复 Tab 时同步准确按钮文字及禁用态。

绿回归：A→完成→追加 B 的实际两次调用严格为 `[A]`、`[B]`，随后零待开始且按钮禁用；links 与 EBI 交错、后台完成、切回、同源新旧 query 交错均通过；登录等待/取消/授权/重复消费通过。新 continuity、login-transfer-intent、queue-fastq-choice、project-sources、project-study-hra（4/4）、transfer-resume、login-feedback 及语法检查全部再次通过。未触碰独立 reviewer 脚本断言，父转交新增 helper 依赖供独立重放；仍未声称原生通过。

