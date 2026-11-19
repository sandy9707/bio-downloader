# Windows x64 原生构建

在 Windows x64 上安装 Visual Studio 2022 C++ Build Tools、Windows SDK、Rust stable (x86_64-pc-windows-msvc)、Python 3、WebView2 Runtime 与 `@tauri-apps/cli` 2.x。使用干净的产品源码目录。将 `cargo.exe`、`rustc.exe` 所在目录加入当前构建进程的 `PATH`。

准备官方 Node.js v22.23.1 Windows x64 独立 `node.exe`，用该版本 `SHASUMS256.txt` 中的 `win-x64/node.exe` 项校验。0.1.3 安装目录的 `resources/app.asar` 经 `@electron/asar extract` 解包后可取得 `node_modules` 和 `src/bin/win32`。完整保留 aria2 目录的 DLL、证书和许可证。Axel 与 MSYS DLL 来自安装目录的 `resources/bin/win32`。

```powershell
.\desktop-tauri\windows\build.ps1 `
  -Runtime .\inputs\node.exe `
  -Modules .\inputs\app\node_modules `
  -AriaDirectory .\inputs\app\src\bin\win32 `
  -AxelDirectory .\inputs\bin\win32 `
  -Tauri .\node_modules\.bin\tauri.cmd
```

脚本将运行时放入 `resources/runtime.exe`，生产依赖放入 `resources/app/node_modules`，两套引擎放入 `resources/app/src/bin/win32`。OpenSSL 提供程序由此目录加载。Tauri 保留稳定通道的公钥和更新地址，使用 `--bundles nsis` 生成安装器，把更新签名留给持有稳定私钥的发布机。

安装器位于 Cargo target 目录的 `release/bundle/nsis/`。在独立目录安装后，使用新建的 `BIODL_LITE_DATA_DIR` 和 `WEBVIEW2_USER_DATA_FOLDER` 启动客户端，核对会员状态、下载来源、暂停恢复和设置页的更新检查。
