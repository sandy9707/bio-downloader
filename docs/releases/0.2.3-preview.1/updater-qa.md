# 0.2.3-preview.1 桌面更新通道验收

2026-11-20，Mac arm64。构建输入与本地通道回归通过。首个预览版由 0.2.2 用户手动原位安装。原生包的实际安装、二启与平台回执由构建验收记录。

| 用户操作或发布操作 | 本地观察结果 |
|---|---|
| 0.2.2 或手动安装的 preview.1 在普通模式检查 | 回环请求日志只有 `stable/latest.json`。所有检查操作都只请求清单。 |
| 高级模式检查 | 两个清单各收到一次请求，选出高于当前版本的最新候选。实际完成 `0.2.3-preview.1 → 0.2.3-preview.2`。 |
| 正式与同号预览同时存在 | 高级模式选中 `0.2.3`。关闭高级模式后，临时 Mac 应用实际从 `0.2.3-preview.2` 安装到 `0.2.3`。Rust 测试同时覆盖 `preview.2 < preview.10 < 0.2.3`。 |
| 在检查、保存传输快照或下载时关掉高级模式 | 设置页立即清空对应缓存并丢弃迟到的结果。原生端在下载首块和验签后分别撤销，临时 `.app` 均保持原版。重新打开模式后旧请求的修订号仍被拒绝。 |
| 活跃传输、历史写入失败或下载中断 | 设置页分别显示先暂停、保存失败与重试入口。传输暂停／完成快照在模拟 IPC 中完整提交。回环替换前后的测试历史字节一致。 |
| 损坏制品、换用另一包的签名、签名版本与清单不符 | Tauri 2.14.1 官方 updater 在安装前分别拒绝，原应用版本一致。 |
| 发往错误通道 | 用临时密钥签两平台测试制品。`release.py manifest/check`、`publish.py --dry-run` 在正式通道拒绝预览版本。显式 `--channel preview` 仍会拒绝指向正式版目录的清单。 |
| 重复发布、降级、并发保护 | 在临时目录执行实际发布锁与原子替换脚本。允许 `preview.2 → preview.10`、相同清单重跑，拒绝倒序和同号改清单，模拟正式清单摘要保持一致。 |

## 复现入口

- `cargo check --locked --offline` 已通过桌面 crate 类型检查。应用、npm 锁两处、Tauri 配置、Cargo 清单和锁共六个版本值均为 `0.2.3-preview.1`。
- `cargo test --locked --offline` 通过测试 crate 的 2 个原生用例。测试覆盖 SemVer、受信 URL、持久设置与旧修订号拒绝。[Rust 验收器](../../../desktop-tauri/updater/qa/native/src/main.rs)
- 设置页 VM 测试覆盖开关、缓存隔离、延迟 IPC、日期节流、活跃传输、历史和进度展示。[设置页回归](../../../desktop-tauri/updater/qa/settings.cjs)
- Python unittest 的 2 个用例覆盖本地签名校验、发布命令和服务器锁定更新算法。[发布回归](../../../desktop-tauri/updater/qa/test_channels.py)
- 临时 Mac 应用通过双清单安装演练及既有 `0.1.99 → 0.2.0` 正式版安装演练。临时密钥、应用及回环服务随用例退出清理。[双通道安装演练](../../../desktop-tauri/updater/qa/channel-install.py) · [旧正式版演练](../../../desktop-tauri/updater/qa/local-install.py)
- 构建与签名参数、Windows NSIS 显示版本及 Debian control 版本写法列在[更新构建说明](../../../desktop-tauri/updater/README.md)。最终 [update.rs](../../../desktop-tauri/src-tauri/src/update.rs) 的 SHA-256 为 `a27baa584c6dc6b42498eaadacb71af75aac4e6c760ff1b8e3c168a3ae84027d`。清单查询沿用 90 秒超时，签名包下载沿用原生客户端的传输设置。

## 构建输入与变更文件

| 部分 | 文件 |
|---|---|
| 版本 | [package.json](../../../package.json)、[npm 锁](../../../package-lock.json)、[Cargo.toml](../../../desktop-tauri/src-tauri/Cargo.toml)、[Cargo.lock](../../../desktop-tauri/src-tauri/Cargo.lock)、[Tauri 配置](../../../desktop-tauri/src-tauri/tauri.conf.json) |
| 桌面更新 | [设置页](../../../desktop-tauri/updater/settings.js)、[原生检查与安装](../../../desktop-tauri/src-tauri/src/update.rs)、[通道与撤销策略](../../../desktop-tauri/src-tauri/src/update_policy.rs)、[命令注册](../../../desktop-tauri/src-tauri/src/main.rs)、[产品与侧栏版本](../../../renderer.js) |
| 发布 | [版本规则](../../../desktop-tauri/updater/channels.py)、[签名和清单](../../../desktop-tauri/updater/release.py)、[发布器](../../../desktop-tauri/updater/publish.py) |
| 验收 | [设置页测试](../../../desktop-tauri/updater/qa/settings.cjs)、[发布测试](../../../desktop-tauri/updater/qa/test_channels.py)、[安装演练](../../../desktop-tauri/updater/qa/channel-install.py)、[Rust 验收器](../../../desktop-tauri/updater/qa/native/src/main.rs)、[验收器依赖](../../../desktop-tauri/updater/qa/native/Cargo.toml)、[验收器锁](../../../desktop-tauri/updater/qa/native/Cargo.lock) |
| 说明 | [更新构建说明](../../../desktop-tauri/updater/README.md)、[实施计划](../../plans/2026-11-20-lite-preview-updater.md)、[项目交接](../../AI_AGENT_HANDOFF.md) |
