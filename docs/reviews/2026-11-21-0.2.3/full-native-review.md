# macOS 真实试用账号＋原生传输全路径验收

2026-11-21。未发布0.2.3源码整改候选，保持原identifier，独立后端profile；没有修改身份transport、注入身份、绕过会员权限或读取日用token。最终IPC修复复验与清理结果待下节补齐。

## 身份和权限

用户明确授权创建测试账号。通过Ego官方用户中心真实注册唯一账号 `liteqa_mwpxcjq2`，UID100100，无需邮箱手机验证码；页面显示试用至2026-11-24 12:45:13。未购买、生成订单或修改后台权益。[注册事实](full-native-registration.txt)、[试用截图](full-native-trial.png)。网页已退出登录并关闭本轮TaskSpace。

密码随机生成，只在本机临时文件mode600、目录700保存，不写项目/报告/聊天、不复制远端磁盘。依父要求待Windows测试结束再销毁，账户只退出不擅自删除。Ego提示可升级，本轮未擅自升级。

## 候选与操作

renderer SHA `fb69c145849d5a7a24207938f1d4afcb866f4d856998c28efa176d4c6708ee39`，index SHA `0290d19872a2c348a8ff020d785a372efb140ab2ecfc8532811ccb3a46a5c464`，stage前核对一致。保持0.2.3，离线locked构建仅app，关闭createUpdaterArtifacts；复制到本轮临时目录，ad-hoc签名验证通过。[构建日志](full-native-build.log)。工具链缺libLLVM导致剥离调试信息警告，build exit0，未改工具链。

1. 日用active0后原生Quit，保留退出前完整历史及revision：[日用基线](full-native-daily-before.json)。临时目录 `/tmp/biodl-full-native-3BLMzu`，通过open bundle设置独立profile，没有覆盖正式安装。
2. 原生“我的”输入新注册账号登录，显示真实试用会员。首次AX Unicode helper只发keydown导致输入状态异常，后改用真实粘贴并恢复剪贴板，登录成功；未把首次失败作为确认网络故障。诊断使用同bundle runtime一次公开GET200、一次授权测试账号POST200，未输出token或响应正文。
3. 本地服务仅监听127.0.0.1随机端口，确定性16MiB文件、HEAD/Range/ETag/206、限速。通过原生目录选择器选择本轮downloads，直链表单输入URL、检查大小，得到1文件16MB队列。[真实输入及目标目录](full-native-09-ready.png)、[队列](full-native-10-queued.png)。
4. 真实UI开始，aria2 8连接；[活动下载](full-native-12-active.png)。在4.8MB/29.9%点全部暂停，UI显示已暂停可续传、速度0：[暂停](full-native-13-paused.png)。随后恢复，再次暂停，原生Quit；进程检查确认本轮app/sidecar执行路径无残留。
5. 同profile重新open，任务恢复为已暂停：[恢复历史](full-native-16-restored.png)。会话内存身份已清空，通过原生表单重新登录同一账号：[重登](full-native-17-relogged.png)。再点恢复，见[恢复运行](full-native-20-progress-restart.png)。放开回环限速后完成：[已完成](full-native-21-completed.png)。
6. 最终16777216字节，SHA256 `341aacac661ccb210720bedaa9ead5d668fe5ea41a73532fc147c71e34040df1`，MD5 `e06888832b83d4f381e885edebd1d782`，与源逐项相同。[独立字节与Range记录](full-native-byte-verification.json)。源日志有非零Range，但多连接本来也会非零，不能仅凭数量声称所有请求均未重取；保留时间、offset及字节明细供核对。
7. 点完成项“校验MD5”，UI正确显示“已计算MD5，缺少参考值（未比对）”与本地摘要：[MD5原生结果](full-native-22-md5.png)。这是普通直链没有参考MD5时的准确状态，不伪造“官方MD5已匹配”；独立源摘要对比已通过。
8. 点完成项文件夹按钮，Finder新窗口downloads含qa-transfer.bin，[AX定位证据](full-native-finder-target.txt)。修复承诺打开parent，未要求选中文件；AppleScript读取窗口目标超时，而AX确认实际新窗口，超时记工具限制。
9. 测试账号原生退出，候选正常Quit；回环server已停止。

## 真实不足与边界

- **恢复历史0Bytes的UX不足：** 在恢复后很快再次暂停，持久化快照phase=connecting、percentage=null且缺receivedBytes；重开虽恢复任务和磁盘断点，但UI显示0Bytes/0%，让用户误以为进度丢失。不能因最终文件正确就声称该体验无问题。[退出后脱敏历史](full-native-after-quit-transfers.json)与[恢复界面](full-native-16-restored.png)证明此差距。
- 开始/恢复时曾出现“传输记录已更新，请刷新页面读取最新状态；服务端下载不会停止”toast；本轮单实例独立profile，实际传输仍完成。保留原证据，尚未定位产生该提示的revision竞争原因，不判定为网络/下载失败。
- 原生目录对话框受辅助器未释放按键影响，出现输入拼接和无法关闭子sheet；释放按键后成功。不是凭单次失败报产品目录选择bug。早期目录选择截图有系统侧栏，非主结果，不建议对外展示。
- 未测试真实公网大数据、掉电、磁盘拔出、三平台一致性、支付、注册验证码、退款、真实更新安装。暂停更新安全锁已有源码专项，本轮没有更新可用候选制品，因此不提升为原生PASS。
- 本轮真实网络账号和试用正常；只使用正常权限，不含任何测试transport修改。16MiB文件为本机合成源，不等于真实CNCB/ENA下载链全面验收。

## 最终IPC修复复验与清理

