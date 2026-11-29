# Gzip copy repair Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Lite 已完成任务可以校验 gzip 并在独立副本补取坏块。

**Architecture:** Tauri 主窗口经现有 sidecar 调用校验服务，按任务 ID 读取历史；局部补取受下载授权和公开直连来源限制。复用既有强 ETag HEAD/Range，完整扫描通过后在同目录发布新文件。

**Tech Stack:** Node fs/zlib/http、Tauri、桌面 renderer。

---

1. 用 `scripts/check-gzip-copy-repair.js` 和本地 HTTP Range fixture 复现多成员损坏与短尾。断言独立输出、取回字节上限和原件完整。
2. 实现 `src/main/gzip-copy-repair.js`，绑定打开的文件与下载历史，支持 EOF、局部比对、失败清理及最终 MD5。
3. 在 `main.js`、`preload.js`、`renderer.js`、Tauri dispatch 与 Rust 更新锁接入一次用户操作。核验 IPC 只收任务 ID。
4. 运行专项、复测 Shared 样例并 stage/build 实际桌面宿主。
