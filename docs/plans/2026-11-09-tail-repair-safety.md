# 大小失败后的缺尾定向补取：实现门槛

本项尚未实现，不是当前产品能力。沿原aria2默认和原引擎断点验证，不建立新下载队列。

## 不可作追加授权的输入

- actualSize < expectedSize 仅是短文件，不证明缺失都在末尾。
- gzip意外EOF、FASTQ记录完整或末记录残缺均不证明压缩前缀与官方相同。
- 强ETag只固定本次远端版本，不能认证此前本地前缀。
- 可编辑JSON中的trusted=true、客户端传入前缀hash、存在断点文件名均不足。

## 最小可接受路径

1. 有原引擎断点时先交还原引擎校验/续传，不把它转换成自研凭空认证。
2. 无断点的任意短文件默认保持未知内部缺损，不自动追加。
3. 未来若有应用自身记录且重新验证过的固定版本完整前缀证据（或有官方分块摘要可验证所有前缀），方可限定尾区间；只允许预算内追加，不整重下。
4. 另一种有限安全路径是显式预算内完整比较短文件前缀与固定远端版本；这不是仅凭大小，且成本必须计入总Range预算。大前缀不允许偷偷全量远端比较。

## 事务与最终判据

- 复用整会话repair lock与inode/dev/size/mtime/ctime fence、If-Match精确206/Content-Range/identity和超时取消。
- 同长度applyRepairPatch禁止直接用于append：需独立持久intent，记录原始长度、前缀证据来源、固定URL/ETag/官方大小MD5、replacement SHA；追加数据先独占落盘并fsync再触碰原文件。
- prepared/commit/readback/rollback以原descriptor执行；失败回滚截断原始长度需要验证这是本事务写入，不误截外部写入；崩溃后恢复先检查身份及追加字节再决定，不无证据盲truncate。
- 完成必须官方大小+MD5+完整gzip；任何失败保留原错配与证据，不无限重下。
- 核心反例：中间删字节但同样长度差、伪造前缀证据、源站换版、额外字节、预算不足、外部写入、写中断、持久化失败、强杀各阶段、暂停取消。

## 当前源码结论

repair-size-policy仅分类；fastq-repair-auto候选进入applyRepairPatch时要求local size===official size。native原journal的hash链用于本地断点一致性，不等于官方内容认证。不能以这些模块已存在为由标记缺尾追加完成。
