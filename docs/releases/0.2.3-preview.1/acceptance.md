# BioDownloader Lite 0.2.3 预览版验收

## 首次使用与图标

首次进入下载中心时，三张图依次对应 BioProject 输入框与查询按钮、勾选 Run 后的单列核验与入队、SRA 编号输入区。已在浏览器中实际前进、后退、完成、刷新，并从页首重开后按 Esc 退出。刷新后指引已关闭，手动退出后焦点回到「使用指引」。图片已裁去本机保存目录。[第二步实图](first-run-guide.png)

macOS 图标以原 DNA 标记为中心，在 1024 像素画布上使用 824 像素主体，四角透明。128 像素档的主体为 104 像素。已从最终 DMG 核对打包图标，并在原生窗口验证首次显示、跳过、重开和三步完成。[最终 Mac 窗口](mac-guide-first.png)

## 从项目查询到下载

CNCB、NCBI SRA 和 ENA 并发查询。通过完整性与归属检查的非空清单先出表，随后核验首行三源。CNCB 可用时自动核验 CNCB 列，其余情况下根据首行可用来源的核验耗时选择。回归覆盖各源胜出、空结果、截断、错误归属、多项目选择、取消后迟到响应、跨页勾选和逐列入队。

酿酒酵母项目 `PRJNA244749` 在同一网络下交替测了六次。每次得到的 196 个 Run 逐项一致。从查询到生产渲染函数插入表格，旧版中位数为 3.692 秒，预览版为 1.442 秒。此项测试使用真实项目元数据，首行文件检查使用测试替身。

| 轮次 | 0.2.2 | 0.2.3 预览 | 返回完整清单的预览来源 |
|---|---:|---:|---|
| 1 | 4.236 秒 | 1.442 秒 | ENA |
| 2 | 3.692 秒 | 0.544 秒 | ENA |
| 3 | 2.953 秒 | 2.744 秒 | NCBI SRA |

`PRJNA175766` 的 CNCB 实网独立枚举读取 1 个项目页和 4 个实验页，在 4.579 秒内返回完整的 4 个 Run。在同一项目上，Windows 11 最终成品于 0.903 秒插入 4 行，0.917 秒出现首个可见帧，2.167 秒返回首个文件结果，5.272 秒收到首行三源结果。Mac 最终成品的原生辅助功能在 1.742 秒读到首表，3.285 秒读到首个核验结果。两台机器都自动验完 CNCB 4/4。[Windows 项目表](windows-preview-yeast-project.png) · [Mac 项目表](mac-yeast-project.png)

空白配置通过正常下载入口提交 8,389,939 字节的合成 gzip。满足官方长度、MD5 和强 ETag 的 CNCB FASTQ 由分段恢复 worker 处理，跨两个分块完成，最终 MD5 和整流 gzip 核验均通过。弱 ETag、缺少官方清单或明确关闭分段恢复的新文件走原有 aria2 下载。官方清单冲突或源文件改变时，任务报错并保留已写分块。

## 下载测速

Mac 与 Windows 的测速页左侧提供网络基准，可以提前停止，右侧可以同时或逐个测试 CNCB、SRA、EBI。三个固定样本在受控 Range 服务各达到 4 条同时传输的连接。界面在 900 × 650 窗口能同时看到四个来源操作按钮，390 像素宽度下可以纵向滚动。

发行环境 Node 20.19.5 跑通 22 项会员回归。每次下载器测速消耗一次授权，在读取第一个样本字节前完成校验。基准与三源同时进行时关闭窗口，4 项采样均停止，普通下载继续接收至 131,071 字节并通过全文件比对。Linux 的 CLI/Web 提供可随停的服务器网络基准。[测速窗口和实测字节记录](speedtest-qa/README.md)

## 会员

测试账号在登录、试用、在期、到期与永久状态间切换，实际操作「我的」中的登录、兑换与退出。永久账号四档按钮均显示「不可重复购买」。服务端在新建订单和重开待付款收银台时再次检查权益，已付款历史保留可读。回归使用隔离 Express 与 Redis，覆盖并发请求、换账号、重复请求和收银期间权益变化。[会员档位测试](member-store.png) · [永久会员页面](profile-permanent.png)

