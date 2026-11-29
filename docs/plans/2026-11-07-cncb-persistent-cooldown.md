# CNCB Persistent Cooldown Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.
> 本会话没有提供该子技能；以上为模板提示，不代表可调用或扩大授权。可在现有会话逐项实现并核验；本项目禁止提交、打包、发布，不执行模板中的commit步骤。

**Goal:** 让同一Lite profile在进程重启后仍遵守已收到的CNCB限流截止时间，不新增下载队列或后台服务。

**Architecture:** 沿用原start-download任务池、direct-source-policy租约及cncb-source发现串行lane。新增独立的profile冷却存储，不使用可被Web save-settings覆盖的通用设置；启动只初始化存储路径，实际查询或租约申请时懒读，收到明确429/503时同步持久化截止。发现与传输先保持独立scope，不声称全站/多进程协调。

**Tech Stack:** 原Node/Electron、fs、path、现有retry-after解析与离线/回环测试；无新npm依赖。

---

## 已查证约束

- `src/main/lite-profile.js`在打开数据前决定独立userData；不能回查Pro目录。
- `main.js` getSettings/saveSettings是普通JSON读改写，且save-settings向Web公开，不适合作为限流状态信任边界。
- `src/main/direct-source-policy.js`仅两个官方文件域名共用任务lease；`src/main/cncb-source.js`只管理发现请求。两者现各自进程内deadline，重启丢失。
- `src/main/retry-after.js`已严格解析和验证安全日期；持久文件不保存原URL、凭据、响应正文。

## 数据与失败契约（实现前固定）

建议文件`cncb-cooldowns.json`，版本1，固定scope而非任意host键：

```json
{"version":1,"discoveryUntil":0,"transferUntil":0}
```

- deadline只接受非负安全整数且在JS日期范围内；scope未知/版本不符/超过4KiB/非普通文件拒绝。
- 缺失文件视为无冷却；过期有效值等同0。损坏或读写权限错误不能静默当无冷却：仅阻止CNCB相关新请求并返回明确本地状态错误，其他来源继续；不自动删除损坏文件或触发网络恢复。
- 更新取同scope已存值和新值的max，不让较短响应提前解除；不因普通查询不断刷新deadline。
- 写入同目录随机临时文件、flush后rename，再按平台支持同步目录；清理只针对本次临时文件。沿用现有原子文件思路，不覆盖通用设置/传输历史。
- 不宣称多进程原子max合并。此阶段仅验证单写者重启；多进程需要独立锁设计，否则明确限制，禁止拿任务文件锁冒充profile锁。
- 时钟为绝对UTC毫秒；系统时钟回拨会延长等待，不自行猜测或提前解除。

### Task 1: 独立存储与故障测试

**Files:** Create `src/main/cncb-cooldown-store.js`; Create `scripts/check-cncb-cooldown-store.js`.

1. 先写失败测试：临时目录缺失→0；记录transferUntil后新子进程读取相同值；discovery独立；较短更新不缩短；过期不阻止。
2. 运行`node scripts/check-cncb-cooldown-store.js`，预期因模块未实现失败。
3. 最小API：`createCooldownStore({directory, now})`返回`read(scope)`与`extend(scope, deadline)`；限定scope，异常不静默吞掉。只依赖fs/path/crypto。
4. 加坏JSON、未知版本、过大文件、符号链接、EACCES/ENOSPC注入，断言报明确错误、不改原文件、不留本次临时文件。Windows权限测试用注入而非假定chmod有效。
5. 专项exit0后记录证据，不提交。

### Task 2: 原lease接入

**Files:** Modify `src/main/direct-source-policy.js`; Test `scripts/check-direct-source-policy.js`.

1. 为createTransferLane增加可选store依赖；省略时继续纯内存测试，不在模块require时访问磁盘。
2. CNCB acquire在发放lease前读取持久deadline；其他源不读store。
3. recordThrottle先持久化max截止再释放原任务；落盘失败明确阻止后续CNCB，而不是仅console.warn后继续。
4. 测试两实例同一store模拟重启，截止前零lease、恰到截止放行，等待取消仍null，其他源不受损坏store影响。

### Task 3: 原文件发现接入和启动配置

**Files:** Modify `src/main/cncb-source.js`, `main.js`; Test `scripts/check-cncb-source.js`.

1. 显式注入discovery scope，不复用transfer deadline冒充全站策略。
2. 在Lite userData已确定后配置store；不向settings/renderer暴露写截止接口，不创建定时器、LaunchAgent或网络探测。
3. 保持原返回rate_limited语义，持久错误与源站限流区分；新增坏store时零GET断言。
4. 两个子进程使用同临时profile验证发现冷却重启保持；生产profile字节不读不写。

### Task 4: 主IPC隔离验收与默认回归

**Files:** Modify `scripts/check-source-lane-app.js`, `package.json`, `docs/LITE_REBUILD_STATUS.md`.

1. 真实回环503记录持久transfer冷却，进程退出后新进程申请CNCB策略映射任务：截止前零HTTP请求，等待取消可结束；测试时钟到期后完整字节通过。
2. 记录与读取过程中故障均不能误完成、不能覆盖原件；其他ENA/AWS策略fixture不受影响。
3. 将存储专项加入默认test，运行既有NODE_PATH下npm test并收齐最终退出码。原Electron关键按钮/完整32MiB下载另验。
4. 更新证据边界：单profile重启验证≠多进程/公网/全站协调。无安装、打包、提交、Tag、上传、发布。

## 当前状态

仅方案，尚未实现持久存储。下一步从Task 1失败测试开始，不重复已通过的纯解析边界。
