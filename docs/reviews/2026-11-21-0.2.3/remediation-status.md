# 授权整改状态（本地候选，未发布）

2026-11-21。用户选择可靠性整改＋关键体验修复，优先队列/传输衔接。当前版本号仍0.2.3，但工作树已不同于正式冻结清单；不能将本轮源码结果写为公开0.2.3已修复。

## 当前完成

- [后台整改](backend-remediation.md)：既有文件预期MD5强制核对；无可信证据同大小文件明确冲突；排队暂停退出worker逐项释放ID，旧batch所有权隔离。
- [队列/账号界面](queue-remediation.md)：追加、稳定身份、改名/选择保留，跨Tab异步归属；传输待开始摘要与返回；已选数量/大小；官方注册路径和安全登录错误映射。
- [上游拒绝](provider-remediation.md)：停止后续请求并清候选，官方入口和重试指引；7/7共享与126/126扩展。
- [原生壳接口](shell-remediation.md)：文件打开其父目录，不承诺Finder选中文件；更新保留互斥安全，提示正常退出重开后更新，不声称实现暂停后直接安装。
- 父修身份session拒绝/超时白名单，未知错误只显示固定暂不可用；新的check-login-error-classification红→绿，现有超时测试契约同步为IDENTITY_TIMEOUT，保留logout/late-response防护。
- 共享check-products的旧覆盖断言修为追加/去重/原来源保留并通过；共享记录新增源码状态，不改正式安装回执。

## 集成验证

父以现有staged依赖NODE_PATH运行以下11个脚本，顺序全通过，执行job bash-bc9cc72928874f4e已收集exit0：check-review-reliability、check-queue-continuity、check-login-feedback、check-login-error-classification、check-lite-identity-session、check-lite-identity-reentry、check-download-integrity、check-batch-start、check-transfer-resume、check-login-transfer-intent、check-hra-provider-stop。回环专项外网尝试0，临时目录清理。

另一个已收集job bash-bbe8cba9030b4e9f exit0：共享transfer replay、project-sources、project-study-hra 4/4、transfer-resume、login-transfer-intent。首次共享回放缺updateQueueSummary VM stub导致exit1，补绘制边界stub后通过；不是产品异常。旧测试不能继续期望覆盖队列或把无摘要旧文件完成。

独立shell代理以实际sidecar Node20.19.5再跑后台专项5项通过，未发现新增阻断缺陷。后台代理独立review发现两项阻断：完成A追加B时实际再次提交A+B；后台来源查询完成后原Tab禁用flag不复原。原测试分别未覆盖真实startDownload二次提交和真实save/restoreTabState。UI代理已补失败回归并修复，独立审查者的[修复预期复放](queue-independent-review-fixed.log)通过：实际第二批仅B、已发起暂停项不重复提交、未发起项可启动、跨Tab与同源乱序请求不误锁/解锁。旧候选未启动，已要求重新stage/build。此前全绿只代表当时测试覆盖，不能写成整改完成。最终renderer SHA256为a0a6153969667d3d16d6b893048ee39e7a0d87827dc8df3d5018ebf7860d9f77，index为f50b1575476f226e05983c9cd86b39ff7254a7168e6d8ebc1b076f328a7e0990。

[修改后扫描](detector-after.json)仍6条，与前次相同；exit2代表有发现。此前3类状态对比度问题尚未修复，两项误报和一项临界项按独立B复核保留解释，不称视觉问题全解决。

## 尚待完成

实际候选编译exit0及原生验收已由原A负责人完成：原identifier、独立后端profile、无活动才Quit日用；WebKit仍非全新容器。8Run入队、取消1项显示7/8及96.58GB、改名后重复入队新增0/已有8且改名和勾选保持、传输待开始8返回BioProject队列、全不选开始AXEnabled=0、1000×650暗色摘要可见；我的说明与检查更新入口已验。未启动数据下载、真实登录或安装更新，不将这些列为原生通过。候选正常退出，QA根/app/profile/modules清理、本轮登记撤销，日用恢复active0；退出前后active/completed/failed/extraction各规范摘要一致，完整transfers对象摘要不同，未保留原revision，不能声称完整对象逐字段无变化。没有覆盖正式安装、发布或修改feed。详细证据见[原生候选验收](candidate-native-review.md)。最终报告已收齐，所有本轮后台job已完成收集。

初轮不含全面矩阵布局/插件设置重排、三平台完整原生验收、真实支付和会员生产账号测试，亦不含签名公证与官网线上部署。

