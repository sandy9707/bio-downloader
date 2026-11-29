# Complete Lite Optimization Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.
> 本会话沿用当前可用工具执行；上述外部子技能当前目录未提供，不为加载它安装工具。用户禁止提交/发布，覆盖模板的频繁 commit 要求。用户已指定本会话持续执行，不再询问是否另开会话。

**Goal:** 完成既有全部待优化项，并将已验证的 ENA FASTQ 局部修复流程接入原 2.x 架构，最终逐项验收。

**Architecture:** 保留 Electron/UI、原队列/IPC/Web/CLI、aria2/native/协议引擎和持久化保护。复用研究脚本的 zlib 状态回退、结构定位、条件 Range 比对思路，形成受控修复子任务，不另建软件或 Rust 重写。先完成离线安全验证，再接原 MD5 校验开关及原重试路径。

**Tech Stack:** Electron/Node、现有 JS 传输模块；原研究 Python/zlib 仅作为候选复用实现，跨平台依赖和压缩状态能力验证后决定集成方式；不默认要求用户另装 Python。

---

## 2026-11-09 用户补充：aria2下载＋自研定向修复

已实际read客户项目repair_handoff.md（仅本地只读，未碰远端/上传）。文档记载两文件101335303009字节、R1两处/R2七处共1705差异字节、修复Range14MiB，最终官方size/MD5/gzip全过；此为交接记录证据，未本会话重跑客户验收。关键为Python decoder.copy可信前沿，非每处从头扫描。现Node循环每处从头扫描只能作功能基线，必须改善效率后才能算用户要求完成。

- aria2继续默认首次下载；不宣称对所有来源最快，不强改显式引擎/已有断点。自研负责失败诊断和小范围原字节补取，非直接将aria2断点交给native继续。
- MD5不符且size正确：结构候选→固定源版本逐字节比对→备份同offset等长修补→可信前沿继续。必须真正decoder状态copy/可验证独立member起点，Node公开zlib无copy不能伪装；评估随软件分发的最小zlib helper（不整套Rust/不要求用户另装Python）。
- 大小不符：可信aria2断点交原引擎恢复；无断点短文件不能仅凭长度认定缺尾，须源版本/前缀证据与回滚保护；内部丢字节/错位和超长保守诊断，不盲append/truncate。
- 普通gzip在首坏点后停止可信扫描，先修再继续；不将字典污染后的异常批量当坏块。有官方分块摘要/真实BGZF独立块才做批量清单合并。
- 最终官方size/MD5/完整gzip必须同时通过；修复期间原文件不删记录、不重压缩、不伪造hash。记录真实补取量/扫描字节/耗时/回退次数，与整重下成本对照。
- 必补测试：多坏点避免N次全读；合法碱基替换结构不报错时正确降级；deflate状态污染；截断/内部缺损/超长；同源版本变化、取消恢复与旧断点不混用。

### 解压检查点能力证据

- 新增仅能力fixture `scripts/check-zlib-checkpoint.c`，本机Apple clang16/arm64+系统zlib1.2.12编译-Wall/-Wextra/-Werror通过：gzip顺序消费65536压缩字节后inflateCopy，完成并销毁原解码器，再复制checkpoint并显式重绑I/O指针，恢复输出与完整1MiB原始字节逐字节一致。二进制仅留/tmp/biodl-zlib-checkpoint-bd3V4i，不放仓库，不发布。没有Node私有handle、没有按偏移伪重启。
- 这只证明本机真实状态copy可用，非已实现修复helper：下一步有界checkpoint ring+FASTQ parser状态协议、补后回退、多member/取消/资源控制、Node子进程桥接，以及Windows/Linux/Mac x64构建运行验收。不能因一个能力实验移除Node可靠回退或声称大文件性能已过。

### 大小异常分流基础

- 第三十三轮repair-size-policy.js纯诊断与专项先红后过：有断点优先交原引擎验证，预分配全长也不判完成；无断点短/长分别诊断，不自动append/truncate，缺参考不猜。未知断点引擎/无效size拒绝；仅策略未接原UI或真正缺尾修复，不能称大小失败已可修好。与会员纯规则专项一起过。checkpoint ring子任务c1530d7e已收齐：8MiB raw/8391181B gzip，2/6MiB处各回退262144B，总读取8915469B < gzip+1MiB，5 checkpoint zlib payload199640B/含active239568B，139/139 streams end、278/278 alloc/free；严格O2与ASan/UBSan均exit0无诊断。仅本机单member能力fixture非生产helper或真实FASTQ，不外推RSS/三平台。

- 原verifyFile现附FILE_SIZE_MISMATCH与verification.sizeDiagnosis（short/extra、automaticMutation:false），错误明确不自动补尾截断；check-integrity-size-diagnosis先红后过，原字节保留，size policy/final三专项过。仅诊断接入，大小异常实际恢复仍未完成。

### 当前冻结回归与helper实施

- 默认npm test现前置test:repair十八脚本+membership/size-policy/integrity-size三纯专项，完整默认bash-95664012b5ea4850已收齐exit0，含原完整性/guard/协议/27 native及全部新JS修复链。此轮不再改JS实现，diff格式与生产status仅既有test_app_e2e.js。
- helper子任务e87f9cf9并行实施，仅授权新增src/main/fastq-checkpoint-helper.c与scripts/check-fastq-checkpoint-helper.js：真实状态ring/FASTQ parser、候选stdout JSONL、stdin resume/cancel、Node外部补丁后可信checkpoint回退、多member/CRC/预算测试。已收齐并本会话read283行C及复验exit0：30000records/7910113B gzip三处损坏总读取8753909/回退843796B，多member/跨member记录/CRC-only/cancel/严格命令/行与次数限额过；仅本机临时编译，尚无分发路径/三平台验收。新增Node fastq-checkpoint-bridge.js串行候选ack才resume、协议有界、timeout/abort回收，合成协议专项与实际C专项一起exit0；尚未与真实Range/事务auto连接，旧Node重扫仍是产品运行路径。callback未结束时取消会退出子进程但无法撤销任意callback副作用，调用方必须同signal受控与提交区保护，不称完整集成。

- 第三十五轮auto新增显式checkpointBinary可选路径，共用applyCandidate的官方HEAD固定版本/严格Range/同lease durable patch/最后MD5+gzip/seal；无helper仍原Node回退。新增真实helper+回环Range+三处坏点合成全链路exit0：压缩10401603B、结构scan11200338B/回退798735B/补取798735B、3patches、400000records、最终bytes官方MD5/gzip+sealed全过；旧auto专项过。只结构推进计数，不含固定initial/final完整验收读；尚未接main helper选择、pause/control轮询、三平台分发及辅助进程期间持续identity保护，故不启用产品默认。

- 第三十六轮bridge取消/超时先杀reader但必须join当前candidate补丁回调后才返回外层，防lease过早释放；新增abort+延迟callback先红false!==true后过，timeout亦join，callback错误保持同对象，真实helper+Range三补丁链再过。等待受控提交/回滚收尾可超过时限，不虚称任意用户callback都能强杀；生产onCandidate必须有界且共享signal，尚未main启用。

- 第三十七轮bridge小消息洪泛先红最终超时而不是协议拒绝，现pending queue≤4、错误后忽略stdout，保留≤64KiB缓冲/串行callback/join语义；洪泛fixture触发PROTOCOL且等inflight callback结束，桥接+真实3补丁专项exit0。新增test:checkpoint三脚本入口（本机须clang/zlib，不纳默认以免用户机器无编译器）；持续控制/identity和默认分发仍未完成。

- 第三十八轮helper --controlled在起始及每累计1MiB解压输出发progress并等待next，Node桥接checkControl通过才ack，auto复用原control身份/锁/暂停检查；无需SIGSTOP，限制进度推进而非OS暂停。合成门控明确pause前不ack，test:checkpoint三脚本bash-07bf478174754392收齐exit0。100ms timeout夹具一度在child尚未启动就超时使callback未进入，改1s/1.2s延迟后过，仍需更确定性进入门控；未main默认分发、未真实UI测试；helper的size仅fstat，inode/mtime由Node门控保障非敌对写隔离。

- 第三十九轮真实helper扫描首progress后异步外部同inode修改，下一control等写完后FASTQ_SOURCE_CHANGED，新增HEAD/Range0且锁可重取；桥接暂停callback中abort唤醒并join后返回ABORT_ERR。桥接过；真实三补丁链首轮一度HEAD2!=1（原因未定，不弱化断言），新增method/url/headers诊断再跑同严格HEAD1/Range3与外部变化拒绝均exit0，不能当根因已修。未产品默认启用。

- 第四十轮只读probe无显式retry，额外HEAD尚未复现，不冒称根因；发现bridge内部timeout/protocol stop未通知active callback，新增operation AbortController，candidate context.signal传至auto HEAD/Range/patchControl，timeout/protocol可中止请求后join提交区，保留首错误。超时fixture改callback等待该signal而非1.2s猜延迟，bridge+真实checkpoint及旧auto均exit0/严格HEAD1；仍保留启动耗时上限，不当无时序假设。未main启用。

- 第四十一轮真实checkpoint helper持Range206头不end，外部abort要求2s内失败ABORT_ERR、patches0、源bad字节不变、lock可重取全部过；与真实三补丁/外部变化拒绝同脚本exit0。AGENTS补2026-11-09用户会员新决定，防旧“账号删除”指令覆盖新授权，不恢复旧扣流量/代理。无产品默认helper/生产权益迁移。

- 第四十二轮真实helper+挂起Range达到5s总预算后失败、patches0/bytes未动/lock可重取过；桥接operation.signal也传progress checkControl，auto透传用户control并前后检查，暂停callback可监听内部超时唤醒；合成control timeout join测试与test:checkpoint三脚本exit0。main现有checkControl尚不消费context.signal，未来接helper默认前必须适配，不能称实际UI暂停超时已完成。无产品分发或生产改动。

- 第四十三轮main checkControl消费context.signal，暂停等待抽成integrity-pause.js，原entry.wake恢复/内部abort拒绝/监听移除/新waiter不覆盖；专项4边界过，真实main修复+single/batch取消、bridge三专项exit0。还未用原GUI验证修复暂停，也未通过main选择helper；不把适配专项当完整UI验收。

- 第四十四轮policy透传显式checkpointBinary，main专项--checkpoint仅隔离进程module注入临时本机helper，原start-download/真实guard/官方MD5+gzip/保存/单项批量cancel全过，verification.checkpointScan证明实际经过helper，policy专项过。未增加env/用户设置任意binary执行入口；test:checkpoint加入main --checkpoint（四脚本），此轮单独main/policy过未整体四脚本再跑；分发/默认选择仍未完成，非成品发布。

- 第四十五轮main --checkpoint首真实helper progress调用原pause-download，150ms内无HEAD/Range/完成，resume-download resumed=true、同ID最终MD5/gzip/guard/一补取；bridge progress listener后ack前再checkControl防同步pause漏过。桥接/main真实暂停恢复及single/batch cancel全exit0；这是原IPC不是原窗口DOM验收。150ms仅确认保持暂停，不作性能绝对延迟承诺；helper未默认分发。

- 第四十六轮实际FASTQ helper测试新增--sanitize仅测试构建选项，ASan+UBSan严格O2跑多坏点/多member/取消/预算全部exit0无诊断（非此前ring能力fixture）；独立只读审查3650b023正在跑，默认完整回归bash-499ae1438df84c9b已收齐exit0，含原协议/暂停/批量/staging/native27（不含helper可选四专项）。审查中发现auto candidate包装先await control()丢内部signal、暂停可能超时挂死；父已删该冗余await直接applyCandidate，其内部patchControl自带context。审查agent获准唯一新增candidate-timeout专项验证，结果收齐：旧/new真实helper+隔离锁stub对照，旧超时仍pending/无signal，新可醒；未发现其他可复现高置信问题。父补实际proper-lockfile持久专项至check-fastq-repair-checkpoint，候选第三次受控检查暂停，3s超时收到signal/零请求/源不变/lock可重取过。首跑捕获额外HEAD为'/'且无identity编码，非固定probe '/reads'；fixture拒绝非/reads并单独记录，不再算成修复请求，严格/reads HEAD1/Range3不放宽。请求发起者仍未知。真实全部场景exit0；不默认helper分发。

- 第四十七轮原check-download-integrity新增真实aria2从无文件下载ENA损坏fixture→MD5 mismatch/repair stopped、sidecar stopped持久、重试零请求/不整重下；首fixture误用good响应所以completed（测试错误非产品bug），明确仅SRR123457映射bad源后原完整性整脚本exit0。未改运行实现；真实guard的新下载成功再修复专项仍需补，现此test依旧禁guard聚焦完整性。

- 第四十八轮main专项--checkpoint --fresh真实aria2从空目录通过真实guard下载，runAria成功后测试注入同长坏标题（模拟落盘损坏，不声称aria2造成），官方MD5→helper补取→guard sampled→completed/transportFinished/删resume，ariaStarts1/局部Range1/暂停恢复/单批取消全部exit0。曾首run pause期间HEAD多1、随后HEAD2!=1，限定/guard与/reads，非fixture请求404单记后保留暂停断言再跑通过；不判真实pause回归，不推断无关探测来源。无运行实现修改，新增--fresh未纳统一四脚本。产品分发仍待完成。

- 第七十一轮实际helper端到端补结构合法A→C（stored gzip真实payload）、短一字节、超长一字节反例：分别GZIP_INVALID/FILE_SIZE_MISMATCH，修复请求0/patch0/字节不变/lock可重取，全部原checkpoint场景exit0。根路径HEAD再次被404独立记录，不算修复源请求；仍未知发起者。仅测试变更，缺尾/内部缺损实际修复与产品默认helper仍待实现。

- 第八十轮核对checkpointBinary仍仅测试注入，产品默认没有helper；新增checkpoint-artifact.js装载前平台/arch固定manifest、basename拒穿越、lstat拒symlink、16MiB上限/size/SHA256/执行位/打开前后身份校验。fixture专项exit0，未构建/分发/接main，不能当默认修复已启用。manifest必须应用自带非用户设置；hash非签名、pathname spawn仍有敌对应用目录写者race，明确非隔离保证。

- 第八十一轮实际本机C临时编译→平台manifest→resolver size/hash/inode校验→原controlled bridge gzip扫描1record通过；构件同长度篡改resolver拒绝，全部临时profile清理。新增check-checkpoint-artifact-real和纯artifact两项纳test:checkpoint（现7脚本），本轮两专项exit0，无main默认启用/打包/远端构件。构建分发、Windows/Linux/多arch仍待完成。

- 第八十二轮装载器readFile改固定manifest.size+1有界buffer/read循环，防lstat后文件增长导致无界读取；注入首次read前追加1MiB专项拒绝且allocation严格size+1，实际C装载/bridge复验过。构建审查ac878b9d收齐：main BIN_DIR/checkpoint独立资源、mac/win extraResources/Linux copy必须显式加入，main唯一repairMismatch注入；不复用按size复制userData/自选system binary。Windows POSIX/二进制模式/Unicode/>2GiB需适配；Linux glibc2.17闭包需独立环境，旧build.yml残留Pro后端/正式release不可触发。仍未启用或分发。

- 构建审查补充CLI只设置headless直接require main，沿BIN_DIR定位即可。本轮build-linux.js最前新增Linux+x64宿主拒绝防Mac Node混进Linux包；VM覆盖darwin两arch/win/linux-arm64在require/IO/npm前拒绝、linux-x64仅到fixture拦截，专项exit0，未执行构建/联网/删dist。不证明BIODL_NODE_RUNTIME自定义文件为Linux ELF，后续须补验证。

- 第八十三轮build-linux预清dist前及runtime复制后新增checkLinuxRuntime：64B有界头检查ELF64/小端/x86-64/ET_EXEC或DYN/Linux或SYSV ABI/program header bounds/执行位；合成多架构/截断/非执行拒绝专项+宿主专项exit0。仅格式筛查非真实性/可运行性/Node版本/glibc兼容证明，未打包或执行安装。

- 第八十四轮build-checkpoint-helper.js独立当前平台cc构建：绝对新目录mkdir非递归不覆盖，编译60s/1MiB输出界限，构件+source摘要清单，resolver后controlled合成gzip scan成功才wx发布manifest，保留smoke。真实本机临时构建/manifest/旧目录EEXIST无修改专项exit0；不跑发布链不打产品包、无main默认接入。仅darwin/linux arm64/x64可尝试，Windows拒绝，Linux实际兼容须平台验证；目录非敌对写者隔离、编译器工具链非可复现版本锁。

- 第八十五轮checkpoint-resources.js固定应用BIN_DIR/checkpoint/manifest.json、64KiB有界读取/身份检查/版本schema/source digest shape→artifact resolver；无清单null，损坏JSON/构件hash抛错不静默退。真实本机构建目录装载/缺失/坏JSON/假hash专项和artifact过，local-build纳checkpoint入口现8脚本。未接main/打产品包；manifest是应用可信文件假设，不是签名认证；父目录symlink仍未约束。

- 第八十七轮续上86未完：checkpoint目录symlink反例先红，lstat目录类型/非link及装载后dev/ino复查后过，实际本机构建/artifact过；祖先目录及校验后敌对替换仍非隔离保证。main原repairMismatch现传固定BIN_DIR lazy loader，policy在eligible源判定后try内部装载，坏artifact走原preserveMismatch错误路径；无构件仍原JS fallback。policy+真实main旧回归exit0；尚未实测main应用资源存在/坏构件路径，未安装构件或打包，不能称默认helper已可用。

- 第八十八轮policy资源边界回归：不eligible不加载、loader合法路径透传auto、坏资源preserveMismatch且auto调用0（不JS静默回退），专项exit0；最新test:checkpoint全部8脚本exit0含local-build/目录link/真实artifact与fresh aria main修复。main仍测试注入helper而非实际应用资源目录，真实资源存在/损坏路径待补；无打包发布。

