# Task 1 后台可靠性整改 · 源码验证

2026-11-21，macOS arm64，Node.js v26.8.1。仅修改当前 dirty 工作树，不提交、不发版、不启动 GUI/生产服务、不操作日用安装、真实账号或客户任务。已读项目 AGENTS、共享 README/传输共同契约、functional-review 与真实 IPC 复现脚本。共享文档由父会话统一维护。

## 实际文件

- 产品：[main.js](../../../main.js)：已有同大小文件的证据门槛、已有预期 MD5 强制验证、逐 worker 释放 ID、旧批次 owner fencing、冲突错误码。
- 新专项：[check-review-reliability.js](../../../scripts/check-review-reliability.js)。实际加载当前工作树 main、真实 IPC、真实 native workers，临时独立 profile、随机合成身份、回环 HTTP；不绕过身份层。另有清楚标注的 VM 调度时序 seam。
- 经父会话补充授权适配旧 fixture：[check-download-integrity.js](../../../scripts/check-download-integrity.js)、[check-batch-start.js](../../../scripts/check-batch-start.js)。保留原场景断言；成功已有文件补正确 MD5，另明确无证据冲突并保护原字节。
- 未改 [download-files.js](../../../src/main/download-files.js)。未改 renderer/index/Tauri/HRA、共享文档及其他会话修改。

## 红测试与实际修复

[修复前日志](backend-remediation-results/red.log)，退出码 **1**，四项失败：

1. WRONG/RIGHT 同为5字节，明确给 RIGHT 的 MD5，旧逻辑 completed 后磁盘仍为 WRONG。
2. 无 MD5、无可信来源绑定，同名同大小仍 completed。
3. 正确 MD5 的已有文件在默认关闭深校验时仅 quick-checked。
4. 并发2、三文件，queued 排队暂停并终结、slow 仍活跃；恢复返回 resumed:false，同 ID 重提抛“任务编号已被活动批次占用”。

### 已有文件

- 只有已有文件跳过路径改变。存在预期 MD5 时，不受默认 deepIntegrityCheck 开关影响，全文验证。
- MD5 不匹配复用原有保护式重下：原件及旁文件保留到同目录 `.biodl-replaced`，新文件传输后继续全文校验。专项实测目标变为 RIGHT、backupPath 原字节仍 WRONG、最终 verified。
- 无预期 MD5 且没有 bioGuard 的已有文件，返回 failed / `EXISTING_FILE_CONFLICT`，提示改名或换目录；原件不动、不发下载请求、不伪装 completed。
- 有 bioGuard 不是自动成功：仍必须真正执行原有 `bioGuard.verify({existing:true})`，核对源代际与远端/本地抽样，失败不能 completed。抽样报告仍 `fullContentVerified:false`，不能称全文哈希已验。
- 没有把历史 `.biodl-verification.json` 的 URL 记录单独当成当前字节的充分证据；该记录没有绑定当前 inode/mtime/内容，因此无新摘要或源证据时宁可明确冲突。
- 新下载的默认可选 MD5/快速检查行为未扩大修改；本任务解决“已有文件错误跳过”，不是取消全局性能选项。

### ID 与旧 worker

- ID 只在任务全部 finalizer、文件与来源 lease 释放后逐任务退休，不等整批结束。活跃/原地暂停 worker 仍持 ID，重复提交仍拒绝。
- 以该批次 `sendStatus` 闭包作不可混淆的 owner；旧 batch finish 只清自身仍拥有的 ID。旧 cancelAll 跳过已重分配的 ID，旧 status/progress 不进入新代。
- 真实 IPC：queued 恢复仅一条 completed；同 ID 再启动 held native 任务，旧 sibling 取消触发旧 batch finish 后，新任务重复提交仍被拒、pause/resume 仍可控；新任务取消后同 ID 可再次完成。
- 补充 VM 只用于可确定性注入旧 cancel/迟到消息：执行原 main status+pool 源码，旧 worker 结束后重分配 ID，调用旧 cancel、旧 status、再结束旧 sibling。新 owner、暂停标记、ID锁保持，替代 worker 的 cancel/wake 次数为0。此项不冒称真实 worker 迟到事件端到端验收。

## 命令与退出码

工作目录为当前 Lite Rebuild 仓库。全部使用已有依赖，不安装 npm 包：

```sh
export NODE_PATH="$PWD/desktop-tauri/src-tauri/resources/app/node_modules"
node scripts/check-review-reliability.js
node scripts/check-transfer-resume.js
node scripts/check-lite-transfer-control-owner.js
node scripts/check-download-integrity.js
node scripts/check-batch-start.js
node scripts/check-bio-transfer-guard.js
node scripts/check-batch-send-status-generation.js
node scripts/check-transfer-control-generation.js
node --check main.js
node --check scripts/check-review-reliability.js
```

| 命令 | 最后退出码 | 结果/日志 |
|---|---:|---|
| check-review-reliability | 0 | [5项 PASS，外网审计0、TEMP_CLEANED](backend-remediation-results/check-review-reliability.log) |
| check-transfer-resume | 1 | [VM缺 currentQueue](backend-remediation-results/check-transfer-resume.log)，父会话负责适配 UI 新依赖，并另补复测记录 |
| check-lite-transfer-control-owner | 0 | [身份与控制归属](backend-remediation-results/check-lite-transfer-control-owner.log) |
| check-download-integrity | 0 | [完整性/保护/暂停取消](backend-remediation-results/check-download-integrity.log) |
| check-batch-start | 0 | [批次、磁盘空间、中转交付](backend-remediation-results/check-batch-start.log) |
| check-bio-transfer-guard | 0 | [源代际/范围/抽样保护](backend-remediation-results/check-bio-transfer-guard.log) |
| check-batch-send-status-generation | 0 | [旧代迟到状态](backend-remediation-results/check-batch-send-status-generation.log) |
| check-transfer-control-generation | 0 | [控制代际](backend-remediation-results/check-transfer-control-generation.log) |
| 两项 node --check | 0 | 无语法错误 |

早期运行故障均已调查，不计作产品红证据：首次未设 NODE_PATH 报缺 axios（1）；第二次 fixture 把默认 undefined 与 false 严格比较（1），改为 Boolean；首次修后专项等待不存在的 native `transferring` phase 超时（1），改为真实 receivedBytes 进度。旧 integrity/batch-start fixture 与新安全契约冲突各失败一次（1），经父授权补摘要/冲突断言后通过。最终六项串行 suite 总退出1只由 transfer-resume 的 VM依赖问题导致，未吞失败。

## 边界与剩余风险

- 仅源码验证，不代表 0.2.3 已安装包修复、不填发布版本。无成品窗口、Rust桥接、Windows/Linux新包验收。
- 已有巨大文件的 MD5 将增加磁盘读取耗时，但比错误跳过安全；可沿原校验暂停/取消控制。无证据旧文件需用户改名/换目录，不自动信任旧 sidecar 或覆盖。
- 保护源抽样不是全文 MD5 的替代声明；没有官方摘要时保留原既有能力边界。
- 真实外部服务器、断网/电源事件以及跨进程写入不在本回环专项覆盖范围。
- 父会话需合并 UI fixture 适配后再跑集成，维护共享规则并按授权决定后续候选验收；本报告未把历史 0.2.3 审查失败改写为通过。
