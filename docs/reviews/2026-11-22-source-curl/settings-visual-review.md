# 来源设置视觉复核 · 2026-11-22

## 边界与复现

使用 Ego Lite TaskSpace 91，仅本轮 file:// 视觉 fixture；已 `task.finish({keep:[]})`，没有保留标签。不启动日用或宿主服务器，不连生产，不升级 Ego。Ego 提示有新版，本轮没有运行 upgrade。

[生成器](build-settings-fixture.cjs)读取当前原始完整 HTML、全部内联及链接 CSS、共享 policy，并从实际 renderer 按函数边界提取设置函数与原 showToast。只替换设置 IPC 为内存 fake；CSP 禁网，资源内联。不是重画页面，也不是宿主 IPC/原生落盘验收。实际页面性能资源列表无 HTTP(S)请求。[复现浏览器脚本](verify-settings-browser.mjs)保存同一流程；运行后必须按脚本尾注单独 finish。

## 实际浏览器结果

- 实测 viewport 为 1280×800 和 800×700（每次同调用 CDP resize 后读取 innerWidth/innerHeight，并截图）；第一次跨调用的 metrics 未保持，早期 [before](settings-desktop-before.png) 是 1630×945，仅缺陷证据，不能当目标尺寸通过证据。
- 原有五组仍保留。[原组截图](settings-desktop-original-groups.png)。全部 13 个来源下拉存在，逐行 scrollWidth 不超过 clientWidth，页面无横溢。桌面下拉238px内容宽，窄屏440px内容宽。
- 初看发现默认选项长文在旧200px下截断。仅将新来源选项改成「来源默认」「跟随上方类型」并对 `#sourceDownloadPolicies` 在宽屏采用240px列；窄屏仍用原单列。优先级完整说明保留在来源段落。
- [桌面上半](settings-desktop-1280x800.png)、[桌面下半](settings-desktop-lower.png)、[窄屏上半](settings-narrow-800x700.png)已实际读取图像核查。BioDownloader（curl 分段）完整可读，原风格保留；Tab从GSA-Human到GSA，focus-visible为true，2px outline可见。
- 实际 selectOption 触发 change：GSA curl写 `custom/native/curl-range`；其他来源native写 `custom/native/axios`。不是直接调用保存函数代替交互。
- 成功状态：[窄屏成功](settings-narrow-success.png)。模拟IPC失败后磁盘替身仍保留native/axios，不把失败的aria2当作已保存；[持久行内错误](settings-narrow-error-persistent.png)显示原因与重试方法。随后实际点击恢复按钮，13源均default，maxConcurrent=7不变，[恢复状态](settings-narrow-reset.png)。

## 保留限制

原全局 toast 在800px下过长会截断，且短暂遮挡底部恢复按钮；[错误时toast截图](settings-narrow-error.png)。本轮没有改全局toast体系，来源新增的持久行内提示完整可读。初次点击因toast拦截超时，检查状态并等真实display:none后再次点击成功；不强制点击绕过。宿主IPC持久化、原生安装包仍须父流程验收。

## Detector（一次CLI）

运行 `impeccable detect renderer.js index.html --json`，退出2是primary findings而非工具失败。[原始报告](impeccable-detector.json)有3项：旧配色 `#6366f1/#fff` 4.47:1 advisory、旧全局 `#fff/#f4f6f9` 1.1:1 warning，以及旧 `<img>` 无src warning；均line0的全文件静态规则。此次新增来源区不引入上述色值或img，renderer无finding。没有伪称有精确pre-change detector快照；依据实际新增段与已读取原CSS/原HTML归因，未据旧全局finding扩大整改。detector发生在视觉缩短option/来源列宽修正之前，后续只改文本和scoped宽度，不新增颜色/图片。

## 回归

视觉修正后重跑：UI5 + HRA tag/study16 = 21/21，外网尝试0。`node --check renderer.js`、既有 `sync-linux-web.js --check`通过。所需依赖用现有 `NODE_PATH=$PWD/desktop-tauri/src-tauri/resources/app/node_modules`，不安装依赖。