首购月价右侧的划线常规价取自本次服务器报价，报价缺少字段时隐藏划线。界面测试服务故意将常规价从 ¥9.80 改为 ¥11.80 以验证动态显示，示例截图记录了该次测试报价。官网服务的月常规价为 ¥9.80。生产会员服务的两份购买模块已更新，只读复查公开先锋报价与登录访问要求均通过。Linux Web 使用的官网用户中心也已上线购买资格检查。浏览器回归中，选购后获授永久权益的账号提交时发出 0 次建单请求。旧单仍可查询，权益变化会关闭付款入口。官网页面与两份脚本经 HTTPS 回读，摘要与测试通过的本地文件一致。[会员上线回执](membership-deploy.json)

## 更新通道

客户端机器版本为 `0.2.3-preview.1`。隔离签名测试使用真实 Tauri 安装器在临时 Mac 应用上完成 `0.2.3-preview.1 → 0.2.3-preview.2 → 0.2.3`。普通模式只访问正式清单。关闭高级模式会取消尚未提交的预览安装，包损坏、签名错误或签名版本不一致时安装被拒。Windows NSIS 按完整 SemVer 与注册表 DisplayVersion 比较，Linux 的 Debian 包版本为 `0.2.3~preview.1`。官网预览通道的两个更新包已用发行公钥验签，发布后通过 HTTPS 完整回读。[通道测试](updater-qa.md) · [公开预览清单](https://biodown.ye.aimeals.cn/downloads/lite/tauri/preview/latest.json)

## 手动原位安装

- **macOS ARM64** 使用两个只读 DMG，在同一隔离应用目录先装 0.2.2，再装最终预览版。0.2.2 实际下载的 1 MiB 文件在新版传输列表中可见，SHA-256 一致。DMG 和更新归档中的程序及签名一致。验收后测试副本已退出、镜像已弹出。日用 Lite 在应用程序目录中只有一份，版本为 0.2.2。[Mac 原生窗口和任务回执](mac-upgrade.json) · [清理回执](mac-cleanup.json)
- **Windows 11 x64** 在独立测试账号中运行两版 NSIS，以同一安装目录、传输配置和任务历史打开新版本。新版原生 WebView 显示一条 1,048,576 字节的原已完成任务。侧栏和设置均显示「0.2.3 预览版」，悬停提示、程序版本与卸载注册表均为 `0.2.3-preview.1`。临时账号和安装目录已删除。Windows 的 System 和 Registry 进程仍持有该账号的测试配置文件，待系统释放。[Windows 窗口、历史与项目回执](windows-upgrade.json) · [清理回执](windows-cleanup.json)
- **Linux amd64** 按官网教程用 `dpkg-deb -x` 将两个原版 DEB 解包到同一目录，CLI 和本机 Web 读取到同一条已完成任务。另用 `dpkg -i` 在独立根目录安装最终预览 DEB 并打开 Web。`dpkg 1.22.6` 会拒绝 0.2.2 旧包的 PAX 扩展头，第二项测试的旧包重新封装了归档头，并核对了 2,156 个文件的内容与权限。[两种 Linux 安装回执](linux-upgrade.json)

三端制品和更新签名均已归档。Mac 更新归档中的 3,217 个文件与 DMG 内的应用逐一核对了 SHA-256 和权限。桌面 144 项和 Linux 122 项构建输入均有摘要，两个平台共有的 117 项内容一致。[本地制品](release-artifacts.json) · [Mac 归档比对](mac-archive-vs-dmg.json) · [桌面源码摘要](source-manifest.json) · [Linux 源码摘要](linux-source-manifest.json)

## 公开下载

2026-11-20 从官网更新日志实际进入预览页。Mac ARM64、Windows x64 和 Linux amd64 各有官网、GitHub、GitHub 镜像和百度网盘四种方式。全部 12 份远端安装包回读的字节数和 SHA-256 均与本地验收通过的制品一致。三个网盘分享另以未登录会话输入提取码，均显示正确文件名。Windows 镜像首次单连接回读未通过，随后用页面上的原链接重新下载全部 37,797,891 字节，最终 SHA-256 匹配。[预览下载页](https://biodown.ye.aimeals.cn/downloads/lite/preview.html) · [公开校验和](https://biodown.ye.aimeals.cn/downloads/lite/previews/0.2.3-preview.1/SHA256SUMS) · [分发回执](release-manifest.json) · [浏览器回执](public-browser.json)

正式下载页与正式更新清单的线上 SHA-256 与发布前一致，均提供 Lite 0.2.2。GitHub 上的 `lite-v0.2.3-preview.1` 为预发布，仓库的 Latest 为 Pro `v2.3.0`。[GitHub 预发布](https://github.com/sandy9707/bio-downloader/releases/tag/lite-v0.2.3-preview.1) · [更新日志](https://biodown.ye.aimeals.cn/downloads/lite/updates.html)
