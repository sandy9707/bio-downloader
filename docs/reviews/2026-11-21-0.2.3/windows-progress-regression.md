# Windows 最后进度增量平台回归

2026-11-21，THEY / Windows 140，退出码0。

## 边界

本次是冻结增量源码的 Windows 平台真实 aria2 + Lite IPC handler + 磁盘历史回归，**不是重新构建的原生 GUI 包验收**，不替代前轮 EXE/NSIS 哈希。无 GUI、账号凭据、计划任务、NSIS、发布操作。身份使用测试脚本既有 injected contract，未改生产认证/transport；产品源码未做适配修改。

- main SHA256 `5f463a8c2481ca9af89f8f80c536bf13371f5b57c96083e58ba67c08e9220d87`
- transfer-live-view SHA256 `f5a90a29dc0a902b14972f1768638058ba9ebd29fd4eb6bcd612ec9d462d7693`
- 只读复用旧Windows Node/modules/aria2缓存，在本轮独立source/profile执行。

## 实际结果

运行 `scripts/check-progress-generation.js`：

```text
PASS_PROGRESS_GENERATION: real sender owner/accepted/current-token fences; whitelisted live observations; null pause preserves bytes; new generation resets; terminal cannot revive
```

运行 `BIODL_PROGRESS_ENGINE=aria2` 的 `scripts/check-progress-history.js`：

```text
PAUSE_BYTES 32768 TOTAL 1048576 ENGINE aria2
PASS pause preserves authoritative observed bytes on disk and readback
COMPLETED_BYTES 1048576 SHA256 0d8e8aaf6691eb643a9f9348b7a9bfcafe6595d5965e2cee1fa71acf01cbce44 ENGINE aria2
PASS unknown size failure retry publishes actual completed size
EXTERNAL_NETWORK_ATTEMPTS 0
TEMP_CLEANED
WINDOWS_PROGRESS_REGRESSION_PASS
```

暂停后IPC读取与磁盘记录均保留32768字节/1048576总长，恢复内容逐字节相等。未知大小先由loopback 404真实失败（含引擎4次重试），再重试成功，IPC和磁盘完成记录的size/receivedBytes/totalBytes均1048576，旧failed清除，未伪称MD5 verified。

脚本无需跨平台test-only改动。最小夹具未准备非本次测试的legacy `bin/win32/axel.exe` 路径，ensureBinary因此输出缺少Axel路径警告；实际测试指定aria2，aria2及依赖成功复制并执行。该警告不应隐去，也不构成Axel平台验收。

网络guard记录外网尝试0；原生aria2实际请求仅脚本回环URL，不据此扩大为整个Windows系统网络审计。

## 清理

脚本finally删除 `C:\Users\we\AppData\Local\Temp\biodl-progress-history-8dAC3M`。随后核对精确Resolve-Path，删除本轮 `C:\Users\we\BioLiteQA-progress-ngt31r5p`。复查上述两目录不存在，本轮匹配进程0，60263回环监听不存在；本机上传scratch也已按精确realpath删除。旧缓存/正式应用未修改。

见[机器可读清理回执](windows-remediation-evidence/progress-cleanup.json)。没有后台job遗留。
