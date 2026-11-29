# Windows 140 原生候选验收（2026-11-21）

## 结论与边界

最终冻结源码构建的 Windows 候选 EXE + resources 原生链通过：账号表单登录、原失败记录重试、20 MiB 真实下载、非零进度暂停、正常退出/重开/重新登录/恢复、完整 SHA256、手动 MD5 结果跨退出保留、原生父目录定位。

**不是 NSIS 安装/升级验收**。NSIS 仅离线构建并记录哈希，未安装、未发布、未更新正式版。Linux 延期。

## 构建

- 主机 THEY / 192.168.50.140，WE interactive session 1，Windows 10.0.26200.8457。
- 源码171文件，包含新增 manual-md5-history 模块；完整冻结哈希见 [manifest](windows-remediation-evidence/final-source-manifest.json)。
- renderer SHA256 `cdb8459a03c07efcc0fd18c4197205808cdfd81b558505f00aa574a28538f30d`。
- main SHA256 `994f64979ecd77dd82d9c4c154b13d05cac2d4c87201bf305752bfffa9bf2cb7`。
- `--locked --offline --no-sign` 构建退出0。
- 最终 EXE SHA256 `8c883954192bd2a75d51e5d72f0fcc93895e6be256c536145447d0e80c2331ae`。
- 最终0.2.3 NSIS SHA256 `f4acc22c95c5023a5793b048ad7c58e37f4687773132b7210a24aea71c82807c`。
- 本轮所有构建产物验收后删除，仅留摘要与脱敏证据。历史缓存输出中0.2.0–0.2.2不属于本轮产物。

## 实际交互和结果

1. 真实 WebView DOM 表单填写/点击登录，显示测试账号试用会员；没有注入身份或队列。凭据仅经 stdin/UI，未写远端文件、项目或日志。
2. 真实“选择文件夹”打开 Windows 原生对话框；按候选PID找到文件夹输入控件和选择按钮，以标准控件消息填写本轮目录并点击。没有直接设置内部下载目录。
3. 初次fixture SSH子进程退出导致连接拒绝，产生真实failed记录。初候选暴露失败重试复制旧generation token、桥接string错误呈现undefined；保留[初始脱敏证据](windows-remediation-evidence/retry-paused-redacted.json)，修复后从原backend failed记录真实UI重试成功。没有绕过backend校验。
4. 最终版本完成第一份20 MiB fixture；真实按钮手动MD5得到 `computed`，明确“缺少参考值（未比对）”，不是 `verified`。
5. 第二份不同名称的20 MiB慢fixture，未更改产品连接设置，服务器每连接16 KiB/1.2秒，实际8连接约108 KiB/s。
6. UTC 06:17:04暂停前UI 2.88 MiB /20 MiB，14.3%；正常关闭。重新打开后未登录，任务paused。UTC 06:18:48重新登录后点击恢复；06:21:00 UI 16.31 MiB，81.5%，有实时速度；本地14:22:10完成。
7. Range日志恢复前各分段开始为0、10485760、5242880等；恢复后分别为393216、10878976、5636096等，每段推进393216字节。先有探测GET无Range，不应将它视为完整重下；结合UI暂停前进度、退出重开时间、分段偏移和最终哈希证明续传。多连接本就有非零Range，不能只据Range数量下结论。
8. 两份文件长度均20971520，SHA256均 `8529d30260c2284c2155d97e10c242153ecf589cfea1cb735e0f2703dd1e0927`，与fixture生成器预期一致；MD5均 `083e74390ba682b35ab7f7d8ae4c119f`。见[独立哈希](windows-remediation-evidence/download-hashes.json)。
9. 第一份文件computed MD5及checkedAt在正常退出/重开后保留；见[最终脱敏历史](windows-remediation-evidence/final-transfers-redacted.json)及[完成截图](windows-remediation-evidence/final-completed.png)。
10. 真实已完成行“文件夹”按钮打开Explorer父目录，COM读取确认本轮downloads；见[父目录证明](windows-remediation-evidence/parent-folder-proof.json)。
11. 最后真实点击退出账号，显示未登录，再正常关闭候选。

## 已知不足

暂停settle后UI进度回零；这是可见的UX不足，不是本轮断点丢失，实际恢复偏移和完成哈希均通过。首次未知大小失败重试完成记录仍显示0 Bytes，独立实际文件长度20 MiB；新解析的第二文件正常显示20 MB。未把这些显示问题美化为全部体验完善。

## 清理

仅清理 `C:\Users\we\BioLiteQA-remediation-fk55d0ul`，先核对Resolve-Path等于精确根目录，候选正常退出后才递归删除。其内本轮源码、target、NSIS、downloads、qa-profile、qa-webview和helpers均已删除。

只按已验证命令行停止本轮fixture，删除唯一交互任务 `BioLiteQA-remediation-fk55d0ul`。清理复查：根目录不存在，任务不存在，42932 fixture及42931候选CDP无监听，正式Pro仍4个进程，正式安装路径相同，但最终PID为7472/24968/25104/27512，与初始PID不同，不能声称全程原进程未变；本轮未对Pro执行退出、启动或修改，PID变化原因未调查。见[清理回执](windows-remediation-evidence/cleanup.json)。旧构建缓存未改动或删除。父agent已销毁共享临时凭据文件（不宣称安全擦除或删除服务端账号）。