最终IPC SHA `7ee9db4afd362c413de2de6a143e56c3aefafc69407b7bb2932533b4f27ef293`，renderer/index未变。重新stage/build/sign后验证bundle IPC hash一致，[最终构建](full-native-final-ipc-build.log)、[最终包身份](full-native-final-identity.json)。完整16MiB链不重跑，变化仅固定错误消息IPC层。

**错误密码提示仍未通过：** 正常UI精确粘贴一次随机错误密码，仍显示“登录服务暂不可用，请稍后重试”，不是预期明确密码拒绝提示。[失败AX](full-native-final-rejected-ax.txt)。随后正确密码原生登录成功，[成功登录](full-native-final-login.png)，完成历史1条恢复，[完成历史](full-native-final-history.png)。没有再重复错误密码或猜测锁号。源码api-client的HTTP2xx success:false/error路径会丢失业务拒绝分类；尚未直接观测本次网络响应正文，不能把它写成已确认该次服务端contract。

另观察：先前本地MD5计算且无参考值的状态重开后回退为“快速检查通过（未做MD5）”，属于校验结果持久化/展示不足；不影响已独立验证的文件内容一致性。

已原生退出测试账号并正常Quit新候选，注销本轮临时bundle登记；恢复日用PID24956。保存完整[日用前](full-native-daily-before.json)、[日用后](full-native-daily-after.json)与[字段比较](full-native-daily-restore.json)：四历史集合相等、active0、version2不变，**只有revision改变**，本轮有完整前后依据。回环服务已停。临时目录待父确认后仅保留mode600凭据供Windows，不能称已全清理。

## 后续统一修复候选的真实结果（阶段记录）

后续候选已修复实际HTTP400拒绝的固定消息，原生一次错误密码显示“登录请求未被接受，请核对账号和密码后重试”，[AX证据](full-native-unified-rejected-ax.txt)；正常密码登录成功。旧16MiB文件重新校验后，磁盘verification立即成为computed，实际MD5摘要保留：[校验界面](full-native-unified-md5.png)、[脱敏磁盘历史](full-native-unified-completed-disk.json)。

新1MiB文件后台完成且独立摘要与源一致，[字节证据](full-native-unified-small-bytes.json)，但界面误显示已暂停0Bytes：[失败界面](full-native-unified-small-paused.png)。这是新增native recovery能力未同时调整实际loader识别live的回归：Tauri被按旧离线任务重新分配ID，后续completion不能匹配。初版测试用loader桩未捕获；换实际loadTransferHistory后红测真实复现，已交修复并测试实际completion事件、stale token、disk-only仍paused。不能将本阶段统一写成PASS。最终renderer冻结cdb8459a…，重新构建结果如下。

## 最终cdb候选成品复验与清理（完成）

最终renderer SHA `cdb8459a03c07efcc0fd18c4197205808cdfd81b558505f00aa574a28538f30d`，stage前匹配。重新离线build exit0、复制签名验证通过；[构建日志](full-native-projection-build.log)、[包内关键文件SHA](full-native-projection-identity.json)。执行文件SHA `4cfcfb6d0c087ab697dfe999eb587e81ce21015ef66ee0b6917196e522aa091a`。

- 真实正常账号登录；不再重复错误密码。沿用上轮已通过的固定HTTP400提示证据，不把它说成这轮重测。
- 全新URL/文件名qa-projection-final.bin，256KiB限速回环源。原生开始后显示**1下载中、0暂停**和aria2实时速度：[live界面](full-native-projection-live.png)。不刷新页面，等待自然完成后显示**0活动、3完成、0失败**：[自然完成](full-native-projection-natural-complete.png)。未观察本轮冲突冻结或旧错误toast；此前幽灵暂停投影问题修复通过。
- 新256KiB字节/MD5/SHA256与独立源完全一致：[字节验证](full-native-projection-bytes.json)、[请求记录](full-native-projection-requests.jsonl)。
- 原生点“校验未核验文件MD5”后三条均computed、各自本地摘要正确：[MD5界面](full-native-projection-md5.png)。立即读取磁盘确认三条computed，再正常Quit/reopen；完成记录数3、活动0、每条originalIndex/verification完全不变：[持久化比较](full-native-projection-persistence.json)、[重开原生界面](full-native-projection-persisted.png)。无需登录即可读本地历史，不代表可未授权新开下载。
- **版本覆盖边界：**完整16MiB暂停/恢复/正常退出重开/完成路径运行在前一主干候选；最终cdb候选真实跑的是新256KiB live→completed链与三条MD5跨重启持久化。三条记录包含此前投影失败包已后台完成的1MiB文件。不得合并说最终cdb重新完整跑过16MiB暂停链。

最终候选正常Quit，所有本轮回环服务已停止；临时app/profile/modules/downloads/helper已删除，LaunchServices同时清除/tmp与/private/tmp同一副本登记，正式登记保留。日用恢复PID87083、active0。[最终清理回执](full-native-cleanup.json)及[日用最终完整历史](full-native-cleanup-daily-after.json)证明四历史集合不变、version2不变，仅revision改变。本机验收结束时临时根曾仅保留credentials.json mode600、根700供Windows验收，没有留下测试应用、下载文件或服务器。

**最终凭据清理确认（2026-11-21）：**父会话确认Windows真实链已通过并退出登录；核对本机临时根realpath及其仅含mode600凭据文件后，已成功unlink该文件并rmdir删除临时根。现无待销毁凭据或本轮临时目录。此项依据父会话操作回执追加，本次文档更新未读取凭据、未再操作GUI或网络。生产QA账号保留，未擅自删除。
