# BioDownloader Lite 0.2.3 正式版验收

2026-11-21。上一正式版为 0.2.2，上一预览版为 0.2.3-preview.1。本次从含 HRA、SRP、原生 GSA 与 QTrans 改动的 0.2.3 工作树构建。桌面和 Linux 的源码文件摘要分别记录在[冻结清单](source-manifest.json)中。

## 桌面安装与升级

| 用户操作 | 安装版结果 |
|---|---|
| Mac ARM64 从 DMG 安装 | 核对应用标识、版本和代码签名。DMG 内应用与签名升级归档的 3,220 个文件内容一致。原生窗口可通过首次指引进入设置，看到检查更新和高级模式。[制品](mac-artifact.json) · [窗口](mac-native-ui.json) |
| Mac 从旧正式版和预览版升级 | 对两个旧版的独立安装分别安装生产密钥签名的 0.2.3。各自保留一条由旧版历史接口写入的 1 MiB 本地样例。随后使用日用 0.2.2 的设置连接公网正式通道，自动重启为 0.2.3，原传输记录一致。系统登记指向日用安装。[两条升级回放](mac-upgrades.json) · [公网升级](mac-live-upgrade.json) |
| Windows x64 安装并升级 | Windows 11 标准用户从 0.2.2 同路径覆盖安装 0.2.3，原窗口中的已完成卡片、文件大小与摘要一致。另从 0.2.3-preview.1 的标准模式点击「检查更新 → 下载更新并重启」，实收 37,817,081 字节。安装后显示 0.2.3，再查提示已是最新版。桌面更新使用 Tauri 分离签名，Windows 独立 EXE 的 Authenticode 状态为 NotSigned。[Windows 验收](windows-acceptance.md) · [正式清单](updater-manifest.json) |

## Linux 安装与升级

Linux amd64 正式 DEB 共 40,468,524 字节，SHA-256 为 `93cc13949eb8feb123bde59b5979c40c3abb2efb9a4fb86eb64227bdf0321241`。在 Ubuntu 22.04.5（glibc 2.35）和 Debian 12（glibc 2.36）的官方用户空间中启动 CLI 和 Web。两个环境都使用包内引擎，各自通过 aria2 和 Axel 的 1 MiB 下载，四份文件摘要一致。

在 Debian 13 的隔离安装中，覆盖原 0.2.2 解包目录、通过 dpkg 从 0.2.3-preview.1 升级，两种方式都保留同一条历史任务。按清单逐一核对 DEB 与安装目录中的 125 份产品输入。在安装目录用包内运行时回放十类队列、恢复、文件保护与最终校验操作，全部通过。[Linux 验收](linux-acceptance.md) · [十类操作回执](../../../.evidence/release-0.2.3/linux-qa/transfer.json)

## 项目和文件操作

- Windows 安装版原生窗口从 HRA006275 列出 22 个 Run、44 个文件，按自动、HTTPS、FTP 分别加入 44 个不同文件。22 个 R2 的选中地址均与自己的文件名一致。44 个文件有 MD5，42 个文件当次取得精确大小，其余两项显示来源读取提示。HRA014809 显示官方申请入口和零个文件。SRP318499 仅列出 PRJNA727404 下 SRR14424777 至 SRR14424784，并从选中来源将八个 Run 入队。[Windows 实测](windows-acceptance.json)
- Mac 安装版在线查到同样的公开/受控及 Study 结果。44 个公开文件各有与所属 Run 和文件名一致的 HTTPS、FTP 及 MD5。Mac 正式包和 Windows 正式包的模块均通过三组共享回放。Mac 对新增参考工作簿的 CRR 回放通过 9/9。Windows 窗口将一个来自 CRA002032 的 CRR077958.fastq.gz 入队，大小为 123,301,059 字节。[Mac 在线查询](mac-live-projects.json) · [包内模块](mac-installed-replay.json) · [CRR 扩展回放](mac-crr-reference.json)

查询遇到上游限流、拒绝或验证时，Lite 可能保留先前已取得的部分链接。差异记录包含七个离线场景。受控项目的正常查询已另外用真实安装包复测。[上游拒绝行为记录](../../../../BioDownloader-Shared/cases/2026-11-21-transfer/README.md)

[版本说明](release-notes.md) · [四种分发渠道与制品摘要](release-manifest.json) · [官网下载](https://biodown.ye.aimeals.cn/download) · [Windows 和 Mac 正式更新通道](https://biodown.ye.aimeals.cn/downloads/lite/tauri/stable/latest.json)