- 第八十九轮main专项--checkpoint --resources在隔离process.resourcesPath/bin/checkpoint写真实编译binary+manifest，不再向policy注入checkpointBinary；原main lazy loader自然校验装载，原pause/resume/guard/官方MD5/局部Range/单批取消全过；--fresh真实aria从零fixture下载后注入损坏亦过。test:checkpoint两main脚本改真实resources模式，资源仅临时不动产品bin；坏资源main端到端仍待补。根HEAD/一次无关404记录未归因。

- 第九十轮main --resources在成功修复/单批取消后同size篡改临时binary，原start-download第二损坏文件：完成0、repair请求0/whole0、源bad字节保留、failed verification mismatch+stopped+摘要不符、原verification sidecar落盘全部exit0。真实资源校验失败无JS扫描/全重下回退证据补齐；仍是临时资源非产品包/平台分发。

- 第九十一轮最新真实Electron原DOM/buttons整脚本exit0：三文件aria、单文件/历史、1500队列分页、source wait/持久化警告、交付cleanup提示及retry block、staging原端到端、CLI GUI共享、native直连零consume、全选/单选取消、暂停恢复按钮、分页/进度；externalRequests[]。保留原CSP insecure-eval警告，不是成品包或真实远端来源验收；仍未GUI实际hash/repair暂停专项。

- 第九十二轮Electron profile预置合成旧token，真实preload getSettings/save普通设置/setUsageChoice三响应均无token，save token被拒且磁盘旧值保留；新增ELECTRON_PUBLIC_SETTINGS_SECRET_BOUNDARY_OK，原整GUI脚本再次exit0/externalRequests[]。预期拒写在Electron主进程stderr显式报PRIVATE_SETTINGS_FIELD非测试失败；原CSP警告仍在，不含客户凭据。

- 第九十三轮本机构建先保存wx0400 source.c源码快照，cc只编快照、编后比对、manifest hash取同一Buffer，不再编后读工作区源码当来源证据。真实compile/smoke/load+快照hash与源码相等专项exit0；仍非工具链可复现/恶意同用户目录隔离/签名，不打产品包。

- 第九十七轮Electron新增16MiB已有本地文件原verifyFile全文MD5→renderer pauseSingleDownload/resumeSingleDownload真实preload/main链；测试仅该fixture checkControl加25ms观察窗口，暂停status确认后150ms扫描进度不变，恢复verified/源字节不变，ELECTRON_REAL_HASH_PAUSE_RESUME_OK，原整GUI回归exit0/externalRequests[]。此轮调用原renderer函数非点击hash行按钮，不宣称原按钮渲染已验；非成品/修复helper GUI暂停。

- 第九十八轮hash专项改原transfers/downloading实际行内pause/resume按钮query+click，缺按钮抛错；真实全文MD5暂停status/150ms进度不变/恢复verified/源不变及原整Electron再次exit0。仅测试观察窗口节流不改运行代码，补原按钮渲染证据；helper repair GUI暂停和成品/跨平台仍未完成。

- 第一百轮资源目录已存在但manifest缺失原返回null可能静默JS回退，反例先红后CHECKPOINT_MANIFEST_MISSING拒绝；目录本身不存在仍null兼容未提供平台，本机构建/资源专项+policy保留mismatch专项exit0。独立adf130e5正实现scripts/check-desktop-repair.js真实helper GUI按钮专项，尚未收齐，不计通过。

- 原helper GUI专项首次bash-cf68e97898204a7c exit1：真实pause已过，恢复测试executeJavaScript全局const button重复声明SyntaxError；非运行产品错误，改IIFE后bash-b82cd503f2f04cd6 exit0。4,500,703B合成gzip/300000 records、实际C+临时resources、原行按钮pause后300ms helper ticks及源HEAD/Range无推进，resume最终MD5 6f3797975d16a0a81fe2fa4796c39ad0/gzip passed/structure complete/patch1/fetch266245B/HEAD1 Range1 whole0/guard34/externalRequests[]。新test:desktop:repair入口；仅原CSP警告，第三次独立复跑bash-240ee7a981364793 exit0已收齐，相同严格断言，两次成功且无临时helper进程残留。验收清单已拆分勾GUI子项，三平台构件/公网/成品仍未完成。非成品包/真实官方样本。

- 第103轮helper GUI新增第二损坏文件原按钮pause→cancel→确认仅删除记录；扫描暂停中取消零新增修复HEAD/Range、bad源字节不变、无completed、锁可重取，整专项过。首run未点原确认弹窗而timeout（测试错误非产品bug），并遇既有未归因HEAD /，现404独立单记不混repair计数，保留原/reads严格断言；修正后exit0。仅本地合成扫描前候选未补取场景，不含写入中取消或跨平台。

- 第105轮C helper明确_FILE_OFFSET_BITS=64并静态断言sizeof(off_t)>=8，窄偏移工具链编译失败不容许checkpoint seek静默wrap；本机ASan/UBSan实际三坏点/多member/CRC/协议等全部过，独立快照构建装载过。不是Windows适配完成或>2GiB实际扫描证据；Unicode/_setmode/宽路径/平台工具链仍待处理。

- 第106轮新增check-checkpoint-large-offset：实际include原C helper（仅main重命名）调用refill，临时稀疏文件偏移3,221,225,489写ACGT，lseek/read/当前位置精确且物理块<1MiB，中文空格路径、本机cc运行exit0。纳checkpoint入口现9脚本；不是3GiB gzip全文扫描/检查点rewind或Windows证明，不大下载。

- 第107轮大偏移fixture补真实inflateInit2/save/inflateCopy→原candidate协议resume、回退4B/计数/原lseek+refill再次ACGT正确，JSON candidate start/end/checkpoint皆>3GiB精确，专项exit0。zlib状态为初始化态用于测试偏移分支，不伪称从真实3GiB gzip前沿恢复；完整多缺陷decoder检查点另由既有实际gzip专项证明，本项非Windows/大文件整体验收。

- 第112轮check-checkpoint-high-state在3GiB后稀疏放真实gzip，inflate真实前15000压缩字节保存中途状态，active继续到EOF后原candidate/resume恢复total_out前沿/seek/refill再到EOF并逐字节验证30000个A，JSON高偏移精确，和旧大偏移专项均exit0。纳checkpoint入口现10脚本；未扫描3GiB前缀、不伪随机seek，非Windows或大gzip整体验收。

- 第113轮bridge spawn显式windowsHide:true/shell:false，防未来Win辅助控制台且不经shell解释路径；最新test:checkpoint全部10脚本整链过+diff --check，含高偏移真实中途状态、快照构建/坏清单、原main resources/fresh/篡改拒绝。执行器未显示尾部exit marker但成功输出到末，无后台job；不声称Windows原生验证或已分发。

- 第116轮check-web-crash-diagnostic真实child main/headless/native已开始loopback正文→SIGKILL→磁盘history.active无901，明确durableActive:false/acceptancePassed:false，DIAGNOSTIC_EXIT_CODE=0仅复现成功。根因main2046内存register，1153仅终态/paused保存；待修原启动前持久登记及replacement跨崩溃原子性，不新建队列。只读612cbd6c审查正在补GUI/restart路径，未收齐。脚本不纳通过入口，不宣称恢复通过。

- 审查612cbd6c收齐4项：headless首次终态前无登记、replacement先删旧后accept、存活Web SSE重连无快照、store跨进程CAS非原子。此轮沿原projection新增同步registerBatch保存失败回滚Map，main原worker前一次store save accept新active+retire旧终态，校验旧ack后提交；不新队列。真实SIGKILL诊断现durableActive:true，原Web detached/replacement写失败/暂停续传/403重试及live view专项全过显式exit0。仍未第二进程重开恢复/原子替换崩溃切点、存活页面或多进程CAS，诊断保持acceptancePassed:false；不冒称完整矩阵完成。

- 第117轮崩溃诊断升级真实首次终态前SIGKILL→第二全新main进程同profile get-history：901元数据URL/name/engine/targetDir保留，live字段剥离、无误completed、不自动网络重启，WEB_CRASH_FRESH_MAIN_REOPEN_OK显式exit0。只恢复任务元数据，尚未HTTP服务/存活页同步或字节续传/跨进程CAS，不标完整矩阵完成。

- 第118轮registerBatch故障矩阵补ENOSPC commit失败恢复exact旧completed/token且无新active，成功整批2任务；live projection/真实SIGKILL fresh main/原Web完成后写失败保留字节和警告全链显式exit0。崩溃fresh-main脚本纳默认入口（仍名diagnostic但现含强断言），非完整Web矩阵，不证明多进程CAS/父目录断电。

- 第119轮registerBatch自身增加tasks数组/commit函数/批次ID唯一预检，重复ID和无效commit均任何Map修改/commit前拒绝，旧token/终态精确保留；live view+SIGKILL fresh-main+原Web detached/replacement全链显式exit0。main既有ID检查保留，此为底层边界非新增调度。

- 第120轮真实crash --replacement预置旧completed/token，原入口显式ack替换/正文传输开始后SIGKILL，第二main读新901活动元数据且completed空、非live、无自动重下，显式exit0，避免旧删新未登记双丢场景。非save提交中崩溃/断电切点，存活页面SSE同步/跨进程CAS仍待完成。

- 第121轮transfersStore.save用proper-lockfile同步lease覆盖read/revision/write/rename事务，锁冲突映射TRANSFER_HISTORY_CONFLICT，不覆盖其它写；实际父持锁+独立child保存拒绝磁盘不变，释放后CAS写成功，锁消失，专项exit0。原revision/persistence/Web detached/replacement故障整链过。stale30s/同步长事务无法及时heartbeat、崩溃后锁恢复、多进程同revision barrier及无expectedRevision顺序覆盖仍须评估；不称跨进程CAS全面完成或断电持久。

- 第122轮check-transfer-store-race两独立child屏障后同时同revision save，连续5轮严格一winner一CONFLICT，最终revision/任务内容属于winner、无tmp/lock残留，显式exit0；lock与race专项纳默认。仍未长同步事务/stale残锁/无expectedRevision覆盖或多服务任务owner隔离，不称全局多服务协调完成。

- 第123轮最新默认npm test整条输出到native末项（含持久登记/SIGKILL/fresh reopen/跨进程lock+5轮CAS/会员14项）无断言失败，执行器输出裁尾未见自印exit marker，未据此伪造marker。26569d07正改Web SSE open重同步，VM旧版先红（无open通知）已收齐；修改/最终回归未收齐，不计新SSE功能通过。

- 26569d07收齐三文件SSE重连修复：bridge首次/重复open冻结旧排队写并通知，renderer原load/recover按事件revision最多3次稳定读，未确认本地任务保留冻结，同token非live磁盘active经原load降paused，禁止自动重提。不回退localStorage覆盖权威。主进程重跑reconnect VM/history-version/resume/Linux副本check/diff显式VERIFIED_RECONNECT_EXIT_CODE=0；代理另8项exit0。新增专项纳默认。仅VM+原持久化专项，未真实浏览器HTTP/SSE跨服务重启，完整矩阵仍未勾选。

- 第124轮真实持锁child SIGKILL遗留lock：未过期save冲突且磁盘不变；仅对已退出隔离锁utimes模拟60s过期，store重获后保存成功，旧revision仍拒绝且释放无残留。该专项+5轮并发CAS+replacement强杀fresh-main全过显式exit0，残锁专项纳默认。过期以模拟时间非实等30秒，不是运行中长事务heartbeat/断电或Web真实重启证明。

- 第125轮store提交崩溃切点：真实child拦原fs.renameSync前/后process.exit137，第二独立进程读before完整旧revision/old completed、after完整新revision/new active，未半JSON或双丢；before遗留tmp不当accepted。专项+diff显式exit0纳默认。是进程退出切点非SIGKILL提交中/断电/真实跨页HTTP，未据此标全矩阵。

- 第126轮默认全集日志/tmp/biodl-default-126.8J4KmX明确exit1，native-throttle-fields:15 requests2!=1，尚未查明额外请求（历史HEAD/根路径现象不可当本次证据）；补断言method/url/range日志不降低精确计数，独立复跑exit0，需后续复现查因。bash-45327d023d314185已收齐。大小定向修复源码复核：auto候选→applyRepairPatch要求本地size===官方size，非缺尾追加安全机制；不得据此称大小不符已定向修复，需新追加事务/可信边界证据后实现。

- 第127轮限流专项5连续exit0，带诊断最新默认全集/tmp/biodl-default-127.9tR48N明确VERIFIED_DEFAULT_EXIT_CODE=0（bash-d90cca5746ec422e收齐），上轮额外请求仍未定位，不删失败记录不放宽计数。新增tail-repair-safety计划：EOF/短长/ETag非前缀认证、原断点交回原引擎、允许预算内完整前缀比较或真实前缀证据才授权尾补，独立追加事务/回滚/最终MD5 gzip必要。仅设计门槛未追加实现。

- 第128轮fastq-tail-diagnosis只读预算内完整前缀Range比较，原Range安全门固定强ETag/206/官方size/identity，lstat+fd身份前后fence；真前缀匹配vs同长度内部删字节不匹配、预算/预取消零请求、换版拒绝且源文件不变，专项exit0。初测引用未导出strongEtag函数失败，改复用validateRepairHeaders后通过。结果appendAuthorized:false，仅诊断未运行接入/追加事务，非可序列化追加授权。

- 第129轮前缀诊断开放1..60000ms请求超时参数，held loopback30ms→REPAIR_TIMEOUT且原字节不变；checkControl注入外部append→FASTQ_SOURCE_CHANGED且保留外部编辑不truncate。专项+diff显式exit0，纳repair入口现19脚本。请求超时非整个本地扫描deadline，仍只读独立诊断、无追加/运行接入。

- 第130轮前缀诊断在途取消专项：loopback实际收到/cancel后abort，ABORT_ERR且服务端观察response close，原字节保持；断言与等待均有界，专项+diff显式exit0。未新产品接入/append能力，不能以取消通过替代缺尾修复完成。

- 第131轮fastq-tail-candidate实验离线重建：整会话原repair lock、源身份fence、预算内完整前缀固定版本比较+同版本tail Range，独占wx新candidate并sync，原final官方size/MD5/完整gzip FASTQ通过才candidate-verified；原文件不修改，不发布。loopback真短gzip通过、existing candidate不覆盖、内部损坏前缀拒绝/不创建候选，专项exit0。总网络预算计前缀+尾=完整对象大小，仅小文件且非大前缀方案；失败候选可能留存未验状态，未接入main/追加事务/最终发布，未称产品缺尾完成。

- 第132轮tail候选存在预检早拒绝零网络（最终wx仍防竞争），final官方MD5失败时error.tailCandidate明确unverified-retained/published:false，保留candidate及原short不变。新增断言专项+diff显式exit0。失败状态仅异常字段非持久sidecar，未发布/产品接入/大前缀可信证据。

- 第133轮候选增加MD5/大小匹配但非gzip、有效gzip内FASTQ质量长度错两个反例均unverified-retained不发布、原short不变；总预算差1B零请求无candidate，专项+diff显式exit0，candidate纳repair入口现20脚本。只用合成参考验证final门，不冒称官方实际源；缺尾候选实验仍未产品接入/发布。

- 第134轮tail candidate清理逻辑保留primary验收错误，close/release失败附cleanupErrors；无primary而清理失败则拒绝成功并标verification-not-returned。注入candidate close EIO（先真实close）+final MD5失败，主错误未遮蔽、cleanupErrors EIO、真实filename.lock释放；专项2次及diff显式exit0。初断言误写不存在repair.lock已核原lock修正重跑，不作虚假释放证据。

- 第135轮candidate补1..60000ms单请求timeoutMs同时传完整前缀诊断和tail Range；两阶段分别held30ms→REPAIR_TIMEOUT、无candidate、原short不变、filename.lock释放，专项+diff显式exit0。非全事务deadline。只读审查3cf60762正在核candidate/diagnosis竞争预算清理边界，结果未收齐，未将未知审查计通过。

- 3cf60762审查已收齐6项：FIFO open阻塞、候选验后路径竞争、解压预算、MD5规范化、源close遮主错误、可变父目录。此次候选验收后control后核path+fd全identity，注入最终stat后路径替换→拒绝；补默认64MiB/最大1GiB解压预算、规范化MD5，大写空白MD5通过/4B解压预算拒绝，专项+diff显式exit0。尚未close/release之后的路径可转移保证，FIFO/源close/父目录及整体deadline仍待修，不运行接入。

- 第136轮诊断handle.close及candidate第二次源input.close保留primary并附cleanupErrors，独立诊断注入已打开后ABORT_ERR+真实close后EIO确认主码ABORT_ERR/附EIO，candidate全专项回归及diff显式exit0。第二次源input.close组合分支尚未独立注入，FIFO open/父目录/整体deadline仍未修；不冒充产品验收。

- 第137轮tail源打开共用O_NONBLOCK|O_NOFOLLOW后fstat普通/全identity核对，不支持标志平台TAIL_OPEN_UNSUPPORTED；源诊断及候选第二读接入。实际mkfifo替换原路径后无writer打开即拒FASTQ_SOURCE_CHANGED，符号链接ELOOP拒跟随，regular成功；open/diagnosis/candidate3专项+diff显式exit0。仅本机POSIX，不是Windows、最终verify路径打开或可变父目录安全全覆盖。

- 第138轮candidate单调时钟maxDurationMs默认60s/上限1h，control调用前后检查剩余，两网络timeout取min(请求时限,剩余)，final原控制点同约束；1ms事务+10ms控制等待反例零网络/锁释放，candidate+diff显式exit0。网络到期错误仍REPAIR_TIMEOUT而非整体码；不是可中止任意fs.open/fsync或永不返回checkControl的硬实时保证，无额外abort timer，不夸称所有等待可取消。

- 第139轮共用verifyRepairedFastq原接受validMd5格式却未使用规范值导致大写误拒，先红后规范化官方size/MD5；大写/周边空白通过返回小写，坏MD5/CRC/结构拒绝不降门。final+candidate+auto专项及diff显式exit0；仅最终验收层修正，不声称所有verifyFile入口已统一规范化。

