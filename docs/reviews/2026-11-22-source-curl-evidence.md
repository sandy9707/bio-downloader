# 指定OpenCode会话的curl证据与移植边界

只读来源：用户指定`ses_e028bcc6effeNsX0FPDlONDET1`；本机SQLite mode=ro按id查询，未执行历史命令、未接入NAS/原下载任务。会话实际HRA/GSA-Human，未出现HIA整词，不将HIA定义为另一支持库。

## 历史实测，不是本产品新结果

| 阶段 | 配置 | 实测范围 |
|---|---|---|
| aria2 | 6文件×4连接 | 0/44整文件；峰值约16.9MB/s不代表持续有效速度 |
| curl仅完整块 | 12×2，4MiB | 900s约0.760MB/s |
| curl保留合法部分响应 | 12×4，4MiB | 901s完整块1.913MB/s，partial未计入；同时改变并发，不能独立归因 |
| curl提高并发 | 12×16 | 904s净12.418MB/s |
| curl提高并发 | 24×16 | 912s净19.187MB/s，随后7659s均19.945MB/s |
| SMB I/O故障后恢复 | 24×16，写入最多8并发、有界重试 | 最近11477s均15.747MB/s；最后645.99GB/1096.95GB，10/44账本complete |

最后不是44文件完整MD5验收；历史含MD5/gzip验收代码和少数文库后续处理，不将账本complete冒充全部MD5verified。旧脚本每4MiB/缺口spawn一次curl，不是复用长连接；高并发、时段网络、partial保留、SMB改变有混杂，不能宣称curl普遍优于axios/aria。

## 可借鉴机制

- 合法206且精确Content-Range、长度、编码、validator一致时，curl网络中断保留已收前缀，只补缺口。
- durable_write完整处理短写、sync成功后才commit账本。
- SMB EAGAIN/EINTR/EBUSY/ETIMEDOUT有界退避，永久失败不能伪报完成。

## 不照搬内容

- 24×16最高384请求槽不是客户端通用默认；本轮先4文件内连接、最大16，保留跨批来源lane/冷却。
- 旧脚本每块validator、Last-Modified回退、跨重启不验证提交内容等不足不能进入产品；保留Lite强ETag文件级绑定、journal链和块摘要、锁、no-clobber、取消等待退出、最终MD5/gzip。
- 旧脚本硬编码项目/44文件/SMB路径/总字节/外部业务pipeline不移植。

## 产品本轮约定

保留BioDownloader专属内核名字及engine=native，内部rangeTransport区分axios/curl-range，不能复用已有file.transport（https/ftp/auto）。GSA/GSA-Human精确HTTPS路径默认curl-range，其他源不改原策略；手选FTP不假装支持HTTP Range。旧断点绑定优先、显式任务/来源配置优先；没有证据的旧默认值不冒用户自定义。HRA查询阶段不新增ETag/下载探测，前序首表改动保留。
