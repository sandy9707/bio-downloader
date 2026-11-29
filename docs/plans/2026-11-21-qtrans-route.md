# Lite 的 QTrans 自动选路与验收

`0.2.3-preview.1` 的发布配置和制品清单包含现有传输引擎，未打入 QTrans 客户端，该版也没有 QTrans 队列分派。2026-11-21 在重建工作树接入了官方前台引擎，交付状态为源码和回归测试。UI、CLI 和桌面壳共用 `start-download` 队列入口。

## 用户何时能用上

- Linux x86-64 主机可使用已经安装的官方 0.3.0。Lite 默认检查 `$HOME/.qtrans/bin/qtransc-engine`。自定义安装位置可在启动 Lite 的进程环境中指定 `BIODL_QTRANS_ENGINE` 的绝对路径。两处均核对从官方包独立测得的 SHA-256 `a5c3da0c790c7bf23da792be18b36b3bc6c20d6ca60c418df4f19758933f3f1f`。新版二进制需要重新验证适配。官网另列 Windows、Mac Intel 和 Mac Apple 客户端。当前自动调用范围是上述 Linux 引擎。[CNCB 下载入口](https://www.cncb.ac.cn/download) · [QTrans 客户端及手册](https://qtp.cncb.ac.cn/qtrans/v2/downloads)
- 对原生 GSA 的官方 FASTQ 项或开放 HRA 的“自动加入队列”，Lite 先取得主进程核实的文件 URL 和 MD5。任务仍须通过原有会员准入。新目标采用默认引擎设置时，可用的官方客户端会匿名查询该目录。HRA 文件的开放记录须在 30 分钟内取得才可准入，已准入任务可跨越时间期限，新的访问决策可使它失效。
- 只有目录 URI、目录对象键、唯一普通文件的完整对象键与文件名、MD5 算法和值均吻合时才下载。目录返回的精确字节数须与所有已知的官方／队列大小一致。传输使用前台 `qtransc-engine`、QUIC、一个连接和一个流。后台守护命令 `qtransc download` 会脱离队列生命周期，因此本适配器只用前台命令。
- 客户端缺失、清单缺项、远端不可用或临时内容校验失败时，同一任务继续其原始 URL 和传输流程。界面和历史记录显示实际引擎。用户手选 HTTPS、FTP 或具体引擎时直接走所选路线。已有成品、各引擎断点和恢复日志交由原有机制处理。QTrans 在独立临时目录验证大小、MD5 及 `.gz` 全流解压／CRC 后才发布，目标在此期间被占用会保留现场并报错。暂停和取消直接控制该前台进程，访问资格被撤回则终止任务。

## 两次公开目录核验

2026-11-21，在已授权的无代理校园容器上，用已核对摘要的官方 0.3.0 只运行匿名 `dlist --transport quic --checksum --json`。

| 实际目录 | 官方客户端结果 | 对应选择 |
| --- | --- | --- |
| `/gsa/CRA002032/CRR077958` | `code=200`、`user=anonymous`，条目 `gsa/CRA002032/CRR077958/CRR077958.fastq.gz` 为普通文件，123,301,059 字节，MD5 `bba9ba189c3846fb0aa93e99b863a97b` | Lite 实际界面从官方 Run、项目工作簿和 HTTPS 文件头核对后入队。其路径、大小和 MD5 与该目录记录一致。 |
| `/gsa-human/HRA006275/HRR1476867` | 退出码 1，`remote path not found` | 本次观察应走开放 HTTPS 或用户所选 FTP |

2026-11-05 同一原生 GSA 文件曾在校园网完成两次单流 QUIC 全量下载，约 11.0–11.1 MB/s，MD5 和 gzip 均通过。本轮只读目录，队列链路用合成文件验收。以前的 INSDC/SRR 镜像尝试同样返回路径不存在。历史记录还记载了标准 TLS 与官方客户端信任行为的差异，本适配器保持官方 CLI 默认行为并独立核对文件摘要。[校园完整文件实验记录](<../../../BioDownloader-Lite/lite/docs/FTP_QTRANS_20261105.md>)

官网 Linux 包 SHA-256 为本次和旧实验分别测得的 `e7c677987456790ce8885f433b1b37ae0755469f2decb2c345ffe07a4880761e`。Mac 0.8.12 安装镜像在打开内容前展示最终用户许可，授权用户安装和使用。随 Lite 再分发第三方客户端需另外取得依据。公开程序、版本和手册见[官方 Linux 0.3.0 包](https://qtp.cncb.ac.cn/qtrans/v2/clients/Linux/0.3.0/qtransc_0.3.0_linux_amd64.tar.gz)及[官方 Linux 用户手册](https://qtp.cncb.ac.cn/qtrans/v2//Linux%E7%94%A8%E6%88%B7%E6%89%8B%E5%86%8C.pdf)。

## 回归命令

```sh
node --test scripts/check-qtrans.test.js
NODE_PATH="$PWD/desktop-tauri/src-tauri/resources/app/node_modules" node scripts/check-qtrans-main.js
NODE_PATH="$PWD/desktop-tauri/src-tauri/resources/app/node_modules" node scripts/check-cncb-recovery-main.js
NODE_PATH="$PWD/desktop-tauri/src-tauri/resources/app/node_modules" node scripts/check-lite-main-identity-runtime.js
```

上述命令均已通过。适配器用例覆盖完整目录与对象匹配、损坏与错路径、校验失败、权限失效和目标竞态。队列回归从实际的 `start-download` 启动合成前台客户端，验证暂停、恢复、取消、最终引擎记录、校验文件、显式协议选择及 HRA 撤权。测试将任务原始 HTTPS 地址的请求转入本机 HTTP 服务，核对回退时的对象和实际字节。原生恢复回归另验证了日志、旧断点与弱 ETag 回退。会员回归使用现有主进程身份入口。
