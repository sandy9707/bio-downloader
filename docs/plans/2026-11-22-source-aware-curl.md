# Source-aware BioDownloader curl Implementation Plan

**Goal:** 保留前序可靠性/HRA首表改动及BioDownloader名称，GSA/GSA-Human HTTPS默认专用curl分段下载；其他来源保留既有策略，设置覆盖全部支持来源且尊重显式配置。

**Architecture:** 不照抄项目脚本。复用既有native worker、强ETag/精确Range、journal/锁/最终校验，加入curl分段transport与合法部分响应缺口续接。来源分类来自实际URL而非UI标签，统一配置/任务/断点/自动QTrans与recovery优先级。保留既有协议设置并向下扩展来源配置，不重做工作台。

**Tech Stack:** Node worker_threads/child_process、系统/包内curl、原renderer DOM、Tauri sidecar、真实loopback fixtures。

## 证据与限制

用户指定OpenCode ses_e028bcc6effeNsX0FPDlONDET1，只读SQLite按id查证；该会话实际HRA006275，HIA无记录，不能声明HIA独立库。历史24文件×16lane/4MiB块，每块curl fork，断流保留前缀后补缺口。长窗口约19.945MB/s及恢复后15.747MB/s，但全量仅645.99GB/1096.95GB、10/44完成；不能宣称全库MD5通过或curl普遍快于aria。NAS高并发不是客户端无条件默认。项目脚本缺文件级version、恢复hash、锁/取消等通用保障，不照搬。

## Task 1 来源与配置契约

Files: src/main/download-engines.js，新增shared/download-engine-policy.js，scripts/check-source-engine-policy.js。

1. 红测真实URL分类GSA-Human/GSA/CNCB mirror/ENA/NCBI-AWS/DDBJ/普通协议，伪标签/相似host不命中。
2. 明确优先级：磁盘合法断点绑定引擎及transport > 显式任务选择 > 按来源显式配置 > 新来源默认 > 现有协议默认；既有显式bio配置如何继承必须可说明，不把写回的默认值冒当用户意图。
3. 默认GSA HTTPS选择native名称下curl transport，其他默认输出与旧函数逐项一致；FTP/SFTP/FTPS保留原协议路径，不假称支持HTTPS Range。
4. main自动QTrans/recovery不得覆盖明确来源/任务选择。旧native/aria断点不跨实现强迁，混合断点继续拒绝。
5. 跑选择/配置持久化/迁移红绿，不自动commit。

## Task 2 安全curl Range transport

Files: 新src/main/native-transfer/curl-range.js，src/main/native-transfer/index.js，src/main/native-transfer-worker.js，src/main/native-download.js；tests独立新增。

1. 红测真实本地HTTP+真实curl：并发分段、HTTP206、range总长/起止、强ETag、identity、200忽略Range、短体、超体、源变、403429、取消与子进程退出。
2. curl参数以argv spawn，无shell，无curlrc/netrc/隐式代理/TLS绕过；有界headers/body/stderr，禁止协议降级；平台路径从现有resolveToolBinary传worker。
3. 对网络中断的有效partial，在同一文件强validator绑定下只请求余段；commit须完整块且hash/flush/journal顺序正确；暂停后已commit不重下。禁止预分配大小等于有效进度。
4. curl children全部纳入pause/error清理并await close后释放lease，源403/429不以更多并发绕过。
5. 复用native安全边界而非复制脚本24×16、无限重试、SMB永久错误重试。SMB瞬态写/flush若后续实现有界重试，必须守住durable-before-journal，不误报完成。本轮实际保持现有sync失败保断点/报错，未移植SMB重试层、未做真实SMB盘测试，不将其计作已实现。

## Task 3 主流程与设置界面

Files: main.js、renderer.js、index.html，必要web同步由现有脚本；tests对应实际函数与IPC。

1. 保留原engine-http/bio/ftp/sftp/ftps，修正假默认文案；下面新增当前支持各来源行，原BioDownloader名称不换，说明GSA内部curl分段。
2. 主机校验schema/非法配置，renderer保存不丢其他设置；恢复默认限定来源，不覆盖别的账户/设置。
3. source策略和实际main路由都用同契约；状态显示有效engine/transport与并发，不以设置值冒实际连接数。
4. 重跑昨日HRA首表tag/真实IPC/MD5 enrichment，队列追加、token代际、暂停历史与文件完整性。

## Task 4 验证与交付边界

1. Mac loopback实际curl完整文件、pause/restart/restore/hash、错误反例、进度主机投影。
2. Windows140隔离相同真实curl链，已有正式任务不动；Linux延期。
3. 设置渲染按原样式核查，源码/浏览器/原生证据分别报告；先读impeccable craft-floor再UI edits。
4. 真实公网性能仅有界样例/必要授权，不启动历史TB下载、不碰NAS原任务、不发布或覆盖日用。
5. 更新共享契约Lite/Pro分别记状态，Pro本轮未改。保存精确测试/摘要与残留限制。

## 当前基线保护

工作树大量既有修改，不reset、不clean、不用HEAD替代当前。2026-11-22开始renderer SHA8ce7c8f4036ae14263a0835a1963824fc1f73ff29152750ec79794f1fee1bce4、main82607d9ec8db56af491dcd5c11b6f09241a5190c56306adc5b47d033de8fff26。用户已授权沿方向实施，无需再询问执行模式；复杂模块先明确接口和红测试再并行写。
