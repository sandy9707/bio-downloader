# Lite 有效期会员与旧用户权益：已确认规则

2026-11-09 用户直接确认。本决定替代旧“Lite无账号/计费”方向，仅恢复账号和有效期权益；不恢复流量扣费、云平台、代理或生产自动更新。此前局部修复及全部优化目标保留。

## 套餐

| 套餐 | 价格 | 规则 |
|---|---:|---|
| 新账号试用 | 免费3天 | 每个新注册账号一次，服务器权威时间，不靠重装重置 |
| 月 | 首购6.8元，后9.8元 | 每账号首次成功购买月会员享一次优惠，展示划线9.8；并发未支付订单不能重复占用/兑现优惠 |
| 季 | 19.8元 | 按有效期，不扣流量 |
| 年 | 39.8元 | 按有效期，不扣流量 |
| 永久 | 39.8元 | 原价400元划线；不设到期日 |

具体月/季/年按自然月还是固定天数尚未确认，不静默决定。券兑换是否消耗月首购优惠、已有有效期续期叠加与退款后的优惠恢复同样需明确。

## 2.x迁移

每账号2.x成功实付累计减实际退款，排除未付款、赠送额度；人民币整数分计算，去重订单，不能把余额消费和充值重复计入。按最高档一次性发放：

- ≥4000分（2026-11-18 确认含40元整）：永久权益，老会员首次进入Lite展示“恭喜各位老客户获得永久会员权限”。通知需服务端一次确认，不能每次登录重复。
- 2000–3999分：年度会员兑换券一张。
- 1000–1999分：月会员兑换券一张。
- <1000分：暂不发券。

券进入账号后由用户自行兑换，不自动开始计时；需一次性、原子、账号绑定、幂等发放与兑换，不能靠客户端金额判断。

## 数据联动授权边界

用户选择先只读核对2.x账号/订单权威存储与Lite会员存储、生成预览，再确认正式迁移。不写生产权益、不合并生产库、不部署、不提交或发布。优先共用权威账号ID与订单事实，分产品权益，禁止修改旧2.x流量或会员语义。

当前本地只读检查发现：旧后端订单有过期策略，不能假定当前存量订单覆盖所有历史实付；完整支付流水、实际退款、账号映射和历史备份需核对。当前重建版尚无Lite服务端会员库，不能声称已有两个可直接合并的完整数据库。

预览应包含匿名账号标识、实付/退款/净额、最高档、凭据完整性、重复/异常记录及预计变更；不把真实订单、账户或凭据写入公开客户端Git。敏感逐户预览放本机受限私有位置。证据不完整单列待核对，禁止当作0元自动归档。

## 实施证据

- 新增纯 `src/main/membership-policy.js` 与 `scripts/check-membership-policy.js`，缺模块先红后专项exit0：月首购资格必须显式true、未知资格按9.8报价，季度/年度/永久价格，999/1000/1999/2000/4000/4001分精确边界、退款扣除；历史不全或退款大于实付标review-required，不默认为0权益。此模块不提供实际支付/发券/会员授权，不连数据库，尚未接UI或默认测试。

- 新增纯membership-preview.js及专项先红后过：规范化账号/付款/退款事实，ID去重、冲突/不全/超额退款列review，未支付/未成功退款不计，无法归属直接拒绝；无数据库连接、输入不改，不授实际权益。合成preview专项exit0，未真实账单导入/逐户预览。规则已纳默认并在完整bash-95664012b5ea4850 exit0，新增preview未纳该次整套。

- 离线scripts/membership-preview.js显式输入/新输出入口：≤16MiB普通非symlink文件、descriptor限量/身份与时间检查、输出wx0600/fsync不覆盖，stdout仅匿名汇总，失败不回显原始客户ID/路径。合成CLI与preview专项exit0，新增test:membership/membership:preview入口。后续改为同目录唯一wx0600临时写/sync/close，再hardlink非覆盖发布；ENOSPC半写/ENOTSUP注入无最终输出、拥有的临时清除、旧输出不变，test:membership三脚本exit0。不支持hardlink的盘fail closed，不用覆盖rename；未测试断电，发布后清临时失败可能已有完整目标且返回错误，不声称目录fsync持久。未接真实支付导出，无生产访问。

