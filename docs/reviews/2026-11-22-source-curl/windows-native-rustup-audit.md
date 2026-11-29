# Windows native：仅只读 Rustup 原因审计

2026-11-22 21:29后按父请求执行。没有重建、没有执行cargo/rustc/rustup、没有创建新远端QA根、没有安装或改全局。仅通过PowerShell读取现有registry源、文件属性/摘要和限定配置项；SSH工具自身正常建立临时进程。审计jobs均收集exit0。

## 能证实的内容

1. [rebuild脚本](<windows-native-inspect/rebuild.ps1>) 明确将RUSTC/RUSTDOC设为安装toolchain下绝对exe；PATH前置toolchain/bin并过滤`.cargo\\bin`；cargo绝对调用；`CARGO_NET_OFFLINE=true`、`--offline --locked`、`RUSTUP_AUTO_INSTALL=0`和命名stable工具链均设置。
2. [二次日志](<windows-native-rebuild2-decoded.txt>)仍含`syncing channel updates`、`downloading component rust-src`。但[SSH包装脚本](<windows-native-inspect/remote.py>)分别capture stdout/stderr再写两个流，**日志整体行序不能视为跨流真实时间线**；不能从rustc版本行在日志尾推断rustup发生于某一具体crate。
3. [定向缓存源扫描](<windows-native-rustup-audit.txt>)未在tauri、tauri-winres、embed-resource、wry、webview2、proc-macro2、quote、anyhow等命中`rustup`/`rust-src`或指定sysroot调用模式；只命中rustc_version测试中的Command::new("rustc")。
4. 扩至现有registry全部`.rs`做精确字符串扫描，[结果](<windows-native-rustup-all.txt>)只有注释/测试提及Rustup，没有找到`rustup component add rust-src`或构建代码调用证据。**因此不能归因于tauri Windows资源构建依赖主动加组件。**不排除未包含的非Rust脚本、字符串拼接或非当前缓存代码。
5. [二进制和配置检查](<windows-native-rustup-config.txt>)：已安装toolchain的cargo/rustc/rustdoc都是普通文件、摘要已记录，不是指向rustup的symlink。rustc PE说明Rust Compiler1.100.0。[早期诊断](<windows-native-cause.txt>)则证实`.cargo/bin/rustc.exe`为rustup.exe符号链接。检查的路径祖先Cargo配置未发现wrapper/rustup项；当前SSH环境未发现RUST*/CARGO*变量。此前祖先和本轮source未发现rust-toolchain文件。

## 结论边界

**首次rustc命中shim有证据；二次为何仍触发Rustup尚未定位到具体调用者。**现有静态证据不足以承诺某个env补丁即可确保无下载/全局写入。不能宣称确认是tauri/winres，不能用再次联网构建试错来验证猜测。

## 下轮QA方案建议（仅建议，未实施）

- 全部Rust工具继续绝对调用；将RUSTUP_TOOLCHAIN改成已核实toolchain目录的**绝对路径**而非`stable-*`跟踪名，避免shim按命名通道更新；仍保留AUTO_INSTALL=0。但这只是缩小风险，不是阻断保证。
- 不再继承完整SSH PATH，仅加入已核实MSVC/SDK所需路径、toolchain/bin和系统目录。排除所有rustup/shim目录；显式清除RUSTC_WRAPPER、RUSTC_WORKSPACE_WRAPPER等继承项，核查Cargo祖先config。
- 新QA专用RUSTUP_HOME与CARGO_HOME及TEMP/TMP，绝不把全局`.rustup`作为可写home。编译工具仍可从现有toolchain绝对路径只读执行。若需要复制toolchain，先列大小与授权，不自动大拷贝/下载。
- QA PATH可放一个拒绝执行并记录参数的`rustup.exe`哨兵（或拒绝所有unexpected Rust工具解析的wrapper），发现调用立即失败。**仅PATH wrapper无法拦截绝对路径rustup调用，也不能保证无网络/全局写入**；不把它当安全沙箱。
- 要承诺严格禁止下载和全局写入，应先具备已授权的进程级网络/写权限隔离机制，或经审计证明所有子进程调用路径；本轮没有此保证，不继续构建。不要为此擅改系统防火墙、全局ACL或创建新账号。
- 下一次若获准诊断，命令输出应实时单流持久记录，并记录每个子进程路径/父PID与exit标记，以定位首次异常调用；先核验纯工具版本查询，无下载能力后才编译。
- 同时补齐既有Windows构建脚本的icon.ico复制；父发现Mac需既有updater config override，也应沿用已审查配置而非改变产品源码。上述与rustup根因是不同问题。