- 第140轮candidate第二次源读取独立注入ABORT_ERR+真实close后EIO，主取消码保留/cleanupErrors附EIO、两次open精确计数、无candidate无filename.lock、原short不变；专项+diff exit0。完整test:repair现20脚本/tmp/biodl-repair-140.t9iwlq明确VERIFIED_REPAIR_EXIT_CODE=0。原open专项尚未纳默认（本机POSIX），候选未运行接入/发布，父目录与最终路径open风险未销项。

- 第141轮原verifyFile/scanFastqGzip/verifyRepairedFastq新增可选safeOpen=false，tail candidate专用启true：gzip头读取/MD5流（安全fd.createReadStream）/完整gzip扫描均使用nonblocking+nofollow+fd普通身份门。candidate/final/scan专项+diff显式exit0，默认原多平台行为不变。尚未最终验收每个open切点FIFO注入验证，父目录/cleanup后路径残余仍未销项。

- 第142轮check-fastq-final-safe-open三个独立child：原verifyRepairedFastq(safeOpen:true)实际gzip头/MD5/解压open前rename普通源并mkfifo原路径（无writer），全部及时FASTQ_SOURCE_CHANGED，父spawn硬5s防挂、专项+diff显式exit0。本机POSIX证据，不纳无条件Win默认；可变父目录/清理后路径仍非可信发布能力。

- 第143轮verifyFile安全MD5流保留stream primary错误，safeHandle.close失败附cleanupErrors，实际close后EIO+control ABORT_ERR反例保留取消码、源不变；safe-close/final FIFO三切点/final专项及diff显式exit0。仅MD5流close处理，不声称其它gzip头/decoder cleanup全覆盖，不是产品缺尾接入。

- 第144轮verifyFile gzip头handle.close与scanFastqGzip input.close附cleanupErrors不遮原错，zlib转换后的FASTQ_GZIP_INVALID也正确保留清理附错。注入坏header+close EIO、坏gzip decoder+close EIO通过，FIFO3切点复验；完整repair20脚本/tmp/biodl-repair-144.QTEked明确exit0。未将本机safe-open证明扩大平台/父目录/产品发布。

- 第145轮共用verifyFile合法MD5先规范化不修改caller，invalid truthy原参考仍mismatch不转computed；缺参考null才computed。新专项canonical/uppercase/space/invalid/zero/null通过，safe-close/final及diff显式exit0，新专项纳默认。空串旧缺参考语义不变，未声称所有非法类型统一输入拒绝。

- 第146轮candidate parent初lstat普通目录+realpath锚、control核ino/dev/realpath/非symlink，初symlink零网络拒绝、control改名父目录并symlink指其它目录→DIRECTORY_CHANGED，两目录无候选。初版canonical化输出路径导致/var与/private/var既有断言失败，改保留caller路径核canonical身份后全专项+diff exit0。检查与open间仍非原子dirfd锚定，不承诺恶意竞争无越界；上方开场“拒绝经符号链接解析”仅指最终父目录entry，祖先规范解析并fence。

- 第147轮candidate成功return前finally close+release后returnFence再次核deadline/parent/source/candidate身份，清理后坏路径不返回已验证；注入output真实close后rename候选并写坏路径→FASTQ_SOURCE_CHANGED/verification-not-returned、锁已释，专项+diff显式exit0。仍是瞬时stat证据非未来可转移授权，发布时仍须重新核对，不承诺敌意writer无race。

- 第148轮candidate内容最终验收通过后注入output真实close再EIO→调用拒绝EIO/verification-not-returned/published:false，保留正确candidate但不假成功，原short不变、锁已释。专项+diff及完整repair20脚本/tmp/biodl-repair-148.RbvBZ0明确exit0；未将保留的正确候选视为已发布/可直接复用权益。

- 第149轮最新完整默认回归/tmp/biodl-default-149.bzlJwI明确exit0，bash-c0c10fc3ae6d415a已收齐；包含共用MD5规范化/repair20/会员14/新Web持久化与锁等既有入口。校准LITE_ACCEPTANCE_REMAINING的活动崩溃子证据/缺尾候选仅实验/未解释throttle2!=1，主项不冒勾。safe-open/FIFO/close新增POSIX专项非都纳默认，平台/真实浏览器/账号运行与支付仍未验收。

- 第150轮candidate整链tail在途取消：前缀已比较成功→源实际收到tail后abort，精确2Range、ABORT_ERR/服务端close、无candidate无源lock、原short不变，专项+diff显式exit0。仍非产品main/GUI取消链及大文件缺尾能力，不以专项取代接入。

- 第151轮test:tail:posix独立统一入口纳open FIFO/final三切点/safe-close/diagnosis/candidate5项，darwin/linux+标志前检不支持拒绝非假skip通过，每child30s/1MiB输出帽；本机5项+diff显式VERIFIED_TAIL_POSIX_EXIT_CODE=0。不纳无条件Win默认，不宣称已Linux原生跑；无外部下载/发布。

- 第152轮安全MD5流创建移入try/finally，createReadStream同步抛错时也关闭已打开fd；注入STREAM_CREATE_FAILED断言实际close恰1次，原码保留。完整tail:posix5项+diff明确exit0。此为资源泄漏边界修复，非候选发布/产品接入。

- 第153轮真实下载SIGKILL后第二进程不再直调main，而启动原BiodlServer临时loopback端口并HTTP POST原get-transfers-history RPC；普通/explicit replacement两模式均任务元数据非live/无误completed/不自动重提，明确HTTP_REOPEN_EXIT_CODE=0。仍HTTP客户端非存活浏览器，首进程原main下载非HTTP发起，不虚标完整服务跨崩溃矩阵。

- 第154轮首次下载也改真实原BiodlServer HTTP POST start-download，正文gated传输中SIGKILL服务child，第二Web进程原HTTP history RPC读回；普通与replacement模式明确HTTP_CRASH_EXIT_CODE=0，两者纳默认。非存活浏览器/SSE实际重连，自动网络resume保持false，未勾整矩阵。

- 第155轮HTTP崩溃重开补实际originRequests及history原字节前后断言：第二服务start+history RPC期间零新增源请求、transfers.json字节不改；普通/replacement两模式+diff明确HTTP_NO_REDOWNLOAD_EXIT_CODE=0。证明此有限服务生命周期，不外推任意延迟任务或真实浏览器恢复。

- 第156轮最新原Electron完整窗口/tmp/biodl-native-gui-156.cepi0T明确exit0：原hash暂停/中转/CLI桥/批量按钮/分页/凭据设置边界等，externalRequests[]，仍保留Insecure CSP警告非安全验收。随后checkpoint10脚本/tmp/biodl-checkpoint-156.BFp4tp明确exit0，共用校验器修改未破坏真实C链。未重跑desktop:repair独立入口，不把Mac窗口外推Web浏览器/Windows/Linux成品。

- 第157轮独立desktop:repair真实原窗口/tmp/biodl-gui-repair-157.pZDdRX明确exit0：临时darwin-arm64 C资源、原行pause后300ms HEAD/Range/ticks稳定，resume后4500703B fixture参考MD5+全gzip+guard、Range1/266245B/whole0、paused cancel零新fetch锁释放，externalRequests[]。仍CSP警告，本地映射官方路径非真实公网文件，不是缺尾GUI/平台构件分发验收。

- 第158轮candidate清理后returnFence补signal检查，真实output close后abort→ABORT_ERR/verification-not-returned/published:false，已正确candidate保留非成功返回、原short不变且lock已释；tail:posix5项+diff明确exit0。非不可中断cleanup内强制取消保证，不表示产品已接通。

- 第159轮candidate初始及control探测原.aria2/.st/.biodl-part/.biodl-journal/.biodl.json存在→TAIL_ORIGINAL_ENGINE_REQUIRED，不绕原引擎状态。5类fixture分别零请求、原状态/short字节完整保留，专项+diff明确exit0。biodl.json含来源状态保守拒绝非解释为都可信断点，未自动解析/迁移/删除旧断点；非产品入口已接通。

- 第160轮candidate第一会话tail挂起持锁时第二会话ELOCKED/零新请求无candidate，取消首会话后锁释放；returnFence补checkResume，close后新建aria2状态→ORIGINAL_ENGINE_REQUIRED/verification-not-returned，状态/原short完整保留。tail:posix5项+diff明确exit0；同进程并发非多进程writer全隔离，原引擎未承诺共享repair锁。

- 第161轮真实Chrome隔离context（GPT按skill路由Chrome）原Web页面保持同document marker，原window.api.startDownload注入fixture任务→真实native正文；隔离父控制SIGKILL Web child再同端口重启，真实EventSource自动重连后原renderer同token active由downloading/live:true→paused/live:false、conflict:false，document marker不变，源请求8不增加。任务通过页面API注入非UI点击；导航传输列表点击未切到列表，故只有实际浏览器状态而非可见paused行/按钮证据，不夸成全部UI验收。新增5分钟有界web-restart-browser-fixture本机临时profile清理，bash-2c120077810d4116停止收齐exit0，关闭仅新建Chrome测试页未动原blank。完整矩阵仍未勾。

- 第162轮真实Chrome原navTransfers点击显示卡片，重启前visible-restart.bin下载中/1KB/暂停按钮；SIGKILL隔离Web后同端口重启、不刷新原document marker162保持，原页面可见0下载中1暂停、已暂停·可续传/恢复按钮，conflict:false/live:false。requests6重启前后不变，未点恢复因此非续传完成证明。fixture语法/diff过，bash-c8d2b4d58f664082停止收齐exit0清理本次目录，仅关测试Chrome页；主矩阵仍未全部通过。

- 第163轮fixture加/release正文门与固定/verify-result全262144B+completed-history断言。真实Chrome同页Web SIGKILL重启→可见paused恢复按钮→真实点击→原native再次受理，放行后可见active0/completed1/failed0，完整字节/原历史校验通过。初传输只有1KiB未完成块，不宣称已有完整块跳过或大文件续传效率；仍页面API注入初始任务，非官方公网/全UI来源。bash-e1cb161b930644be停收exit0清理，关仅本次页；语法/diff过，未勾全矩阵。

- 第164轮真实Chrome共享隔离context两页：页1原API提交一次，页2正常初载同9164/token/live任务；release后两页active0/completed1/failed0/conflict:false，全262144B/原完成历史通过，child日志唯一native attempt1，bash-fd3ee7e548e04658停收exit0并仅关本次两页。无重启/迟到保存/删除并发，此为活动投影与双页终态同步子项；requests9含单任务多个Range，不以总请求数证明无重复传输。

- 第165轮真实双页跨Web SIGKILL重启组合失败：两页同旧token均转paused，页2点击恢复并release后active0/completed1/failed0；页1同原document却active1/completed0/failed0/conflict:false，未消费重建ID/token终态，需修跨页恢复身份映射。全文件/磁盘completed正确；不得把fixture停止exit0当场景通过。bash-8297ad2cbba54078清理收齐exit0，仅关闭测试页；保留此明确UI不同步反例，后续修复不得删失败。

- 第166轮源码定位handleDownloadStatus仅originalIndex，重启load两页恢复ID不同且新register刷新token，不能按路径猜配。b45482fa正实现服务端验证原active token前驱关系/accept一次提交及未知事件权威同步，尚未收齐结果不算通过；本主线程校准剩余清单保留165真实双页失败。未改生产或新建队列。

- 第166轮接续：主强化浏览器fixture /verify-result不仅有completed还要求唯一完成/active0/failed0，语法/diff exit0，未实跑新增断言。代理首批predecessor VM/main先红后绿已报，主审168保存proof不可mint和2041active token受理条件，仍等final落盘/迟到事件结果；前驱链增长待评估，不计完整修复通过。

- 第166轮修复收齐：b45482fa VM/main先红后绿、首detached兼容回归红后修，最终focused exit0含proof伪造拒绝/并发claim/ENOSPC rollback/迟到旧token status+progress门控。主真实Chrome两页保持原marker→SIGKILL重启→页B原恢复按钮→release，两页均active0/completed1/failed0/conflict:false；强化磁盘断言唯一completed/无active/failed+全262144B通过，明确修复165反例。bash-e123a6cd46f644cb停收exit0临时目录清理，仅关测试页；VM/main新专项纳默认，完整默认尚未重跑。predecessorTokens增长无界、磁盘本地可信、连续未知事件成本待评估，非完整多页矩阵。

- 第167轮前驱修复后完整默认/tmp/biodl-default-167.kI85re明确exit0，bash-fb59262f02754f0e收齐，包含新增restart predecessor VM/main。剩余清单更新166真实双页修复及迟到事件专项，保留165失败和完整矩阵未勾；前驱链不能随意截断导致旧页失联，增长边界仍需设计而非假称已限。

- 第168轮projection.get读取由内部引用改顶层及predecessorTokens数组副本，调用方修改token/status/前驱不污染内部，missing undefined保留；live-view+restart predecessor VM/main及diff明确exit0。未声称其余嵌套对象深拷贝或所有projection出口不可变，只保护本代事件身份读取。

- 第169轮projection register复制predecessor数组，merge内存及disk行/update返回/get统一copy，外部修改原数组/merge/update结果不污染内部或disk输入；专项+restart predecessor VM/main+diff明确PROOF_COPY_EXIT_CODE=0。只拷身份数组非全对象深克隆，链增长/未知事件负载仍待评估。

- 第170轮projection.update显式旧liveToken不匹配拒绝（无token原内部调用保留），同ID复用后旧downloading/failed/completed/cancelled均不污染，新token paused可更新。live-view/main predecessor/Web detached全链及diff明确TOKEN_GATE_EXIT_CODE=0。未声称无token迟到事件全已消灭或所有引擎generation证据齐全。

- 第171轮main受理批次保存acceptedGenerations，sendStatus在outcomes/projection/store/broadcast前检查本批token仍是当前代并补本代token，旧批回调不再借新身份；Electron无projection路径不变。main predecessor/Web detached/control generation/cancel entry+diff明确BATCH_GENERATION_EXIT_CODE=0。尚无真实旧进程回调注入证明，非所有engine竞态已验。

- 第172轮误用不存在check-desktop.js启动Electron后发现即停止bash-c115211427f34e0a(SIGTERM)，非验收通过；核对package后正确check-desktop-download.js/tmp/biodl-desktop-172-fixed.p3WJQ7明确exit0，原批量按钮/暂停恢复/分页进度、externalRequests[]，账号设置PRIVATE_SETTINGS_FIELD预期拒绝，CSP警告仍在。5ee458ab正补sendStatus旧批注入专项，仅scripts，未收结果不计通过。

- 第172轮接续5ee458ab旧sendStatus闭包注入：仅内存副本移guard红exit1，真实源码片段VM+真实projection/store旧failed/completed/paused/cancelled均零outcome/save/broadcast/disk变化、新代正常，主重跑STALE_CALLBACK_EXIT_CODE=0，已纳默认。显式seam置旧paused并释放ownership，不是完整pool清理/跨进程竞态证明；无worker/外网，未改main做红测。

- 第173轮状态代次全默认/tmp/biodl-default-173.2kiy1T明确exit0收齐bash-b2e8aed202c34af5。主核身份session/entitlement及原api-client：已有登录adapter但尚无Lite时效transport adapter，旧/api/user/info禁止拿来填；415eb2bb正做显式注入endpoint/Bearer/限额failclosed的离线transport契约，非生产端点已存在/已接main，待收结果。缺共享后端权威ID与Lite权益响应/远端核对授权仍明确未完成。

- 第173轮接续415eb2bb完成显式endpoint+request的Lite权益适配器，HTTPS/测试loopback、固定GET/Bearer/account头、禁proxy/redirect/旧info、字节/单调deadline/abort边界、错误脱敏、validator白名单副本。主复跑adapter（含本机axios redirect目标0/解压限额）+entitlement/shared identity和session明确ENTITLEMENT_ADAPTER_EXIT_CODE=0，已纳test:membership；无默认URL/transport/自动main接线/生产后端实现承诺，可信注入request必须遵守no-redirect约定。

- 第174轮纳新adapter后的会员15专项明确MEMBERSHIP_EXIT_CODE=0，bash-37f0c29cc1064138收齐，剩余清单校准本机transport不等于运行接通。fd0d3dea正仅新模块组合identity adapter/entitlement、session、IPC可信宿主显式接线及dispose边界，未收结果，不改main/renderer或生产连接。

- 第174轮接续fd0d3dea完成lite-identity-runtime显式trusted host组合，仅返回frozen dispose、无token和session出口，dispose先失效/abort再卸载；旧闭包/late owner/login/authorize/microtask窗口及安装rollback专项。主复跑runtime/IPC/reentry明确IDENTITY_RUNTIME_EXIT_CODE=0，已纳会员默认（16项）；全离线注入非真实Electron宿主/生产后端或产品账号入口。外部removeHandler损坏可能物理残留但已失效并报脱敏失败。

- 第175轮组合runtime纳入后会员16项/tmp/biodl-membership-175.O8MgPo明确exit0收齐bash-550d2a5369e243dc。3a35a22e正做真实Electron隔离宿主身份IPC验证，离线权威、owner窗口/非owner、logout/dispose及网络阻断，仅新增script，不导main，不等于原产品账号UI已接通，未收结果不计通过。

- 第175轮接续3a35a22e真实Electron30隔离userData/sessionData宿主专项exit0，主复跑/tmp/biodl-desktop-identity-175.t9dDDN明确exit0收齐bash-dacfa25ca2b74953。真实sandbox/contextIsolation/bridge、非owner四频道零请求拒绝、owner UID/权益及logout、同owner不可信document拒绝、dispose卸载IPC、网络零访问且.invalid阻断探针通过，临时目录清理。新增test:desktop:identity独立入口；并非原main/preload/UI已集成，不覆盖全部导航race/子frame攻击/真实后端。

- 第176轮c84e631f正沿原main提供可信模块显式identity install接口及原preload四方法；默认不装/不联，重复安装拒绝/dispose重装，Web白名单不自动放身份。主更新剩余清单175真实隔离宿主证据，仍未计原产品接线完成；未收实现结果。

