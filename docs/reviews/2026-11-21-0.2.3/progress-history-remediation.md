# 最后增量：暂停字节与未知大小完成记录

2026-11-21。双端核心主链已通过并清理后，针对剩余显示缺陷做主机最小修。本增量**未重建/启动原生成品UI**，不能冒用前一renderer cdb版本的双端成品证据。

## 根因和范围

- [main](../../../main.js) 原 `sendProgress` 仅向renderer发送，未更新host live projection；暂停持久化及恢复读回时，host历史缺receivedBytes/totalBytes。暂停status的null percentage又覆盖旧百分比。[Mac暂停历史](full-native-before-restart-transfers.json) 可见无receivedBytes且percentage:null。
- `integrityFields` 使用输入file.size，aria2未知大小重试即使成功仍可能写0；[Windows最终历史](windows-remediation-evidence/final-transfers-redacted.json) 第一文件size0但verification.actualSize=20971520。
- 改动仅main及 [live-view](../../../src/main/transfer-live-view.js)。renderer、账号、下载调度、授权路径未改。

## 修正

1. progress先验证原owner、accepted generation及当前liveToken，再交窄`observeProgress`；只采集非负安全整数字节、有效百分比、approx标记及速度。不能通过progress修改status/type/身份，也不能复活终态或修改暂停任务。
2. 新注册generation剥离旧字节/百分比/连接观测，必须等当前引擎采样；同代真实0采样仍允许，不能用max永远保留旧数。null status percentage不覆盖已有有效值。
3. paused保存received/total，速度空、连接null。不用预分配文件长度冒充已收字节；不持久化进度事件里的实时连接计数，尊重renderer WeakMap实时观察边界。
4. 正常完成在校验与最终交付后，使用非负安全整数verification.actualSize（含0），否则stat最终savePath，回填size/receivedBytes/totalBytes。不会把未知输入大小升级成“已通过官方MD5”。

## 红绿证据

[check-progress-history.js](../../../scripts/check-progress-history.js) 为真实loopback HTTP、真实native worker或aria2子进程、真实IPC及临时磁盘history读回。仅用既有测试注入契约安装合成identity，不接生产账户、不绕过主机授权、不替换成品transport。每轮网络守卫记录0外部请求，成功后清理临时profile和下载文件。

- [红日志](progress-history-before.log)：exit1，暂停历史缺实收字节；未知大小404→retry完成缺完整字节记录。native引擎本身会发现size，不能用它独自证明aria2原size0路径。
- [native绿日志](progress-history-after.log)：exit0，slow任务收到真实进度后暂停，权威history和磁盘字节保持；恢复完成正文与1MiB fixture逐字节一致。未知大小404失败后用精确terminal ack重试成功，旧failed移除，实际大小和完整字节一致，校验未伪标verified。
- [aria2绿日志](progress-history-aria2.log)：exit0，同一真实IPC用既有aria2二进制覆盖默认引擎size0路径；未知大小失败→重试与暂停恢复均通过。记录具体PAUSE_BYTES、最终SHA256及引擎。
- 首轮绿尝试曾因测试fixture恢复后新Range仍被hold而60秒watchdog超时，非产品错误；将fixture切换到后续Range全部放行后双引擎通过。没有将该尝试伪装为产品通过。
- [check-progress-generation.js](../../../scripts/check-progress-generation.js) 回放真实main sender和live-view，验证owner/accepted/current token三层拒绝、字段白名单、null暂停、真实0、新代清空及终态不复活。
- [相邻回归](progress-history-regression.log)：generation、manual MD5 history七项、retry四项、batch sender generation、actual native loader recovery与语法均exit0。

## 冻结 SHA-256

- main.js：`5f463a8c2481ca9af89f8f80c536bf13371f5b57c96083e58ba67c08e9220d87`
- src/main/transfer-live-view.js：`f5a90a29dc0a902b14972f1768638058ba9ebd29fd4eb6bcd612ec9d462d7693`
- scripts/check-progress-history.js：`e3a5f2f852be4fdca818c34f5acbfa4dd4bae853c3323838ee30d2a7490df3c2`
- scripts/check-progress-generation.js：`ac84e07169aa326141753f1a70af1bf77afaa4d241b4ad8b8e18e9f638b9b474`

这是最终增量的源码+隔离真实IPC证据，不是最终文件集合的原生成品UI验收。没有新构建、发布或替换日用安装；后续包内验证由父统一安排。此前核心成品PASS仍只对应其当时哈希。
