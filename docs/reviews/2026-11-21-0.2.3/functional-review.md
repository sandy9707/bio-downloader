# Lite 0.2.3 独立功能与发布质量审查

2026-11-21。范围：查询→来源→队列→下载→暂停/重开/恢复→校验、会员门禁与更新。只读源码/回执；未启动或控制桌面，未读真实用户配置，未连接账号服务，未创建账号、订单或权益，未修改产品和共享文档。先检查本报告不存在后新增。

## 基线与证据边界

已读 [AGENTS](../../../AGENTS.md)、[交接](../../AI_AGENT_HANDOFF.md) 和 [跨代说明](../../../../BioDownloader-Shared/README.md)。SHA-256 对照 [冻结清单](../../releases/0.2.3/source-manifest.json)：工作树147项全部匹配；安装 `/Applications/BioDownloader Lite.app/Contents/Resources/resources/app` 内存在的116项全部匹配，所有清单src模块存在且匹配。其余31项包含构建/壳/UI输入，不能说“147项都在安装app目录核过”。安装app目录不含renderer原文件，renderer隔离回放使用匹配冻结清单的工作树，不冒称原生窗口复现。

无P0证据。以下7项不重复已知provider-stop。已证实指明确源码契约或隔离函数结果；实际桌面链路未执行的均另标待验证。

## 1. P1：非保护源同名同大小旧文件会被当成本次下载完成

