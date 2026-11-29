# Windows 140：真实 curl worker loopback（2026-11-22）

## 结论

在 THEY / `they\we` 上运行冻结源码的真实 curl loopback：**24/24 通过，0 fail / cancel / skip**，耗时 8504.6463 ms，退出码 0。不是 Windows Tauri 整包验收；未构建、发布、安装、启动日用或操作原生 GUI。Windows TLS suite 未执行，不能据 HTTP 回环结果声称 Windows TLS 已验收。

- 入口：`ssh -oBatchMode=yes -oStrictHostKeyChecking=yes -oConnectTimeout=8 WE@192.168.50.140`。
- Node：`C:\Users\we\nodejs\node.exe`，v22.23.1。
- curl：`C:\WINDOWS\System32\curl.exe`，8.19.0，Schannel / zlib 1.3.1；未覆盖 BIODL_TEST_CURL，实际验证 Windows 默认选择路径。
- 只读依赖：绝对 `NODE_PATH=C:\Users\we\BioLiteQA-Tauri\runtime020\app\node_modules`；axios 1.18.1、proper-lockfile 4.1.2，require.resolve 已核验。根缓存 node_modules 无这两个包，改用已存在 runtime020/app 缓存；未安装依赖或复制账号。
- 本轮唯一远端根：`C:\Users\we\AppData\Local\Temp\biodl-curl-20261122-2037-8f5c2a`。TEMP/TMP 均指向其 tmp，全部 fixture 临时目录位于本轮根内。

## 冻结与复制

仅复制 native-transfer 的 5 个模块、native-download.js、native-transfer-worker.js、download-diagnostics.js 和 loopback test 共 9 文件。逐文件本地 size/SHA256、远端 Get-FileHash 比较，均一致，详见 [manifest](<windows140-2037-manifest.json>)。

首次复制已捕获父会话最终冻结的 **24 项版**，不是最初读到的 21 项版；父会话确认 hash 一致后明确无需重复复制测试。

- curl-range.js SHA256：`763e7278f2c9437c111f2c7c0c1f994f878846ca3b72c5bb173decaff5985014`
- curl-range-loopback.test.cjs SHA256：`f70f24a17e1e1b99cb3f0abc19599bc992deff3a7ef22b1be5c3fa7c37e3ce10`

## 实测覆盖

完整字节/持久绑定、短体缺口 If-Match 续传、无 headers 重置与 header-timeout 有界重试、10 次尝试上限、curl timeout28 合法前缀恢复、200/Range/编码/版本/403/429/weak ETag/长度/超体/total/redirect 反例、暂停等待 child close/lease 释放、跳过已提交块、worker 真暂停与恢复、journal fail-closed、绝对二进制与 proxy 策略、损坏重 hash 与 no-clobber 均通过。未降低断言、未 skip 整个 test。原测试已有 Windows 不执行 symlink 分支，保持原样。

[完整 stdout](<windows140-2037-tests.stdout.txt>) · [stderr](<windows140-2037-tests.stderr.txt>)

## 独立实际 size/hash 与子进程证据

另传仅本轮证据脚本 [observe](<windows140-2037-observe.cjs>)，直接调用真实 startNativeDownload worker，经 127.0.0.1 自造 196941 字节响应，4 connections 暂停后恢复；没有改产品源码或原 test。

- 暂停返回：state=paused，liveChildren=0。
- 完成输出实际 size：**196941 bytes**。
- 实际及预期 SHA256：`5ad87ba7cba7a78f6294fa00a22f0775fb6c23a0557afec9f34181bd4c69e170`；deepEqual 全量字节也通过。
- 11 个 spawned child PID 均收到 closed；完成 liveChildren=0。
- 清理前再按这 11 个 PID 查 Windows OS 进程：0 存活；本轮路径对应 node.exe：0。

[观测 stdout](<windows140-2037-observed.stdout.txt>)

## 清理与保护

删除前 Resolve-Path 严格等于上列绝对目录，并检查根与子项均非 reparse point；仅 Remove-Item -LiteralPath 本轮根。删除后 Test-Path=False。证据已先保存在本机本目录。[清理 stdout](<windows140-2037-cleanup.stdout.txt>)

只读预检发现日用 BioDownloader / Node 原有进程；未结束或改动它们，未读取用户任务/账号/profile。产品源零修改，所有本机新增均在本证据目录。初期只读目录探测有一次不存在 .pnpm 路径导致 PowerShell exit1，后改准确 runtime020/app 路径验证；不是产品测试失败。Windows 本轮未见 timeout 或权限断言差异。
