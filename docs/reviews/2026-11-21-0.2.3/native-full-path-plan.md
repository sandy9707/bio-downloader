# 原生完整传输路径：只读可行性与执行门槛

2026-11-21。当前仅规划，没有启动应用、服务、构建或操作日用；等待UI最终冻结及父会话明确测试身份方案。

## 现有机制判断

- [历史mac-ui脚本](../../../.evidence/release-0.2.3/mac-ui.py)只有设置/更新验收。qa模式直接二进制启动、finally terminate，不适合本轮要求的open bundle及正常Quit；daily模式会实际升级，禁止运行它。
- [Tauri dispatcher](../../../desktop-tauri/sidecar/dispatch.cjs#L78-L82)固定生产身份URL和createProductionRequest，sender/event所有权校验真实存在，没有现成可开关的合成身份入口。
- [生产transport](../../../src/main/lite-production-host.js#L14-L59)有代码级transport依赖注入参数，但dispatcher未传；只接受固定身份/会员/商店路线。[生产门槛说明](../../../src/main/lite-production-host.js#L62-L84)明确无环境变量可关闭packaged权限。
- [身份专项](../../../scripts/check-lite-main-identity-runtime.js)证明测试可通过installLiteIdentityRuntime的request注入，但它是headless测试，不能直接将其当作候选原生身份入口。
- [旧Electron下载脚本](../../../scripts/check-desktop-download.js)使用Electron、注入队列/DOM并驱动历史框架；不是当前Tauri原生完整路径证明，不能照跑后称成品通过。

## 方案A：完全未改候选＋真实有效Lite账号

需要用户亲自登录合法有效Lite会员账号，或明确授权专用测试账号。不得从日用存储偷取token，不从已有会话推断授权，不伪造生产权益。UI可仅下载本机回环合成小文件，避免真实大数据或计费服务；仍会实际请求生产登录/权益。重启后session不持久时需要再次登录，同一账号才能恢复owner绑定历史。

能证明真实生产身份服务和当前候选贯通；不能据此证明支付、注册、Pro权益转换。无授权凭据则该部分保持待验，不绕过。

## 方案B：明确标注的临时传输测试适配（须父确认后实施）

仅对一次性复制的候选bundle资源添加transport fixture，不改项目源、不向发布包引入QA开关。保留Rust、renderer、dispatch允许列表/owner gate、身份session及权限判定、worker和传输/历史实现；在原生产request的可注入transport接缝接入本机fixture。

约束：
1. 仅接受固定登录/权益路线并映射127.0.0.1随机端口，登录需要用户界面输入随机合成凭据；fixture发合成UID/token和短时active Lite权益。不会直接写authenticated状态或跳过authorizeSender。
2. fixture身份在退出重开间保持同一UID；重开如未登录，沿真实UI重新登录同一测试身份，再点恢复。
3. 禁止订单/支付/兑换/注册，未知路线拒绝；阻断非回环身份和下载请求并留审计。必须评估外部aria2子进程边界，不能只用Node HTTP拦截就宣称全进程零外网。下载URL完全限定本机；Rust更新检查另行记录，不能混入零外网声明。
4. 临时bundle变化清单及修改前后SHA存证，重新ad-hoc签名；证据标签固定为**测试身份＋真实原生UI＋真实传输**，不是未修改发布包生产账号验收。
5. 收尾删除适配app/profile/fixture及本轮登记；正式包与日用完全不改。另保留未适配最终候选基础构建哈希，使测试差异可审计。

## 下载到定位：最小可执行路径

1. 冻结后重新stage/build，核对SHA、版本、identifier。日用退出前读active计数及完整对象/四历史集合摘要；active非0立即停，不干扰。
2. 只启动独立profile候选，后端配置独立但WebKit/单实例identifier边界明确；通过open -n --env，禁止直接二进制启动。
3. 回环HTTP提供16–32MiB确定性字节文件，HEAD、Content-Length、稳定ETag、Accept-Ranges和206/Content-Range正确；每连接限速，记录Range/offset/字节及连接关闭，避免小文件瞬间完成。该源只监听127.0.0.1，文件与下载目录均在本轮根。
4. 原生UI登录测试身份（方案A或B）；选择直链来源，键盘输入回环URL，真实检查大小/加入队列。系统目录选择器设置临时下载目录，不注入currentQueue/defaultDir。
5. 点开始；截图/AX显示实际进度，源日志与磁盘partial增长相互印证。
6. 点暂停：记录状态、暂停稳定后的源/磁盘字节。点恢复：确认进度继续而非仅按钮变化。随后再次暂停、原生Quit，保存历史和断点摘要，确认app/sidecar/worker正常收尾。
7. 用相同独立profile及fixture源重新open；截图恢复历史，必要时真实UI重新登录同一测试UID。点恢复，源日志检查非零Range（允许有小探测请求，不能只看到一次非零就夸称全部字节没有重取）。
8. 完成后核对文件总字节与独立SHA256/MD5，记录已完成条目。点完成文件定位，验证Finder打开其父目录；本次修复只承诺parent，不强求自动选中文件。只读Finder窗口URL或AX，不截图其他个人目录。
9. 如需要验证暂停更新阻挡，必须有“更新可用”状态才能触发安装入口；当前正式feed版本相同不能测。需另受控QA更新feed与签名制品，不擅改生产feed或把普通检查更新当锁验收。可先保留此项独立未验。
10. 全部退出并清理测试app/fixture/profile/下载文件、登记；恢复日用，比较四历史集合和摘要；若全对象差异仅可能revision，必须有本轮前后字段证据才准确归因。

## 仍需真实账号/外部现场的覆盖

生产登录与真实Lite权益、真实会员过期/退款/支付/注册、真实公网服务器断线和性能、Windows/Linux原生行为不能由合成身份回环测试替代。报告需分“未改候选基础UI”“测试适配候选完整传输”“生产账号未验”三层，不合并成无条件发布通过。