- 第176轮接续主统一identity adapter原始根URL语法：拒空userinfo@/空?#/空白/非string，不依URL规范化抹除；adapter/runtime/shared identity明确AUTHORITY_SYNTAX_EXIT_CODE=0，路由不变。c84e631f原main接线仍待收齐，不将该局部通过冒充main验收。

- 第176轮c84e631f接线收齐：原main模块installLiteIdentityRuntime显式安装、同步reservation防重入/重复、默认无安装/网络、dispose/reinstall、will-quit清理，原preload四固定身份方法无installer IPC。主亲跑原main专项+Web边界+lite-main+diff明确MAIN_IDENTITY_EXIT_CODE=0，已纳会员默认；代理native-app原链exit0为附加证据。原callIpcHandler本地挑战owner非生产策略；尚未真实Electron原入口身份链，不宣称账号UI/三端闸已恢复。

- 第177轮会员17项/tmp/biodl-membership-177.5WSo1K明确exit0收齐bash-f1777258ca8c4cf2，含原main显式安装专项。c1cfface正真实Electron原main/index/preload/renderer身份调用链离线验收，仅新script，不替代preload，未收结果不计通过；不宣称账号登录组件/生产端点已接通。

- 第177轮接续真实Electron身份脚本前三跑exit1保留：首原main ready创建窗口晚于测试continuation，第二/三假定getLastWebPreferences暴露preload字段而Electron30.5.1不返回；均harness假设非产品缺陷结论。已按唯一原窗口+实际bridge/renderer检查修正，c1cfface第四跑待收，禁止用尚未结束重跑计通过。

- 第177轮第四跑通用password误认SSH组件exit1后收窄，五跑60s exit2清理，默认四身份API未安装拒绝零请求过；主有界诊断/tmp/biodl-main-identity-diagnostic.lKuScz再exit2，明确第二原index窗口loadFile已完成，后ready中的evaluate等待未返回，非load停滞。bash-3baf396278de4aa5收齐清理；未登录/权益通过，不能用175独立宿主覆盖。下一步需逐个evaluate有界诊断原renderer复用，不盲重试。

- 第178轮纠正177等待点归因：逐evaluate/load事件5s界限诊断/tmp/biodl-main-identity-178.hVrLle exit1明确晚订阅did-finish-load超时且loading:false，非evaluate挂起。去晚事件改有界真实document就绪判断后/tmp/biodl-main-identity-178-fixed.sf1PoL明确exit0，两job均收齐清理。原main/index/preload/renderer UID登录/权益/logout、非owner/错文档拒绝、dispose/reinstall空会话、token未入renderer/settings/storage，externalAttempts0/consume0。新增desktop:identity:main入口。仍API调用非登录UI、无真实后端、三端授权/下载闸未完成。

- 第179轮原身份接线后全默认/tmp/biodl-default-179.FyfO8J明确exit0收齐bash-0d6ec8f1db764dd2。90d110dd等全默认结束后才获准改main/runtime及最小session同步lease复核，正做显式安装后新批受理权限闸：owner+私有会话、mkdir前授权及await准备后同步代次/lease复核，默认未装行为不变；尚未收实现/验收不计通过。剩余清单更新178原窗口API证据非UI。

- 第180轮代理最终收尾异常结束未closing，主接管当前落盘代码核runtime和session门控，亲跑真实main loopback gate+session/runtime/main identity+diff明确GATE_TAKEOVER_EXIT_CODE=0收齐bash-597e8ea38aa84308。默认兼容、installed无登录/过期/Pro/错owner拒绝零请求/历史、active完整字节、await logout/reinstall、准备后lease及null→install→null ABA均过。异步准备后失效可能留下空目录但无任务字节/历史/worker；仅新批受理非在途到期暂停，未真实Electron gate/三端策略/生产。新专项纳会员默认18项，全默认尚未重跑。

- 第181轮权限闸加入后完整默认/tmp/biodl-default-181.MTjz2y明确exit0收齐bash-d76492eb64f149b2，含会员18项/原Web与repair回归；复核2083同步assert位于ID登记/projection提交/worker前无await。剩余清单校准180新批闸子项，真实Electron gate/UI/三端策略仍未验，未扩为成品完成。

- 第182轮9d0c1e09正新增真实Electron原窗口membership gate子项（原main/preload/API、回环≤256KiB源、离线身份）：未登录/非Lite拒绝零源请求及history变化、active完整字节/logout新批拒绝，限两次明确harness修正；主未改gate代码、未收结果不计通过。不代表账号UI/权威后端已接。

- 第182轮接续9d0c1e09原Electron gate首跑明确exit0，主读/tmp/check-desktop-membership-gate.XXXXXX.log:68–70核实原main/index/preload/renderer/真实native65539B、queue DOM下载完成/100%、源仅active3 Range/offline identity8/blocked0及清理。未登录/Pro/expired/logout及各伪token逐项源计数/history+bak原字节/status不变且无mkdir，同owner错URL拒绝。新增desktop:membership入口，未宣称账号UI/按钮/aria2/transfer完成列表/三端权限/生产/在途撤权。

- 第183轮1a4abc12正给原membership桌面专项加--aria2真实外部引擎模式，保持默认native与拒绝字节断言，两模式须实跑；仅测试脚本，Node guard不可当aria2 OS网络隔离，URL仅本次loopback且清代理。主更新剩余清单182native子证据，未收结果不计aria2通过。

- 第183轮aria2首跑未登录zero-request断言exit1、请求actual/expected/URL未记录，native对照exit0；保留未解释失败不归因产品/aria探测。主仅补计数明细后/tmp/biodl-aria2-gate-diagnostic.8VUgUS明确exit0收齐bash-65f6542f22a448a4：实际bundled aria2 1.37.0/完成engine aria2/65539B/原DOM完成，active唯一完整GET，拒绝断言全保持。后续通过不解释首额外请求根因；外部aria无OS socket审计，非账号UI/在途撤权/三端策略验收。

- 第184轮source请求补时间/peer/phase即时日志，aria2/tmp/biodl-aria2-gate-184.cZhhxH明确exit0收齐bash-71aeb42f27714899，仅active920007完整GET；phase沿用wrongURL拒绝是诊断标签缺陷非越权（拒绝前后计数均不增，active路径单独断言），已在active batch前重置。183首额外请求仍未复现/根因未知，新增剩余清单明确保留，不能用重跑解释。

- 第185轮runtime专项补host admission frozen/仅allowed+assertCurrent/一次消费第二次拒绝、wrong owner拒绝、logout前持有凭证logout后同步拒绝、缓存无冗余查询。会员18项明确ADMISSION_CAPABILITY_EXIT=0收齐bash-7fb2d2a8f4a14a4b，未改运行代码；租约/到期准备后门控沿原main专项覆盖，非中途撤权或三端会话已完成。

- 第186轮新增desktop:membership:aria2独立复验入口，配置断言/diff exit0，仅入口非新增运行通过；剩余清单补183–184 aria2子证据仍保留首失败。d7f76576正只读审start/pause/resume/Web/CLI权限旁路，未收结果、不当三端隔离完成，不改运行源。

- 第186轮审查接续发现高置信旁路main2558 download-curl（preload/Web暴露）mkdir/axios及NCBI分页无installed身份闸；主已读源码确认，不能把start gate过外推所有下载入口。e04ee8bf正做真实loopback先红修复共gate，仅main+新script，结果待收。d7f76576只读继续收尾，未计旁路已修。

- 第186轮curl旁路修复收齐e04ee8bf仅main共capture/assert新下载受理及新专项，普通/分页真实loopback先红后绿（NCBI固定efetch转本机测试seam非公网）。主复跑curl gate/原curl保护/NCBI export/start gate/旧批callback+diff明确CURL_GATE_EXIT=0收齐bash-3f93831d2a3b4d9e，新增会员默认第19项。未登录/expired/Pro/wrongowner/伪token/await退出重装拒绝零源/目标，默认和active完整字节兼容。代理误用node跑desktop后已改真实Electron通过，保留harness失败；测速/控制owner/进度独播缺口不属本次修复仍待做。

- 第187轮curl共享受理后完整默认/tmp/biodl-default-187.zom8L3明确exit0收齐bash-a36efcb696234d39，含会员19项、修复/原Web回归。剩余清单更新curl先红修复子证据，测速owner/控制权限/进度独播及三端实际启用仍未完成，不笼统声称所有入口已安全。

- 第188轮curl send改event.sender，不再mainWindow独播；真实main普通/分页专项补请求sender收进度、stranger0、非请求mainWindow/eventBus0，curl保护/NCBI export+diff明确CURL_PROGRESS_OWNER_EXIT=0收齐bash-c052291008b14e45。Web仍沿headless sender事件转发为服务级SSE，非Web多用户隔离证明；未真实双Electron窗口进度复验。

- 第189轮94764fc4正给speedtest-downloader加installed时共享新下载受理闸，默认兼容、纯network测速策略不扩，真实main loopback先红后修待收。主更新剩余清单188curl请求sender子证据；跨窗口controls及Web多用户隔离仍未完成，不计测速已修。

- 第189轮测速闸收齐并主复跑speedtest authorization/start/curl+diff明确SPEEDTEST_GATE_EXIT=0收齐bash-809f49fe39594b06，真实native32771B，4Worker/4响应/4临时目录清理，拒绝source/Worker/spawn/mkdtemp零增；owner/query准备logout换UID/dispose/reinstall/null ABA均覆盖。纯network策略不改；新专项纳会员默认20项。两早fixture零progress失败保留，修最后1B延迟350ms后真未登录红再修。旧check-speedtest仍期望开启加速器且AWS被本机guard拒绝exit1，未改/不算过；无外网，真实aria/axel测速正向及Electron未验。

- 第190轮读旧check-speedtest确认27默认AWS+开启加速器断言已不合Lite方向，c84095de正仅更新用例为本机原handler默认测速，保留network错误/三真实引擎计数/显式proxy fail不回退直连断言；不改运行模块，待收退出不计通过。主同步剩余清单189测速闸子项，跨窗口controls仍未做。

- 第190轮旧测速回归更新仅script，首HEAD /本机proxy probe被route误断言exit1保留，两次明确fixture修正后代理exit0，主复跑SPEEDTEST_REGRESSION_EXIT=0收齐bash-a05a1f6e27e54af9：原IPC默认aria2/三引擎bytes<=实际payload、部分逻辑64MiB未完成/progress/代理失败不直连全过，7.573s/external attempts0。旧加速器期待改本机直连功能验收而非删功能；外部engine非OS隔离，不外推183未登录额外请求原因，代理确认初残留及本轮temp/进程清理。

- 第191轮3dbb1a10正补installed runtime owner控制面，暂停/恢复/取消/全取消只查trusted owner不查会员（logout/到期不剥安全停止在途能力），host-only cap及跨await安装代次fence，默认兼容；原main真实loopback先红后修待收，未计控制隔离完成。主pwd核当前仍唯一worktree，无生产更改/提交。

- 第191轮控制owner收齐3dbb1a10先真红后修，主复跑owner/native+generation VM/cancelled entry/runtime+diff明确CONTROL_OWNER_EXIT=0收齐bash-c4ab47e32c3440da。pause/resume/cancel/空ID all及真实ipc send listener拒stranger零状态/历史变，owner logout仍可控无会员查询，await dispose/reinstall/null ABA fence；runtime host-only cap不暴露安装handle。新增会员默认21项；VM仅补默认helper并保持原OS代次race屏障，非owner证明。未真实Electron多窗口或三端生产策略，不宣称全部隔离完成。

- 第192轮控制owner修复后完整默认/tmp/biodl-default-192.bj671N明确exit0收齐bash-378207bd07b34153，含会员21项/原控制批量与Web回归。剩余清单更新191本机证据，真实多窗口/三端策略仍未勾；完整默认通过不是全部产品验收。

- 第193轮909bea1f正新增真实Electron原双窗口控制owner验收，仅新script：第二同原index/preload窗口猜ID不可控，原owner logout仍安全停/续/取消，无会员查询，真实native回环且信号有界barrier。未收退出不计多窗口通过，不改产品代码或生产连接。

- 第193轮909bea1f第三跑真实双原Electron窗口控制owner明确exit0，主读/tmp/check-desktop-control-owner-oli06l_c.log43–45核原窗口/第二原index、真实native3任务256KiB、stranger5 invoke拒绝/send状态字节源history不变、owner logout单/全invoke/send可控无新增identity query、external0及清理。新增desktop:control-owner入口。前两run Cannot find module axios/继承execArgv无效均SIGTERM，第二parent终止遗child29206核pgid后kill；第三fixture仅bootstrap初始化依赖+guard后require原worker非模拟，原PID/root均清理。内部60s未退出首因未明，保留失败，不外推按钮/三端/Windows/Linux/ARIA控制隔离。

- 第194轮原Electron完整下载窗口/tmp/biodl-desktop-194.nrmjWT明确exit0收齐bash-13e05f76b12c4e02，原取消/所选取消/暂停恢复按钮、分页停滞/进度、最终completed3 failed0、externalRequests[]，CSP警告仍在。此默认未安装身份回归不等于installed按钮权限矩阵；剩余清单更新193双窗口native API证据。

- 第195轮d2a3e511正沿原设置/主题恢复最小账号表单和Lite状态，只固定四API/不存凭据/缺host提示未配置、无支付流量代理恢复；异步generation/密码清空/缺Web API降级待测，未收不计UI通过。主impeccable context明确原UI窄范围延伸，craft-floor已读并传达，不新视觉体系/不改布局；完后须detector与真实窗口看。

- 第195轮账号UI冻结原设置表单+renderer末独立controller，主亲跑ACCOUNT_UI_TEST_EXIT=0，纳会员默认22项；先controller缺失红及regex夹具失败保留。detector /tmp/biodl-account-ui-detector-195.json exit2已读：全原index颜色对低对比warning（red/green/white等），不能报视觉通过；须真实新区域样式/宽度/按钮状态看，未做截图或真实表单提交，不声称已验。无主进程配置/生产新连接。

- 第196轮账号UI纳入后会员22项/tmp/biodl-membership-196.ZMduvA明确exit0收齐bash-fd8dad80a138493f。65fc15ab正真实原Electron设置账号form提交/退出/状态及dark-light/800宽区域capture，离线identity+禁网，仅新script不改产品，结果待收，不用API代替UI验收。

- 第196轮真实账号UI首跑exit1（bash-ad061f912da64367代理收齐）确认未配置→host后安装时Refresh/Login仍disabled/点击0IPC的真实重试缺陷；授权reload独立已配置场景真实form UID/active/expiry/清password/logout/late login不复活通过不抵消失败。首截图transition100ms中间色fixture待修等待稳定，最终截图/报告尚待收，不计视觉通过，主已读renderer3088/3147证实永久禁用问题。

- 第196轮最终截图稳定后真实UI仍exit1（bash-ed30d87b567b42cd代理收齐），report/evidence-Xjev06 profileRemoved/external0。主read_image active800浅/暗：区域无横溢，原主题可见；form442/442，无法抵消dynamic重试缺陷/全页面对比度检测warning。d7cb0b2f正修Refresh本地state重新discover、无需reload/无自动登录轮询，并更新VM/真实UI反例；待收不算修复通过。截图保留目录/private/var/folders/nd/plrkhgh524q5ftrdcgtym3z00000gn/T/check-desktop-account-ui-evidence-Xjev06。

- 第196轮重发现修复收齐d7cb0b2f：VM先红后绿/重连过、真实Electron首次修后/tmp/lite-account-ui-electron-green-20261110.log明确exit0，主读34–38和新recovered800浅色截图核同document/0导航、仅state1无membership/login请求即可重新启用表单；登录/实际status/logout/late fence过，form442/442，profile清理。新增desktop:account-ui入口，保留初两真实exit1；detector全index旧色彩exit2仍在。新证据目录.../check-desktop-account-ui-evidence-NtwZei；非生产账号/支付/注册/三端成品验收。

- 第197轮全默认/tmp/biodl-default-197.WlGU36明确exit1收齐bash-abc4273918744ea1，末sync-linux-web --check因新账号index未同步失败；不是通过，不删。主读现同步脚本及目标后沿原sync更新packages/web/index.html，--check/account UI VM/Web boundary/diff明确WEB_ACCOUNT_SYNC_EXIT=0。全默认未再跑，Web账号仍缺host能力显示不可用，未扩大身份白名单；剩余清单补195–196真实表单证据。

- 第198轮同步后完整默认/tmp/biodl-default-198.D4qETa明确exit0收齐bash-654baeda289f440b，包含会员22项/原repair/Web/页面同步检查；第197轮漏同步exit1保留，不以通过声称Web账号host/三端已启用。整体权威后端/赠送真实预览/付款注册/平台构件/大小修复产品链尚未完成。

- 第199轮主重读tail安全门槛，f6dc2535正实现独立候选持久证据（新module/script），只在复验候选size/MD5/fullgzip后exclusive/fsync旁证，读回身份/fd复查且不是发布授权；暂不接main/不改候选原件/不自动append，不以小对象全前缀实验替代大文件可信证据。未收实现/测试，不计完成。

- 第199轮f6dc2535持久证据收齐，主亲跑state33反例+原tail POSIX5项明确CANDIDATE_STATE_EXIT=0收齐bash-6f5082b05a554f58。capture/read均独立trusted reference+safe full size/MD5/gzip复验、16KiB canonical JSON/身份/fsync/错误保留，published/authorization false，无网络。新state纳POSIX入口成6项（调整入口后尚未整组重跑）；本机实验未kill/powerloss/FIFO state切点，父目录best-effort非openat，不是发布授权或官方前缀认证，未接main。

- 第200轮新六项POSIX整入口明确TAIL_SIX_EXIT=0收齐bash-103db2ce562c419d；主读state170–209清理/return fence，剩余清单补持久旁证子项但仍产品接入/安全发布/大前缀未完成。未将无网络旁证自证当官方前缀/发布能力，未真实断电/强杀。

- 第201轮30e8a300正新增旁证capture子进程真实SIGKILL边界与fresh read复验专项，仅script：写/同步切点、短JSON拒绝、完整旁证仍需新read fsync+全验且authorization:false、原short/candidate不变；残锁若需age仅测试模拟并明确非30s实等。未收退出不计crash通过，不把kill当powerloss。

