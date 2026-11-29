# Lite 重建：剩余验收清单

更新：2026-11-09（第149轮校准；完整默认回归已收齐明确exit0）。当前仍是完整 v2.2.7 裁剪的本地开发 worktree，**未验收、未打包、未提交或发布**。不因自动续行轮次结束标为完成。

累积证据与失败记录见 [开发状态](LITE_REBUILD_STATUS.md)。本文是下一轮执行顺序，不是安装教程或发布授权。

## 当前冻结基线

- 最新默认整套 `bash-877fc0f535454885` 已收齐 exit 0，含 27 项 native、真实 CLI profile 隔离、中转成功与发布后故障定位、原子不覆盖、ENOTSUP、双故障保留与哈希取消。
- 原 Electron 窗口 `bash-0519493253e74032` 已收齐 exit 0，原关键按钮、队列分页、中转完整字节与 CLI 桥通过，外部请求为空；既有 Insecure CSP 警告不等于已安全验收。
- Lite 仅接受 `BIODL_LITE_DATA_DIR`。旧通用 profile 变量被忽略；不得显式把 Lite 覆盖指向 Pro。
- 云、Extraction、Mihomo 和生产更新启动/IPC 已裁剪；更新任务入口拒绝，主流程更新专用豁免已删除。旧历史更新记录仍排除恢复，防误重提。账号现按用户新方向恢复中，尚未接运行授权，不再把“无账号”当最终产品决定。
- 更新证据：第79轮默认整套+当时checkpoint全链exit0；第88轮checkpoint8项exit0；第98轮真实Electron整GUI含hash按钮暂停exit0。第99轮Linux前检两项纳默认入口并独立通过，最新会员13项过；不将其称最新默认全套已重跑。

## 执行优先级与通过条件

### 1. 本地仍可推进的正确性