## 离线预览使用

`npm run membership:preview -- /私有目录/normalized.json /私有目录/new-preview.json`

输入为 `{accounts:[{accountId,historyComplete}],payments:[{orderId,accountId,paidCents,status}],refunds:[{refundId,orderId,refundedCents,status}]}`；状态付款paid/pending/cancelled、退款succeeded/pending/failed。金额整数分，historyComplete必须由完整支付/退款证据核实，不能用“当前Redis已有订单”替代。输入应已归并同订单状态快照，不同金额/状态同ID会被列冲突人工核对。预览含逐账号敏感信息，必须写本机私有目录，不提交公开仓库。运行本入口不等于实际迁移。

- 当前默认npm test已改调test:membership全三专项，并加入integrity-pause/delivery-projection；test:checkpoint加入fresh aria实际下载+注入损坏+修复，共五脚本。冻结全默认再checkpoint作业bash-d59b7ebb89d943a5已收齐exit0，含最新交付/源替换/fsync/close-release与五checkpoint场景。只读账号接入审查aef645e3并行，尚无权威会员服务端接口，禁止客户端按本地金额授权益。

- 只读审查初步：原src/main/api-client.js身份adapter仍在，但registerApiHandlers把auth与旧pay/redeem/checkin/balance一起挂载，不能整模块恢复。父已read前110行确认。当前settings通道Web可泛读写，不能恢复settings.token再泄漏Web；需要原身份适配拆分/主进程私有session，不恢复流量/余额购买。审查最终已收齐：旧info.isActive混流量语义不可授权；GUI本地控制token不是会员token；Web旧自动认领settings.token/CORS=*不能照抄。复用auth白名单与原卡片，主进程私有session；未来start/resume/curl统一服务端权益闸，保留暂停取消历史，不擅中止已运行任务。产品隔离权益后端尚不存在，不擅接旧付费接口。
- 新增lite-entitlement.js仅校验可信adapter取回的响应（不是JSON认证）：绑定accountId/product lite，严格UTC时间、revision、至多5min monotonic lease/往返延迟，active/trial/permanent明确状态，旧isActive和缺字段/过期拒绝；缺模块先红后合约专项与会员3专项过。未接运行授权闸，未真实后端契约确认，不能靠本地伪响应授权；试用/券/月首购仍须服务端原子幂等。

- 新增lite-identity-session.js仅注入adapter/内存私有token，不接URL/UI/生产：signIn/logout generation隔离，公开snapshot无token，授权仅Lite响应/monotonic age，复制cache防adapter事后改validForMs，临时网络失败不授权但保留identity、401/403清会话。会话及权益两专项exit0，迟到login/entitlement均被logout挡住。未持久化secret、未处理并发授权请求排序、未实际复用API白名单/三端身份，不能称账号体系恢复；不改当前运行任务。

- 同会话authorize单飞去重先红fetch2!=1后过，返回浅拷贝防调用者串改，登出/新登录清inflight引用，旧完成不能清新请求，成功返回前generation复查。会话/权益专项过；未接运行主流程或真实服务端，不称登录已恢复。

- 原api-client.js新增createIdentityAdapter，复用四个原auth login/register/password reset路由，不重挂registerApiHandlers。显式HTTPS root无凭据/query/路径，注入request、10s、禁重定向、有界body/response，仅白名单输入字段；错误脱敏保留401/403。adapter/session专项exit0，旧pay/consume/redeem调用0。返回原response尚需核对真实accountId形状，不按username猜账号；source沿原desktop，Web/CLI待适配。尚无真实URL/后端权益配置，不改变当前免登录运行基线。