- 第201轮强杀专项收齐并主亲跑STATE_CRASH_EXIT=0收齐bash-8c69654b1d5a4fec，5真实SIGKILL/20child全reap：空/17B截断拒绝、全JSON fresh trusted-reference重验+新file/dir fsync才evidence非授权，原short/candidate/state不变、no-overwrite；fresh ELOCKED过后dead lock -60s mtime模拟过期（实际默认10s），非真实等待。首未ref IPC自然退出清锁的exit1保留，屏障ref后证实kill前alive。新增test:tail:crash独立入口；非powerloss/其它FS/Windows/恶意目录race/硬件扇区保证，未接产品。

- 第202轮670533f5正做state read前真实mkfifo替换切点，原证据另保本次backup、子进程5s有界拒绝/原candidate短文件不变，仅新script不改模块；未收不计FIFO state实测通过。剩余清单补201强杀证据仍非powerloss/产品发布。

- 第202轮FIFO state收齐并主亲跑STATE_FIFO_EXIT=0：真实pre-open rename旧JSON备份+mkfifo，child109ms无timeout/signal，read27.9ms精确FASTQ_SOURCE_CHANGED；源/候选/备份identity字节保持、fifo0字节无writer/授权/发布，root清理。纳POSIX入口7项（调整后尚未整组跑），只本地POSIX非敌对父目录或断电证明。

- 第203轮新POSIX7项完整入口+diff明确TAIL_SEVEN_EXIT=0收齐bash-d9580b48347f40a5，含state33与真实FIFO（78.8ms child/14ms拒绝、清理过）。无网络/发布，原任务接入/候选安全发布/大文件前缀及三平台缺口保持未完成，不能以专项增加销整体目标。

- 第204轮f7f0b32c正组合candidate→持久state单整体deadline实验，成功需两阶段身份绑定与再验，state失败保留但不返回成功；两模块各锁有gap需明确非原子，不接main/不发布。新loopback组合fault/budget/abort/换inode测试待收，不能称产品缺尾已接通。

- 第204轮组合收齐主亲跑experiment21+POSIX7+diff明确TAIL_EXPERIMENT_EXIT=0收齐bash-3e9904179349445d；候选返回五元组/state严格expected identities绑阶段，单整体deadline/decoded扣实际两次解压、旁证失败不success、不删文件，separate locks/unlocked gap/atomic:false明确。新组合纳POSIX成8入口（调整后尚未整体跑）。仍cooperative不能强中断挂起callback/fs syscall，无原任务接入/发布/官方大前缀证明。

- 第205轮新POSIX8整入口+state真实强杀专项+diff/tmp/biodl-tail-205.JPNATw明确TAIL_EXIT_CODE=0收齐bash-fba5d7e0266e4c31，验证身份绑定后原crash读回仍兼容。非powerloss/发布，产品原任务接入与大前缀、账号权威/三端/支付等整体缺口保持未完成。

- 第206轮候选身份绑定后完整默认/tmp/biodl-default-206.wJAgiR明确exit0收齐bash-c3dccbb65b2a42fb；423714ea独立只读tail组合预算/identity审查待final，初报MD5对象浅snapshot需确认，主已读experiment25，不在结果前称审查无问题。无源码更改/新网络。

- 第206轮审查收尾MD5浅snapshot对象可toString阶段漂移属低严重度误拒非候选接受绕过，主入口改primitive string/size严格校验并一次canonical；新增String对象/抛错toString零请求拒绝，共23例REFERENCE_SNAPSHOT_EXIT=0收齐bash-bbdc6a00f6e64c92。首次新增测试preserved默认期待已生成candidate导致ENOENT exit1（bash-2c9cacc154bf4a7e）保留，改前置拒绝无candidate/state断言后过。审查另记内部error带绝对path未来IPC需投影，未接产品非已证外泄；非原子最终stat窗仍明示，不称已无风险。

- 第207轮MD5 primitive快照修复后POSIX8+共享MD5 normalization+diff/tmp/biodl-tail-207.SoAPXs明确TAIL_EXIT_CODE=0收齐bash-7feb9ca7e48f4ab1。原uppercase/空白兼容无回归，未接产品/自动发布，后续原任务证据流仍需实现，不把整组通过当整体完成。

- 第208轮8bf9048d正只读定位原main完整性失败/参考元数据/ETag/历史可信接点，方案仅host opt-in候选证据不mark completed，禁止renderer任意路径/MD5触发，不新增queue。未收分析不作自动main接线，避免把独立fixture官方reference假设带入真实产品。

- 第208轮只读方案收齐：size异常FILE_SIZE_MISMATCH非MD5 mismatch；reference(file)传入值/失败回退仅本地参考比对，不足新自动修复授权。官方需URL-derived run→list refresh完整key唯一匹配且failclosed，强ETag仍需HEAD独立固定；Electron无host token且history可写，新evidence要保护。2096泛failed只外层分支非所有size均丢，未误称普遍缺陷。01bc2cb8正新增独立strict ENA repair reference resolver+离线测试，未接main；不能renderer路径/MD5触发实验，任务仍failed不completed。

- 第208轮strict ENA resolver收齐，主指定项目NODE_PATH亲跑REFERENCE_EXIT=0（新专项+MD5 normalization+diff）；list必填/strict ENA完整key唯一/1024行cap/own data primitive无coercion/复制冻结/timeout cancel late fence/无network，新增test:tail:reference入口。代理首次NODE_PATH为全局非指定，主复跑纠正环境，结果仍过。refresh只请求非fresh保证，list可忽略signal底层无法强杀；未接main或真实公网来源验收/历史投影保护，不提升原任务完成。

- 第209轮0307f1e9正新增host-only失败后tail协调器/专项，strict resolver独立ref→本地重证短文件官方size失败→预算及原断点拒→probe强ETag→experiment，整体deadline贯穿前置，不接main/不改任务failed/不发布。可信依赖显式注入非renderer setter，loopback fixture非ENA公网，未收实现不计完成。

- 第209轮0307f1e9异常终止无closing/test，只留165行coordinator无script，主glob/read确认未计完成；2aea6840接手仅此module+新test核真实probe/range shape/边界与deadline，不把残留当通过，不接main或扩大修改。

- 第209轮2aea6840接手收齐26case，主亲跑COORDINATOR_EXIT=0收齐bash-02e02c8c74634d54。真实strict list经host测试loopback适配+HEAD/range/candidate/state/独立verifyFile短文件失败、原件保留；去伪206复用改strongETag直接门禁。新test:tail:coordinator入口。无main/tasks/发布，实验cleanup非合作不settle仍可挂起，只拒晚成功非硬截止；pathname/两锁gap非原子，未把fixture当ENA公网或产品接线。

- 第210轮b4516b10正保护客户端history中保留verification.tailEvidence字段，伪造strip/拒、已有host证据不可删改/跨row迁移，普通history与predecessor/CAS保持；只客户端入口不可通用store剥可信sendStatus。Electron无host row token时保守拒改已有证据行，不凭同id/url认证。未收先红与修复证据，不计接入完成。

- 第210轮history policy收齐主指定根NODE_PATH亲跑EVIDENCE_EXIT=0收齐bash-b99e27f06d8e4ae8；原main真实headless save/get/flush与Electron源码VM（非真实Electron），客户端伪造strip、现存disk/live证据整次save拒/CAS及sendStatus保留过，先红旧代码伪造/删证据成功已保留。当前无host tail写入，未来证据存在冻结所有客户端history，需受控管理；guard在store锁外未证跨进程竞态，不能据此开启真实tail证据写入。代理用了另依赖路径，主根指定环境复验过。

- 第211轮50f177bf正把fresh证据检查移入原store锁内提交前（客户端专用门控，内部sendStatus保持），两真实进程IPC barrier预读旧快照→host写证据→客户端无revision提交先红后修，拒绝应保留host字节/revision；不造新queue/锁，未收测试不计竞态修复。

- 第211轮锁内竞态收齐主亲跑race5/evidence policy/store同时CAS5+diff明确EVIDENCE_LOCK_EXIT=0收齐bash-3632f2a479ce40e4，saveClient沿原锁fresh read后policy在CAS前执行，原save可信路径不变；host/client IPC屏障无revision Electron拒TRANSFER_EVIDENCE_PROTECTED/主备字节保持/child全部回收。先红真实旧save覆证据exit1保留；修后Electron ordinary CAS误假设原接口透传revision导致测试exit1，删不成立组合不改旧语义，headless/store普通CAS过。保守证据冻结管理限制仍在，无tail产品写入，不称整体接通。

- 第212轮ee4a9e31正接原main真实FILE_SIZE_MISMATCH host-only默认关闭runtime，独立coordinator/每task一次/私有候选路径/白名单非授权证据，原任务仍failed不deliver，无renderer开关/paths泄露。真main native loopback先红后修待收，未计接线通过；主只加test:transfer:evidence入口不并发改main。证据存在客户端history冻结限制保持，未发布或默认启用。

- 第212轮main接入收齐主亲跑MAIN_TAIL_EXIT=0收齐bash-adde6833409e4bb4：真实原aria2下载→verify大小异常→actual strict resolver host loopback adapter+HEAD1/range2/experiment/state，fetched1823=官方全对象1823（非只尾），原任务仍failed/sizeDiagnosis保留。native保journal协调器拒，否决copy/delete绕gate；synthetic投影测试非修复成功。host-only默认off、每accepted file一次、私有目录/白名单无paths、ABA/cancel晚结果拒、secret通用code，2096保error.verification。原VM缺新增词法上下文失败已最小授权修，非产品红；缺install export先红保留。新增test:tail:main，history policy过；证据存在冻结history/未真实Electron/未发布与大前缀/三端缺口仍在。

- 第213轮完整默认/tmp/biodl-default-213.HrI5pJ明确exit1收齐bash-6880bca2d2eb450b：detached脚本135 ENOSPC预期未reject，读fixture仅wrap store.save未wrap新saveClient。主最小同故障覆盖两入口不删断言，真实detached专项+diff明确WEB_DETACHED_EXIT=0收齐bash-47f362aa1a2b4d0f，写失败投影保留/成功terminal移除/替换/分页恢复均过。全默认尚未重跑，保留整组失败；剩余清单改准确host opt-in已接但未采用候选。

- 第214轮ENOSPC fixture修复后完整默认/tmp/biodl-default-214.wKRlx2明确exit0收齐bash-77d087bd51b7401e，213失败保留。7ca35746正新增真实原Electron aria2大小失败→actual tail候选/state非授权证据+原失败UI不误completed，API启动非按钮，仅新script/离线loopback；未收desktop结果不计窗口验收通过。

- 第214轮真实desktop tail三run exit1收齐7ca35746，最后Plt6EA主read_image确认失败卡1823/1815、failed1/completed0；候选1823 MD5/gzip120records/原1815不变，HEAD+2range总1823全小对象。明确产品缺口DESKTOP_HISTORY_EVIDENCE_NOT_PERSISTED：桌面sendStatus无host writer，renderer tail被saveClient剥，首次保存成功非冻结。前两fixture tabID/300ms fadeIn截图修正保留，第三真实仍exit1非假通过；全部profile清理，候选旁证/摘要截图保留。1f5344c4正补仅opt-in桌面host终态证据持久，不放宽防伪/不mark completed，未收不计修复。

- 第214轮desktop host writer修复收齐：真实Electron2DXKsV exit0，主截图核failed1/completed0/原reason未变；host证据落盘重开、防spoof/delete字节保持，原1815/candidate1823完整验收过。主亲跑unit/policy/race5+diff DESKTOP_TAIL_HISTORY_EXIT=0收齐bash-288d871f32d24d60。首修后test attack浅引用污染renderer exit1，structuredClone载荷后过不改产品断言；保留所有原红。host UUID+白名单metadata真实savePath、原CAS写仅opt-in失败tail，存储失败去evidence给通用code；保守client history冻结仍有误导generic权限/空间toast，主已截图识别待修。非候选采用/默认启用/大文件/三端完成，无desktop跨重启predecessor证明。

- 第215轮06cb345c正修renderer证据保护拒绝误报权限/空间，独立保护状态不复用CAS冲突无限recover，停重复保存/flush，原控制不剥；真实desktop截图待复跑仅3文件。主加desktop:tail-evidence（Node launcher非electron直跑）及tail:history入口。未收UI先红后修不计通过，不放宽防伪/管理授权。

- 第215轮UI首批回报VM先红后绿及真实desktop IfqhVh exit0，主read_image核保护toast准确：停自动保存/删除证据未删/暂停续取消仍可，不再误报磁盘；failed1/completed0原reason不变。最终freeze/主复跑待收，暂不把首批通过作完整结束，不改main/default off约束。

- 第215轮freeze收齐最终desktop WqQy7x exit0、真实notificationToast可见断言（旧toastID误回退body已仅fixture修正，先前截图主目视正确不代自动断言）；主亲跑UI/原Web terminal removal/persistence+diff EVIDENCE_UI_EXIT=0。独立保护state非CAS冲突，停自动save/flush/受保护记录删；桌面删除清空先成功保存再本地commit，ENOSPC保留；原控制/Web分支保持。UI专项纳test:transfer:evidence，仍host-only候选非采用、记录管理/大文件等缺口未完成，无html副本改动。

- 第216轮desktop writer+保护UI后完整默认/tmp/biodl-default-216.ipbZZ0明确exit0收齐bash-9ebf7049444e4227；剩余清单补214真实失败→修复/215准确保护提示，不将旧缺口保留为当前未修，历史管理/候选采用/大前缀/权威账号三端支付仍未完成，目标保持active。

- 第217轮f267ee99只读候选采用事务/现backup patch/delivery接点，推荐新完整目标交付保留原错配或原路交换哪条可复用，严格durable intent/真实官方全验/锁与身份/恢复不sidecar自证，不立即rename覆原件。主读desktop-tail-history确认仅failed evidence writer非完成授权，未收方案不作采用代码变更。

- 第217轮采用只读方案收齐：现区段backup/同长patch不可替candidate；推荐原错配原位+独立全量backup+staging-delivery新目标no-overwrite，candidate被delivery消费需如实，发布无receipt窗口unknown-retained不能自动完成；history需host幂等CAS非客户端。d5574922正有限实现新adoption/test仅2文件，成功published-history-pending非completed、不接main，待收；全对象≤16MiB非大FASTQ仅尾，三端/断电限制保持。

- 第217轮采用前交付prereq已主亲跑SAFE_DELIVERY_EXIT=0收齐bash-c80c187615534e8b：source/temp同fd安全打开/复制/hash readback、strict unsupported拒、原link no-overwrite/清理身份，真实FIFO等8子进程与旧delivery/protection过。无实现前FIFO红，不称TDD；首symlink link平台断言fixture失败保留。只改delivery/新safe脚本/旧hash hook适配，未建adoption。纳test:staging:safe。父目录best-effort、stat-link/unlink敌对窗仍有，不可信发布会抛publishedPath保留非成功，非抗恶意writer或断电证明；候选采用尚未完成。

- 第218轮c8c87b93正实现新目标adoption/专项2文件，基于已safe delivery、原完整backup/新target复验/durable intent+published receipt，仅published-history-pending不接main。完整默认/tmp/biodl-default-218.FgD3XD明确exit1收齐bash-04f6c0a457fa4358，早停speedtest授权accepted75测速无数据；单跑同专项SPEEDTEST_REPRO_EXIT=0收齐bash-d3d286e78f3f4614，仅说明未稳定复现非根因解决，不归因delivery/不宣称全默认过。未改测速源码或延时。

- 第218轮adoption收齐主亲跑15组+delivery history projection+diff ADOPTION_EXIT=0收齐bash-8fc7f5d131154327；capture/adopt私有单次token（JSON不可授权）/fresh ref/原锁完整独立backup SHA读回/intent与published receipt/新target官方全验，原件不动candidate消费。成功仅published-history-pending，未main/history接入/恢复inspect；发布后失败unknown-retained不删final。首EBADF真实cleanup错误、后mac canonical路径注入fixture失败均保留，非TDD/非首全绿。新增test:tail:adoption，非大文件/敌对writer/断电保证，218完整默认测速失败仍未解释。

- 第219轮107a4cce独占main/runtime+新host adoption history/main test四文件，显式adopt默认false，真实aria2大小失败→新target采用→宿主CAS完成后才report、指向newtarget跳过原staging，原错配/backup保留，cancel/ABA/存储失败不完成；待收未计接通。f6648e8f只读/最多3次本机测速诊断218零数据，不改产品或测试时长，未复现不虚称根因。

- 第219轮测速诊断3次限额停止，均exit1，主读run2.log核75/89同型零数据；/tmp/biodl-speed218-diag.FyYATG插桩run2实际正文+591ms已收，首sample arm+573/首tick应823，stop766导致pause clear788所以meter0；run1/3有progress但未worker完成撞80断言。插桩sync append增开销，不能证明218原始同因，仅证启动预算/sample时钟风险及fixture完成假设；未改源/超时，不以pass掩盖。主采用链实现仍待107a4cce收齐。

- 第219轮采用接线freeze代理5项exit0后主亲跑实际newtarget/history reopen、CAS失败不完成、staging旧short不交付、cancel/ABA均过，但deadline case协调器需先完成才entered且max100ms可提前过期，await ready无界挂起；bash-e5ef8d8165a84f9f主SIGTERM收齐非通过。107a4cce已要求只修fixture pre-coordinator deadline barrier/ready race pending+timeout、回收精确TMJ3Ws残root，不改产品。原headless generation错/路径fixture/live merge originalFailure三失败保留；未最终主复验通过，不称219闭环验收收尾。

