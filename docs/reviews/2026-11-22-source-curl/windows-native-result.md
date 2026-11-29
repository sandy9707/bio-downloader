# Windows140 原生候选尝试：停止于构建，未通过窗口验收

2026-11-22，THEY / they\we。本轮不是正式包、未发布、未安装、未启动 GUI。前轮真实 curl worker 24/24 成功仍有效，但不能替代本次原生成品验收。

## 完成的内容

- 先读 AGENTS、HANDOFF Windows、LOCAL_UPDATE_POLICY、source-curl README 与 windows140-2037-result。
- 只读确认 Rust/Cargo 1.100.0、MSVC 14.44 / VS2022 BuildTools、Python 3.14.2、Node 22.23.1、Explorer Session1；既有缓存 `C:\Users\we\BioLiteQA-Tauri` 只作依赖来源，未覆盖。
- 本轮唯一远端根 `C:\Users\we\AppData\Local\Temp\biodl-native-20261122-2058-6c7a9e`。独立 Cargo registry 副本、target、profile、WebView2、TEMP/TMP。没有复制生产账号。
- 父 FINAL FREEZE 后从当前 dirty root 快照174文件，不使用旧产品源码、不复制 Mac staging。Windows 按原 stage.py 自行生成 UI/resources，含新 source policy、curl、HRA撤权与renderer恢复修改。
- **174/174 冻结输入、121/121 staged app资源、18/18直接复制UI资源 SHA256一致**。这是stage验证，不是exe内嵌或安装包资源验收。[清单](<windows-native-manifest.json>) · [机器结果](<windows-native-staged-verification.json>) · [源码快照](<windows-native-source.zip>)
- stage后按原Windows构建流程设置 OPENSSL_MODULES；aria2 1.37.0、Axel 2.17.14 启动成功。首次未设置该变量的aria2只读探针失败，不计通过。

冻结main `43e8eada98e2139c8169b3c8746716b3ffb28d956a0b3db6a431381b99be06fb`；renderer `ecde16d2c5183d07f2d32ee036153b65115c045cb08fd1e747696d0da5b44899`；index `3a310c86c3fa50cb1f97f2bdec6cc74d7253c5b99d02a953a5fbc99a19e1c444`。

## 构建失败及授权边界事件

1. 首次调用已安装cargo绝对路径并用 `--release --offline --locked`，但子进程rustc仍从PATH命中rustup shim。发生stable同步、rust-src组件下载尝试/rollback/conflict，cargo exit101。**不能声称本轮完全没有全局rustup触碰**；没有人为重装或清理全局工具链。[首次失败](<windows-native-build-decoded.txt>)
2. 经父同意，改用已安装toolchain的cargo/rustc/rustdoc绝对路径，并从PATH移除.cargo/bin。一次后台job在会话turn结束后丢失：job_output unknown，本地输出0字节；重试前远端确认无cargo/rustc/link/rustup进程且本轮exe不存在，没有冒用旧产物。
3. 同源重试加入 `RUSTUP_AUTO_INSTALL=0`、已核实的 `RUSTUP_TOOLCHAIN=stable-x86_64-pc-windows-msvc`，最终exit1。日志仍有一次sync/downloading rust-src，因此按父指示停止后续构建，不再下载/安装/修全局缓存。具体再次触发者未定位，不能断言已完全隔绝rustup。[重试失败](<windows-native-rebuild2-decoded.txt>)
4. 重试最终Cargo报错为 `src-tauri/icons/icon.ico` 缺失。原Windows build.ps1第32行有从root icons复制ico，本轮QA脚本漏了这一步；属于QA脚本遗漏，不是产品源码缺陷。尚未修复重试，不能将成品记为通过。
5. 只读原因检查：项目build.rs只有 `tauri_build::build()`；检查的祖先与快照source未发现rust-toolchain文件；实际toolchain rustc是110592字节普通文件，.cargo/bin/rustc是指向rustup.exe的符号链接。未检查/修改全局rustup组件状态。[只读诊断](<windows-native-cause.txt>)

## 未执行项目

- 没有生成本轮native exe，故没有原生窗口、真实settings IPC13来源保存/重开、首表、截图或包内内嵌资源结论。
- 已准备同用户Explorer令牌的无注册启动方案及CDP脚本，但**均未执行**；没有创建计划任务/服务/启动项，没有取SYSTEM或其他用户令牌。
- 没有生产账号/权益伪造、真实源大下载、installer、签名私钥、发布、Pro/Linux改动或电源修改。

## 清理

删除前Resolve-Path精确核对本轮根，所有子项无reparse点，相关QA进程0。仅删除本轮远端根，删除后Test-Path=False。原有4个BioDownloader与3个node进程保留。全局rustup不清理、不回滚、不重装；旧QA缓存和日用保持未覆盖。

[清理证据](<windows-native-cleanup.txt>)。本机证据和冻结zip保留于本目录；无本轮GUI或下载进程残留。

## 下轮必要条件

先解决工具链何处仍触发rustup自动组件同步的问题，确认严格离线和不修改全局环境后才再构建；QA脚本补齐现有Windows流程中的icon.ico复制。沿用冻结源或在源码变化后重新快照并验hash。原生exe成功后，才可继续独立profile的实际IPC、保存/重开与首表验收。
