# Pro 3 UI 接线（开发中）

沿用 Pro 的 7 导航、236px 侧栏、顶栏、亮/暗 tokens、下载中心与独立传输列表。不是重新设计，不代表迁移或发行验收完成。初轮 UI 无新依赖；后续目录选择接线增加官方 Rust dialog 插件，见下方边界。未启动服务器或 GUI。

## 能力矩阵

| 入口 | 本轮实现 | 明确边界 |
|---|---|---|
| 下载中心 | 单个 SRR/ERR/DRR/HRA manifest 查询；HTTP(S) 直链准备；选源、改本地名、跨页勾选；原生选择已存在目录或手填绝对目录、可选单层子目录；显式直连提交 | public + available=true + pending=false；仅用户逐行显式核验响应头，不自动批量探测；MD5 默认关闭；其他编号/协议未接入 |
| 传输列表 | 独立筛选、搜索、50项分页、进度、durable/store_revision、授权与有限重试状态；精确 key 控制；存储故障恢复 | 无历史删除、目录打开、手动 MD5；不处理旧引擎断点 |
| 我的 | 显式登录、注册、找回密码、信息刷新、兑换、邮箱绑定、签到、订单/设备/登录记录、退出 | 只调用原生账号白名单；不保存 token/密码；没有订阅管理，不自动调用账号 API |
| 流量商店 | 保留入口与不可用原因 | 不创建订单/充值，不假支付成功 |
| 云下载 | 下线说明 | 无远程 webview、无队列恢复、无新建/重试/上传 |
| 扩展插件 | 保留入口 | 无安装/SSH/旧后端代运行 |
| 设置 | 原生独立 SQLite 保存主题、默认下载目录、MD5 默认开关；runtime/调度只读信息 | 日志、并发配置、更新器、账号保存与旧设置迁移未实现；真实 native 窗口待验 |

## 状态所有权

- `state.mjs` 为纯 reducer/contract；query、draft、submit、transfer、account 分离。
- 查询取消/改输入/切源只递增 UI generation，不发送传输取消；旧 then/catch/finally 不覆盖新查询。
- 事件监听注册完成后才调用 list_transfer_snapshot；权威 envelope 的 process_epoch 即使 tasks 为空也能确认进程切换，退休集阻止 A/B/A。同步期间缓存陌生 epoch；同 epoch 按每任务序号合并事件，不由空列表覆盖较新的事件。旧数组接口不能证明进程身份。
- 每 task id 使用 generation + sequence，不使用全局 high-watermark。所有事件、list、submit/control 回执走同一 reducer。
- 控制 busy 绑定 epoch/id/generation/opId；不乐观改变原生任务状态。摘要串行刷新并用本地 generation 去旧，不替代逐项状态。
- SubmitRequest 仅显式字段 `url,directory,folder,name,size,md5,network_mode`，无未知字段 spread。提交失败保留草稿并协调 list，不自动重发。
- 原始 request 仅保留在本会话内存，可为暂停任务显式重供，授权不等于恢复。重启缺 metadata 明确不可恢复；不使用 observed total 或猜测 MD5 拼参数。
- 无原生桥时所有业务操作禁用；没有产品 mock 或 query toggle。顶栏主题切换只作用于会话；设置中的主题只在显式保存成功后持久化。

## 补强：身份、数值、账号与单源核验

- 同步失败后标记身份信心丢失；只有最新有效的带 epoch envelope 才重新确认，包括权威空列表。字段缺失、混合 epoch、旧数组或过期同步都不能重新启用旧任务。
- 快照身份、大小、修订、尝试次数与 retry 数值须在 JS 安全范围；非法事件或批次整次失败并禁控制，不静默过滤。超范围大小不显示成精确字节。
- 账号动作显式串行发送。退出立即废弃 UI generation，但等待已发送动作 settle 后才发送 native logout；退出失联后会话未知，只允许再次显式退出成功解除。业务 4xx 不视为全桥断连。
- `probe.mjs` 仅显式单来源响应头核验，捕获 draft/index/url/protocol/queryGeneration/selectionRevision，防来源 ABA；重复 busy 禁用。拒绝的 stopQuery 使该捕获批全部不可提交并禁止继续核验，绝不发 transfer cancel。即使查询已切换，旧批拒绝仍保护旧草稿，不污染新批。
- 新显式查询生成新批，旧批不复活。取消/切换只废弃成功回显，不中断已发原生网络。available 不代表文件正文、全文 MD5 或测速验证；observedSize 不替换 manifest 元数据。

