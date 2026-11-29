# Task 4：文件定位与暂停更新整改

2026-11-21。状态：**源码已验证，未构建或发布新版，未验收成品原生窗口**。

## 改动与边界

- [main.rs](../../../desktop-tauri/src-tauri/src/main.rs) 调用新 [shell_path.rs](../../../desktop-tauri/src-tauri/src/shell_path.rs)：只接受存在、可访问的绝对普通文件/目录；目录直接打开，文件打开其 parent。采用用户授权的最低兼容行为，**不承诺 Finder/Explorer 自动选中文件**。相对路径、空值、不存在路径、悬空链接与 socket 拒绝。保持原 IPC 字符串及 `{folderPath}` 两种入参。
- 不拼接 shell 命令：校验后仍用既有 `open::that(&folder)`。锁定依赖为 open 5.4.5，现有 Cargo 配置未启用 insecure；只读核查其 Windows 实现通过环境变量传路径至固定脚本，Explorer 路径为独立参数，不把文件名插入代码。路径含空格、引号、`;`、`$()` 的测试只验证解析/字节保留，不执行任何桌面 opener。
- [settings.js](../../../desktop-tauri/updater/settings.js) 区分活动下载/校验与已暂停但后台 worker 未结束。前者提示“仍有活动下载或校验任务。请暂停任务后正常退出并重新打开，再更新。”；后者提示后台任务仍未结束、仍占安全锁及正常退出重开步骤。
- [update.rs](../../../desktop-tauri/src-tauri/src/update.rs) 保留 `TRANSFERS.try_write()`，拒绝文案明确“下载、校验或测速任务仍未结束；已暂停的任务也可能仍占用安全锁。请暂停任务后正常退出并重新打开，再更新。”。Rust 只看到锁，不能可靠区分 worker 状态，因此不伪造“已暂停”判定。
- 未改读锁获取范围及跨 `bridge.call(...).await` 生命周期，未清除 isDownloading、未 drain worker、未释放锁、未改变保存/退出流程。仅 UI 不阻挡仍不够，Rust 继续独立阻挡。
- 未改 renderer/index/main.js、版本、生产配置、更新 feed；用户可见打开失败 catch 由 UI agent 处理。

## 红 → 绿

1. 扩充 [settings.cjs](../../../desktop-tauri/updater/qa/settings.cjs) 后先运行，退出 **1**：期望“仍有活动下载”及正常退出重开步骤，旧文本只有“先暂停…再安装”。修复后退出 **0**。
2. 新 [shell-contract.cjs](../../../desktop-tauri/updater/qa/shell-contract.cjs) 修改前退出 **1**：旧分支仅检查 `p.is_dir()`，未接文件 parent helper。修复后退出 **0**。此项是源码结构断言，不冒称原生 IPC 执行。
3. 新 [shell-path.rs](../../../desktop-tauri/updater/qa/shell-path.rs) 在 helper 创建前 rustc 退出 **1**（缺模块）；创建后编译与执行退出 **0**，2/2通过。实际在 macOS 临时目录检查文件→parent、目录→自身、不存在/相对/空路径、socket、悬空链接及特殊字符；每项创建的文件/目录在测试内清理。
4. 新 [transfer-lock.rs](../../../desktop-tauri/updater/qa/transfer-lock.rs) 使用与产品相同的 Tokio RwLock，验证持读锁时暂停状态不允许写锁、worker lease drop 后才可写、持写锁时不能新读；1/1通过。这是独立锁原语测试，**不是 Tauri core_call 真正运行/退出重开测试**。
5. JS 新增重开等价状态：paused 历史 + isDownloading=false 可保存历史并请求安装；活动/暂停未结束两条路径均不能调用保存及安装。保留模式撤销、进度、历史保存失败和重试等原有回归。

## 最终命令与退出码

工作目录为项目根，已有工具链与缓存来自 `/tmp/biodl-tauri-toolchain`；未安装依赖，Cargo 使用 `--offline`。

```sh
node desktop-tauri/updater/qa/settings.cjs
# exit 0
node desktop-tauri/updater/qa/shell-contract.cjs
# exit 0
/tmp/biodl-tauri-toolchain/rustup/toolchains/stable-aarch64-apple-darwin/bin/rustc --edition=2021 --test desktop-tauri/updater/qa/shell-path.rs -o /tmp/biodl-shell-path-qa
/tmp/biodl-shell-path-qa
# compile/run exit 0；2 passed
PATH=/tmp/biodl-tauri-toolchain/rustup/toolchains/stable-aarch64-apple-darwin/bin:$PATH CARGO_HOME=/tmp/biodl-tauri-toolchain/cargo CARGO_TARGET_DIR=/tmp/biodl-shell-lock-target cargo test --offline --manifest-path desktop-tauri/updater/qa/lock/Cargo.toml
# exit 0；1 passed；仅编译缓存中的 Tokio 与独立测试，不构建产品
python3 -B -m unittest discover -s desktop-tauri/updater/qa
# exit 0；现有通道测试2/2
 git diff --check -- desktop-tauri/src-tauri/src/main.rs desktop-tauri/src-tauri/src/update.rs desktop-tauri/updater/settings.js desktop-tauri/updater/qa/settings.cjs
# exit 0
```

工具链探测中 PATH 无 rustc/cargo，常见 HOME Rust 目录不存在；父 agent 提供已存在工具链。两次尝试直接链接产品缓存 Tokio rlib 均退出1（E0463，缓存目录并非传统 deps 布局且不可直接解析依赖），随后改用独立 [测试 manifest](../../../desktop-tauri/updater/qa/lock/Cargo.toml) 从已有 Cargo cache 离线编译通过。没有将工具环境失败记成产品缺陷。没有运行任何后台任务。

## 尚未验证

- 未运行日用 GUI、Tauri 原生 IPC、Finder/Explorer/xdg-open；未实际退出重开或安装更新。
- 无 Windows/Linux 实机测试。macOS Rust helper 证明平台无关路径规则，但不代表全平台 shell 成品验收。
- UI 保存完成、正常退出、worker 收尾和下次启动恢复仍需未来独立候选验收；本轮仅澄清可操作步骤且保留安全锁。锁被持有时不能安装，不以提示改动声称安全 drain 已实现。