- 私有session查询新增默认10s/≤60s timeout+AbortSignal传注入adapter；迟到成功只落在race输家不写cache，单飞引用清后可重试。挂起fixture先红watchdog释放后误授权，40ms超时配置/迟到返回/再查询两专项过。adapter必须响应signal才真终止底层IO，Promise.race不等于能强杀任意注入函数；无生产网络接入。

- logout/signIn现abort旧inflight controller，query同时race内部abort而非仅依赖adapter响应，取消后清timer/监听；永久不返回fixture logout立即stale拒绝、signal.aborted/监听0，现有会话/权益专项过。尚未取消signIn自身网络请求（有原adapter10s），未接真实接口或主流程，不授权本地自签权益。

- signIn现独立controller/总时限/race abort，logout与新signIn立即终止旧等待，adapter四auth方法透传signal；不响应取消的底层也不阻塞主等待，迟到不能登录。login永久挂起退出/timeout/监听0，session+adapter+entitlement三专项exit0。尚未真实HTTPS验证/运行身份IPC/UI，未改变现下载授权基线。

- adapter非2xx/缺HTTP状态/非object成功响应拒绝，注入302/401/500/undefined先红后过；adapter→session组合login signal/token私有+旧isActive拒权过。test:membership纳全部6脚本、默认入口随之覆盖，六专项exit0；真实服务端字段/会话IPC尚未接，不将模块离线组合当线上认证。

- main公开get/save-settings新增public-settings边界：顶层账号token/session/identity/会员/到期/原型保留键读取省略、写入拒绝，普通设置保留；不修改磁盘旧凭据。纯专项+实际Web HTTP save-settings token伪权益拒绝、get不泄露、本地main边界专项exit0。仅顶层已定义保留键，不宣称任意嵌套plugin敏感配置脱敏；授权永不读取嵌套settings。当前无实际身份IPC。

- 新增lite-identity-ipc.js可注入宿主四channel login/logout/state/membership-status，owner gate先于任何session操作，登录只取username/password忽略伪token/id/权益，输出显式权限字段/错误脱敏，可卸载。isolated host+真实内存session专项、会话和public-settings三专项exit0；未main真实注册/preload/Web白名单，不把内存IPC测试说成账号UI恢复；register/reset待接，权威后端仍无。

- 身份IPC login/logout/state统一显式snapshot白名单，恶意未来snapshot含token/nested字段先红后只返authenticated/accountId；部分注册duplicate回滚已安装channel且保留旧handler专项过。IPC+session exit0，test:membership增IPC/public-settings共8脚本（此轮未整8脚本再跑）。尚未main注册或真实URL/UI，不称会员已上线。

- owner policy抛错原先绕过IPC error投影先红（泄漏fixture私有文本），现统一DENIED且无session副作用，test:membership全部8脚本exit0。仍需权威身份/权益地址配置及完整历史账单来源，当前无生产写入/连接；已有纯基础不代替真实注册/付款/券。

## 用户补充与审查收齐

用户选择沿2.x现有后端先只读核对；以原后台管理页面已有金额做赠送预览，不强求另建完整账本，但必须分清累计实付/当前余额，明显异常单列，生产赠送仍先预览确认。固定月30/季90/年365天已确认，有效期续购从现到期时间叠加，过期从服务端当前时间算；不得恢复流量计费。

独立审查510336e2已收齐（纯合成、无生产）：1.IPC异步owner gate允许旧login在logout后复活，先红后mutationEpoch授权变更屏障修复，8会员专项过；2.session abort listener同步重入signIn可使旧操作冒认新generation，新增check-lite-identity-reentry先红后invalidate预留generation/清旧引用再abort修复，newer最终拥有会话，重入/session/IPC三专项exit0；3.singleflight发布promise:null时adapter同步重入authorize会TypeError，新增反例先红后完整deferred promise发布再调用query，保留同步启动兼容旧测试，nested/outer均allowed且query1；重入与会员8专项全部exit0，重入已加入入口共9项。后两项只在注入callback同步重入触发，不泛称正常后端响应造成。

