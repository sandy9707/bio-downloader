# BioDownloader Lite 0.2.3 · Linux amd64 验收

2026-11-21，修订后的 DEB 通过安装、任务保留、项目查询与入队、可选 QTrans 路由和最低支持发行版下载验收。包大小 **40,468,524 字节**。Debian 13 构建端与本地暂存副本的 SHA-256 一致。另有一项已知缺口涉及上游拒绝访问后的处理，见下文。[正式 DEB](../../../.evidence/release-0.2.3/out/biodownloader-lite_0.2.3_amd64.deb) · [机器可读回执](linux-acceptance.json)

```text
93cc13949eb8feb123bde59b5979c40c3abb2efb9a4fb86eb64227bdf0321241
```

## 安装与旧任务

在 Debian 13 amd64 容器以普通用户运行，每条路径使用独立安装根和 Lite 配置。先在旧版的本机 Web 接口下载一个 1 MiB 文件，检查已完成列表，再关闭进程、原位升级，重新启动 CLI 和 Web 读取历史。

| 旧版 → 0.2.3 | 安装路径 | 升级结果 |
|---|---|---|
| 0.2.3-preview.1 → 正式 | 在私有 dpkg 数据库中依次执行两次 `dpkg -i` | 登记从 `install ok installed 0.2.3~preview.1` 更新为 `install ok installed 0.2.3`。CLI 与 Web 都显示 `0.2.3`。 |
| 0.2.2 → 正式 | 用 `dpkg-deb -x` 将两个原包依次解到同一目录 | CLI 与 Web 都显示 `0.2.3`。另一次独立尝试中，dpkg 1.22.22 在安装原 0.2.2 时拒绝其 PAX 扩展头。 |

两次升级均保留原配置内的 1 条已完成任务，编号 `230023`，历史修订号、文件名、状态和字节数一致。四次从磁盘读取原文件，SHA-256 均为 `fbbab289f7f94b25736c58be46a994c441fd02552cc6022352e3d86d2fab7c83`。升级后两条路径都选中包内 aria2 1.37.0。[dpkg 升级回执](../../../.evidence/release-0.2.3/linux-qa/dpkg-qa.json) · [覆盖升级回执](../../../.evidence/release-0.2.3/linux-qa/extract-qa.json) · [原包错误](../../../.evidence/release-0.2.3/linux-qa/original-dpkg-error.txt)

## 下载引擎与系统兼容

撤回的首件 SHA-256 为 `fd35fb59b51235556638e6292b8b9532819952f0f53b3efd9a0fd3e19cd312f7`。其缓存的 libxml2 需要 Debian 13 缺少的 ICU 74，libaria2 还需要 glibc 2.38 和 GLIBCXX 3.4.32。原回归调用到了系统 aria2，掩盖了包内引擎的链接错误。

修订包用未修改的上游 aria2 1.37.0 源码编译。启动脚本显式使用私有 musl 加载器、库目录和 CA 证书。包内随附上游源码、构建参数、依赖版本、许可和来源。包中 40 份引擎文件全数与清单匹配。Node.js v20.18.3、Axel 2.17.11 和 2,019 份运行依赖条目与预览包逐字节相同。125 份冻结源码在构建输入、生成的 DEB 和 dpkg 安装树上均通过 SHA-256 核对。[冻结清单](source-manifest.json) · [成品核对](../../../.evidence/release-0.2.3/linux-qa/final-package-qa.json) · [引擎来源](../../../.evidence/release-0.2.3/linux-qa/sources.json) · [引擎文件清单](../../../.evidence/release-0.2.3/linux-qa/aria2-manifest.json)

在官方 amd64 用户空间中解开同一 DEB，运行包内 CLI 和 Web。两套系统均无系统 aria2 或 Axel。通过 Web IPC 分别指定两个引擎，下载 1,048,576 字节的回环文件。包内 aria2 也完成了 TLS 1.3 验证。默认信任库拒绝本轮自签证书，加入测试 CA 后完整下载。六份落盘文件的 SHA-256 均与上文参考文件一致。

