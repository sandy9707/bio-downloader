# Windows140 原生候选与真实设置IPC：2026-11-23续验通过

## 结论与边界

在THEY / they\we / Windows11 x64完成**非正式native exe候选构建、原生窗口、真实settings IPC、13来源+原5协议组、GSA curl DOM变更保存/退出重开、候选随附runtime/modules真实curl 24/24**。无installer、签名私钥、发布、日用覆盖、生产账号或权益伪造。

本轮未做HRA公网首表查询（不将旧证据冒作本次窗口查询）、未新增真实源大下载、未验证Windows TLS专项/公网性能。当前版本标识仍0.2.3，不能把QA候选当正式发行。

## 源与构建

沿用父2026-11-22 FINAL FREEZE的本机源码zip，不取旧Windows产品源码。main `43e8eada98e2139c8169b3c8746716b3ffb28d956a0b3db6a431381b99be06fb`，renderer `ecde16d2c5183d07f2d32ee036153b65115c045cb08fd1e747696d0da5b44899`，index `3a310c86c3fa50cb1f97f2bdec6cc74d7253c5b99d02a953a5fbc99a19e1c444`重新核对一致。

新唯一远端根 `C:\Users\we\AppData\Local\Temp\biodl-native-20261123-0738-a41d8f`。复制现有真实toolchain到该根，独立RUSTUP_HOME/CARGO_HOME/target/TEMP，RUSTUP_TOOLCHAIN设**本轮toolchain绝对目录**，RUSTC/RUSTDOC/cargo均绝对路径，PATH过滤全局shim。用户虽授权独立补组件，实际此次无需下载；成功日志无sync/downloading。旧夜间rustup同步/rollback事件仍保留，不能因此改写前轮历史。

Windows自行stage；补齐原build.ps1中的icon.ico复制。仅QA环境 `TAURI_CONFIG` 提供updater空pubkey和空endpoints、禁updater artifacts，未修改产品配置。最终cargo offline locked release成功3m26s，exit marker0。[合流构建日志](<windows-native2-build.txt>) · [exit marker](<windows-native2-exit.txt>)

候选exe SHA256：`e824e91bebd13c38057dd5732e53ced0eda956702e07f018924c984b31eb3eea`。

**174输入、121候选resources/app文件、18直接复制UI文件逐项SHA一致**；UI编译进exe并经真实窗口验证。未声称逐字节从PE反向提取全部嵌入资产。[资源回执](<windows-native2-resources.json>) · [冻结清单](<windows-native-manifest.json>)

## 原生窗口与隔离

同用户Explorer既有COM broker：Shell.Application.Windows().FindWindowSW桌面Document.Application.ShellExecute，启动锁定本轮exe/cwd/profile/webview的launcher。不创建计划任务/服务，不取SYSTEM/其他用户token，不修改既有进程。

重开后native PID29092，Session1，exe本轮路径；sidecar runtime PID54768父29092；WebView2 PID54212父29092，命令行user-data-dir明确本轮webview/EBWebView，CDP42958。[进程映射](<windows-native2-reopened-processes.txt>)。从同桌面会话EnumWindows证实HWND22939186属于PID29092、visible=True、标题BioDownloader Lite；不是仅进程判断成功。[实际HWND](<windows-native2-window-actual.txt>)

SSH Session0直接Get-Process MainWindowHandle=0/EnumWindows无结果不能代表窗口不存在；最终用同Explorer桌面执行枚举取得上述证据。

## 真实设置链

CDP访问**实际Tauri内置页http://tauri.localhost/**，调用未替换的window.api→Rust core_call→随附Node sidecar/main。没有mock IPC/内存fixture、没有替换策略/账号API。

- getAppVersion=0.2.3、downloadEngineSchema=3；13个来源select和原5个协议select断言通过。
- 首次顺序检查保存过GSA-Human curl custom；正式GSA检查将真实select值设curl-range，dispatch change，等待真实renderer保存队列，host getSettings读回 `{mode:'custom',engine:'native',rangeTransport:'curl-range'}`。
- 原生finish_close退出后通过同broker重开，同profile getSettings再次读回GSA custom curl-range，13/5仍通过。
- 独立profile/settings.json仅导出白名单schema/engines/sourcePolicies，与主机读回一致；不导出账号/token。[白名单盘上设置](<windows-native2-disk-settings.json>)
- 点击跳过首次指引→设置→配置下载器后截图，父可直接查看GSA/GSA-Human curl分段选中状态。截图为实际WebView2页面，不是单独浏览器fixture。

[保存回执](<windows-native2-settings-final-save.txt>) · [重开回执](<windows-native2-settings-reopen.txt>) · [保存截图](<windows-native2-settings-final-save.png>) · [重开截图](<windows-native2-settings-reopen.png>)

已亲看重开截图：实际设置页GSA、GSA-Human显示BioDownloader curl分段，来源列表/左侧0B/s可见。截图未一次覆盖13项，数量由真实DOM和IPC回执证明；原5协议组数量亦有断言。

## 候选随附runtime/modules真实curl

只把原24项test复制至本轮候选resources/app/tests（QA文件，不修改产品源码），用该候选resources/runtime.exe运行，实际require相邻候选src/main模块及其node_modules。系统curl8.19.0 Schannel，**24 pass /0 fail /0skip**；TEMP/TMP本轮tmp，loopback合成文件，无真实源大下载。[完整回执](<windows-native2-bundled-curl.txt>)。此为候选运行时链，仍不是公网吞吐或Windows TLS专项。

## 真实失败及修正记录

- 首次本轮PowerShell ErrorActionPreference Stop把cargo stderr正常Compiling行转成异常；只修QA脚本编译段Continue并检查真实exitcode，保留[首次日志原件](<windows-native2-build-initial.raw>)。
- CreateProcessWithTokenW虽返回PID，launcher实际0xC0000142未起；CreateProcessAsUserW缺权限1314；都未算成功，未提SYSTEM权限。改现成同用户Explorer COM broker才实际成功。
- 初版QA查询选项字符串引号错误仅脚本SyntaxError，修后重跑；第一次截图有首次使用指引遮挡，随后真实点击跳过并打开下载器面板重拍。失败回执保留windows-native2-*，未修改产品源码。

## 清理

最后用原生finish_close关闭候选；检查本轮相关进程0、精确Resolve-Path等于本轮root、根与子项无reparse后，仅删除本轮目录（包括工具链副本、profile、WebView2、target、exe）。Test-Path=False，原4个日用Pro BioDownloader和3个node进程均保留。无任务/服务注册需要撤销。[清理回执](<windows-native2-cleanup.txt>)。所有后台jobs已收集，无activejob遗留。

本机证据、源码zip与manifest保留；未将候选复制到日用目录或发布平台，未改Pro/Linux/电源设置。
