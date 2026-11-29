# 2026-11-22 来源curl实现与验证

## 状态

源码已实施，Mac和Windows140隔离Tauri候选均已实际编译并完成原生设置保存/退出重开验收，候选及独立profile已清理。Windows首轮构建失败记录保留，2026-11-23独立工具链续验已成功；包内runtime真实curl亦通过。未覆盖日用、未发布、未改Pro。保留前序HRA首表和可靠性整改。本轮证据不能替代真实公网长期速度、SMB盘稳定性或正式安装包全流程验收。

## 实现

- 保留BioDownloader专属内核及engine=native；内部rangeTransport区分axios/curl-range。
- GSA/GSA-Human精确支持的HTTPS URL默认curl分段，文件内默认上限4连接且受总连接预算约束；CNCB仍共享单文件来源lane和持久429/503冷却。没有照搬历史NAS24×16。
- 原5组协议配置保留，后追加13来源注册表。task/checkpoint/custom有明确优先级；FTP/SFTP/FTPS不应用HTTPS分段源策略。新schema3内存去legacy影子，写盘兼容旧客户端。
- curl实际逐块请求，合法206/精确Content-Range/强ETag/identity/体积限制后才保留中断前缀并补缺口；before-header暂断有界重试。403/429/非法响应/证书错误不无限重试。禁止TLS降级和隐式-k。
- 原journal hash链、数据sync→journal sync、块恢复rehash、锁、no-clobber沿用；暂停待curl close。旧普通/profile日志缺rangeTransport按axios，不迁移；混合引擎拒绝。
- main路由不让QTrans/fresh recovery抢来源明确选择；curl无Range/强validator/二进制能力时不偷偷切aria。已知官方MD5冲突拒绝，gzip即使用户改名仍全流验证，授权/取消/IO错误不误报gzip损坏。

## 实测矩阵

| 层次 | 验证与结果 | 边界 |
|---|---|---|
| 纯来源/配置 | `tests/source-engine-policy.test.cjs` 12/12，含真实Journal→reader→resolver | 不代表GUI/网络性能 |
| Mac真实curl | `tests/curl-range-loopback.test.cjs` 24/24，curl8.7.1/Node26.8.1 | 回环合成文件，不是公网吞吐 |
| Mac真实TLS | `tests/curl-range-tls.test.cjs` 1/1，专用CA HTTPS成功、降级目标0请求、移除CA失败 | 不关闭TLS校验；Windows此专项未验 |
| 主机路由IPC | `scripts/check-source-curl-main.js` PASS，真实handlers/策略/日志；executor注入 | executor不是实际curl，另行下一项覆盖 |
| 完整主机curl链 | `scripts/check-source-curl-loopback.js` PASS，main→worker→真实curl，5,244,498字节/4请求，官方MD5样例一致、全gzip通过，改名仍检查 | fixture只把executor URL转loopback，非公网GSA实测；随机数据每次MD5不同 |
| 旧profile恢复 | `scripts/check-source-curl-legacy-recovery.js` PASS，真实旧axios recovery→新main保axios，6请求、MD5`72b93a650da8641407cd53d9c5c1cb09`、gzip通过，关闭恢复保留原件 | 不把已变更的fresh默认测试误当旧断点测试 |
| 原native回归 | 实现者27/27；`scripts/check-native-app.js`真实3文件/32MiB、pause/resume/cancel/kill/restart/source变更PASS | 独立隔离profile，不是Tauri窗口 |
| UI实际函数/HRA | 5项设置+16项tag/study，父最后复跑21/21，Node外网0 | DOM函数及隔离视觉fixture，不是主机GUI |
| 原HRA首表 | realIPC44文件/4 metadata/0文件探测、首行2协议、手动余43，probe/enrichment PASS | 无新增公网文件下载 |
| Windows140真实curl | THEY，Node22.23.1、系统curl8.19.0 Schannel，最终源码24/24/0skip | worker源码链，不是Tauri打包结果；见独立回执 |

父最后联合源码+curl+TLS37/37、UI+HRA21/21；host capability/gzip、来源持久lane、HRA probe/enrichment、语法及diff检查均退出0。随后已注册并实跑 `npm run test:source-curl`：来源/UI/curl 41/41，加host策略、真实IPC、完整main→curl、旧profile恢复专项均通过，完整输出见[最终Mac回执](mac-final-suite.log)。TLS独立入口为 `npm run test:source-curl:tls`。使用 `NODE_PATH="$PWD/desktop-tauri/src-tauri/resources/app/node_modules"` 定位现有依赖。不同集合不能重复加成“总计”冒额外覆盖。

[Windows140完整回执与清理](windows140-2037-result.md)：最终24项通过，另观测196941字节SHA256匹配，暂停后0子进程、11个spawn均close；仅本轮远端临时目录已清理。

## 视觉证据

[桌面1280×800](settings-desktop-1280x800.png) · [窄屏800×700](settings-narrow-800x700.png) · [持久错误状态](settings-narrow-error-persistent.png) · [来源恢复默认](settings-narrow-reset.png)。复用真实HTML/CSS及renderer函数，仅settings IPC为隔离内存fixture，不调用日用配置。源码脚本：[fixture构建](build-settings-fixture.cjs)。原5组保留，新source select240px、窄屏一列，长选项已简化。父已亲看桌面/窄屏图。

## 确实捕获的接口问题