- 第219轮fixture修正收齐并主亲跑BOUNDED_MAIN_ADOPTION_EXIT=0收齐bash-9f45ba588fde4d5a：真实aria2→strict resolver/HEAD/range→actual candidate/adopt新target size1823/MD5/gzip→host CAS完成与重开，原1815/backup保留；旧staging不交付、CAS失败/cancel/ABA/deadline不完成。上次SIGTERM旧TMJ3Ws核无进程后精确清理；新ready前barrier+5s竞等待防挂。config.adopt literal true默认off，预算含协调2次+采用2次解压/全时限，路径私有。新增test:tail:main-adoption。仍receipt published-history-pending无history-committed rewrite/自动重启恢复、非跨步骤原子/断电/大文件/三端完成；完整默认测速失败仍未修。

- 第220轮2ef08474正修测速授权fixture为真实进度事件驱动完成/有界清理，拒绝零source/worker等不弱化，读219三次插桩避免凭加sleep/超时绿；仅script不产品。剩余清单补219原main adopted新目标host完成证据，但仍默认off/未真实Electron采用UI/自动恢复/大文件，不计整项目完成。

- 第220轮测速fixture冻结，代理连续3次+旧真实多引擎exit0，主亲跑SPEED_AUTH_FIXTURE_EXIT=0收齐bash-0bd4740a9bec4fa9。首sample ACK释放尾/3000ms安全预算/5s ready cleanup/60s总界，worker exit0 paused或completed不要求IPC时exact completed；main meter=last sample，probe按实际计数，denied零HTTP/worker/spawn/temp不弱化。首exact2请求误拒末generation probe exit1保留，产品源未改；218原无时序仍不称完全还原。全默认待跑，不能局部绿当整组通过。

- 第221轮完整默认/tmp/biodl-default-221.R0btl3明确exit1收齐bash-dbf7618c14f24c66，测速已过但batch sendStatus VM缺tailInstallation context ReferenceError。主最小补default-uninstalled词法变量，原代次8断言不变专项BATCH_GENERATION_EXIT=0；全默认未重跑。eed8db22正新增真实Electron adopted新目标completed1/history audit/原short backup保留/准确保护提示，仅新script不产品，待收不计窗口通过。

- 第221轮真实desktop adoption第1run exit1为fixture不存在“下载完成”文案，修真实MD5卡片断言；第2run真实产品红：DOM completed1/failed0/active0且新target官方验/原backup保留/candidate消费已过，disk completed1 failed0 active1（297断言），停止不重跑、不改产品。截图即时capture未paint仍旧下载中心，不能称完成UI截图过；profile已清但failure未留history副本，仅日志当时read的active1断言，后续新脚本补失败artifact不重跑。主读tail-adoption-history19–27只host token过滤，不能未经来源证明直接按id/path删legacy；需补可信桌面active关系再修。

- 第221轮1559cd34先真实复现0oIgRL exit1保存完整history：legacy active无token/无inode，host completed有UUID，否决按id/path猜删与client来源ledger。等价最小实现ownership置tail-adoption-history模块，仅desktop adopt开启永久latch；client active=fresh current.active并强制host revision CAS（锁外read+原锁CAS冲突拒），worker实际path后host register UUID，终态精确token/path移除，旧代保留。真实6If6Bi exit0回报history active0 completed1 failed0与重开/公开审计，主read_image真实completed卡/MD5/保护toast通过，最后unit旧代边界与原回归freeze待收，未最终主复跑，不称整体完成。

- 第221轮最后unit4/4及headless adoption/desktop evidence旧回归过，但审查发现ownership只adopt完成退active，普通成功/无证据失败/cancel可能残active；不接受已知缺口冻结。1559cd34继续同scope补host精确token/actualPath终态retire（pause不退、dispose后仍收尾），普通终态持久不丢，真实会话补验证待收。6If6Bi仅采用特例通过不能全生命周期宣称通过；persistFailure既有legacyActive无token删除风险仍待单独修。

- 第221轮4b4745a8补普通终态ownership/旧snapshot保护，unit8与headless adoption过；真实GgP62e exit0/profile清理：采用0/1/0、普通成功0/2/0、真实HTTP403原重试4次后0/2/1、dispose+cancel事件后0/2/1。取消源未正确实现Range出现Invalid range header，不能称纯净slow取消通过，fixture额度耗尽停改，主后续单独修源再验。前5QBt8J evaluate跨原403等待exit1、nz0K6E启动无任务evaluate超时exit1原因未知、ngsZLY HTTP4xx文案fixture错误均保留，最终源真实403+固定HTTP4xx断言。403 status=403原重试匹配遗漏另待办不本轮改。最终freeze/主复跑待收，不把exit0掩盖cancel缺证据。

- 第221轮最终freeze主亲跑ownership8/8+diff OWNERSHIP_EXIT=0；普通终态可信保存、cancel只退active+tombstone、pause留/旧代保留、dispose仍收尾、fresh CAS跨store冲突过。真实同会话已有evidence全history冻结，普通无证据renderer race仅unit非独立IPC竞态；registry无跨重启持久化承诺。cancel真实源Range缺陷仍未补，不以本轮unit绿补全真实取消验收。

- 第222轮完整默认/tmp/biodl-default-222.aUfYFR明确exit1收齐bash-2084454d2ef94ff2，batch VM缺desktopTransferOwnership新词法变量；主补default null后代次8断言+diff GENERATION_CONTEXT_EXIT=0，整组未重跑。bccebe77仅修desktop adoption slow源256KiB精确HEAD/206 Range/ETag及main positive progress后dispose/cancel，旧源200应答0-0导致协议错误已明确，待收实测不计干净取消通过。

- 第222轮cancel源fixture收齐MPs0YJ launcher/child exit0无timeout/profile清理：契约HEAD/0-0/17-1040独立精确预检；aria实际合法无Range200收16KiB/256KiB main6.2%后dispose+cancel，body未完成即close、唯一cancelled、history0/2/1且既有completed/failed deepEqual，无Invalid range/协议错。仅同script变更，首I6ABPo要求必须probe过严exit1保留后纠正，产品不改。非OS aria sockets审计，403原4次重试待修，完整默认222仍失败待整组复跑。

- 第223轮ownership VM context修正后完整默认/tmp/biodl-default-223.wr1LNQ明确exit0收齐bash-bf585ea46ce549ed（main在run结束前未授权变更防混版本）。0634198a正真实aria2回环先红后修main status=403遗漏，保原400/401/403/404/410停止集合，429/5xx仍retry；旧desktop fixture只403精确1不加性能阈值。未收红/修退出不计HTTP拒绝问题解决。

- 第223轮aria拒绝专项先红：真实403 attempt2/4s，后401固定Authorization failed和404固定Resource not found另两真实红；main精确aria HttpSkipResponseCommand marker/status错误语句补stop原400/401/403/404/410不裸status query。代理最终专项exit0：五类1request/1attempt/failed、403原bytes/checkpoint保持；429两main attempts仍4s退避、503两requests但aria内部retry/1main attempt保持。desktop7xIm2q exit0 forbidden403精确1/其余采用终态取消过。错误依赖axios缺失/seed请求混计/旧日志误选fixture失败保留不作产品红。最终syntax/diff/freeze与主复跑待收，223默认绿色是在此修前不作修后整组保证。

- 第223轮拒绝修freeze后主亲跑ARIA_HTTP_EXIT=0收齐bash-9d737dd635b044b6：五stop类各1request/1attempt，429两main attempts退避仍在，503两请求aria内部retry/1mainattempt；9child全reap/temp清理，403原文件/checkpoint字节保留。新增test:aria:http-rejection。该修后完整默认未跑，前223完整绿不混为此版本整体通过。

- 第224轮完整默认/tmp/biodl-default-224.oPgRvm明确exit1收齐bash-691216a9ba86405b，早停candidate本机服务assert(match)收到非Range请求，原无method/path日志；主只加method/url/range/peer诊断不弱断言，单跑CANDIDATE_REPRO_EXIT=0未复现非根因解决，不归因HTTP修。3f7164eb正先红后修persistFailure legacyActive猜删与sameGeneration缺savePath，严格host token+actualPath，旧无token保留不扩evidence-only ownership，待收。

- 第224轮归属修收齐主亲跑relation4/history unit/完整transfer:evidence(policy+race5+UI)/diff EVIDENCE_RELATION_EXIT=0收齐bash-ea899e1bf68d4714；原2fail误删红保留，严格非空primitive token+index/url/dir/actualPath三列替换，旧无token/缺path保留不guess。代理唯一真实desktop iwpQ4B exit0候选/原short/UI失败/证据重开防篡改过，未删desktop断言，UI active0不证明disk未知行可删。两个原VM fixture补null/boundary后过非产品红，未改main或扩大adopt-only ownership。默认224未知无Range失败仍未解释/整体未通过。

- 第225轮精确归属/HTTP拒绝修后完整默认/tmp/biodl-default-225.qQrk0c明确exit0收齐bash-a6d69ddc85b841d5，期间无并行源码修改。224 candidate非Range未再现，补诊断未触发不等于根因解决，原失败保留。默认未启用身份/采用、全量测试通过非权威账号/真实迁移/大文件/跨平台/自动恢复整体完成。

- 第226轮dd7b25bc正实现新restart只读adoption inspect+专项，仅2文件：fresh resolver/原备份hash/target官方全验/receipt严格读取，缺凭据unknown-retained不自动发布/写history；现schema如无task绑定不得claim history-consistent，非授权且不修改产物。未收实现不计重启恢复或核查通过，原自动恢复缺口保留。

- 第226轮inspect收齐主亲跑12组fresh-process/真实pre-receipt SIGKILL+diff ADOPTION_INSPECT_EXIT=0收齐bash-ad0a7be8a46b4184，children0/root清理。v1无txn/token，最多files-consistent/history始终unproven；anchors必须host独立另传，重启持久来源未实现，不从receipt自证。缺receipt在取锁前unknown，kill残锁不改不age保留至fixture cleanup，不伪称绕锁恢复。新增test:tail:inspect，原canonical fixture1失败保留；非自动恢复/main启动接线/断电/敌对dirfd保证。

- 第227轮bdf8e78d正新增v2 adopter内部UUID+host task binding/inspect独立anchor比较，v1不升级/不自动history补交。发现runtime.attempt原没hostTask，主明确授权main闭包仅追加acceptedDesktopTasks可信task白名单传参，非renderer字段，5文件有限范围待实现。剩余清单补221–226真实Electron采用UI/普通终态取消和只读inspect证据，仍默认off/自动恢复大文件未完成。

- 第227轮bdf只读停无修改后重新完整scope委派c4，c4异常终止无closing；主glob无binding test、grep adopter已有hostTask/v2残改，不计完成。c71e0888接手实际read五文件续实现/旧回归，单执行者无并发写；v2未验收不claim新事务绑定能力。

- 第227轮v2绑定续实现收齐主亲跑10组fresh child+真实main aria v2观察3次/diff V2_BINDING_EXIT=0收齐bash-7fff07fe74dd4559；adopter内部UUID/严格hostTask→intent receipt同绑定，inspect独立host anchors三方比对含同步篡改/同id新代拒。v1不升级，history无txn仍unproven，最多transaction-files-consistent非授权。旧15adopter/12inspect代理回归过；新test:tail:binding入口，首Object.isFrozen(undefined) fixture失败保留非产品红。全默认未跑，独立binding重启持久/自动恢复/历史commit receipt/断电/大文件仍未完成。

- 第228轮v2接入后完整默认/tmp/biodl-default-228.LL4pNw明确exit0收齐bash-5dd426ed6cec4898，期间无并行源码修改。默认off/v1兼容回归过不等于自动恢复或正式账号启用，224未知非Range失败仍保留，整体目标未完成。

- 第229轮960cc22d正接v2完成历史白名单transactionId，宿主task binding严格比较且terminal投影同字段；inspect需独立binding/身份fresh全验再核唯一host completed事务匹配，仅只读transaction-and-history-consistent非授权，不写历史/receipt、不自动恢复。新增真实main观察/host store reopen反例待收，不把新字段当JSON能力，v1旧历史无txn不升级。

- 第229轮history绑定收齐主亲跑7组+真实main aria capture/store/terminal事务deepEqual/reopen+diff TRANSACTION_HISTORY_EXIT=0收齐bash-33a2bd533b9944e9。host严格binding任务四元组，公开只txn/liveToken白名单，伪造输入不授信；独立anchors+fresh全验+唯一completed txn/四元组/newtarget/originalFailure一致才只读history-consistent，缺失/重复/错代unproven。17含txn存储观测/2终态/21重开观测过，新test:tail:history-binding；旧12/15/10/原main代理回归过，main未改。无自动恢复/持久anchor根/断电保证，完整默认待跑。

- 第230轮完整默认/tmp/biodl-default-230.w4tn7G明确exit1收齐bash-558c09b8f6084b83，测速auth128固定Range正文断言actual[0-0,undefined]；未到history回归，不能归因事务绑定。00c2f21f先只读native实际普通GET分支，明确合法才仅test审计适配，不盲放宽，不同于224candidate未知非Range错误，原失败保留。

- 第230轮诊断收齐两次有界run /tmp/biodl-230-diag-run1.z7MS9k 与run2.HiaNgG均exit0，未复现undefined；源码/require.resolve明确native全程固定Range无普通GET降级（先前猜测撤回），普通network阶段GET合法独立。只script加method/path/headers/peer/time/phase/worker路径+未知请求400有界失败cleanup，strict Range/denied资源断言不放宽。230原时序不足仍未知不根因修复，224另一fixture不混因；全默认未重跑。

- 第231轮诊断增强后完整默认/tmp/biodl-default-231.DCzMJl明确exit0收齐bash-e8ea04b4be9743d4，期间无并行源码修改。224/230未知非Range未再现仍保留，不以当前通过当根因修复；history事务绑定兼容当前回归过，默认off/自动恢复/持久anchors/权威账号/大文件/跨平台整体缺口仍在。

- 第232轮8cd628ce正实现宿主私有事务索引/真实runtime接线，adopter可信checkpoint内保存独立binding/五元组阶段链而非receipt反拷，fresh进程读索引→既有inspect只读核验；缺/坏/阶段不全unknown不回退旁证，不自动补history或发布。5文件有限范围，私有目录是信任边界非同权限防篡改；未收接口/测试不计持久anchors完成。

- 第232轮index收齐主亲跑16组fresh/真实SIGKILL+realmain两次profile索引→inspect/diff DURABLE_INDEX_EXIT=0收齐bash-49782492cbed4273，children0/root清。factory await checkpoint capture/prepared/published3段wx/hash链/fd+dirfsync/独立五元组，由实际runtime主私有profile写非receipt反拷，默认off无索引访问；strict ENA、loopback仅host显式测试许可。新test:tail:index；旧15/12代理过。两个main路径集成红/1个锁目录ctime fixture修正保留。仍只读核查/no automatic recovery，信任私有profile非同uid密码学、非dirfd/断电证明，完整默认待跑。

- 第233轮持久index接入后完整默认/tmp/biodl-default-233.CuU4VT明确exit0收齐bash-7e387a9f8e8b4cad，期间无并行源码修改；默认未启用兼容过，224/230未知请求失败保留。无新生产/远端授权，权威账号/真实赠送迁移/大前缀/三平台/自动恢复等整体未完成。

- 第234轮f9d4af50正补固定本profile宿主只读list+inspect导出，限100项/UUID/普通目录/无symlink/无路径泄露，默认启动不扫不联网；缺坏阶段每条unknown不假empty、不自动history补交或发布。3文件范围待收，剩余清单更新v2/history txn与真实持久anchors已实现子项，仍默认off/恢复大文件未完成。

- 第234轮discovery专项exit1诊断第三成功事务87002磁盘同时active(waiting,live:true)+completed(adopted)，前两下一批开始flush后仅completed；启动返回completed1但最后批次未持久退旧active，inspect正确unproven。主否决>=2/第三expected unknown/额外任务flush绕过，要求保三成功均history一致原断言与red artifacts后freeze；不称仅fixture。首缺显式coordinator构造fixture修正1保留，后history门槛不放宽，尚未验收发现入口通过。

- 第234轮终态修复收齐主亲跑host terminal unit+discovery14/diff RESTART_DISCOVERY_EXIT=0收齐bash-2621014634584ee1，真实3采用每条history一致/最后批不依下批flush、fresh main导出发现只读过；children0/rootremoved。worker真实path后accepted代次CAS绑定再completion，opt-in path父canonical修别名第二集成漏点，默认路径/primitive dir不变；CAS已提交完整row用于live投影保originalFailure/txn不blind重复save。两fixture startup空目录预建/旧main explicit loopback许可与unit错误红保留；旧main/证据suite代理过。新增test:tail:discovery。仍no recovery/no auto startup/network/default off，inspection锁可改目录ctime非产物字节，完整默认待跑。

- 第235轮最后批次path绑定/终态持久修后完整默认/tmp/biodl-default-235.Vadhcx明确exit0收齐bash-0bc9e4b653a7403b，期间无并行源码修改。默认兼容过非自动恢复或默认实验启用，224/230未知请求失败保留；权威账号迁移/大文件/三平台等目标未完成。

- 第236轮6aa55953独立只读发现/inspect全局预算、安全目录与脱敏审查，最多3项真实证据，不把明示同uid/profile或pathname限制当新漏洞；未收final不称审查无问题。主更新剩余清单234–235最后批路径真实修复/显式发现已验，远端权威预览仍未有授权不连接生产，整体未完成。

- 第236轮只读审查确认1项direct index.inspect预算遗漏：前后chain无ctx.check/spend，maxRead1仍6read9212B、每read25ms+duration1仍约220ms；主main list路径共享context不受影响，不夸权限绕过。其它目录/输出预算未证新缺陷。9343f444正两文件统一direct共享预算+先红反例，不重置list shared ctx，待收不计修复；原临时复现均清理，无生产网络。

- 第236轮direct预算修freeze后主亲跑15项/diff DIRECT_INDEX_BUDGET_EXIT=0收齐bash-5e41021e2ed34d93，limit1/preabort零read，初链中断1read/末链4read即停；normal files/history、phase解构callback、JSON/decode/list共享预算过。代理index16/discovery14过，原8预算红保留，新test:tail:index-budget。仅cooperative read后检查，不承诺抢占在途内核/未settle callback；完整默认待跑。