| 官方用户空间 | glibc | CLI / Web | HTTP 回环 | HTTPS 回环 |
|---|---|---|---|---|
| Ubuntu 22.04.5 LTS | 2.35 | 0.2.3 / 0.2.3 | 包内 aria2、Axel 各完成 1 项 | 包内 aria2 完成 1 项 |
| Debian 12 Bookworm | 2.36 | 0.2.3 / 0.2.3 | 包内 aria2、Axel 各完成 1 项 | 包内 aria2 完成 1 项 |

PRoot 5.5.0 复用 Debian 13 宿主的 6.18.15 内核。Bookworm 精简镜像在私有根中补齐其发行版签名仓库的 libssl3。SFTP 覆盖到引擎的能力报告及 libssh2 链接。网络传输使用回环 HTTP 与 HTTPS。[Ubuntu 回执](../../../.evidence/release-0.2.3/linux-qa/ubuntu.json) · [Debian 回执](../../../.evidence/release-0.2.3/linux-qa/debian.json) · [TLS 回执](../../../.evidence/release-0.2.3/linux-qa/distro-https.json) · [镜像摘要](../../../.evidence/release-0.2.3/linux-qa/distro-roots.json)

## 项目查询与队列

正式安装树启动本机 Web 服务。测试从该服务读回桥接脚本及原 renderer，在 Node VM 的简化 DOM 内调用查询和按钮处理函数，经过真实回环 IPC。提供方元数据来自留存记录与合成响应，操作止于项目队列。共 73 次夹具读取、17 次回环 IPC，外连尝试为零。[项目回执](../../../.evidence/release-0.2.3/linux-qa/project-qa.json)

| 输入 | 实测结果 |
|---|---|
| HRA006275 | 22 个 Run、44 个文件、6 页。44 项均有 MD5 和精确大小，合计 1,096,952,434,885 字节。自动及 HTTPS 各入队 44 项。选择 FTP 入队 23 项，其余 21 份 R2 在本轮留存页面中缺少与文件名匹配的 FTP 证据。 |
| HRA014809 | 一次项目页请求即返回受控状态及官方申请链接。文件数和本轮新增队列项均为 0。 |
| CRR077958 | 通过 CRA002032 入队一份 CNCB FASTQ，大小 123,301,059 字节，官方 MD5 为 `bba9ba189c3846fb0aa93e99b863a97b`。本轮将这两项留存的公开元数据填入测试工作簿。 |
| SRP318499 | 唯一父项目 PRJNA727404，精确列出 SRR14424777 至 SRR14424784。选择 AWS 列入队 8 份 SRA。该列测试响应的 4,096 字节用于验证队列映射。 |

## 可选 QTrans 与已知差距

正式包仅携带 QTrans 路由代码。安装版在 Linux x64 核对用户提供的 0.3.0 客户端摘要、官方对象完整路径、列表正整数大小和官方 MD5。受控项目只显示申请入口。列表缺少匹配对象时，自动模式沿用文件的官方链接。用户手选的 HTTPS、FTP 或引擎优先。成品实测客户端缺席与 SHA-256 错误都返回 `no-client`。5 项单元测试通过。真实安装版队列接入合成客户端和回环源，覆盖成功、列表缺项、损坏回退后真实 aria2 下载、暂停恢复、取消、显式选择和访问撤回。此次 QTrans 端到端覆盖限于合成客户端。[单元测试](../../../.evidence/release-0.2.3/linux-qa/qtrans-test.log) · [队列回执](../../../.evidence/release-0.2.3/linux-qa/qtrans-main.log)

安装包自带 Node 加载实际安装目录，项目与路由回放通过，CRR 回放 8/8。新增传输入队、恢复、同名文件保护和校验等十项均通过。回执指明 Lite 使用自己的项目选源实现，并记录实际加载的 renderer 和模块共 17 份摘要。[回放汇总](../../../.evidence/release-0.2.3/linux-qa/summary.json) · [十项详细回执](../../../.evidence/release-0.2.3/linux-qa/transfer.json)

**独立的上游拒绝终态测试为 0/7。** 遇到验证页、403 或 429，部分路径继续发请求或保留先前的公开链接。项目页的 403 与 429 会停止请求，但返回信息缺少完整的终态说明。发布记录应保留这一差距，受控项目的申请入口结果见上表。[正式安装模块的逐项请求轨迹](../../../.evidence/release-0.2.3/linux-qa/provider-stop.json)
