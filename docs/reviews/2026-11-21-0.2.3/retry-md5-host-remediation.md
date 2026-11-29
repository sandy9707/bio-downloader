# 重试代际与手动 MD5 权威持久化

2026-11-21。响应 Windows 重试/恢复及 Mac 重开后 MD5 状态回退的真实候选观察；本回执仅源码验证，双端须重建复测，未发布。

## 重试

[renderer](../../../renderer.js) 普通失败重试先创建新任务 ID，却从旧记录及 fileObj 复制 liveToken/predecessorTokens，导致后台把旧终态 token 当成新 ID 的活动前驱，拒绝 `Invalid predecessor active token`。后续恢复又携带同一个旧 token。

仅在普通 retry 新对象构造后删除这两个继承字段，保留 `replacesTerminal` 精确旧 ID/URL/目录/token/status 证明。后台验证规则未放宽。成功注册原有事务消费旧终态；未接受的无效证明不能擦除旧失败。

[专项](../../../scripts/check-retry-token-generation.js) 使用真实 renderer 单/批 retry、pause/resume，main 原文 admission 与真实 live-view。红：[日志](retry-token-before.log) exit1，精确原错误并变 paused；绿：[日志](retry-token-after.log) exit0，单/批×直接/嵌套旧proof四情形，合法消费旧终态，新代 token 正常恢复，伪造及重放证明拒绝且历史不变。是组合函数回放，不冒称真实网络 worker/Windows 成品已验。原 transfer-resume、generation-control 与语法回归通过。

## MD5 权威持久化

原 [主进程入口](../../../main.js) 只返回计算结果；renderer 内存改 verification 后，主机权威历史/终态 live projection 仍为 quick-checked，下一次 merge/reload覆盖手动computed。只放开UI按钮或客户端冻结不解决权威源。

新增 [host wrapper](../../../src/main/manual-md5-history.js)：

- 从磁盘 completed 精确定位 savePath+URL；有 transfer 身份时严格核对 ID/URL/目录/liveToken，旧API仅允许唯一匹配。不信任客户端 verification 或 MD5 参考，校验元数据从主机记录派生。
- 校验前后检查 realpath/dev/ino/size/mtimeNs/ctimeNs，完成后 fresh read 同代记录；原文件/任务变化拒绝持久化。
- 结果由真实 manualMd5 产生；保留主机旧 tailEvidence，忽略结果带入的同名字段。成功返回前执行 expectedRevision CAS，写失败明确“结果未保存”。
- [live-view](../../../src/main/transfer-live-view.js) 新增窄 host-only `commitCompletedVerification`。普通 terminal update 仍不可变；专用方法在同步CAS前验证完整同代completed并准备新projection，成功后同步Map.set，无await窗口。CAS失败live不变；没有live entry的重启记录仍可写磁盘。不是客户端通用终态编辑API。

[专项](../../../scripts/check-manual-md5-history.js) 调用 main 原文注册的handler、真实live-view及真实临时磁盘store，注入MD5计算结果以隔离持久化：

- 红：[日志](manual-md5-history-before.log)，成功返回但磁盘仍quick-checked，exit1。
- 绿：[日志](manual-md5-history-after.log)，7项exit0：正常computed、重启无live entry、伪造token、文件变化、磁盘token换代、live-only换代、CAS失败。
- 正常与重启均再次 merge/save/read确认不回退，adopted tailEvidence保留；失败不修改校验状态。
- [已有真实MD5测试](../../../scripts/check-manual-md5.js) 适配成具有权威completed记录的输入（此前任意文件无历史），8MiB本地真实hash verified/mismatch/computed、取消/禁止重入/断点拒绝等通过。未请求生产账号或外网下载。

文件stat/CAS是检测变化与任务代际的边界，不宣称抵御可伪造全部文件元数据的恶意本机写入者。测试非原生安装包验收。

## 当次冻结 SHA-256

其他代理仍修改renderer历史部分，retry完成时renderer hash仅供时间点定位，不作为之后整文件冻结值。

