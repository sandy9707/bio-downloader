# By Project HRA / SRP Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 从原有 By Project 查询框读取 HRA 和 SRP。HRA 按实际文件展示官方 HTTPS 和 FTP，公开文件可按列入队。SRP 显示该 Study 的 Run。

**Architecture:** 桌面和 Linux Web 共用 `query-bioproject` 和同一个 renderer。主进程负责核对访问状态、Run 归属及官方文件元数据。原有来源表继续处理 INSDC Run。GSA 可选加速由下载后端按官方对象和客户端能力判断。

**Tech Stack:** Node.js、Cheerio、原版 HTML/renderer、Electron/Tauri IPC 与本机 Web 桥。

---

### Task 1 — 精确项目查询

- 修改 `src/main/project-accession.js` 和 `main.js`。ENA 的 Study 精确筛选同时取独立计数与匹配 Run，保留 BioProject 归属。加入 `src/main/hra-project.js`，在读取文件前确认官方访问状态，为每个文件配对 `httpsUrl` 和 `ftpUrl`。
- 验证 `node scripts/check-hra-project.js` 及 `node scripts/check-project-study-hra.js`，分别覆盖开放、受控、部分列、同项目多 Study 和取消。

### Task 2 — 同一输入框与双协议表

- 在 `renderer.js`、`shared/download-sources.js`、`index.html` 接入 HRA 结果，使用现有选择、翻页和下载队列。每行一个文件，每列一个协议。勾选状态跨页保留。用 `node scripts/sync-linux-web.js` 生成 Web 页面。
- `node scripts/check-project-sources.js` 核对既有列行为。针对 HRA 检查同名 R1/R2、跨页加入 FTP、缺链接、受控项目、查询切换及过期响应。

### Task 3 — GSA 加速能力

- 核对实际分发的引擎与官方客户端下载方式。向已授权的下载执行路径接入可用的 QTrans 客户端，只选具有同一对象证据的公开文件。显式选定 FTP 时使用该协议。检查客户端缺失、目录缺对象、网络或校验失败时的标准传输和取消。
- 用真实 HRA006275 和 SRP318499 的公开元数据核对 UI、内容和文件数量。记录源码验收与已发布预览的区别。

### 工作树验收 · 2026-11-21

| 在「按项目查询」输入 | 实际 Web 界面与入队结果 |
|---|---|
| HRA006275 | 22 个 Run、44 个文件、6 页。表头为文件、HTTPS、FTP。全选后分别使用自动、HTTPS、FTP，每次均加入 44 个不同文件。88 个 URL 与独立读取的 22 个 Run 详情逐条一致。队列含 44 个官方 MD5 和 44 个精确大小，总计 1,096,952,434,885 字节。 |
| HRA014809 | 显示受控访问和其官方申请页，文件表为空。 |
| SRP318499 | 显示 BioProject PRJNA727404，以及 SRR14424777 至 SRR14424784。按所查 Study 的精确 Run 范围进行三来源核验。 |
| CRR077958 | 官方搜索显示该实验的前 10 个 Run。Lite 从搜索结果中的唯一 CRA 项目页取得目标 Run，核对详情、公开工作簿和文件头后加入 1 个 FASTQ。队列大小为 123,301,059 字节，MD5 与校园容器独立读取的 QTrans 目录一致。 |

[公开项目](https://ngdc.cncb.ac.cn/gsa-human/browse/HRA006275) · [首个 Run 的配对链接](https://ngdc.cncb.ac.cn/gsa-human/browse/runDetail/HRR1476867) · [受控项目申请页](https://ngdc.cncb.ac.cn/gsa-human/request/HRA014809) · [ENA Study](https://www.ebi.ac.uk/ena/browser/view/SRP318499)

工作簿中 22 个 R2 的 FTP 单元格重复了同组 R1。文件表按详情页中的项目、Run 和文件名逐项核对地址。此项验收基于 `0.2.3-preview.1` 发布后的共享源码和隔离的本机 Web 服务。发布安装包仍为原预览版。

同日，最终源码的默认 `npm test`、传输历史专项与 Linux Web 页面同步检查全部通过。历史专项核对了手选 FTP 的失败任务以及自动选路的已完成任务，两者都保留原始 URL、协议选择、项目和 Run，供重试使用。