- membership-duration.js落实用户确认固定3/30/90/365天UTC算术，续期max(serverNow,currentExpiry)、永久不降级、trial不续加、无效日期拒绝，不读Date.now；缺模块先红后过，闰日/月底/过期续期边界覆盖，纳入口后全部10会员专项exit0。仅权威服务端可复用算术，不证明付费/首购/券资格或发权益；未生产接入。

- 本机旧后台views/admin.html:400/830显示“返利余额”即u.balance，不是累计实付。旧server.js:1939–1964 GET /api/admin/users还对缺uid账号redis.incr+set动态补全，不能因为HTTP GET就当只读；此轮只读本机源码，没有请求线上该接口/打开该页面。应走无写入的只读数据导出/支付订单页来源核对；不可直接用balance套累计付款档位。用户愿从简，不等于授权余额当付款或GET附带生产写。

- 本机旧user/orders仅SCAN/GET+按token归属存活order key，amount/status/payType/orderType/tradeNo投影，不能证明全史/退款；balance购买也status paid+BAL交易号+TTL存储，不能与充值重复累计。新增legacy-order-normalizer纯脱敏投影适配：只支付宝真实来源(package/balance_recharge)计入规范化payment、钱包支出excluded、未知来源issues，精确分不四舍五入，默认history/refundsComplete false且不传token。专项exit0，无线上请求/数据导出；实际后端最新版可能不同需核实。

- legacy-gift-preview.js连接旧订单规范化与原严格预览，另输出gift-proposal-only：即使存活历史不完整也给observed净额最高档建议，但保留history/refundsComplete false、warnings、requiresUserConfirmation与productionWrites false；未知来源/冲突人工review，不改变原严格preview规则。40.01/40/10/9.99/退款降档/余额去重/冲突专项exit0，两旧订单专项纳入口共12项。纯合成非真实客户预览，未发券/权益。

- set-usage-choice原返回完整saveSettings，现同publicSettings投影；隔离profile预置旧token，真实Web声明成功回包不含token且磁盘保留原值。此轮发现旧Web拒写测试误传args不是协议payload，原先仅证明undefined被拒；已修payload并重新实测token+伪权益拒写、声明不泄露通过。最新npm test（会员12项+全部原链含native27）+test:checkpoint五脚本+diff --check整条完成exit0，含合法替换/短长零请求反例。未重跑Electron成品/Windows/Linux真实平台；尚未账号线上接入。

- 第九十四轮原membership-preview CLI增加显式--gift-proposal模式，默认严格模式不变，沿原有界输入/wx0600临时+link非替换输出/脱敏stdout，无新数据库或工具架构。合成旧订单输入→赠送建议永久/不完整标记/确认标记/禁止productionWrites、既有输出不覆盖与0600专项过；原CLI ENOSPC/unsupported故障整脚本亦过。仅合成，未真实用户预览/未权益写入。

- 第九十五轮CLI原严格与gift模式都跑ENOSPC半写/ENOTSUP硬链接发布故障矩阵：均无final/无遗留owned临时/既有输出不变。赠送CLI入统一入口，全部13会员专项exit0。仍合成offline，无真实订单导入/权限赠送。

- 第九十六轮gift预览不同orderId引用相同provider tradeNo原误合计50元永久，反例先红后同账号/跨账号均ambiguous-provider-trade→review-required，交易号不写输出；异常类型/过长亦review，不要求缺失交易号补齐才能给人工建议（仍不完整标记）。gift/CLI专项exit0，无生产数据。

## 共享身份方向与最新核对

用户明确至少同账号密码、两端本质同软件并倾向同库；采用原身份账号ID，不复制用户表，共享后台/订单基础、Lite独立时效字段（不把旧isActive/流量字段授权Lite）。原profile任务仍隔离，生产写/合库/部署未获新授权。

