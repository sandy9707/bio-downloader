# Lite 桌面稳定更新

## 首次从 Electron 迁移

0.1.x 用户暂停传输、退出旧版，从 Lite 下载中心安装同平台的 0.2.0 桌面版。macOS 将应用放入「应用程序」后打开，Windows 运行官方安装器。用原账号登录，核对会员有效期、下载目录与任务记录，再恢复队列。原 Lite profile 和下载文件应保留到用户确认迁移完成。后续版本从「设置 → 软件版本」检查并确认安装。Linux CLI/Web 发行继续使用 Debian 软件包。

## 构建和签名

宿主注册 `tauri-plugin-updater` 2.14.1 及 `check_stable_update`、`install_stable_update` 两个命令。原生端校验主窗口的本地来源。应用设置显示候选版本，用户确认后传对应版本号。显示发行说明时使用纯文本。请在下载任务空闲时安装。

构建时合并 `stable.conf.json`，例如在 `desktop-tauri/src-tauri` 运行 `npx @tauri-apps/cli@2.12.6 build --config ../updater/stable.conf.json`。配置含稳定公钥、签名版本校验和固定 HTTPS 清单。Windows 可在构建机生成 NSIS 安装器后传到签名机处理。正式私钥保存在签名机的用户机密目录，下列工具默认从此目录读取。签名前确认候选制品已通过安装验收。Python 发行工具需要 PyNaCl。

macOS 更新制品为 `.app.tar.gz`，Windows NSIS 为 `.exe`。命令示例在 updater 目录执行，文件名替换为已验收的实际文件名。

```sh
python3 pack_macos.py './accepted/BioDownloader Lite.app' ./accepted/Lite.app.tar.gz
python3 release.py sign 0.2.0 ./accepted/Lite.app.tar.gz
python3 release.py sign 0.2.0 ./accepted/Lite-Setup.exe
python3 release.py manifest 0.2.0 --base-url https://biodown.ye.aimeals.cn/downloads/lite/tauri/stable/0.2.0 --output ./accepted/latest.json --notes '更新说明' darwin-aarch64=./accepted/Lite.app.tar.gz windows-x86_64=./accepted/Lite-Setup.exe
python3 release.py check ./accepted/latest.json ./accepted
```

本地 `manifest` 和 `check` 都验证制品数据、签名者以及受签名保护的版本号。`publish.py` 是独立发布步骤。安装验收后运行 `python3 publish.py ./accepted/latest.json ./accepted`。它先写入固定版本目录，逐个回读并核对公网 SHA-256，最后原子替换 `latest.json`。同一版本只允许重发完全相同的清单及文件。修订已发布的版本时使用更高版本号。

## 本地安装演练

在 macOS 编译单独的验收器。验收器用 Tauri 的测试运行时和官方 updater 完成查询、签名校验与应用替换。临时服务仅监听 127.0.0.1，使用测试密钥和隔离应用目录。

```sh
cargo build --manifest-path qa/native/Cargo.toml
python3 qa/local-install.py qa/native/target/debug/lite-updater-local-qa
python3 qa/local-install.py qa/native/target/debug/lite-updater-local-qa --app '/path/to/accepted/BioDownloader Lite.app'
```

验收覆盖 0.1.99 → 0.2.0 安装、损坏下载、签名版本与清单不符、当前已是最新版本。最后一条命令对已验收的 `.app` 重复演练。Windows 需要在隔离用户目录实际运行正式 NSIS 安装器并核实重启版本。发布后从正式版检查一次，与清单同版本时应显示当前已是最新版本。