- 位置：[main.js:1787–1805](../../../main.js#L1787-L1805)、[download-integrity.js:105–109](../../../src/main/download-integrity.js#L105-L109)、[download-integrity.js:132–164](../../../src/main/download-integrity.js#L132-L164)、[bio-transfer-guard.js:14–25](../../../src/main/bio-transfer-guard.js#L14-L25)。
- 触发：普通直链或FTP文件（不进入bioGuard），目标位置已有同名同大小、但内容/来源不同的文件，未开启深度MD5。主流程在真正传输前仅按大小进入checkIntegrity，快速校验不比MD5、不验证来源归属，随后发completed并return。
- 隔离证据：直接调用安装版verifyFile，临时文件内容WRONG，期望内容RIGHT，均5字节且传入RIGHT的MD5。deep=false返回quick-checked、actualMd5=null、sampledBytes=0；deep=true返回mismatch。临时文件已清理。
- 影响：不覆盖原件是正确的，但“保留无关原件”被误标“本次目标下载完成”，下游可能使用错误数据。不是断言所有生信源均受影响，HTTP生信保护源另有抽样保护。
- 建议：已存在文件的跳过须具有可信来源绑定或期望摘要匹配；无绑定只能“存在待确认/冲突”，保留原件并让用户另名/另目录。默认不做MD5不应等于认定任意同大小文件正确。
- 状态：**快速校验误接受已隔离证实；完整主进程入口组合静态已确认，原生窗口待验证。**

## 2. P1：“加入队列”实际无提示替换整队列，丢失前项、改名与取消勾选

- 位置：[renderer.js:691–699](../../../renderer.js#L691-L699)、[renderer.js:823–839](../../../renderer.js#L823-L839)。
- 触发：项目A入队并改名/取消部分勾选；项目B或另一来源按“加入队列”。setProjectQueue无条件重新赋值并复制新对象，WeakSet勾选状态也不再关联新对象。
- 证据：冻结renderer隔离调用setProjectQueue，原my-renamed.fastq.gz被new.fastq.gz完全替换。共享测试甚至明确把替换写成预期：[check-products.cjs:48–62](../../../../BioDownloader-Shared/cases/2026-11-21-transfer/check-products.cjs#L48-L62)。
- 影响：未开始下载的工作丢失、已排除文件重新默认勾选；不涉及已下载文件删除。
- 建议：默认按Run+原始文件名+格式合并；保留本地名和选中状态。确需替换时按钮叫“替换待下载队列”并确认/撤销。
- 状态：**隔离复现已证实。**

## 3. P1：同批其他下载未结束时，排队阶段暂停的任务可能不能立即恢复

- 位置：[main.js:2477–2480](../../../main.js#L2477-L2480)、[main.js:2533–2537](../../../main.js#L2533-L2537)、[main.js:2564–2585](../../../main.js#L2564-L2585)、[main.js:2730–2731](../../../main.js#L2730-L2731)、[renderer.js:2474–2508](../../../renderer.js#L2474-L2508)。
- 触发：并发批次中，一个任务等待来源/文件slot时暂停，worker退出为paused；同批另一个大文件继续。此任务已经无活跃进程，resume-download返回resumed:false，renderer用相同originalIndex重新提交，但ownedTransferIds要等整个batch finish才释放，因此被拒“任务编号已被活动批次占用”。
- 证据：源码生命周期链明确；隔离renderer重放resumed:false与该错误后，任务回到paused，提示先“正在恢复”再“启动失败”。未将模拟后端错误当成整个调度器实跑。
- 影响：用户必须等同批大文件结束或另行中断/重启，才能继续已经暂停的任务。
- 建议：逐任务终止worker时释放/转移ID所有权，或让原批次拥有独立可恢复任务状态；添加“两任务，一暂停退出worker，一保持传输，立即恢复”的真正集成测试。
- 状态：**源码已定位、前端错误路径隔离证实；真实调度器时序待验证。**

## 4. P1：更新提示“先暂停”但暂停不能释放更新互斥锁

- 位置：[updater/settings.js:126–139](../../../desktop-tauri/updater/settings.js#L126-L139)、[main.rs:33–45](../../../desktop-tauri/src-tauri/src/main.rs#L33-L45)、[update.rs:89–92](../../../desktop-tauri/src-tauri/src/update.rs#L89-L92)、[renderer.js:1043–1088](../../../renderer.js#L1043-L1088)、[main.js:2665–2692](../../../main.js#L2665-L2692)。
- 触发：从“开始下载”发起长任务，再暂停活跃进程/校验，然后点击安装更新。暂停仍保留原start-download Promise；isDownloading直到Promise finally才清false，UI首先拒绝。即使跳过UI，Rust core_call跨整个await持有TRANSFERS读锁，install的try_write仍失败。
- 影响：按提示暂停后仍不能升级，提示没有给出实际可行步骤。该锁保护文件免于更新中断是合理的，问题在暂停语义和更新操作不兼容。
- 建议：实现可确认的“保存断点并结束worker→安装”流程，再释放锁；或明确要求安全退出重开后更新，不能仅写“暂停”。
- 状态：**源码契约已证实；安装版真实交互待桌面负责人验证。**

## 5. P2：Tauri完成文件“打开所在位置”传文件路径，但原生只接受目录

- 位置：[renderer.js:2000–2014](../../../renderer.js#L2000-L2014)、[main.rs:41](../../../desktop-tauri/src-tauri/src/main.rs#L41)。
- 证据：隔离openCompletedFile('/fixture/completed.fastq.gz')原样提交文件路径；Rust要求p.is_dir()，普通文件必返回“目录不存在”。原Electron实现会showItemInFolder，Tauri替代没有保留此行为。renderer调用无await/catch，失败还可能只成为未处理Promise而无toast。
- 影响：下载完成后最基本的定位文件入口无效，用户容易以为文件没保存。
- 建议：支持普通文件并调用平台reveal，至少打开parent；同时捕获错误展示具体原因。加文件/目录/不存在三种契约测试。
- 状态：**调用载荷及原生条件已证实；未执行桌面操作。**

## 6. P2：登录错误分类丢失，界面将认证拒绝与网络故障统一提示检查密码

- 位置：[api-client.js:151–160](../../../src/main/api-client.js#L151-L160)、[lite-identity-session.js:23–29](../../../src/main/lite-identity-session.js#L23-L29)、[renderer.js:3538–3546](../../../renderer.js#L3538-L3546)。
- 证据：身份适配器已能输出IDENTITY_REJECTED/401，但session.signIn的catch(_)无条件抛IDENTITY_UNAVAILABLE。隔离调用安装版session，模拟401拒绝，模块输出确为“IDENTITY_UNAVAILABLE 登录服务暂不可用”。然而renderer的fail函数不展示该错误文本，除本地handler缺失外，所有登录错误都显示“登录失败，请检查账号和密码后重试。”。因此不能把模块错误文本推断为用户实际看到的提示。只读检索packages下未发现上述登录IPC或错误码直接展示的CLI调用方，暂无其他成品路径展示“服务暂不可用”的证据。
- 影响：已证实的是错误分类在session层丢失，且界面没有区分网络与认证问题；反向风险是断网、超时也提示用户检查密码，而不是“密码错误显示服务不可用”。未实际模拟成品窗口断网。
- 建议：白名单保留拒绝、超时、网络不可用等非敏感错误码，桥接完整传递，UI按码显示安全且可行动的提示；保持凭据脱敏，不直接透传axios原始文本。
- 状态：**安装版模块错误分类丢失已隔离复现；统一UI提示由源码确认，原生断网交互待验证。此处纠正首轮对用户可见错误文案的推断。**

## 7. P2：发行“十类操作全部通过”是函数回放，不覆盖真实暂停恢复与UI桥接

- 位置：[acceptance.md:17](../../releases/0.2.3/acceptance.md#L17)、[replay.cjs:65–87](../../../../BioDownloader-Shared/cases/2026-11-21-transfer/replay.cjs#L65-L87)、[check-products.cjs:9–10](../../../../BioDownloader-Shared/cases/2026-11-21-transfer/check-products.cjs#L9-L10)、[check-products.cjs:184–210](../../../../BioDownloader-Shared/cases/2026-11-21-transfer/check-products.cjs#L184-L210)。
- 证据：测试注释明确排除DOM、启动、IPC与网络，resumeDownload/startDownload都是模拟；history是合成对象。恢复测试可证明URL/名称/协议参数保留，不能证明真实下载重启、单任务暂停时批次ID释放、Tauri锁释放、原生定位。第2项错误产品行为甚至被assert为成功。
- 影响：不是“空测试”——确有有价值assert；但总述容易被理解为真实十条端到端流程，造成发布信心失真，无法发现第3–5项。
- 建议：发行验收分“模块契约/桥接集成/成品用户路径/真实来源完整文件”四层，明确每层样本、平台和未测项；把上述三个交叉路径设为发布阻断项。
- 状态：**测试与文案范围差异已证实；没有发现足以声称全部测试为空或造假的证据。**

## 建议优化顺序

先修“成功不能是假成功”和队列保留（1、2），然后补同批暂停恢复/暂停后更新的状态机验收（3、4），最后完成文件定位与认证错误可解释性（5、6）。保留已有摘要冻结、签名升级和原件保护，不以大重构替代这些最小可验证修复。下一轮需授权后再改产品，当前审查不构成修复或发布授权。

## 执行记录

首轮测试仅Node VM或无副作用模块注入，无产品启动、网络请求和用户profile。随后按父代理授权，追加下述安装主模块真实回环IPC验证，仍未启动GUI、访问真实账号或用户profile。首次试图从安装app子目录读取renderer失败（ENOENT），查明renderer属于Tauri UI构建输入后改用冻结摘要一致的工作树；临时文件测试完成后的安全路径比较遇到macOS /var→/private/var别名而主动中止清理，随后校验真实临时父目录、唯一文件名与合成内容后清理。未把这两次测试脚本失败算作产品缺陷。

## 追加：安装主模块真实 IPC 复现（2026-11-21 10:30）

按父代理补充授权完成，且停在本节证据，不扩大测试。

- [可复现脚本](functional-ipc-repro.cjs)：`node docs/reviews/2026-11-21-0.2.3/functional-ipc-repro.cjs`。
- [原始stdout/stderr](functional-ipc-output.txt)：保存脚本运行退出码0；含取消测试任务的正常Cancelled日志、空外部网络审计和TEMP_CLEANED。
- 真正执行的是已安装app内的main.js、真实headless IPC处理器、完整start-download调度、原生Node worker及回环HTTP服务；没有替换文件保护、校验、ID预留、暂停或恢复实现。测试身份通过已有可信宿主接口installLiteIdentityRuntime注入合成适配器，凭据随机临时生成、不落盘、不输出，**不属于生产认证验收**。
- 使用既有check-native-app的loopback guard，并传递到worker；外网审计为空。只写随机独立临时profile和合成文件，正常结束后全部清理。原始日志中的liveToken是随机传输生命周期ID，不是账户访问令牌。

### 对第1项的升级结论：完整入口已证实

真实start-download IPC传入5字节的目标引用与RIGHT的MD5；目标已有WRONG。同名同长度检查未被更早来源归属保护挡住，返回success:true、completed:1、status:completed、quick-checked、sampledBytes:0。磁盘仍为WRONG，HTTP请求数0。见原始日志第1行。此项由模块风险升级为**安装主模块完整入口已复现**，适用范围仍限非bioGuard保护源的已存在文件路径，不能泛化至所有官方来源。

### 对第3项的升级结论：真实调度已证实

三文件批次并发2，slow保持回环传输，fast完成，queued在排队时暂停；queued随后真正产生paused终态，但整个batch仍未settle。resume-download实际返回success:true/resumed:false；同ID再次start-download实际抛“任务编号已被活动批次占用，请等待原任务结束后重试”。见日志第4–7行。不是mock IPC结果，升级为**安装主模块真实调度已复现**。之后取消slow，批次才结束。

### 对第4项的证据强化与边界

真实pause-download对活跃native任务返回success:true/suspended:true，真实事件为paused；此时原start-download Promise仍未settle（日志第8–9行）。这直接证实了renderer isDownloading和Rust跨await读锁无法随暂停结束的共同前提。**未执行Rust core_call/update命令、未启动原生窗口、未下载或安装更新；Rust try_write拒绝仍是源码锁生命周期推导，不标成原生锁运行复现。**