- 第237轮direct预算修后完整默认/tmp/biodl-default-237.hxdllh明确exit0收齐bash-adf9148f666a47e7，期间无并行源码修改。默认未启用兼容过，224/230未知请求原失败保留。整体账号/权威赠送预览/大文件/三平台/自动恢复仍未完成，不以整组绿标目标完成。

- 第238轮67e66013回核心普通gzip真实检查点接点审查，先读现C inflateCopy/diagnosis避免再造同功能module，优先最多3相关源+1本地小fixture集成，不动main/coordinator/runtime或开默认/自动大下载；若现能力已具或需越界先明确报告。尚未收读结论/实现，不计大文件或多坏点修复完成。

- 第238轮只读freeze零源码改：确认MD5 main已lazy helper接auto，tail size诊断非解压probe不能假ack。临时clang现C→auto/bridge普通单member三坏点raw1820000/gzip1820293B，三个Range起点131072/720896/1179648，input2746014B非每坏点从0，final官方MD5 5a106c24d5d4ab853b60e86188e599a3/fullgzip70000 FASTQ且逐字节基准相等；错MD5拒REPAIR_FINAL_MD5_MISMATCH。代理同步命令结束/临时root清理，无显式shell退出marker不伪造独立主证据。真缺口helper固定1TiB cap/auto拒较小预算/末complete无outputBytes；最小helper.c+bridge+auto下轮补host cap，不再造session。非大文件/任意只读probe/三平台完成。

- 第239轮d38061a4唯一四文件执行helper/bridge/auto+新test累计解压预算：strict host cap≤1TiB、含重播累计outputBytes、auto移除拒小预算并保hardcap，默认协议兼容/最终官方门不变。已明确独占无并行写，待先红后修及真实三损点小单gzip/cleanup退出，不计实现完成。

- 第239轮累计解压预算freeze主亲跑OUTPUT_BUDGET_EXIT=0收齐bash-8f644174289a44da：raw736890/gzip737018普通单member三损点实修3patch，累计output1445403含重播，精确work预算过/logical预算拒，CLI/遥测/primitive输入反例+最终官方MD5/gzip/FASTQ/逐字节/错MD5拒过。C host cap≤1TiB/remaining+1最多1byte检测超限即fatal不parse，bridge严格累计事件/auto默认4TiB clamp1TiB并可小预算；旧binary不兼容failclosed，非三平台分发。代理最终checkpoint10+ASan/UBSan/auto过，repair20在最后边界补丁前不混最终build；新test:checkpoint:output-budget。仅批准旧bridge fixture补output字段1处，完整默认待跑。

- 第240轮全默认/tmp/biodl-default-240.1dRq53明确exit1收齐bash-3ace9145db0a47cd，checkpoint修复段通过后测速auth实际捕HEAD /无UA accepted4，合法native都是GET /sample.bin Range。新诊断首次明确method/path非native预期但来源未证，不归因native/预算修，也不把224/230自动同因。069a3073仅script补本进程/worker出站关联stack/peer，保strict拒HEAD，最多2有界诊断，未经证据不忽略探测/放宽denied零资源。

- 第240轮诊断freeze仅测速script，auth有界exit0(13GET/4worker退出清理)+独立3s trap0request未复现HEAD，不归因外来。发现execArgv mutation未传worker，主额外准一次worker-only smoke，显式guard先/诊断后thread1 socket53135/server53134精确peer相关exit0清理，worker仅wrapper不启动fixture。最终版本完整auth尚未跑（此前完整跑不含显式worker preload），strict HEAD拒绝/denied零资源不变，不能称根因解决或全覆盖复跑。

- 第241轮最终worker出站诊断+累计解压预算完整默认/tmp/biodl-default-241.y48yrK明确exit0收齐bash-6a158bf2bd8e4539，期间无并行源码修改。240 HEAD/224/230未知请求未复现仍保留，不根因修复；预算小fixture/本机helper过非大文件三平台，权威账号迁移/默认启用/自动恢复等目标未完成。

- 第242轮31a17227仅desktop adoption fixture适配+增强最新真实Electron采用txn/索引三阶段/只读核查history一致，保普通success/403单次/真实positive progress dispose取消/DOM和独立文件全验原断言。60s监督/最多2夹具修正，产品红不越界修，待收截图与exit不计桌面新索引通过，非全按钮验收。

- 第242轮真实Electron LEEhOG launcher/child exit0无timeout/profile清理，唯一fixture flag显式loopback许可。三阶段索引mode/hash链/UUID/task对齐，实际Electron main host inspect fresh resolve1次history一致/index-history字节不变；采用0/1/0→普通0/2/0→403精确1次0/2/1→16384/262144正进度hold后dispose取消body未finish、连接closed、终态记录深等0/2/1。主亲读original-completed-list.png确认原GUI已完成1/MD5绿/准确证据保护提示；原short1815/backup不变、新1823 MD5 a7502c7692b3c7e5f07182afe871c73b/fullgzip120FASTQ过。非全按钮/公网/默认启用/自动恢复/三平台；既存identity no handler warning保留。

- 第243轮5f9eb0cb审查本地normalized membership-preview订单/退款多方冲突归属，限定preview模块+新反例，先证实际遗漏不凭猜bug；若全owner已有标记只补测试。真实历史/退款需远端只读新授权仍不连生产，不把模拟预览当迁移完成。

- 第243轮preview审查未证产品bug：共享order各owner已conflicting-order manual，不制造退款传播漏洞；唯一新增normalized synthetic反例script86组，主亲跑PREVIEW_CONFLICTS_EXIT=0+diff，代理membership22过。preview产品零改/无产品红，边界3999/4000/4001、三方付款/退款排列、pending不扣/未涉事保留/重复去重/溢出过。新增test:membership:preview-conflicts；非权威真实订单或迁移赠送，远端授权仍缺不读取凭据/生产。

- 第244轮纠正覆盖边界：默认npm test不含全部新增专项。串行output-budget/binding/history-binding/index/discovery/index-budget/preview-conflicts七入口主实际跑/tmp/biodl-added-244.8QQUOK明确ADDED_SUITE_EXIT=0收齐bash-182b8fc759cc4080，期间无并行源码改。此为新增专项集合非全部GUI/Web/CLI/三平台或权威生产账号验收，原未知HEAD失败继续保留，目标未完成。

- 第245轮6df19969核共享账号真实客户端契约与既有docs避免重复，限新合同文档+针对sameUID/ProLite隔离离线脚本；已足够则仅未实现matrix不造冗余test。不读旧生产新文件/启动backend/连远端/写库，不把mock当注册支付后端完成。待收结论，本轮未新增生产授权。

- 第245轮新增共享后端契约聚合93行主已全读，明确真实auth routes/host GET配置/stableUID/ProLite隔离/≤5min权威租约与NOT_IMPLEMENTED矩阵；主亲跑窄真实adapter注入SHARED_BACKEND_CONTRACT_EXIT=0+diff，sameUID Pro拒→Lite许→TTL重新expired/缺UID/401403/墙钟不影响/token私有过，network0 axios0。零产品源修改/无注册付款mock假成功，旧生产不足只引用历史摘要未新增读取；实际权威接口/ledger/迁移仍需新只读授权。

- 第246轮56eedd64只读核helper loader/manifest与新增max-output/outputBytes协议兼容，若旧manifest仍可接旧binary仅称提前识别缺口非安全绕过；不打包/分发，不另造loader，待收准确保护/缺口与最小先红方案。本轮无生产账号新授权。

- 第246轮只读freeze证compat早拒缺口：resources只v1+sourcehash格式/artifact自洽hash，旧binary+旧manifest会spawn后bridge参数/telemetry拒，非已patch必然报错/非安全绕过。建议现build-helper/resources加protocolVersion+required capabilities，旧已安装不兼容throw不降null；缺目录原JS scan策略不改。一次现local-build compile真实smoke+loader/hash负例LOCAL_BUILD_EXIT=0/tempENOENT清理；未执行旧binary CLI不臆造code，零源改/不分发。

- 第247轮0b53f7ba沿现build-checkpoint-helper/resources+localbuild专项先红修protocolVersion/capabilities早拒，旧已安装不兼容throw不null，缺目录/平台原策略不变；需旧artifact fixture字段最多2先报告。待实现/本机compile/loader before-spawn反例/checkpoint全套，不分发或打包，主不并行改源。

- 第247轮协议gate freeze主亲跑localbuild+diff HELPER_PROTOCOL_GATE_EXIT=0收齐bash-c44f6fe1d1d049e8：v2/host-max-output/replay cumulative caps，旧匹配hash binary在spawn前CHECKPOINT_PROTOCOL_INCOMPATIBLE，sentinel不存在；原缺目录/平台null保持，present坏不fallback。真实本机controlled smoke后manifest/sourcehash非锁死/原artifact门保持。代理checkpoint10+最终output budget过；仅获批旧main resources fixture字段补1，既有helper suite HEAD /日志仍来源未知保留不混测速根因。完整默认未跑，本机临时compile非三平台分发。

- 第248轮协议gate后完整默认/tmp/biodl-default-248.7dmWpc明确exit0收齐bash-06cb1797a5774471，期间无并行源码修改。默认套件并非checkpoint/全部新增专项/三平台；247 checkpoint专项已另过。原未知HEAD记录保留，账号权威/大文件/三平台/自动恢复等整体未完成。

- 第249轮新增test:local:core明确串行聚合默认+checkpoint/outputbudget/aria拒绝/证据/安全交付/reference/coordinator/adoption/inspect/binding/history/index/directbudget/discovery/preview冲突/shared contract，本机实际/tmp/biodl-local-core-249.ojX4rU LOCAL_CORE_EXIT=0收齐bash-5953572055484423，无并行源码修改。非Electron全部按钮/全部WebCLI/三平台/公网来源/账号生产验收，也不含发布；远端只读授权未给不连接，目标仍未完成。原未知HEAD记录保留，不以聚合绿消除历史失败。

- 第250轮da6f5418核原CLI实际入口/help/非法参数及若支持directURL的小loopback完整下载，只限新local test/不改CLI框架或main。当前无权限连接权威backend，本轮明确向人请求限定只读账号/成功付款/退款ledger授权，自动续轮不算同意；尚未收到授权，零凭据读取/生产操作，目标仍未完成。

- 第250轮原CLI新test冻结主亲跑ORIGINAL_CLI_LOCAL_EXIT=0收齐bash-b96d247f1c134a7f：真实packages/cli/bin.js help0/非法engine与port1/consent0/direct32KiB native下载0，MD5 a9ab613dcfcd605013eccd686ace8922、5回环请求/settings未改，自有进程组/socket/root清理。独立HOME/profile无账号代理兼容hostflags，preload guard未观测外网非OSsocket审计；默认未安装身份兼容非CLI会员集成完成。新增test:cli:local，零CLI产品修改。远端真实赠送预览授权仍未收到，不连接生产。

- 第251轮397c6019只读核Web真实service/API/browser/VM边界，选最多3现有小回环restart/history/download专项有guard有界运行，不改产品/断言/造新server或新框架。Web identity host未接不误会员通过；待收exit/cleanup，不计全部按钮/生产源完成。

- 第251轮只读freeze三现脚本各一次crash-diagnostic/detached/linux-web-runtime皆exit0（bash-6ce471b678aa4b08外shell0），原Web HTTP/SSE/native小文件/强杀fresh读回/重连终态/保护与stop-start过，bridge部分VM；非真实browser/two-page/Linux实机。loopback guard各audit空/独立HOME/tmp root清除/进程组无残留，410源前后hash相同。现Web无identity channels/host安装，默认off成功不代表会员接入；旧accountFreeSSE标记非新业务方向。未知外来请求根因未消除、全部UI/生产源未完成。

- 第252轮新增tail:ownership(12unit+history+hostterminal)与cli:local接入local:core。首/tmp/biodl-ownership-cli-252.wirhlf exit1旧unit手写published无v2binding，未进入原关系断言；仅补合法UUID+task绑定不弱化过滤。复跑/tmp/biodl-ownership-cli-252-fixed.5UTmYx OWNERSHIP_CLI_EXIT=0收齐bash-3c2a5b9ce0974e66，原缺path/错代/无token保留/CAS/终态过，CLI真实32KiB过。无产品源改；聚合新版本整体尚未跑，不隐瞒首夹具遗漏，目标未完成。

- 第253轮新版core/tmp/biodl-local-core-253.gvygye LOCAL_CORE_EXIT=1收齐bash-f4a274cc07e14a09，default末native-transfer74未见0<percentage<1中间样本，非HEAD/新ownership失败；新增专项尚未起不claim过。20fa7236仅该fixture先read实际timer/响应速度诊断，最多2有界run，若合法快速body未采样再event barrier，不删断言/改产品/刷绿，待收证据。

- 第253轮20fa异常终止无closing，52e91b35接手确认无barrier残改/自有jobs。仅native fixture首块1024B后hold，真实received>0且0<percentage<1 ACK释放/750ms failclosed，不改产品或原断言；短的是首1%约15ms窗口非整体<5ms，253现场因果未复建。run1 27/27 exit0 ACK54ms/4000B/0.1%/4held后清0，精确root/group清理；同码run2在跑未收，不计最终完成。

- 第253轮native夹具最终两次27/27 exit0 ACK54/49ms、4000B/0.1%/4held、cleanup过，script原逻辑产生.evidence运行记录；只消除早期采样依赖非原因果证明。主完整core再次/tmp/biodl-local-core-253-final.AHWABq明确exit1收齐bash-7bb591e55a684381，这次default中web-crash-diagnostic restart来源请求计数3≠2，native专项尚未到非再失败。未知来源请求再现不可归HEAD或自动resume，原断言保留需method/path/进程来源诊断，不刷绿或忽略。聚合未通过，目标未完成。

- 第254轮09f19113仅web-crash fixture补method/path/range/peer/phase来源诊断，保源计数严格/不忽略HEAD/不假自动resume，最多普通与replacement各一次guarded有界实跑待收。主剩余清单补239累计解压预算和247协议早拒已有子证据，三平台仍不勾完成。

- 第254轮诊断freeze两个最终workerpreload版本普通/replacement各一次exit0（bash-9880ee542af449d5已收shell0），各仅GET /active bytes0-0/full两次与child worker端口匹配，reopen2==2；无HEAD未复现旧replacement3!=2，不能根因解释/产品修复或把253改绿。保strict所有request计数；只script诊断，日志/tmp/biodl-web-crash-audit.EaKJhj/{ordinary,replacement,supervisor}.log保留，独立sandbox/profile/进程组清、6PID不存在、外网audit空非OS审计。完整core新版本未跑，目标未完成。

- 第255轮新完整local:core（含ownership+CLI/native屏障/Web出站诊断）/tmp/biodl-local-core-255.6m9ypM明确LOCAL_CORE_EXIT=0收齐bash-e3612fd725b84b36，期间无并行源码修改。253两失败/224230240未知请求不抹除、不称新通过已解释；此集合本机非三平台/全部浏览器按钮/公网真实大文件/权威账号，默认实验off/自动恢复未完成。远端限定只读授权仍未收到不连接生产，目标仍active未complete。

- 第256轮读当前goal revision5/active/256上限，未标complete/blocked/扩上限。主pwd/status/diff-check FINAL_DIFF_CHECK_EXIT=0确认唯一工作区，大量dirty/untracked保持不清理；新增docs/LITE_NEXT_STEPS.md聚合当前可靠基线、未实现和授权请求，非发布/全部完成。最近255完整核心过仍不能替代权威账号/真实迁移/大文件/三平台/自动恢复，工程工作未穷尽故不误设blocked；本次自动续轮到上限如实收尾。

## 权威待办与边界

既有全部清单以 [剩余验收](../LITE_ACCEPTANCE_REMAINING.md) 与 [累积状态](../LITE_REBUILD_STATUS.md) 为输入，不删历史失败。新目标 goal-5ddf6b5a-4b42-499c-99b9-8771256aadc7；工作目录仅 BioDownloader-Lite-Rebuild。真实客户修复脚本只读，不启动/停止其进程，不修改其数据。无发布、提交、远端扩权或自动大下载。

## Task 1: 冻结需求与原脚本审查（进行中）

- 已读取 repair_scan.py / fetch_patch.py，继续读取 repair_controller.py、validate_raw.py、locate_fastq_damage.py、compare_ranges.py，核实最新实际修复是否最终通过。
- 读取现有 src/main/download-integrity.js、main.js 的校验/重下入口、renderer.js 的 MD5 设置与失败重试、manual-md5 模块。
- 输出局部修复安全契约：官方MD5不符触发；只对受支持gzip FASTQ；强ETag固定版本；严格Range/长度/编码；局部差异确认；持久备份先于写入；读回核验；最终官方MD5+完整gzip通过；无定位证据则停止/提示而非无限补取。
- 用合成FASTQ生成合法gzip，注入可定位字节损坏；建立小网络预算与修补次数上限。未确认算法泛化前不改主流程。

## Task 2: 局部修复核心（待实施）

**候选新增模块：** src/main/fastq-repair/；**测试：** scripts/check-fastq-repair.js。

1. 先写失败测试：合法文件不补取；结构异常候选定位；CRC仅末尾报错不能误认末尾损坏；多处损坏；候选与源相同停止；多member gzip/非四行FASTQ明确支持范围。
   - 第四轮只读审查4de85e9a收齐：Node无公开decoder.copy，原Python只检首member且ACGTN误报；首版Node顺序扫描/补后从头复查，不伪造checkpoint seek。新增 `fastq-repair-parser.js` 与专项先红后过（修正fixture误写14质量对应15碱基），逐块/CRLF/IUPAC/质量@+/无末尾LF、有界line/解压字节，结构/不支持/资源错误分开；尚未gzip流接入，不宣称可定位损坏。四项核心专项一起过，未默认链。
   - 第五步新增 `fastq-repair-scan.js` Node流式gunzip+parser，只读可取消；`check-fastq-repair-scan.js` 缺模块先红后过：拼接第二member确实解析、第二member CRC损坏拒绝且candidate:null、截断/结构/字节限额拒绝、扫描不写源。五专项一起过。当前压缩bytesWritten仅进度，未候选映射/worker隔离/时长预算，尚不能自动局部定位；未主流程或默认链。
