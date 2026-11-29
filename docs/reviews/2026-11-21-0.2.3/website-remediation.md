# 官网说明收尾 · 本地源码整改

2026-11-21。依据 [website-review](website-review.md)，仅修改 [Lite 首页](../../../website/lite/index.html)、[下载教程](../../../website/lite/download.html)，新增[专项离线测试](../../../scripts/check-website-remediation.js)。**未部署、未发布、未操作公网注册/订单表单，线上仍不能声称已更新。**

## 最小改动

- 首页移除已删引导式提取宣传及“开箱即用”无条件承诺；去掉0.1.2默认5并发说法，不硬编码未重新核实的默认连接数；Pro链接统一 BioDownloader Pro。
- 真实已有素材原样保留。0.1.0截图和视频明确标为历史演示，不代表0.2.3完整界面、账号流程或验收；项目查询图继续标既有实测，不捏造新截图。网页短测不代表大文件持续吞吐。
- 首页与教程分别说明：Ed25519验证客户端更新包真实性；不代替数据文件完整性检查，不等于Apple公证/Windows Authenticode；MD5需对照官方摘要，未执行、只计算本地值、缺参考值不等于通过。
- 首下指南放在 `#usage-guide` 内，含 `#first-download` 锚点；现有 `embed=guide` 也能保留步骤，而非将关键步骤放在被embed CSS隐藏的相邻卡片中。
- 先注册或沿用Pro账号密码，在客户端「我的」看Lite权益；新注册3天一次试用，下载启动需登录且具有有效权益。编号查询无需先登录；来源核验不是下载授权，受控HRA须官方申请。另说明到期/无权益、认证网络故障、暂停取消、恢复可能再次验证、避免重复添加。
- Mac不再给sudo移除隔离属性命令。明示现有ad-hoc、未提供Developer ID及公证；建议核对渠道和SHA-256后查看系统「隐私与安全性」本次允许选项，恶意软件/损坏/来源不明时停止，不全局关闭保护。没有增加任何更宽危险命令。

## 政策依据与未改范围

只读参考 [已确认会员规则](../../plans/2026-11-09-membership-policy.md)、[当前权益校验](../../../src/main/lite-entitlement.js)、[当前身份与下载授权](../../../src/main/lite-identity-runtime.js)，以及主进程HRA查询无身份闸的既有实现。历史规则有后续活动演进，**没有用11月9日旧永久划线价覆盖当前先锋活动**。月/季/年价格、动态永久报价脚本、服务端权益、支付与发券均未修改；教程指向用户中心当前订单报价。

## 红绿回执

| 项目 | 结果 |
|---|---|
| 新离线文案/步骤/结构契约，整改前 | **1/9，exit 1**；8项过时或缺失，原本结构资产检查1项通过。[红回执](website-before.json) |
| 同契约整改后（追加短路由锚点验证） | **9/9，exit 0**。[绿回执](website-after.json) |
| 原有网页测速逻辑合成回归 | **6/6，exit 0**；纯注入fetch，不运行真实测速。[回执](website-regression.txt) |
| 两个网页 diff whitespace检查 | **exit 0** |

本地结构检查包括：每页一个h1、ID不重复、页内锚点、首页短路由到教程/用户中心的锚点、Lite本地脚本/图片/视频/案例路径存在。发行资产、外部主题CDN、公网下载地址与服务器路由部署不由存在性测试冒充在线有效性。

```sh
export NODE_PATH="$PWD/desktop-tauri/src-tauri/resources/app/node_modules"
node scripts/check-website-remediation.js
node scripts/check-website-source-speedtest.js
git diff --check -- website/lite/index.html website/lite/download.html
```

## 独立复核：短时授权说明修正

父会话复核指出：认证暂时断网不一定阻止新下载，已确认且尚未过期的授权租约可能仍有效（实现校验上限300000ms）。因此只修教程为“无法取得有效的会员授权时，新下载不会启动；此前确认且尚未过期的短时授权可能继续有效”，保留认证网络排障提示；**没有改权限或租约实现**。

测试增加准确语义的两个正断言及旧绝对说法的负断言，先得到 **8/9、exit 1**（仅该项失败，[复核红回执](website-lease-before.json)），再改文案得到 **9/9、exit 0**（[最终绿回执](website-after.json)）。不是删除测试或放宽权限边界。

## 验证边界

本轮没有启动服务器、浏览器或截图，没有发送公网请求。属于本地内容与HTML结构验证，不是新浏览器视觉验收，不证明真实注册、支付到账、动态权益接口或Gatekeeper/SmartScreen已通过。已有线上审查截图仍代表审查时旧页面；新文案须获部署授权后才能上线，再做实际桌面/窄屏、embed教程及首下链路复测。没有把仍未完成的系统签名/公证包装为已解决。
