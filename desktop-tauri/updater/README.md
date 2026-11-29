# Lite 桌面更新

## 从 0.2.2 安装首个预览版

暂停传输、退出应用，将官网下载的 **0.2.3-preview.1** 安装到现有 Lite 的位置。macOS 覆盖原应用，Windows 运行 NSIS 安装器。重新打开后，设置页与侧栏显示「0.2.3 预览版」，悬停可查看完整版本。核对原有传输记录并恢复队列。已发布的 0.2.2 继续使用原正式清单。

「设置 → 高级模式（接收预览版更新）」默认关闭。手动装过预览版的用户也按这项设置检查。关闭时只查正式版，例如 0.2.3-preview.1 能收到 0.2.3。打开后分别检查正式与预览清单，选择适用于本平台且高于已装版本的最高 SemVer。一条通道暂时不可读时，另一条仍可提供更新。

启动约 4 秒后按当前模式检查，每 24 小时最多自动检查一次。手动检查和切换模式会立即刷新。侧栏提示打开设置页，点击「下载更新并重启」才下载制品。关闭高级模式会清除预览提示、待安装状态和该模式的缓存，取消正在进行的检查或下载。原生安装器开始替换文件后，开关会随安装锁定至重启。

安装前保存传输历史，活跃下载或校验会阻止安装。原生端再次读取当前模式对应的官方清单、核对用户选中的版本与通道，并验证制品签名及签名中的版本。下载进度区分连接、下载和安装阶段。Linux CLI/Web 使用 DEB。

### 旧版迁移

0.1.x 用户暂停传输、退出 Electron 版，从 Lite 下载中心原位安装同平台 0.2.0 桌面版。0.2.0 用户可在「设置 → 软件版本」检查并确认升级。迁移后用原账号核对会员有效期、下载目录和任务记录，再恢复队列。

## 构建参数

- 产品版本、npm 与 Cargo 锁、Tauri `version`、签名版本统一为 `0.2.3-preview.1`。沿用应用标识 `com.biodl.downloader.lite` 和现有配置目录。
- macOS 与 Windows 一律合并 `updater/stable.conf.json`。两条固定 HTTPS 清单在 Rust 端选择。公钥相同，签名强制绑定版本。Mac 构建示例为 `npx @tauri-apps/cli@2.12.6 build --bundles app --config ../updater/stable.conf.json`，从 `desktop-tauri/src-tauri` 运行。若在独立签名机签包，保留插件配置，仅将临时合并配置中的 `bundle.createUpdaterArtifacts` 设为 `false`。
- Windows 沿用 `desktop-tauri/windows/build.ps1` 的 `--bundles nsis --config <临时配置>`。NSIS 以完整的 `DisplayVersion` 做 SemVer 比较。Windows PE 四段数可以同为 `0.2.3.0`。
- Linux Debian control 的 `Version` 使用 `0.2.3~preview.1`。应用及用户可见文件名保留 `0.2.3-preview.1`。用 `dpkg --compare-versions '0.2.2' lt '0.2.3~preview.1'` 和 `dpkg --compare-versions '0.2.3~preview.1' lt '0.2.3'` 检验顺序。

## 签名、生成清单与发布前校验

在 `desktop-tauri/updater` 中执行。Mac 更新制品为 `.app.tar.gz`，Windows 为已验收的 NSIS `.exe`。示例中的 `accepted` 是独立制品目录。Python 工具依赖 PyNaCl。

```sh
v=0.2.3-preview.1
python3 pack_macos.py './accepted/BioDownloader Lite.app' ./accepted/Lite.app.tar.gz
python3 release.py sign "$v" ./accepted/Lite.app.tar.gz --channel preview
python3 release.py sign "$v" ./accepted/Lite-Setup.exe --channel preview
python3 release.py manifest "$v" --channel preview --output ./accepted/latest.json --notes '更新说明' \
  darwin-aarch64=./accepted/Lite.app.tar.gz windows-x86_64=./accepted/Lite-Setup.exe
python3 release.py check ./accepted/latest.json ./accepted --channel preview
python3 publish.py ./accepted/latest.json ./accepted --channel preview --dry-run
```

`manifest` 按通道和版本生成官方制品地址。清单分别位于 `https://biodown.ye.aimeals.cn/downloads/lite/tauri/preview/latest.json` 和 `https://biodown.ye.aimeals.cn/downloads/lite/tauri/stable/latest.json`，制品位于相应的 `通道/版本/` 目录。省略 `--channel` 即按正式版校验。预览版本必须显式选择 `--channel preview`，误选正式版或混用另一通道的官方制品路径均在本地被拒绝。

`publish.py --dry-run` 核验 Mac arm64 和 Windows x64 的官方路径、公钥签名和版本，所有操作均在本地。通过安装验收并获得发布授权后，去掉 `--dry-run` 才会上传。上传程序先放不可变制品并回读 SHA-256，最后在该通道的文件锁内原子替换 `latest.json`。同版重发仅接受相同内容。

## 隔离回归

```sh
node qa/settings.cjs
python3 -B -m unittest discover -s qa -p test_channels.py -v
cargo test --locked --offline --manifest-path qa/native/Cargo.toml
cargo build --locked --offline --manifest-path qa/native/Cargo.toml
python3 -B qa/channel-install.py qa/native/target/debug/lite-updater-local-qa
```

最后一项在 macOS 的临时目录生成测试密钥、两个静态清单与微型 `.app`，只访问 loopback。Tauri 测试运行时使用官方 updater 执行替换。验收覆盖预览升级、同号转正、损坏包、签名版本不符、下载中及验签后撤销，并按请求日志断言普通模式只读正式清单。`qa/local-install.py` 继续提供早期 0.1.99 → 0.2.0 演练。实际成品的原位安装、二次启动及用户历史由各平台构建验收记录。