2. 跑测试确认红，再迁移最小定位器。不得把任意read ID或ACGTN假设当普遍FASTQ正确性标准，异常只能提供候选，不能授权无证据修改。
3. 补强ETag改变、200忽略Range、错位Content-Range、短/超长响应、编码变化、重定向凭据边界测试；沿用原安全HTTP与源限流。
   - 首轮已新增 `src/main/fastq-repair-range.js` 纯接收关卡与 `scripts/check-fastq-repair-range.js`，缺模块先红后离线专项通过，强ETag/精确206/范围总大小/字节长度/编码/显式预算异常拒绝。尚未联网、写文件、接主流程或入默认链；流式上限与URL/重定向仍须在网络层落实，不能拿接收后长度检查当内存预算保护。
   - 第二轮新增 `src/main/fastq-repair-fetch.js` 与回环 `scripts/check-fastq-repair-fetch.js`，先红后过：条件Range/If-Match/identity；头部不符拒绝；流式超长中止、短响应拒绝、取消/绝对超时；不跟随重定向/无自动重试；非法URL/预算网络前拒绝。核心HTTP不自动用环境代理（不证明TUN直连），仍须主流程来源限流/候选身份/预算整体协调；未接生产流程/未入默认链。纯关卡提取header验证供流式复用，两专项一起过。
4. 写持久补丁事务：锁住文件/校验身份，独占备份与元数据、fsync后再写；磁盘满/取消/kill不丢原字节；补丁读回检查。明确重启回滚/完成边界。
   - 第三轮 `src/main/fastq-repair-backup.js` / `scripts/check-fastq-repair-backup.js` 先红后过：独立随机目录、wx原区段与SHA256/来源/范围元数据、文件sync后目录/父目录sync（不支持则失败关闭）、源不写、旧证据不覆盖。当前仅备份接口，不声称字节来自锁定源；调用者必须descriptor读与身份复查。网络/范围/备份三专项过，尚未主流程接入或默认链；事务写入与恢复未完成。
   - 第五轮 `fastq-repair-patch.js` / `check-fastq-repair-patch.js` 先红后过，proper-lockfile同目标锁、fd/路径dev+ino/size/mtime复查、原段持久备份→等长写→fsync→读回，部分写EIO后同fd恢复原字节并核对，锁清理通过；返回patched-unverified不等于最终MD5。尚无进程kill恢复/补丁状态日志、源外部写后提交身份终检及主流程重入集成，不称完整事务；仅隔离临时文件测试，无客户文件写入。
   - 第六轮补commit后路径替换实证：先红Missing expected rejection，现lstat dev/ino/size与非symlink复查，拒绝FASTQ_PATCH_IDENTITY_CHANGED；同fd恢复旧inode原字节、不触替代路径。备份后取消zero-write亦通过；补丁与扫描专项通过，未默认链。普通并发写不受外部进程锁约束仍非完整防护，进程kill恢复日志未做。
   - 第七轮持久replacement.bin+prepared.json（新段SHA）先于源写入，读回后patched-unverified.json，回滚读回后rolled-back.json；均wx+file sync+directory sync。缺replacement先红ENOENT，补后原补丁/备份专项过；尚未崩溃恢复读取器/kill测试，状态文件冲突或损坏必须失败关闭，不凭mtime猜完成。
   - 第八轮 `fastq-repair-recovery.js` 只读检查器与专项先红后过：有界证据读取/非symlink目录和文件、原/新SHA、持久状态与inode/大小，区分原字节/新字节/混合，损坏证据拒绝。仅classification不自动恢复，未加源锁/kill测试/目标路径检查后替换等对抗矩阵，不能直接作为恢复写授权；与patch专项过，未主流程/默认链。
   - 第九轮 `check-fastq-repair-kill.js` 真fork子进程，截获目标fd首write仅写2字节并sync，IPC检查prepared/原/新证据后SIGKILL；恢复检查识别mixed/recovery-required，源无隐式覆盖，专项exit0。仅进程kill非断电；遗留lock随隔离目录清理，生产恢复须proper-lockfile正常stale仲裁不能强删活锁。自动回滚与主入口发现pending仍未完成。
   - 第十轮restoreRepairTransaction受proper-lockfile保护、重新核对证据/目标fd与路径身份，只允许当前逐字节属于原或新片段的混合，恢复原字节sync读回+restored-original持久标记；重复恢复幂等，恢复状态冲突拒绝。缺接口先红后restore/inspection/真kill专项过；尚未真kill后stale锁仲裁→恢复一体测试，不忽略活锁；并发外部非协作写仍需收敛，未接主入口。
   - 第十一轮新增kill→fresh ELOCKED→fixture utimes老化120s→proper-lockfile接管→恢复原字节一体通过。初跑发现旧kill fixture仅pending Promise无event-loop保活，signal-exit可先释放锁；现半写后显式interval保活、真实SIGKILL signal核对且锁存在，纠正早期证据范围。统一npm run test:repair九脚本收齐exit0；独立入口未接默认npm test，pending发现/全流程仍未完成，非断电测试。
5. 官方MD5/gzip最终失败不得归档完成；保留证据与原件/补丁，不无条件静默整文件重下。
   - 第十二轮 `fastq-repair-final.js` 复用verifyFile(deep)+完整gzip/FASTQ流扫描，要求官方大小和MD5、全程文件身份/mtime不变；`check-fastq-repair-final.js` 先红后过，结构正常但MD5错/无参考/MD5匹配但CRC坏/结构无效均不能verified。test:repair十脚本全部exit0。参考可信来源仍由调用方ENA resolver保证；尚无主流程接入、扫描候选映射、整体worker隔离/预算；新模块并未替代现有下载入口。

- 第十三轮新增fastq-repair-session.js及回环串联专项：显式候选/总预算/次数、先MD5不符→条件Range→原备份事务→官方最终验收；合成损坏gzip只补8字节成功，已匹配文件0新增fetch。先缺模块红，预算错误code修正后曾出现源fixture If-Match undefined导致进程断言退出（当时未日志请求归属，根因未证实），追加method/url/headers诊断后连续两次过，未放宽断言，保留失败；未接自动候选/来源策略/整个会话锁/pending发现、未入test:repair。

- 第十四轮会话fetch等待期间外部修改fixture先红（实际已写补丁才最终MD5失败），现初始校验前保存dev/ino/size/mtime/ctime传expectedIdentity到apply持锁后核对，变化则FASTQ_PATCH_IDENTITY_CHANGED且源保持外部修改原样；串联与patch专项过。多补丁之间尚靠stat刷新，整个会话锁与实际提交后identity返回仍需补，不称并发全闭环。

- 第十五轮fastq-repair-lock.js WeakMap有效lease，repair session初始校验→fetch→全部patch→最终校验持同一目标锁，apply支持有效lease复用/独立调用自持锁，失锁检查。fetch窗口fixture尝试另一proper-lockfile锁收到ELOCKED，内部无重入死锁；session专项+原十脚本过。session已入test:repair（十一脚本），未默认test；跨外部非协作写与多patch身份返回仍待完善，不是通用任务队列重写。

- 第十六轮apply返回提交内取得的identity（unchanged也返回），session沿用不额外stat刷新认可；新增两处损坏1+8字节、两补丁顺序通过官方MD5/gzip且identity存在。test:repair十一脚本全部exit0。最终校验前仍须将该identity锚定，防最后补丁之后路径再替换被最终检查自认新基线；主入口与自动候选仍未做。

- 第十七轮最终验收expectedIdentity贯穿MD5/gzip每次control，lstat非symlink/dev/ino/size/mtime/ctime锚定，session传最后patch.identity（未补取则初始identity）；相同官方字节被换inode反例先红Missing expected rejection，补后test:repair十一脚本exit0。不把stat锚定当外部恶意写入的完全隔离，后续来源/候选定位与主入口仍未完成。

- 第十八轮discoverRepairTransactions目标basename绑定+有界目录/事务数，已有证据不可读fail-closed；discovery专项先红后过，区分已patch/混合pending/无关文件。session mismatch后扫描pending，recovery-required/recover-or-verify拒绝新fetch；session原专项过，但pending→session零网络尚缺专项。完成旧patch证据重复区段版本如何归档仍待设计（目前按当前字节判别可能保守冻结），不得称全部接入。

- 第十九轮完整session pending事务集成：准备提交后无完成marker+混合字节，返回REPAIR_RECOVERY_REQUIRED含证据目录，HTTP计数不增/源逐字节不变；FASTQ_REPAIR_PENDING_SESSION_ZERO_FETCH_OK。discovery入test:repair，十二脚本收齐exit0。未改运行实现，旧证据重叠归档和自动定位仍待处理，未入默认test/产品入口。

- 第二十轮fastq-repair-source.js官方ENA精确路径/HTTPS补取规范化、deep开启+MD5+size资格，query/fragment/credentials/port/mirror/nonFASTQ拒绝；专项缺模块先红后过。已读main1251–1299：mismatch目前throw且已有文件catch会preserveForRedownload，接入须成功修复后再persist/guard.complete，失败明确保留避免无条件整重下。扫描候选任务子agent c5b3c265并行中，仅编辑scan+scan测试；尚未收齐，不宣称定位完成。

- 后续收齐c5b3c265并read扫描实现：顺序64KiB fd read、公共write callback+暂停输出异步control栅栏；结构/profile异常给回退1MiB+当前块+前瞻64KiB裁边heuristic candidate，CRC/解压错误null。约11MiB合成单/多member/异步pause/cancel专项过，不含RSS/真实大文件压力，不声称候选完整包含保证。
- 新增fastq-repair-probe.js与HEAD回环专项先红后过：官方精确size/strongETag/identity，拒绝redirect/弱或缺失tag/size错/503，abort/timeout；不自动跟镜像。source/probe/scan三专项exit0。尚未自动repair循环/主入口接入、未纳默认链；probe/fetch仍须共用来源预算与控制。

- 第二十一轮fastq-repair-auto.js持整段lease：初始MD5→pending保护→结构candidate→惰性HEAD版本固定→Range→持久patch→从头重扫→官方最终验收。check-fastq-repair-auto合成level0 gzip结构损坏自动补有限窗口恢复官方MD5，已匹配0网络，CRC-only不猜Range；先红后专项exit0。暂未默认/test:repair，尚缺多处自动定位、预算/不变窗口/取消与大文件时长压力、worker隔离及原入口接入，无法定位仍显式停止不自动整重下。

- 第二十二轮auto失败矩阵补：预算1B零HEAD/GET，HEAD v1→GET v2拒绝且原字节不动，源候选与本地相同停止不猜，预取消零请求/不写。source/probe/auto纳入test:repair，十五脚本全部exit0，未改运行实现。仍需原入口、整个操作时长/扫描字节预算/worker隔离、真实大文件及跨平台验收。

- 第二十三轮auto增加performance单调时长预算（默认6h/上限24h）、每次扫描解压字节（默认4TiB）/行预算，control前后检查时长，HEAD/Range绝对超时不超过剩余预算；final同预算。预算反例先红Missing rejection，补后auto专项过，零请求/源不变/锁可重新取得。时长非磁盘系统调用硬中止，暂停时间暂计入墙钟预算，worker和累计扫描字节/产品入口仍需完善；最新未重跑十五脚本。

- 第二十四轮main checkIntegrity MD5 mismatch→repairMismatch策略→auto，沿原activeIntegrityChecks/checkControl与cancelTokens abort、分阶段状态；成功后才guard.complete/persist，失败preserveMismatch禁止existing catch自动整重下。knownMismatch仅合资格且非显式redownload保留待修复。policy stub专项过。原integrity先红于旧预期ENA不符自动完成重下，更新为本需求无法定位时failed/mismatch/repair stopped/原字节与零请求，完整性专项exit0含取消八场景。仍缺主流程真实局部成功/暂停取消和worker隔离、修复失败元数据持久化（现catch只内存verification）、knownMismatch无file.md5的提前preserve资格问题；最新未全套/原窗口，不称成品验收。

- 第二十五轮原integrity新增持久repair stopped与URL-only knownMismatch再次调用不提前move/不整重下，先红缺verification sidecar；main catch现在保存preserveMismatch结果（失败保留原error+diagnostic），预处理repair资格允许unresolved只用于保留机会，实际repair仍必须官方MD5/size。完整性+source专项exit0，retry backupPath null/零回环请求/原字节在；未跨真实进程重启读取repair UI，未全套/原窗口。持久化失败warning尚未用户可见，后续处理。

- 第二十六轮check-fastq-repair-main.js实际原start-download+原policy/auto/scan/patch/final，仅probe/fetch官方URL测试映射loopback、禁bioGuard以隔离不同机制；已有损坏FASTQ completed1/原ID/savePath/verification.repair verified/sidecar持久/完整字节，HEAD1 Range1 wholeGET0、网络审计空，专项exit0。policy/main纳test:repair共17脚本（本轮未整串复跑），未测GUI DOM/下载后mismatch/真实公网，guard与native交互/worker/暂停取消仍待验证。

- 第二十七轮原main挂起Range单项取消先红1.5s未abort，发现局部cancelTokens未被single/bulk调用；现repair controller注册activeIntegrityChecks.cancel，single/bulk在wake前abort、finally删，heldRange取消终态cancelled/源不变/whole0，main专项exit0。bulk已加代码未同样专项。只读审查e19a12a5仍在运行：明确bioGuard.verify/prepare抽样不符可在repair前抛错，main成功fixture禁guard不能覆盖实际默认引擎，下一轮必须真实guard复现并安全接入，不删源版本保护。

- 审查e19a12a5收齐：三项实证待修（guard先抽样阻断repair、未complete旧resume重生、成功patch未sealed阻止后来修复），取消项已修。新增check-guard-transport-finished先红缺接口，guard现在显式transportFinished仅引擎成功+无状态+size正确后调用，清checkpoint timer/等busy/删resume持久，checkpoint/prepare不恢复退休resume但completed仍false；main下载成功后校验前调用。专项checkpoint→删engine状态→结束未验收→重开无状态重生与原guard完整专项exit0。真实guard抽样修复接入/事务sealed尚未修，不混称完成；此新增未默认或repair链。

- 第二十八轮fastq-repair-seal.js final官方MD5+gzip后、lease持有期间写wx/sync verified.json含官方digest/size/inode，auto/session两入口使用；inspect只将合法sealed作为archived-verified历史，不用当前变损字节阻止新修复，不授权从历史回滚。新增封存缺失先红ENOENT，改为同窗口另一标题损坏后二次自动修复过；test:repair17脚本全部exit0。封存多marker崩溃/旧未sealed成功事务迁移尚需评估；真实guard修复接入仍未修。

- 第二十九轮main真实guard fixture替代禁bioSource：guard URL单独map回环、原request/版本/抽样均真实执行，首FASTQ标题损坏先红completed0；main将guard.verify本地抽样放至官方MD5/repair之后，源版本prepare保护不动，成功必须真实guard sampled才complete。main实际修复+held取消、transport-finished与原guard专项过；最后main复验bash-ddcabdc7671644b8收齐exit0。prepare中真正断点completedSamples依然严格，无断点却旧resume历史迁移仍保守不修。最新未全套/原窗口/worker。

- 第三十轮真实guard heldRange原single/batch取消均在1.5s界限内结束，cancelled/原字节不变/whole0/锁可重取；原start结果完成0。transport-finished专项入test:repair，十八脚本全部exit0；本轮无运行实现更改，未默认全套或真实UI暂停/取消DOM，worker仍需接。

## Task 3: 原产品接入（待核心证据后细化代码）

**修改：** main.js、renderer.js、src/main/download-integrity.js、src/main/manual-md5.js，以及原IPC必要字段。

- 写失败集成测试，开启MD5后ENA不符优先进入“定位→比对→修补→最终校验”；未开启不暗中执行昂贵扫描。
- 原任务身份贯穿修复，不创建第二条下载；暂停/恢复/取消使用原控制路径。
- UI分阶段显示扫描/补取/最终校验，报告补取字节与官方最终结果；中途结构恢复不显示已成功。
- GUI/Web/CLI各入口执行同一策略；没有官方MD5或不支持结构的文件明确降级，不伪称可局部修复。
- 原普通下载/断点/非ENA任务与拒绝操作回归通过。

## Task 4: 关闭原本地待办（逐项失败测试→最小修复→专项）

- 中转纯close/release故障、真实UI哈希暂停恢复、发布后失败文案与校验状态、外部源替换与durable publish-before-delete。
- Web活动传输崩溃/多页/磁盘故障矩阵；未受理任务持久协调、替代接受原子性、tombstone回收、迟到事件token门控。
- 未定位15≠14请求计数失败保留，建立可归属诊断，不放宽断言以蒙混通过。
- CSP与其他审查发现必须记录处理结果；不以不相关UI改版扩大范围。

## Task 5: 真实来源、路由、QTrans与平台验收

- 使用官方小文件真实产品链及独立MD5验证，记录大小/格式/引擎/路由。先确认网络不会经fake-IP/TUN，必要配置变更须授权。
- CNCB实际完整枚举、ENA count一致；QTrans对象覆盖/格式/续传/信任链证据，决定适用边界，不盲目全局接入。
- Windows/Linux原生和真实文件系统、进程控制、不同磁盘/不支持硬链接验收；缺可用环境则及时请求具体环境授权，不假装离线VM已验收。
- 成品打包仍须用户另行许可；完成开发/验收与发布分开。

## Task 6: 最终核对

逐项更新原剩余清单并链接证据；运行 NODE_PATH 指向已有依赖的 npm test 和原Electron脚本，收齐全部job。需要真实浏览器按既有任务会话复用规则。所有任务完成后再读goal并标complete；未完成不因轮次上限标complete/blocked。

## 下一步

继续Task1，形成可实现的修复核心契约和具体失败用例，再写代码。此计划是全量范围账本，不以规划替代实现；新发现子问题增补到对应任务而非再开启全套重写。