## 原生目录选择（后续增量）

- 仅点击「选择文件夹」调用无路径参数的 `choose_download_directory` async command。Rust 检查调用窗口为 `main`，官方 `tauri-plugin-dialog` 2.8.4 的 `blocking_pick_folder` 绑定该窗口；等待和单次 metadata 检查在 `spawn_blocking`，不阻塞 UI 线程。
- 取消返回 `None`/JS `null`；取消、错误、失效回执均保留输入。UI 独立 busy/runtime gate，手动输入 revision 防 ABA，查询/传输不受目录操作影响。不自动查询、扫描、创建、打开、清理目录或提交下载。
- 只接受本机绝对 UTF-8 目录，并检查返回时已存在；拒绝非 UTF-8、URL、文件及不可访问路径。提交仍需再次检查，picker 不是持久文件系统授权或目录不变保证。
- macOS 使用官方 `set_can_create_directories(false)`；该选项官方标注仅 macOS 有效。Windows 等系统 picker 内固有用户操作不宣称已禁用；应用自身不创建目录。
- 依赖新增 dialog 及传递的 rfd、tauri-plugin、tauri-plugin-fs；后者供 FilePath 类型使用，未注册 fs 插件。能力文件仍只有 main 的 event listen/unlisten，不授 JS dialog/open 或文件系统能力。
- 新增 8 项 JS 离线测试（cancel/success/error、重复点击、断连、手动输入 ABA、过期结果、最小权限和点击接线）；Rust 目录测试注入 metadata 结果，不访问真实用户目录。**这些 mock/单元测试不等于真实 native 窗口通过；macOS/Windows 手工选择、取消与焦点验收待父代理。** 本轮遵守 computer-use bootstrap timeout 限制，未自行启动日用或测试 GUI。

## 原生安全设置最小闭环（2026-11-21）

- `get_preferences` 返回 `{revision, preferences}`；`update_preferences` 仅接受 `{request:{expectedRevision, preferences:{theme,defaultDownloadDirectory,verifyMd5Default}}}`。Rust request/preferences 拒绝未知字段，theme 只有 system/light/dark，revision 在 JS 安全整数范围且禁止回绕。
- host 在成功获取现有 profile owner 锁后管理独立 PreferencesService，使用当前 `BIODL_DATA_DIR` / host 默认隔离目录下 `settings.sqlite3`；不读取旧 profile，不触碰任务库、账号/token/代理。get 缺失只返回 system/null/false、不建文件；既有空文件、坏库、坏 JSON payload、未来 schema 均报错保留，不自动重置。
- 保存用 same-host mutex + SQLite IMMEDIATE 事务内 fresh read/CAS，synchronous=FULL；冲突不重试覆盖。首次写使用 create_new，只有本次新建才初始化 schema；首次提交失败可能留下不可读取的空库供人工诊断，不伪装保存成功。所有错误不附完整本地路径。
- 默认目录只由用户点击 picker 选择，或明确清除为 null；取消不改草稿、不写设置。展示框只读；get 可显示已保存但后来消失的目录，保存任何修改前必须再次通过已存在绝对 UTF-8 目录校验。不存在的旧目录须明确重选/清除，不暗改成默认。
- 页面有真实保存、dirty、busy、局部错误与显式重读；失败保留输入，重读也不吞未保存草稿。设置读取失败不污染传输连接状态。主题成功读取/保存后按系统或指定模式应用，顶栏仍可会话切换；选择主题本身不保存。下载中心只在首次成功读取设置时填默认，独立 touched 状态保护手动输入、picker 和 MD5 操作；设置保存不改变现有下载草稿/任务。
- 新增 Rust 7 项纯临时目录/故障注入测试与 JS 7 项 controller 测试覆盖缺失、损坏、版本、CAS、事务回滚、非法/消失目录、late 默认、失败保输入、取消不保存。设置单测 7/7、前端全测 46/46、app/module 语法检查及 host `clippy --all-targets -- -D warnings` 通过。全 host 回归曾在两个既有 retry 时序测试出现非确定性失败（第一轮 cancel/pause、第二轮 restart reservation），已交父代理独立处理；不宣称本次全 host gate 通过。单元测试不是 native 窗口验收；macOS/Windows 真实保存后二启、picker 焦点/取消、视觉/键盘检查仍待验证。

### 主题保存回执竞态修复（2026-11-21 增量）