- [x] 已有完整中转文件跳过网络的交付分支，注入发布后源清理失败：失败记录指向最终文件，双副本字节不变，不重复网络下载。默认批量脚本新增 `MAIN_EXISTING_STAGING_ERROR_PATH_NO_DOWNLOAD_OK`，专项通过；此新增断言未计入此前整套。
- [x] 中转仅input.close、仅lock release、二者同时故障路径：STAGING_CLOSE_RELEASE_FAILURE_PATHS_OK，真实close/release后注入报错，双方各调用1次，主错误/cleanupErrors顺序及publishedPath正确、最终字节不变、lock消失。与既有发布源unlink主错误+close次错共同覆盖，专项exit0；未chmod/删除真实业务目录。此新增尚未计入最新全套。
- [x] 原GUI全文MD5暂停恢复子项：第98轮真实Electron原任务行pause/resume按钮click，16MiB本地fixture原verifyFile；暂停status后150ms扫描进度不变，恢复verified/源不变/externalRequests[]。仅该fixture协作检查点加25ms观察窗口，不改运行逻辑。整Electron通过；非helper修复GUI暂停或成品验收。
- [ ] 取消与交付提交点完整验收：已有发布前hash取消与目标保护专项，不等于全部真实盘/断电语义通过。发布提交后不能靠随意删除成品回滚。
- [x] 中转发布后失败：main原新下载/已有文件两分支已附delivery=published-cleanup-failed、automaticRedownload=false，文案“文件已校验并交付…勿重复下载”，保留原verification不改failed；check-batch-start两真实故障分支exit0/路径双副本正确。原renderer现保留delivery到失败历史、警告toast“已交付，清理待处理”；真实store flush/reload VM专项过（初fixture未初始化导致不保存，按原load入口初始化后过）。原retryFailedDownload现拒绝已交付清理失败记录，单项/批量零提交且保留记录专项先红后过，普通失败恢复回归过。服务端projection+真实store重开/新projection也保留delivery/verification与final路径，旧active快照不能抹除（check-delivery-history-projection专项过）；未HTTP浏览器断开实测。真实Electron原窗口状态注入/失败列表文案/原retry按钮click验证完成：已交付·清理待处理、warning、失败记录1/active0/最终路径与verified保留；首原窗口仍显示“下载失败”前缀据实修正，重跑完整Electron exit0/外部请求空。此项为窗口交互+主流程独立故障注入组合证据，不冒称窗口实际磁盘清理故障全链路。
- [ ] 评估外部替换中转源与断电目录项持久性；目标发布不覆盖，现新增源lstat+打开fd dev/ino/size/mtime/ctime门控，复制/哈希/发布前与源删除前复查；同字节不同inode替换先红后拒绝/两源保留，staging与原batch专项过。仅best-effort路径检查，检查到unlink仍有竞态，未隔离敌对写者；已在final hardlink发布后/源unlink前同步目标目录，注入directory fsync EIO先红后失败且双副本保留，staging/batch专项过；不支持目录fsync的盘会fail closed保留源。新建父目录链持久性、真实断电/盘控制器语义仍未验证，不宣称完整durable-publish-before-delete证明。不把进程 kill 当断电验收。
- [ ] Web 服务重启/多页并发/磁盘故障完整矩阵。新增已验证子项：原headless worker前持久登记及终态替换一次提交、保存失败projection回滚；真实活动正文后SIGKILL→第二main读回非live任务元数据（含replacement）；store两独立进程同revision屏障5轮仅一成功、残锁过期模拟恢复、rename前后进程退出读完整旧/新版。SSE重连冻结旧写、稳定快照重读/同token非live降paused已有VM证据。第161–164轮补真实Chrome单页跨服务重启显示paused/恢复按钮并点击完成、双页正常活动投影/完成同步（256KiB合成原API任务、完整字节/历史通过，非完整块跳过或全UI来源）。第165轮双页跨重启组合明确失败：页B恢复完成，页A旧paused未消退且conflict:false；第166轮沿原受理/projection/store修正服务端验证的前驱身份及迟到事件门控，VM/main先红后绿；真实Chrome双页复跑同反例，两页最终active0/completed1/failed0，完整字节/唯一完成且无旧active落盘通过。保留165失败，不外推其它并发删除/迟到保存矩阵。全部多页/磁盘矩阵仍未验收；进程退出不等于断电。
- [ ] 本地未受理任务的持久协调、替代旧终态与新任务接受的跨崩溃原子性、projection tombstone/恢复前驱链增长仍需评估；迟到旧token status/progress已有门控及专项，但全引擎和跨进程所有竞态未全验。当前保守冻结不代表全部解决。

### 2. 真实来源与路由（先确认环境，不扩大执行边界）

- [ ] 小规模官方文件经产品原查询/下载入口完整下载，独立参考校验值一致；记录来源、确切大小、选用格式/引擎、失败状态。
- [ ] 证明真实直连路由：`proxy:false`、清理代理环境不排除 fake-IP/TUN。未有证据前不得称公网直连验收通过，不擅改用户代理/TUN。
- [ ] CNCB 项目/样本实际 API 完整枚举证据；ENA 公开 count=8 示例和本地离线计数验证不等于本产品公网链路验证。
- [ ] QTrans 先核对官方对象覆盖、格式对应、续传与分发信任链，再决定接入。不能把 GSA 单例高速外推 SRR/PRJNA，不引入旧原型任务框架。

不自动大下载，不以研究需求扩大远端授权。SSH 真实测试仅限既有明确授权边界；不操作 31/32/33，不新增基础设施或备用服务器。

### 3. 平台与成品（仍未授权发布）

- [ ] Windows/Linux 原生运行：真实二进制、进程暂停恢复、路径/锁/断点、源与中转不同磁盘、磁盘故障。
- [ ] 不支持硬链接的真实目标文件系统：当前发布失败关闭并保留中转源，应准确提示，不回退覆盖式 rename。
- [ ] 用户验收原窗口与核心流程后，另行决定是否允许打包；本清单不授予打包权限。打包产物与安装包尚不存在验收结论。

### 4. 混合修复与账号新方向（2026-11-09）