0ae01a20只读审查：文档原123.57.140.88/DB5/biodl:可定位但非本轮实机证明，未SSH/凭据/线上；余额是现金充值+返利-消费混合余额，不应再称纯返利；user/orders pending响应会签支付链接不能作为最小脱敏导出；token轮换未搬订单可能漏关联；未见人民币退款台账不等于0退款。旧server login 308–358只返success/token/expireAt/流量/isAdmin，无稳定accountId，缺token还会SET重建Pro试用并记登录日志：不能伪称只读登录或自动把用户名/token当accountId。应未来共享后端向原登录响应兼容添加已存在稳定ID及Lite产品权益接口，缺UID先明确迁移，不让客户端猜。

第102轮adapter拒绝HTTP200但success:false/error业务失败，即使夹带token/accountId也不可登录；合成专项exit0。第101轮最新默认全套+checkpoint8脚本执行到末尾全过输出已收齐（执行器尾部未显示exit marker，未重复运行），未生产连接/写入。账号界面和真实服务端契约仍未接。

- 第104轮gift建议处理中refund原忽略会保持永久建议，反例先红后refund-pending→review-required，未成功退款不扣observed实付，failed仍正常建议，succeeded仍按原扣减。最新13会员专项exit0，仅离线合成无线上退款/权益写入。

- 第108轮gift预览byAccount/orderOwners/pendingAccounts索引替代逐row find和refund×payments重复扫描，保持冲突/交易号/退款判断；5000账号+5000退款各半pending/failed→2500review/2500permanent断言通过，13会员专项exit0。纯合成正确性样本不是生产吞吐或数据库集成证明。

- 第109轮原strict preview对historyComplete=true但pending退款曾误建议永久，反例先红后refund-pending issue→review，尚未成功不减金额且不影响其它账号；13会员专项exit0。gift保留原pending保护（补冲突归属等），没有降低不完整历史审核。

- 第110轮本机user/info源码420–504确认已有稳定uid输出，但查询会补邀请码/UID并无条件SET用户，不是只读API，未线上调用。新增shared-identity纯可信后端响应投影：已有uid或accountId、两者一致，缺失/冲突/空格/数字类型拒绝，不取username或token派生ID、不复用流量/isActive；专项exit0。尚未adapter运行接入/不自动调用旧info；未来共享后端应直接在login返回已存在uid，缺号明确迁移。

- 第111轮私有session.signIn实际使用normalizeSharedIdentity，uid-only可信登录响应映射原accountId，冲突UID保持未认证，旧isActive不授Lite权；shared identity入入口，14会员专项exit0。未main真实注册/登录线上/改原数据库，旧login尚未返回uid，因此不能称现网登录可用。

- 第114轮共享身份专项补原createIdentityAdapter.login→uid-only响应→private session完整组合（注入网络），只POST login一次不GET旧info，token不公开/Pro isActive拒Lite授权。成功日志移到异步断言全部完成后，14会员专项及diff显式VERIFIED_EXIT_CODE=0。未生产服务端响应变更/真实联网/账号UI，仍须权威后端补UID与Lite契约。

- 第115轮strict preview跨账号冲突orderId的pending退款原只提醒首账号，先红后orderOwners集合将提醒投影全部归属；调换payment顺序均两账号review且有待退款issue，14会员专项+diff显式exit0。金额仍按首记录展示但冲突一律review，不声称冲突金额已裁决；无生产。

## 下一步

1. 按原项目私有后端交接文档只读核实当前权威服务与数据结构，不运行server模块（会连Redis/初始化）。
2. 确认线上只读连接目标及历史支付/退款导出来源；不因本机索引存在扩大服务器授权。
3. 独立重建worktree实现纯价格/迁移规则及金额边界测试；适配现有权威身份，不从零重写认证体系。
4. 生成只读预览，用户确认后才实施带审计、可回滚、幂等的生产迁移。