- 保存开始捕获独立 theme interaction epoch；顶栏每次会话切换递增 epoch。迟到保存成功仍更新持久 baseline/revision，但只在 epoch 未变时应用视觉主题，避免覆盖更晚会话选择。先切顶栏、再明确保存仍正常应用；初始 load 的 `!themeTouched` 规则不变。
- 新增 2 项确定性交错回归，执行真实 app 主题接线与真实 preferences controller（仅 DOM/IPC 注入，不复制 apply 条件）。TDD 首轮旧实现 8/9，准确复现迟到保存覆盖；修复后设置 9/9、包含迁移的全前端 57/57，app/preferences 语法通过。未改 host/迁移/HTTP，也不宣称 native 窗口验收。

## 旧版历史仅展示导入（2026-11-21 增量）

- 全局设置新增独立面板。默认 `minimal_redacted`；显式选择 `local_history_labels` 后才允许预览私密原始名称/路径。新 command `choose_legacy_import_preview({request:{policy}})` 在 host 内调用原生 picker；前端无可编辑 root、无源/目标路径参数，不改变默认下载目录。原生 picker 使用 host 固定标题“选择旧版应用数据根目录（不是下载目录）”，普通下载目录标题保持不变；标题不来自前端参数。
- host 固定 `DestinationRoot::new(current_hostdata)`，该根由现有 host 初始化创建；展示副本仅在 `legacy-imports/<digest>/`。预览和取消不建目录、不写文件；根重叠、包含、链接由 crate 拒绝。旧下载、断点、账号、任务数据库、当前 preferences 不读取或修改。
- 预览持有随机 UUIDv4 ID、digest、roots 和完整计划，仅一个活动计划；15 分钟后所有 IPC 强制过期，单个 weak-reference 定时器每5秒清理闲置过期计划。picker nonce 防晚回执覆盖新选择，native picker await 不持锁；commit IO 在 blocking worker 内串行，busy 时 selection/cancel 拒绝，不能把正在提交说成已取消。
- DTO 只回 summary + 最多50行；`get_legacy_preview_page({request:{previewId,offset,limit}})` 只读取内存同一计划，不重新解析源文件。预览显示总行数、omitted/original-text 类别、只读旧设置、选中根的本地文本、digest 和限制；明确逐项确认针对整个计划，不声称用户看过全部行。
- `commit_legacy_import` 接收 `request:{previewId,planDigest,acknowledgeHistoryOnly,acknowledgeNoAutoResume,acknowledgeRelogin,acknowledgeSettingsDisplayOnly,sourceApplicationStopped,ackLocalLabels}`，拒绝未知 request 字段；checkbox 全 false 开始，由真实 change 独立更新。保存失败保留预览和确认，不自动重试。取消仅释放内存，保存成功清预览。Mac/Linux 调 crate 显式确认；Windows **预览可用但提交禁用**，不调用 trust-attestation API，不宣称已审计 ACL 或完整跨平台迁移。后续仍需程序 ACL 验证和人确认权限证明。
- `get_imported_history({request:{partitionIndex,offset,limit,showLocalLabels}})` 只读独立展示分区；默认再隐去已存原始标签，用户本次勾选才显示，磁盘副本不变。每页最多50行；坏 schema/分区报错，不静默空列表。底层 crate 每次仍校验读取全部 bundles，分页仅约束 IPC/DOM，不声称常量时间或总库内存上限。
- `migration.mjs` bridge 注入；无 browser storage/日志/自动读取旧根/自动读取历史，无 task/worker/加速调用。所有导入文本通过 DOM `textContent`；文件路径不是链接或执行句柄。列表没有恢复、打开或删除动作。页面内操作不调用账号或网络 API。
- 合成验证：新增 host 6 项 Mac temp-fixture tests，完整 Mac host 51/51（0 ignored）、fmt check、clippy all-targets -D warnings 通过；新增前端9项 bridge/DOM-stub contracts，55项前端全套及模块语法检查通过；真实 native UI/Windows host 测试与成品迁移验收另由父代理进行，不将这些单测当成真实 profile 迁移成功。首轮一项 fixture 断言因带 `=` 的 HTML-looking 名被 crate 正确脱敏而失败，已用不含 `=` 的标签验证 opt-in 展示；crate 未改。

## 有限兼容预览（2026-11-22 阶段 1）