## 用户授权继续（12:34以后，进行中）

用户要求一直推进直到完成；后续明确允许正常注册测试账号，Windows使用既有140（THEY），Linux延期。已通过官网正常注册QA账号并确认3天试用，未付款或改权益。Mac/Windows未修改认证路径的候选完整传输验收进行中，不能提前写通过。Windows既有key登录已核实，非秘密入口固化根AGENTS和AI_AGENT_HANDOFF；保留运行中的Pro与旧数据。

状态色和来源术语已修：[状态色整改](status-color-remediation.md)；官网只改本地说明：[官网整改](website-remediation.md)。父复跑contrast、website9/9、queue-continuity、独立queue --expect-fixed及共享Lite replay通过。首次website缺NODE_PATH导致cheerio未找到，补既有staged依赖后通过；共享首次缺isQueuePending VM依赖，提取实际helper并提供queueStarted WeakSet后通过，未修改行为断言。

[最终detector](detector-final.json)由6条降至3条：原可信状态颜色警告消除，剩靛色临界advisory及先前两条误报，仍待独立审查确认，不宣称扫描零警告。源码WCAG计算最低6.151:1不是原生成品像素采样。独立[最终源码复核](final-source-independent-review.md)确认所测动态底色覆盖与剩3条分类；官网授权离线文案已按有效短租约精确修正并父复跑9/9。剩余布局与完整路径结论待成品验证后登记。

原生首登录失败经同bundle runtime真实HTTP200诊断、准确原生粘贴后成功，属于自动化输入未正确提交，未据此改权限。随后独立只读复核另发现真实IPC白名单遗漏REJECTED/TIMEOUT，导致新错误分类过IPC仍降为UNAVAILABLE；此前UI测试直接mock api漏掉该层。已安排最小IPC修复及session→IPC→Rust消息投影→UI集成红绿，两个平台必须在最终候选重新纳入该修复。当前进行中的正确账号传输证据不冒称错误分类已通过。

## 实际传输新增发现（13:16后，未收尾）

Mac真实试用＋16MiB回环aria2链已完成暂停、正常退出重开、重登恢复、最终字节/摘要和Finder父目录验证，详见[完整原生记录](full-native-review.md)。但重开后本地MD5计算状态丢失；观察到单实例history revision冲突并冻结保存，正在定位修复。退出时连接阶段快照显示0Bytes为明确UX不足，不能因最终摘要正确抹掉。

Windows140真实试用登录成功，初次fixture因SSH会话退出被杀导致connection refused属于测试环境问题；修正服务生命周期后，真正暴露失败重试的新ID复制旧liveToken，backend拒绝Invalid predecessor active token。旧bridge string rejection又让renderer显示undefined。后台审查者正在红绿修重试能力传递，UI审查者在修桥接错误归一；不绕过backend校验。当前Windows不记完整传输通过。

IPC whitelist修复已纳入Mac重建，真实错误密码仍显示服务不可用、随后正确密码成功，故继续检查HTTP200业务拒绝协议映射。两端最终冻结候选必须包含后续修复，旧构建不是最终交付。

### 13:36源码统一冻结，重新成品验收中

- 失败重试：只移除新任务错误继承的liveToken/predecessorTokens，合法旧终态替换证明仍需主机校验，4种组合回归绿。
- 手动MD5：新增main host wrapper及live终态窄提交，身份/文件stat/fresh history/CAS验证后持久化，7项专项通过。已有真实manual MD5回归亦通过。
- native历史：显式能力标记复用有界安全恢复，不改isElectron；未确认本地任务仍保护。MD5批末权威回读，不发陈旧客户端校验snapshot。独立复核未见实质阻断，但函数样例mock store/load不是完整原生证明。
- 桥接：string rejection转Error，避免undefined，不放宽成功/拒绝语义。
- 错误登录受控诊断一次实测HTTP400（不是先前推测200），映射谨慎INPUT_INVALID固定提示，不断言所有400都是密码错；401/403仍拒绝，429/500/200false仍通用。全adapter→session→IPC→消息→renderer链通过。
- 父联合回归及diff检查通过；一次主机MD5专项缺NODE_PATH导致proper-lockfile缺失，设置既有staged依赖后7/7，不安装依赖、不掩产品异常。

