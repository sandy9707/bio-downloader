# Lite 预览通道 Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 0.2.2 用户手动原位安装首版 0.2.3-preview.1，此后的预览更新由「设置 → 高级模式」控制。

**Architecture:** 原生端持有模式和修订号，分别查询固定 HTTPS 清单并比较 SemVer，验证签名和版本后在传输独占锁内提交安装。设置页按当前产品版本和模式缓存提示，切换设置即废弃旧请求。签名、清单校验和发布共用正式／预览版本规则。

**Tech Stack:** Tauri 2 updater、Rust semver、原生 JavaScript、Python 3 / PyNaCl、NSIS、Debian。

---

1. 用临时目录回归 `desktop-tauri/updater/release.py` 与 `publish.py`。默认通道应拒绝 `0.2.3-preview.1`，显式 `--channel preview` 允许测试签名与清单。发布前核对渠道、制品路径与两平台签名，在本地对原子发布脚本测试重复发布、版本倒退与通道隔离。
2. 在 `desktop-tauri/src-tauri/src/update.rs` 保留传输锁、窗口来源校验、签名版本约束。增加稳定／预览候选选择、模式变更通知和提交安装前的同步校验。用隔离 Tauri 测试程序核对默认通道、同号转正、误投、撤销及签名失败。
3. 在 `desktop-tauri/updater/settings.js` 增加显式开关、分类缓存、过期回调丢弃。用 `node desktop-tauri/updater/qa/settings.cjs` 验证冷启动、切换、历史保存、安装重试、过期回调和重新启动。
4. 同步 `package.json`、`package-lock.json`、Rust Cargo 版本和 `tauri.conf.json`。设置页与侧栏标明预览版。构建协作方核对 NSIS 的显示与安装顺序、DEB 的 `0.2.3~preview.1` 和软件内部 SemVer。
5. 回报已执行的隔离回归、构建参数与各平台待验项。工作树交回主代理。