- 解析模式默认“严格解析”，独立于默认脱敏隐私选项。用户主动选“有限兼容预览（不保存）”才调用 `choose_legacy_compatibility_preview({request:{policy,compatibilityMode:"persisted_engine_envelope_v1"}})`。无自动回退、路径输入或持久选项；沿用 host 原目录 picker 和授权约束，不扩 dialog/filesystem 权限。
- 只识别并省略已知三个引擎字段；固定 category 与 3/10 计数，不返回引擎原值。其他不支持的旧配置仍拒绝整个预览；账号需重新登录，不迁凭据、不恢复下载/旧断点、不应用 MD5。没有 envelope 时也仍为仅预览模式。
- host `ActivePlan::Strict | CompatibilityPreviewOnly` 共用单 active slot、nonce、进程作用域与 900 秒 TTL。独立 DTO 明确 `commitSupported:false`；旧 commit exhaustive 拒绝兼容 ID，任何 ACK/digest 都不能进入旧保存。未开启 compatibility commit feature，未增加兼容历史 reader。
- mode/policy 变化立即推进 epoch、清 preview/ACK/错误和旧成功文案。迟到 choose/page/commit/cancel 回执不恢复旧能力；请求释放旧 preview，busy/失败仅显示未确认，不能说已取消。兼容视图无逐项 ACK 或保存按钮，controller 即使收到篡改 commitSupported 也不发送 commit IPC。
- 验证限 Node mock IPC/fake DOM（实际调用 change/click handler）及 Rust 指定 T 内合成文件/service/serde 合同。正常宿主 command 注册源码已接线，不等于真实 Tauri 消息总线、WebView、原生 dialog 或真实 profile 迁移验收。未启动 GUI、账号或网络；原生与发行以及所有历史 HOLD 持续保留。

## 有限兼容保存与历史（2026-11-22 阶段 2）

- 宿主 `experimental-compatibility-migration` 默认关闭，仅透传既有 crate 实验 feature；RuntimeInfo 的版本化 `migrationCapabilities` 是 UI 唯一能力依据。Windows、validation host 均禁兼容保存与历史读取，normal 新增五条命令不扩大原 validation 四项权限。
- 旧有限兼容模式始终仅预览。第三模式“有限兼容保存展示副本（实验）”必须新选目录生成 UUID/900 秒计划，全部 ACK 后先确认（不写盘），再显式保存；不接受 renderer roots/limits/token，不升级旧 ID。修改 ACK/mode/policy 后需重新确认。
- 保存结果独立于当前预览显示。已发布但目录持久性未确认不是普通失败，不自动重复保存。回执丢失只能查询本次结果/只读核对；成功与未确认均消费许可并留进程内终态。最多128条，不淘汰；满时拒新可提交预览，重启后先读取历史，旧 ID 不恢复。
- 严格、兼容历史独立 section、分页、标签开关和错误；身份为 namespace + importId，不自动去重。严格 reader 的已验证 manifest identity 与 projection 来自同次验证；兼容 reader 保持原严格检查。读取成功不等于此前目录同步成功，重启只显示 `not_verified_by_read`。
- “已保存且可读取；目录持久性尚未确认”与“目录同步已完成”分开表述。若读回失败仍保留已发布事实，不称未保存或回滚。只保存展示副本，不迁移凭据/旧引擎/MD5当前偏好，不创建或恢复任务。
- 验证仅定向 synthetic host 与 mock IPC/fake DOM；模拟发布后错误只注入真实 host outcome reducer，不代表真实 OS fsync 故障。真实 IPC/WebView/dialog/profile、Windows、断电、原生及发行与既有历史 HOLD 继续保留。

## 本轮检查与待验

在客户端根目录运行（无网络、无账号调用）：

```sh
node --test tauri-app/ui/tests/*.test.mjs
node --check tauri-app/ui/state.mjs
node --input-type=module --check < tauri-app/ui/app.js
```

31 项离线测试覆盖显式 payload、public/pending/FTP、查询 ABA、批次移除、事件先于 list、每任务 sequence、新 generation、退休 epoch、过期 sync、空 list、retrywaiting/wait_budget、fault/原生断连、账号 whitelist/退出竞态与无存储/远程嵌入。测试 fixture 仅在 tests 目录。

后续父代理做真实浏览器批量渲染审查：960/1200 宽、亮暗、断连、长文件名、pending/controlled/partial、加载/错误/空、跨页选源、键盘焦点；如需 bridge fixture，只由 tests 注入，不进入 app 运行分支。此次未启动服务器、未跑真实账号、未进行下载，也未宣称 browser/原生成品/迁移已验收。

共享 Hub 解耦规则已读取；本轮只允许 ui 写入，因此共享目录的 Pro3 采用记录由父代理另行登记，不改写 Lite 或旧版本证据。
