# 发布前跨平台验证环境盘点与执行计划

2026-11-21。只读环境盘点；未访问远端、凭据、生产服务，未启动系统服务、虚拟机或 GUI，未上传或触发 workflow。当前 macOS 候选由 A 独立负责，本计划不运行 stage，不改其资源或 target。

## 用户后续决定与Windows现场纠正（2026-11-21）

用户明确Windows就是既有 **140 / THEY**；Linux延期，下面Linux步骤仅留方案，本轮不继续。按 [HANDOFF Windows入口](../../AI_AGENT_HANDOFF.md#windows-真机构建与桌面验收) 找到既有key认证 `WE@192.168.50.140`，严格known_hosts只读连接已成功。12:48左右确认Windows `10.0.26200.8457`、Node22.23.1、Cargo1.100.0、Tauri2.12.6、Explorer session1。Windows当前可用；先前“未确认”仅是未获远端探测授权时的状态，不能继续当作阻断。

正式Pro四进程仍运行，本轮不停止或修改。独立构建根 `C:\Users\we\BioLiteQA-remediation-fk55d0ul`，本轮170文件冻结源码与父指定renderer/index哈希相符，旧缓存仅复制/只读，使用独立target、offline locked build、无签名。首次引擎probe因测试脚本漏设OPENSSL_MODULES失败，按现有Windows build机制补齐该进程环境后重试；不修改产品引擎逻辑。构建/新候选结果后续另记，不复用旧回执。

## 1. 初始只读盘点（后续Windows状态以上节为准）

- 本机 `Darwin arm64`。PATH 未找到 docker、podman、colima、limactl、orb、qemu-system-x86_64、qemu-x86_64、prlctl、VBoxManage、multipass、wine、wine64、pwsh、dpkg-deb。系统应用目录未见 Docker、OrbStack、UTM、Parallels；HOME 常见 Docker/Colima/Lima/OrbStack 配置目录不存在。进程名称检查无虚拟化运行时（字符串包含 orb 的系统 TextInput/Framework 路径是误匹配，不算 OrbStack）。这说明**本轮没有确认可用的本地 Linux x64/Windows 执行环境**，不泛称全机绝无任意虚拟机。
- Node、Python、已有 Rust/Node20/macOS Tauri 缓存可运行。只能在 Mac 执行平台无关源码/协议测试，不等于 Linux/Windows 原生执行。
- 本地保留完整旧 [release-0.2.3 evidence](../../../.evidence/release-0.2.3/)：DEB、Windows EXE、冻结源码、manifest、Linux harness 与原生回执。可以离线读归档/校验，不需要下载。
- 历史 Windows 11 x64 现场为已授权过的局域网主机；本轮按父指示**未探测其连通性、未 SSH、未读取凭据**。旧报告记载临时账号/构建目录已经清理，不能假定旧环境仍在。
- 历史 Linux 是 Debian13 amd64 容器+PRoot Ubuntu22.04/Debian12 用户空间；本机无已确认同类宿主。镜像摘要只是回执，不是本机可运行容器。

## 2. 旧证据的准确地位

[Linux报告](../../releases/0.2.3/linux-acceptance.md)、[JSON](../../releases/0.2.3/linux-acceptance.json)、[Windows报告](../../releases/0.2.3/windows-acceptance.md)及[发布清单](../../releases/0.2.3/release-manifest.json)只对应旧 0.2.3：

| 旧制品 | SHA-256 | 作用 |
|---|---|---|
| Linux amd64 DEB | `93cc13949eb8feb123bde59b5979c40c3abb2efb9a4fb86eb64227bdf0321241` | 可作为经过验证的运行时/依赖/引擎离线缓存，不能作为修复候选 |
| Windows x64 EXE | `1ac6ad6101f2ea5a16397f831a7297b7fa92f6f4df28e43d43482829c856769b` | 原包/升级基线，不含本轮整改 |

旧 Linux 错误首件曾被撤回，不使用其 `fd35fb…` 缓存。旧 Linux provider-stop 0/7 已留历史，不改写为新结果。

## 3. 本机可立即做的无 stage 验证

父会话收到计划后，以下工作可与 Mac 构建并行；不改产品、不使用生产 profile。

```sh
# 项目根
node scripts/check-linux-build-host.js
node scripts/check-linux-runtime-preflight.js
node scripts/check-linux-cli-contract.js
```

- build-host 是 VM 仿真平台守卫：拒绝非 Linux x64 且拒绝前不触发 IO/npm；不是构建。
- runtime-preflight 是合成 ELF 头与权限检查；不是运行 ELF 或 glibc 兼容测试。
- CLI-contract 是源码静态与纯函数检查；不是在线登录。
- 可用 Python stdlib `hashlib` 校验旧 DEB/EXE 对发布 manifest；用 `/usr/bin/ar -t` 只读列 DEB archive，Python `tarfile` 读 data.tar.xz member 内容并比对冻结源码/引擎清单。**不解包至系统目录、不执行包中二进制**。若新增审计脚本，应保存本轮报告目录，按实际字节核验，不复用旧 PASS。
- 当前 [check-linux-web-runtime.js](../../../scripts/check-linux-web-runtime.js) 可在 Mac 临时 profile/回环服务执行，但父已跑过类似全套，本轮不重复；也不把 Mac Web bridge 回归命名成 Linux 成品验收。

## 4. 真正 Linux 离线候选构建：当前受宿主条件限制

[build-linux-deb.py](../../../scripts/build-linux-deb.py) 第62行主动要求 Linux x86_64；其 copy_portable_aria2 会真正执行包内 aria2。**不改平台判断、不借 Mac 打出未运行的包冒充验收**。旧 [build-final.sh](../../../.evidence/release-0.2.3/linux-qa/harness/build-final.sh) 硬编码旧临时目录，不直接照跑。

获准提供 Linux x86_64 主机/容器后，可完全离线用现有最终DEB作为cache，不重新下载依赖；需要 Python3、dpkg-deb、glibc>=2.34、OpenSSL3 等现有运行时。以下命令仅在该宿主，本机不执行：

```sh
# QA为本轮独立目录，source为当前源码冻结副本（不含node_modules/target/凭据）
# source-manifest.json必须是本轮重新生成，含version/debianVersion/frozenAt/linuxFiles。
# linuxFiles沿builder白名单覆盖当前实际src/main等新模块；不能机械用旧125项。
mkdir -p "$QA/cache-root" "$QA/out"
printf '%s  %s\n' 93cc13949eb8feb123bde59b5979c40c3abb2efb9a4fb86eb64227bdf0321241 "$QA/cache.deb" | sha256sum -c -
dpkg-deb -x "$QA/cache.deb" "$QA/cache-root"
python3 "$QA/source/scripts/build-linux-deb.py" \
  --source "$QA/source" --manifest "$QA/source-manifest.json" \
  --cache "$QA/cache.deb" \
  --cache-sha256 93cc13949eb8feb123bde59b5979c40c3abb2efb9a4fb86eb64227bdf0321241 \
  --aria2 "$QA/cache-root/opt/bio-downloader-lite/bin/linux/aria2" \
  --aria2-manifest "$QA/aria2-manifest.json" \
  --aria2-manifest-sha256 a619b3b996daf46e4eea2d21db7945edae30de93f1c53044735a21abfdabf646 \
  --output "$QA/out"
```

cache.deb为上面已核验旧最终DEB；aria2-manifest来自旧 [40文件manifest](../../../.evidence/release-0.2.3/linux-qa/aria2-manifest.json)，调用前再核其摘要。builder严格核依赖锁未变、冻结源码摘要、40文件引擎及HTTPS/SFTP特性；若依赖锁变化应停止，不绕过约束。候选仍0.2.3时只放本轮out，不覆盖原发布制品，不生成新feed。

### Linux新候选必做，不可用旧回执替代

1. `dpkg-deb -x` 解至本轮私有root；核125项以外新增模块及全部冻结清单。用其自带Node跑本轮可靠性、provider-stop、队列回归。
2. 用包内 CLI/Web、独立 HOME/BIODL_LITE_DATA_DIR、loopback下载；强制检查实际引擎路径source=bundled，避免系统aria2掩盖包内链接失败。
3. 重测错误旧文件保护、排队暂停立即恢复、完成记录唯一、暂停正常退出重开、CLI/Web数据保留。
4. Ubuntu22.04与Debian12原有PRoot方法可以复用，但宿主/镜像可用性须重新确认；HTTP/TLS回环、引擎协议版本/字节哈希、私有dpkg升级分别记本轮日志。
5. 旧 [check-install.py](../../../.evidence/release-0.2.3/linux-qa/harness/check-install.py) 与 [check-package.py](../../../.evidence/release-0.2.3/linux-qa/harness/check-package.py) 硬编码旧目录、版本、125计数和历史路径。应在本轮QA副本参数化，不改旧evidence，不直接运行旧绝对路径。

## 5. Windows：本机静态范围与外部依赖

[build.ps1](../../../desktop-tauri/windows/build.ps1) 已只读检查：会 stage win32 资源、执行真实 aria2/Axel、Tauri NSIS，需 Windows/MSVC/Rust/NSIS/WebView2/原生引擎和缓存。本机没有确认可用的 Windows/Wine，不能执行或声称Windows候选。

本机可验：JS跨平台逻辑、Rust路径helper公共逻辑、Windows配置/构建输入/锁和旧EXE摘要；Mac Rust结果不覆盖Windows path语义和Explorer行为。

后续经授权使用Windows现场时：复制冻结源到独立构建目录，使用已有缓存并设 `CARGO_NET_OFFLINE=true`，避免远程安装依赖。build.ps1参数 Runtime/Modules/AriaDirectory/AxelDirectory/Tauri/Python必须根据现场确认的现存路径提供，不能沿旧已删除目录猜值；不要在共享Mac stage目录运行win32 stage。

Windows新NSIS以独立标准测试用户+独立安装目录+Lite数据目录+WebView2用户目录验收：首次启动、下载/暂停/重开恢复、文件/目录/不存在路径打开及toast、更新阻挡提示/锁、历史保留、队列衔接。暂停更新仅验证拦截与正常退出重开后的可检查性，不访问/安装线上更新，不用正式签名或改feed。完成后清理本轮临时账号/进程/安装，不动日用。

## 6. 本轮本机实际执行（不是原生验收）

已先向父会话回报计划，再运行以下不触及stage/构建的检查：

| 检查 | 退出码 | 本轮结果 |
|---|---:|---|
| `node scripts/check-linux-build-host.js` | 0 | 非Linux x64在IO前拒绝；仿真Linux仅通过前置门槛 |
| `node scripts/check-linux-runtime-preflight.js` | 0 | 合成ELF类型/边界/权限检查通过，临时目录清理 |
| `node scripts/check-linux-cli-contract.js` | 1 | 旧正则要求 `callIpcHandler('api-get-user-info')`，当前Lite CLI已无此旧入口；不是新候选原生认证失败证据 |
| Python hashlib核旧DEB/EXE | 0 | 两项均与上列发行摘要完全一致 |
| Python hashlib核aria2 manifest | 0 | 与上列40文件manifest摘要一致 |
| `/usr/bin/ar -t <旧DEB>` | 0 | 仅 `debian-binary`、`control.tar.xz`、`data.tar.xz`；不解包/安装 |

CLI静态失败已回报父会话；已读当前CLI确实没有旧Pro login/token/isActive模式，未为拿绿删除断言，也未擅改认证设计。父会话应按现行Lite身份授权模式判断此旧测试是否需替代，不能据此声称登录功能安全或不安全。无后台job、未执行新版Linux打包或Windows构建。

## 7. 验收结论规则

当前可交付“跨平台公共源码回归+Mac候选”；Linux/Windows原生成品仍是**未执行（环境/授权前提未满足）**，不是失败、不是通过。若用户要求完整三平台发布前验收，需要提供/授权相应可用宿主；不以旧0.2.3证据补齐本轮勾选。