- [x] 真实C inflateCopy检查点与应用固定resources装载：main已有文件及fresh aria后注入损坏、官方最终MD5/gzip/guard、暂停IPC/单批取消；同size篡改helper原main零修复请求且mismatch/stopped落盘。均临时构件，无产品分发。
- [x] helper已有损坏文件扫描阶段原GUI按钮子项：真实Electron临时C构件/原resources loader/原renderer+preload+main，pause按钮后300ms扫描ticks/HEAD/Range/源字节不变，resume按钮后fixture参考MD5+完整gzip+guard通过并落盘，独立复跑两次exit0/externalRequests[]。首轮测试全局const重复声明exit1修IIFE后过，保留失败；不是公网官方MD5、fresh aria GUI修复或成品验收。
- [ ] 三平台构件、Windows Unicode/二进制mode/>2GiB、Linux旧glibc兼容及正常产品资源携带。无构件目前仍旧JS重扫，不能称检查点默认启用。第239轮host较小解压预算已贯穿C/bridge/auto，累计含重播，小单member三损点raw736890B/累计1445403B精确预算成功、逻辑大小预算拒，最终完整校验保持；第247轮manifest协议v2/必需能力早拒旧binary，构建后真实smoke才写清单。本机临时构建及ASan/UBSan过，非三平台资源分发。
- [ ] 大小失败真实定向修复：默认运行仍仅分类/保留字节/无猜测请求；第212轮host-only默认off接原main大小异常，真实aria2回环→独立参考/HEAD/range→候选/state通过，原任务仍failed，非原文件采用或交付；native journal保留并拒自研接管。新增实验模块：预算内完整前缀固定版本Range比较+尾补→独占新候选，官方size/MD5/全gzip/FASTQ通过且原文件不变；总网络量=完整小对象，非大型前缀优化。已覆盖坏前缀/坏参考/坏结构/预算/超时/取消/身份替换/清理故障；本机POSIX安全打开FIFO切点过。第199–200轮独立候选旁证exclusive/fsync/读取身份+官方参考重新全验33反例及六项POSIX入口通过，非发布授权；第201轮五真实SIGKILL/20child全回收、新鲜残锁ELOCKED/模拟死锁过期、截断拒绝与完整JSON fresh全验+重新fsync通过，但非powerloss且父目录best-effort；第210–211轮客户端证据防伪/原锁内fresh检查已过，第214轮真实Electron曾因host无writer丢历史证据exit1，已补桌面host UUID/CAS可信写入并重开保留，真实aria2候选全验/原文件不变/failed1 completed0通过；第215轮独立保护UI准确提示并停重复save/flush、删除失败保行文件，原在途控制保持。host证据存在仍冻结全部客户端history保存，未实现受控管理；第217–219轮safe delivery前置、完整独立原件backup/新目标adoption/官方全验及原main host CAS完成链已过（显式adopt默认off），原短文件保留、完成记录指向新目标，历史失败/cancel/ABA/deadline不完成，旧staging不再交付短文件。receipt仍pending无history-committed重写/自动重启恢复，不是跨步骤原子或断电保证，第221–223轮真实Electron采用完成UI/新目标独立全验/历史重开、普通成功失败及干净Range源dispose取消通过，宿主ownership+CAS防旧snapshot复活，旧代保留；第226轮只读restart inspector新进程与pre-receipt SIGKILL未知保留过，v1无事务绑定仅files-consistent非历史授权，第227–229轮v2宿主UUID/任务绑定及完成历史txn关联、独立三方fresh核查过，v1不升级；第232–233轮实际runtime写私有profile capture/prepared/published持久hash链锚点，并以新进程索引→inspect验证通过，默认off不访问索引。第234–235轮固定本profile宿主显式list/inspect新进程14项过，最后批次waiting无path导致active+completed并存的真实缺口已以host accepted路径CAS绑定修复，3成功事务重启全历史一致、旧代保留，修后全默认过。仍未自动补交历史、无断电/同权限攻击保证。尚无默认产品启用/自动恢复/大文件可信前缀恢复，不能称用户的大小失败修复完成。
- [ ] Lite账号UI/三端私有会话及权威时效权限闸/付款/首月资格/券激活/永久首次登录祝贺。已有离线身份adapter、私有会话、IPC/规则；第173轮Lite权益传输adapter本机HTTP契约通过（显式endpoint/request、无生产连接），第174–175轮可信runtime组合及真实Electron隔离宿主IPC通过（非owner/不可信document拒绝、私有token、logout/dispose）；第176–178轮原main可信模块显式install和preload四方法已接线并真实原Electron窗口API链通过，默认不启用。当时尚无账号UI，三端权限隔离/权威后端仍未接；第179–180轮原start显式安装后的新批受理闸通过真实main本机loopback：owner/登录/Lite权限、准备后会话及lease同步门控、安装ABA拒绝；默认未装兼容，仅新批且可能留空准备目录。第182轮真实原Electron/native新批API gate65539B通过，拒绝计数/历史及bak字节/无mkdir、active全字节/队列DOM完成；第183–184轮实际aria2 1.37.0 gate/65539B/原队列终态亦通过，但首跑未授权额外请求未解释（见下方失败项）。第195–196轮原设置账号表单已接四固定API，真实Electron离线form登录/UID/到期状态/password清空/logout/迟到响应通过；初动态安装后刷新禁用exit1已修，同document手动state重发现过（无自动login/权益查询），800浅暗无溢出。默认仍无权威配置、注册/付款/券/祝贺及三端权威策略未完成，不能把离线fixture当共享生产账号上线；全index对比度warning仍在。
- [ ] 第186轮独立审查发现download-curl（含NCBI分页，桌面/Web可达）曾绕过installed会员闸，已普通/分页先红后修复，本机真实main loopback共闸通过（NCBI efetch测试转发非真实公网）；speedtest-downloader第189轮已加共享闸，真实main/native拒绝零source/worker/spawn/临时目录且正向本机通过，非Electron/全引擎门控验收；第191轮pause/resume/cancel/all invoke及send已补owner-only且真实main/native先红后绿、logout仍可安全控制/不查会员、安装代次fence；第193轮真实Electron双原窗口native控制API已过，stranger invoke/send不变、owner logout可控；仍非按钮/aria2/三端策略验收；curl进度第188轮已改请求sender且普通/分页专项过，真实双窗口/Web多用户隔离仍未验。默认未安装的CLI/Web实例仍为明确兼容模式，不能宣称三端产品会员已完成。
- [ ] 原2.x权威数据只读导出与实际赠送预览。用户允许原后台数据从简建议、固定30/90/365天；本机旧用户页金额为返利余额非累计付款，且GET用户接口会补UID写库，未在线调用。已有gift-proposal CLI只合成数据；生产赠送须再确认。