1. profile恢复日志无普通旁文件时source默认会误抢，改为主机verified binding权威。
2. journal reader返回recovery字段与resolver七字段白名单不兼容，实际Journal读链红绿修复；禁止两个局部绿冒整体通。
3. legacy配置影子可能覆盖新保存项，normalized内存去影子再合并patch。
4. 来源下拉长文本在原200px控件截断，实际截图后scope改240px/短文。
5. gzip校验控制错误误分类，授权撤回/EIO保留原错误，仅zlib格式/CRC错误归gzip无效。
6. 早期暂停尚无journal时，renderer仅保engine会令恢复降回axios；补status/progress/history顶层和fileObj的rangeTransport持久化，实际函数4项红绿测试覆盖pause/restore/retry/mismatch，旧历史不迁。
7. 从QTrans默认切curl后HRA在传输中重新查询会漏撤权。真实held响应反例先错误completed，修为沿host evidence契约立即cancel并await关闭，HRA_ACCESS_REVOKED优先于用户Cancelled。
8. 进一步排队反例：占住CNCB lane→提交HRA→query controlled→释放lane，旧实现因随后get空record而下载成功。修为第一个await前在主机闭包捕获URL→evidence，入worker前检查失效；不信renderer capability、不阻断无HRA证据普通直链。最终主机回归以候选冻结回执为准。

旧项目门禁 `check-qtrans-main.js` 已改为验证新默认不被QTrans抢占，并保留HRA撤权保护；新增进程URL guard避免旧Axios回环fixture漏放真实curl公网请求。QTrans adapter生命周期单元测试仍保留。兼容恢复设置文案已改为[兼容策略说明](settings-desktop-compatibility-wording.png)，不把旧连接数冒充curl连接数；中文/编码等不满足严格curl URL能力的GSA路径仍可能沿旧fresh兼容策略，不称旧恢复只支持历史断点。

## 仍需完成/明确限制

- [Mac原生候选回执](mac-native-build/RESULT.md)：实际编译后115包内源码匹配，包内Node20通过36项及完整main→curl回环。真实原生菜单修改GSA curl→主机保存→退出重开保持，18个选择框（原5+新13）存在；[重开截图](mac-native-build/gui-reopened-source.png)父已亲看。候选已退出/注销/精确清理。只完成本次设置原生交互，不冒充公网大文件或全部安装升级验收。
- [Windows首轮原生失败回执](windows-native-result.md)：QA构建触发rustup组件同步，另漏ico，按边界停并清理，历史不抹去。用户随后授权补齐独立环境，最终[Windows原生续验通过](windows-native2-result.md)：复制toolchain到独立根、绝对目录RUSTUP_TOOLCHAIN，offline编译3m26s/exit0，无sync/download；174输入/121资源/18直接UI摘要匹配。实际同WE Explorer COM无注册启动Session1候选，真实Tauri IPC与13来源+5组通过，GSA DOM变更保存后退出重开保持；[截图](windows-native2-settings-reopen.png)父已亲看。候选runtime实际curl24/24，随后仅本轮root/toolchain/profile清理，日用及Pro保留。不是installer升级、公网HRA首表或Windows TLS专项验证。
- Mac辅助工具System Events同名进程误指日用，只发生导航未改设置；该AX记录无效。最终成功证据使用AXUIElementCreateApplication精确PID和CGWindow ownerPID。QA updater缺config引发首次panic，修仅临时配置且重新编译，未修改产品源码。
- 不声称比aria2/axios普遍更快；本轮没有新增公网性能benchmark，更没有下载历史TB项目。
- 当前保留CNCB单文件lane，因此提供的是**文件内多分段并发**，不是历史24文件并行。更高来源并行需独立可配置预算和上游限流实测。
- SMB异常有界I/O重试未移植，现durable sync失败保留断点并报错；不承诺NAS错误自动恢复。
- WindowsTLS专项未验，真实curl exit56已前头reset路径实际覆盖，partial exit56具体响应场景未单独制造。
- 原`check-cncb-recovery-main.js`的fresh默认recovery断言已被新curl政策替代，不报告它本轮通过；其旧profile行为由新真实恢复专项覆盖。
- 旧全局toast在窄屏会短暂截断/遮按钮，新设置有持久行内反馈；未借此重做全局UI。

## 最终源码复验

新增历史4项之后，[最终完整入口](mac-final-history-suite.log)45/45通过；host capability、真实IPC、main→worker→curl及旧profile恢复继续通过。[HRA活动/排队撤权回执](mac-final-hra-revocation.log)通过。`test:project-downloads`、授权与token代际回归由主机实现者最终重跑通过；未声称完整npm test全量通过。

## 冻结关键摘要

main.js `43e8eada98e2139c8169b3c8746716b3ffb28d956a0b3db6a431381b99be06fb`

renderer.js `ecde16d2c5183d07f2d32ee036153b65115c045cb08fd1e747696d0da5b44899`

index.html `3a310c86c3fa50cb1f97f2bdec6cc74d7253c5b99d02a953a5fbc99a19e1c444`

shared/download-engine-policy.js `0c4f1293ba3b10f193d001fae60e18bde1385d065af83cab3c8c415f797d699d`

curl-range.js `763e7278f2c9437c111f2c7c0c1f994f878846ca3b72c5bb173decaff5985014`

curl-range-loopback.test.cjs `f70f24a17e1e1b99cb3f0abc19599bc992deff3a7ef22b1be5c3fa7c37e3ce10`

TLS test `fadf5a064d142e8ae683a506853eadb2d945f6a2c8aabf77a00871c2fb16f0e7`
