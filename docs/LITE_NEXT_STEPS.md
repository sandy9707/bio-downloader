# Lite：当前验收与下一步

更新时间：2026-11-11，第256自动续轮。本目标未完成；本次续轮额度已用尽，不延长、不标记完成。所有工作仅在独立 Rebuild，未提交、推送、打包、发布或操作生产。

## 当前可靠基线

- 最近完整 `npm run test:local:core`：第255轮退出码0，日志 `/tmp/biodl-local-core-255.6m9ypM`。含默认、检查点/累计解压预算、事务绑定/历史/持久索引/只读重启发现、所有权、CLI及离线会员预览/共享契约；具体命令见 [package.json](../package.json)。它不是所有平台、浏览器或真实来源验收。
- 第242轮实际 Electron 采用/普通成功/403单次拒绝/有进度后取消通过；宿主索引与完成历史一致，主线程亲看原GUI MD5绿。非全部按钮验收。证据目录 `/private/var/folders/nd/plrkhgh524q5ftrdcgtym3z00000gn/T/check-desktop-tail-adoption-LEEhOG`。
- 普通gzip使用真实 inflateCopy 检查点，受控修补后继续；小单成员三损点验证不每处从零重扫。累计解压预算含重播，协议v2能力门在spawn前拒旧构件；仅本机临时编译，不是三平台分发。
- 缺尾实验仅在明确短文件与完整小前缀一致时采用，网络量仍等于完整小对象。新目标全验/独立备份/宿主CAS/事务索引已验；默认关闭。重启接口只读，不自动补完成或发布。
- 原CLI32KiB本机native直链通过；Web原HTTP/SSE/强杀读回/重连通过。不能把VM/API当浏览器双页面/按钮验收。

## 下一步优先级

1. **共享权威后端与迁移预览**：需人明确限定远端只读目标/字段/方式。当前未授权，不读凭据、不SSH、不调用已知可能写库的info/admin接口。先核原稳定UID、付款与退款ledger、历史完整性、Lite独立权益endpoint，再输出脱敏预览；生产合库、发券或权益写入仍须第二次确认。接口要求与NOT_IMPLEMENTED矩阵见 [共享后端契约](LITE_SHARED_BACKEND_CONTRACT.md)。注册试用、支付/首月资格、券兑换、永久首次祝贺尚未落地权威服务。
2. **产品接入**：默认身份服务未配置，Web/CLI身份host仍未接；尾采用默认off。不能直接开默认绕过未验证的后端或安全边界。保原队列/引擎/旧断点，继续按真实原GUI验收。
3. **大文件与平台**：缺尾完整前缀方法尚非大FASTQ优化；三平台helper构建/Windows Unicode和大偏移/Linux兼容、正常资源携带和实际来源验收未完成。没有新授权不自动大下载，不触客户文件。
4. **恢复与证据管理**：已有独立宿主锚点持久链和只读核查，但没有自动恢复、history-committed receipt、受控证据删除/管理与完整断电矩阵。文件系统保护为best-effort pathname，不是敌对dirfd原子或同UID防篡改保证。
5. **测试不稳定性**：保留第224/230/240未知请求及第253 Web替换计数3≠2失败。最终加了方法/路径/阶段/worker端口诊断，单跑与第255聚合未复现，不等于已解释根因。native首1%采样改为真实事件ACK屏障，两次27项通过；不重建旧失败因果。

## 接续纪律

- 先读 [AGENTS](../AGENTS.md)、[剩余验收](LITE_ACCEPTANCE_REMAINING.md) 与 [完整实施账本](plans/2026-11-09-complete-lite-optimization.md)。现有dirty工作区含大量新增未跟踪源与脚本，不清理、不reset、不把全部diff算本轮。
- 本机测试依赖：`NODE_PATH='/Volumes/lev/Documents/app/闲鱼业务/20260712_生信原始数据下载器/node_modules'`。使用Node launcher的Electron脚本不要直接改成electron执行。
- 未经人请求不扩续轮上限或恢复目标调度；本目标保持active/未完成。继续工作仍可在原本地边界内推进，远端权限不得从自动消息推定。