统一关键摘要：main994f64979ecd77dd82d9c4c154b13d05cac2d4c87201bf305752bfffa9bf2cb7，renderer7974e01bbd06f9a35d51297c2b4ca098fed77265cd6d6deafdb16b760ded2be0，index0290d19872a2c348a8ff020d785a372efb140ab2ecfc8532811ccb3a46a5c464。新增module已要求两端manifest/stage纳入。源码记录见[主机修复](retry-md5-host-remediation.md)、[登录契约](login-rejection-contract-observation.md)，共享规则已同步登记，发布版本栏仍空。

### 13:50成品拦截本轮native恢复回归

统一候选真实错误登录已显示谨慎请求拒绝、正确登录成功；旧16MiB手动MD5重算后磁盘立即computed。但新1MiB下载后台已完成、摘要/字节正确，GUI却显示paused且完成数不更新。已确证native recovery复用了loadTransferHistory，而该loader仍仅isElectron===false认可live:true，导致Tauri活任务被重新分ID并降为paused，后续真实旧ID完成事件不能匹配。这是本轮新增native recovery引入的回归，不归因测试环境。此前函数测试stub了loader，独立复核亦未发现此缺口；已用实际loader取得红测并扩展真实完成事件测试，修复中。两端当前候选均不得记最终通过，Windows已通知暂停重试验收等待更新renderer。

修复后renderer冻结为cdb8459a03c07efcc0fd18c4197205808cdfd81b558505f00aa574a28538f30d：显式native能力参与权威live历史识别，保留当前ID和状态；disk-only旧任务仍暂停且不自动开始；native状态/进度事件加入代际筛查。父复跑actual loader＋真实completion handler＋stale token＋disk-only恢复、retry及login专项均通过，diff检查通过。Mac/Windows已收到同一hash重新构建。

### 最终Mac已通过并恢复日用，Windows剩暂停重启链

Mac最终cdb候选新256KiB限速文件不刷新从live1/paused0自然完成，摘要相符；三条完成记录MD5 computed立即落盘，正常退出重开后ID/verification精确保持。最终包exe SHA4cfcfb6d0c087ab697dfe999eb587e81ce21015ef66ee0b6917196e522aa091a。完整16MiB暂停重开链在前主干候选，不冒称最终cdb重跑该整链。详见[最终原生记录](full-native-review.md#最终cdb候选成品复验与清理完成)。临时app/profile/helper/下载/server已清理，登记双路径注销，日用恢复且active0，四历史集合/version不变，仅revision变化。唯一剩余QA凭据等待Windows完成销毁。

Windows最终cdb构建成功，原failed经真实UI重试接纳新ID、旧failed退休、恢复无token错误并下载完成。由于16连接20MiB结束过快，正在新限速源补足非零暂停→正常Quit重开→重登→恢复、最终MD5历史与目录验收；当前不提前记完整通过。NSIS仅构建，未安装，安装升级路径仍未验。

### Windows最终主链通过及清理确认

Windows最终cdb候选两份20MiB字节/SHA与源一致；第二份14.3%暂停、正常退出重开重登恢复，Range各原分段推进393216字节，最终完成。原failed重试、MD5跨重启、Explorer父目录均通过，详见[Windows回执](windows-remediation.md)。本轮远端隔离根、唯一任务、fixture/候选/CDP及本机临时目录均清理，双端已退出账号；本机唯一凭据文件和空目录已核路径删除。正式Pro仍正式路径4进程但PID与初始不同，本轮未操作Pro，不声称原PID全程不变。

仍继续评估两项显示不足：暂停/连接快照回零、未知大小任务失败重试完成仍显示0 Bytes（实际20MiB）。[阶段汇总](FINAL.md)不将它们抹为全体验通过，不冒称已发布或安装升级通过。

### 14:47最后字节增量已修并完成双平台真实IPC回归

进度采样加入owner/accepted/current-token三层保护并更新主机窄投影，暂停保留真实字节、不保留活跃连接；完成使用可信actualSize回填实际大小。main最终5f463a8c2481ca9af89f8f80c536bf13371f5b57c96083e58ba67c08e9220d87。Mac native+aria2、Windows140 aria2真实IPC均通过：32768/1048576暂停保留、恢复字节相等、未知大小404→重试完成size/received/total=1048576且SHA一致，外网guard0，临时目录清理。详见[增量修复](progress-history-remediation.md)、[Windows平台回归](windows-progress-regression.md)。最后增量没有重建GUI包，不能冒用此前成品hash；发布前仍需把增量纳入最终双端候选做显示复验及安装升级验收。所有本轮后台job均已回收。