## 必须保留的未解释失败

- `bash-4340f6a23b254f9c` 默认完整性已有文件测试出现全局请求计数 15≠14。已有文件字节保持，额外 URL 当时未记录；后续诊断与多次通过不能证明根因。保留严格零请求断言及请求时间/连接明细。
- 更新分支清理误将中转目录改 const，真实 Electron `bash-2719ac6e340d460c` exit 1；已恢复 let、补默认真实中转测试，后续整套及原窗口通过。保留这个回归，不能只列成功。

- 第126轮完整默认回归在native-throttle-fields失败：requests 2≠1，原始日志保留于本机临时日志（详见实施计划）；补method/url/range诊断后单项连续5次及第127轮默认exit0，但额外请求根因未定位，不放宽计数、不删失败。

- 第183轮真实Electron membership --aria2首跑未登录zero-request断言exit1，原请求数/URL未捕获；native及后两次aria2过不证明首因。已补请求method/path/range/时间/peer/阶段明细，保留严格断言；第184轮阶段标签曾沿用上一拒绝阶段，已修active前重置，不能仅凭标签认定越权。

## 隔离与停止边界

仅修改本 rebuild worktree。生产与失败旧原型不修改，不提交/push/tag/Release，不恢复已卸载的旧自动任务，不上传网盘。所有新测试使用独立临时目录，删除前核对绝对路径和前缀；浏览器沿用 TaskSpace 4，不关闭未知页面。
