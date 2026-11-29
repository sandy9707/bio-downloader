# Task3 · HRA 上游拒绝终态整改（仅源码）

日期：2026-11-21。工作树：BioDownloader-Lite-Rebuild，版本字段仍为 0.2.3。本轮未打包、未发布、未改生产或 Pro 工作树；**不是成品已验证**。

## 契约与改动

依据[共享终态规则](../../../../BioDownloader-Shared/cases/2026-11-21-transfer/README.md#L30-L42)，明确 challenge、401/403、429/503 或 JSON 拒绝时，本次查询立即停止所有后续入口请求（包括 HEAD）、撤回累积候选、访问状态未知，并提供官方项目页与稍后重试指引。正常受控申请不是 provider refusal。

- [HRA 解析器](../../../src/main/hra-project.js)：统一识别拒绝响应；查询内终态异常清空 byRun，并携带 `providerBlocked:true`、`access:unknown`、空 `runs/files`、`projectUrl/officialUrl`、`retryable:true`。所有部分结果捕获边界立即传播终态，不能从 run、工作簿、manifest、目录绕行恢复。
- [CNCB transport](../../../src/main/cncb-source.js)：仅增加 `cf-mitigated: challenge` 明确验证头处理，非字符串响应异常保留 response，供 HRA 判断 JSON/Buffer 拒绝。没有改冷却存储、串行 lane、重试策略。HTTP 200 携带 `www-authenticate` 广告本身**不判拒绝**，有反例测试。
- [扩展离线测试](../../../scripts/check-hra-provider-stop.js)：13 个阶段（项目、网络失败后的 catalogue、分页1/2、Run详情1/2、workbook、archive、manifest、目录1/2、HEAD1/2），逐阶段覆盖 challenge、401/403/429/503、JSON对象/文本/Buffer/嵌套拒绝；另覆实际 createCncbPage 项目/HEAD路径。断言指定拒绝确实抵达、后续请求为零、终态及空候选/官方页/重试。第二分页/详情/目录/HEAD验证先累积数据后撤回。

## 红 → 绿（不同数量不得混记）

| 回放 | 整改前 | 整改后 |
|---|---|---|
| 未修改的共享 provider-stop | 父会话归档 **0/7、exit 1**，[before](provider-stop-before.json) | **7/7、exit 0**，[after](provider-stop-after.json) |
| 第一版扩展矩阵 | **0/114、exit 1**，[before](provider-expanded-before.json) | 同批114项全部通过；后追加9个catalogue与3个真实transport HEAD，共 **126/126、exit 0**，[after](provider-expanded-after.json) |
| check-hra-project | 原测试有明确与新契约冲突的期待，见下一节 | **exit 0** |
| check-project-study-hra | 本轮初跑 **3/4、exit 1**，VM缺 currentDownloadType；与解析器拒绝无关 | UI owner同步其fixture后，本轮重跑 **4/4、exit 0**；Task3未修改该文件 |
| CNCB source / native / shared-page / persistent-lane | — | 各 **exit 0** |
| CNCB write-failure | — | **exit 0**，含隔离子进程默认路径；工具输出有预期403/503/429诊断，并非失败 |

[回归输出和源码 SHA-256](provider-regression.txt)。全部为本地合成注入/本地 fixture；没有 `--live`、没有公网大数据请求。最终扩展还验证正常开放21文件、下一次新查询不受上次终态污染、200认证广告非拒绝。

## 旧测试的明确修订

仅改 [check-hra-project](../../../scripts/check-hra-project.js)，未修改共享7项或放宽断言：

1. 项目 challenge 后继续 catalogue 的期待改为 `HRA_VERIFICATION_REQUIRED`、unknown、单请求即止；另增加普通网络失败仍可读取 catalogue 的正例。
2. workbook/manifest/index 原先使用 challenge 模拟可恢复缺页，改为普通临时网络异常，仍保留原文件名、逐协议、摘要、精确大小断言。这样继续覆盖合法降级，不把明确拒绝当普通网络故障。
3. Run403 原先返回 partial 空文件改为拒绝终态；仍验证不进入 archive。
4. HEAD429 原先保留两份候选改为拒绝终态及空文件，仍验证只发一次 HEAD。

## 上层衔接与剩余边界

- 只读核对 [main HRA IPC](../../../main.js#L1322-L1350)：`hraEvidence.begin` 先撤回该项目旧证据，成功后才 recordEvidence；异常直接传播。Task3未改 main。
- 只读核对 [renderer错误分支](../../../renderer.js#L777-L782)：显示异常 message，HRA 根据原编号展示官方项目页。message 已含“稍后重试”。已有手动排队任务不由解析器删除；本契约撤回的是本次查询候选及查询证据，不擅自删除用户既有队列。
- Electron IPC不保证保留 Error 自定义字段；目前解析器字段契约和源码VM回归通过，官方链接已有独立UI路径。未进行新安装包/原生窗口端到端异常展示测试；不能把字段序列化或安装包行为宣称已验。
- 普通超时、404、格式缺项、目录网络故障仍按既有 partial/warnings 路径处理；受控项目仍只返回申请入口。不使用 providerBlocked 吞并所有网络故障。
- 503延续原实现限流/不可用处理并作为本次终态；网络临时失败与明确HTTP拒绝分开。拒绝识别覆盖已知状态和标准 JSON envelope；未知供应商自定义拒绝表达仍需新增独立fixture，不宣称识别所有未来协议。
- 共享文件、发布文档状态更新交父会话处理；Task3未写共享目录、renderer/index/Tauri、Pro或生产。

## 复跑

```sh
export NODE_PATH="$PWD/desktop-tauri/src-tauri/resources/app/node_modules"
node ../BioDownloader-Shared/cases/2026-11-21-transfer/provider-stop.cjs lite "$PWD" --json
node scripts/check-hra-provider-stop.js
node scripts/check-hra-project.js
node scripts/check-project-study-hra.js
node scripts/check-cncb-source.js
node scripts/check-cncb-native.js
node scripts/check-cncb-shared-page.js
node scripts/check-cncb-persistent-lane.js
node scripts/check-cncb-write-failure.js
```