- main.js: `994f64979ecd77dd82d9c4c154b13d05cac2d4c87201bf305752bfffa9bf2cb7`
- src/main/manual-md5-history.js: `ba1991d33597477ddd29310933239a4d3a716fad19a6d01c00b72676f0cb7ed0`
- src/main/transfer-live-view.js: `acb33253597708e9bd30c8e6407ad56a1d36569884664e08da97d4e23512cfd1`
- scripts/check-manual-md5-history.js: `51f987d5c142aa609fd8d42a915b4f241ee20b433cbdae7119fdc7f79e1dd369`

共享规则已重读。共同原则为：重试新代不复制旧活动能力，终态替换要精确一次性证明；手动核验成功回执必须先保存权威结果，原生重开保持而不向客户端开放任意verification写入。Pro本轮未改未验，发布版本不得据此填写；共享登记由父统一合并本轮证据。

## A 的 bridge/renderer 恢复改动：独立只读复核

已读 [bridge-prefix](../../../desktop-tauri/scripts/bridge-prefix.js)、[renderer 恢复与手动 MD5](../../../renderer.js)、[native-history-recovery 专项](../../../scripts/check-native-history-recovery.js)。未修改 A 的代码，未发现新的实质阻断。

- 本机恢复 capability 保留原 `isElectron` 与授权身份路径。bridge 串行处理历史写入，权威读取推进 generation，使旧快照不能跨新读回结果继续提交。
- `recoverTransferHistory` 同时检查活动任务及终态记录覆盖；没有服务端确认的本地等待任务保留，不直接以权威数组覆盖丢弃。只有稳定读取、覆盖检查通过才应用结果并解除 conflict freeze。
- 手动 MD5 请求带完整 transfer 身份，符合 host 精确身份校验。native 不再每项结束后提交旧 snapshot，而在批次结束后读取主机已保存结果；不在每项之间更换对象身份，避免破坏批次迭代。此流程与“主机成功返回前完成持久化”的契约一致。
- **测试边界**：native-history-recovery 执行实际 bridge 与实际 renderer 恢复/MD5 函数、真实 live-view，但 store 与 `loadTransferHistory` 是模拟实现，不能据此声称完整载入函数或原生成品路径已验。主机 MD5 专项另有真实临时磁盘 store/CAS 测试；两者仍不能替代 Mac/Windows 候选的关闭重开验收。

最终六个入口联合回归 exit0，完整输出见 [最终日志](retry-md5-host-final.log)：manual-md5-history、manual-md5、retry-token-generation、transfer-resume、transfer-control-generation、native-history-recovery。源码与函数证据已交父；父已登记共享规则，原生成品验收仍进行中。本轮停止产品编辑，不把重建开始记为通过。

## 后续原生实测发现：actual loader 遗漏与最小修正

Mac 新候选真实1MiB传输后台完成而UI仍paused。此前专项模拟 `loadTransferHistory`，因此上节“未见阻断”不覆盖真实loader；此遗漏已由实际成品暴露，不回写前轮证据。A将专项替换为真实loader后红：权威live任务ID99被改成时间戳，见 [红日志](native-live-loader-before.log)，exit1。

修正只限renderer历史/事件范围：loader内部 `hostLiveHistory` 明确包含native恢复能力，复用stable read、失败冻结、保留权威live:true的原ID/status、读成功解除冻结；非live磁盘记录仍换ID并暂停，不自动启动。status及progress的token代际筛查同时覆盖native能力，防旧代事件覆盖新任务。未改isElectron身份或授权路径，未全局替换平台条件。

[专项](../../../scripts/check-native-history-recovery.js) 现执行真实bridge、recover、loadTransferHistory、handleDownloadStatus、MD5流程及live-view；新增权威live恢复后downloading→completed真实事件处理、旧token拒绝、非live恢复暂停与新ID。store/RPC、DOM与连接采样仍为模拟，不能冒称原生验收。见 [绿日志](native-live-loader-after.log)，exit0。transfer-resume、retry-token四情形及renderer语法回归通过。

修正冻结renderer SHA256：`cdb8459a03c07efcc0fd18c4197205808cdfd81b558505f00aa574a28538f30d`；专项 SHA256：`238a4d277ab082ab32662a6d8686ad88eee13cd8afd34c36c47c36e109aec740`。已交父重新构建双端；真实候选复验结论另行登记。
