# BioDownloader Lite 0.2.3 · Windows x64 验收

2026-11-21，Windows 11 x64（10.0.26200.0）。[Windows NSIS 安装包](../../../.evidence/release-0.2.3/out/BioDownloader-Lite-Setup-0.2.3-x64.exe) 共 37,817,081 字节。Windows 构建机与本地暂存副本的 SHA-256 相同。

```text
1ac6ad6101f2ea5a16397f831a7297b7fa92f6f4df28e43d43482829c856769b
```

## 构建与安装

Windows 构建前逐项核对了 147 份冻结输入。Tauri 2.12.6 使用 Rust 1.100.0 MSVC、Node.js 22.23.1、aria2 1.37.0 和 Axel 2.17.14 生成 x64 NSIS。安装后再次读取 118 份直接分发的资源，SHA-256 均与冻结清单一致，含 HRA、Study、CRR 及 QTrans 实现。Windows Authenticode 状态为 `NotSigned`。发布机生成的独立 Tauri 签名已用正式公钥校验，签名内的版本为 `0.2.3`。[冻结清单](source-manifest.json) · [机器可读回执](windows-acceptance.json)

在独立的 Windows 标准账号中，指定同一安装目录、Lite 数据目录和 WebView2 配置。安装 `0.2.2` 后，通过旧版原生历史接口写入一条构造的「已完成」记录，再重开旧版核对可见卡片。用正式 NSIS 原位覆盖并启动 `0.2.3` 后，侧栏、设置、PE ProductVersion 与该用户的卸载登记均显示 `0.2.3`。

升级前后均有 1 条已完成记录，活跃及失败数均为 0。任务编号 `23003`、保存路径、状态和文件长度 1,048,576 字节均一致。两次从磁盘读取文件的 SHA-256 均为 `acb53a30c059087f8f7b0206549f6e9f304672f5317d09efc15d9ad5de6ee4ef`。[旧版窗口](../../../.evidence/release-0.2.3/windows-qa/history-before.png) · [新版窗口](../../../.evidence/release-0.2.3/windows-qa/history-after.png)

另将正式 NSIS 安装到空目录，使用全新的 Lite 和 WebView2 配置。首次启动时侧栏与设置显示 `v0.2.3`，项目查询框可见，已完成、活跃、失败均为 0。退出后已用随包卸载器移除该安装。[首次启动回执](../../../.evidence/release-0.2.3/windows-qa/clean-window.json)

## 公开正式通道升级

在同一测试账号安装 `0.2.3-preview.1`，原生窗口读回之前的历史。保持「高级模式」关闭，在设置中点击「检查更新」，界面显示「可更新至正式版 0.2.3」。点击「下载更新并重启」后，正式通道的下载进度达到 37,817,081 字节，原生更新器进入安装阶段。旧进程退出，新进程从同一安装路径自动启动。

重启后，设置、侧栏、PE 和卸载登记均为 `0.2.3`。主程序 SHA-256 与手动安装的一致。已完成记录仍有 1 条，文件长度与 SHA-256 均与升级前一致。再次点击「检查更新」，界面显示「当前已是最新版本」。[更新器进度](../../../.evidence/release-0.2.3/windows-qa/official-update.json) · [重启后窗口](../../../.evidence/release-0.2.3/windows-qa/official-after.png)

## 真实窗口查询与入队

在已安装的 `0.2.3` 窗口输入编号、点击「查询项目」及相应的「加入队列」按钮。每次读取可见结果和加入的文件对象，操作止于队列。

| 编号 | 现场结果 |
|---|---|
| HRA006275 | 22 个 Run、44 个文件、6 页。自动、HTTPS、FTP 分别入队 44 个不同文件。逐一核对 Run 和文件名，22 个 R2 均指向各自文件。三次都保留 44 个 MD5。本次有 42 项取得精确大小，合计 1,073,028,297,283 字节。界面报告两条目录元数据读取提示，`HRR1476870_f1.fq.gz` 与 `HRR1476885_f1.fastq.gz` 大小待确认。 |
| HRA014809 | 显示「受控访问」和[官方申请入口](https://ngdc.cncb.ac.cn/gsa-human/request/HRA014809)。文件数与可用入队按钮数均为 0。 |
| CRR077958 | CNCB 列加入 `CRR077958.fastq.gz` 共 1 个文件，123,301,059 字节，MD5 为 `bba9ba189c3846fb0aa93e99b863a97b`。 |
| SRP318499 | 显示 PRJNA727404，精确列出 SRR14424777 至 SRR14424784。CNCB 列入队 8 个匹配的 SRA 文件。 |

表中 MD5 来自公开元数据。受控项目没有新增队列项，原有的公开项目队列保留。 [四项窗口操作记录](../../../.evidence/release-0.2.3/windows-qa/native-queries.json)

## 路由与边界样例

用安装包内的 Node.js 和模块运行三组两代互通样例。项目样例覆盖错配的 R2 FTP、受控申请、精确 Study、异源 Run 及缺行。CRR 的 8 个断言场景均通过。路由样例覆盖对象全路径、大小、MD5、空清单，以及显式协议与引擎选择。Windows 使用原实现执行合格自动候选的能力检测，返回 `no-client`，保留队列中的官方 HTTPS 地址。外部 QTrans / QUIC 执行范围为 Linux x86-64。[安装后复测详情](../../../.evidence/release-0.2.3/windows-qa/installed-check.json)

## 回收结果

临时 Windows 账号、操作系统用户配置、测试安装和构建目录已移除。验收进程与本轮计划任务均为 0，WebView2 调试端口已释放。[清理回执](../../../.evidence/release-0.2.3/windows-qa/cleanup.json)
