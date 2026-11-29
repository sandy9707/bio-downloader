# 单次受控登录拒绝契约观察

2026-11-21，父明确授权仅一次请求。使用唯一 QA 账号，本机 credentials 权限核对 0600，仅提取 username；随机生成错误口令，不使用真实口令，不打印账号、口令、token、UID、config 或响应原文。走实际 production host request 与独立 axios，禁止重定向，无重试。

实际请求次数：**1**。结果：**HTTP 400**，不是 429，停止。没有第二次请求。

采集覆盖遗漏：正常响应分支准备了安全业务消息精确白名单，但 axios 非2xx抛出后 catch 只记录 status/stopped，没有读取 response.data 的安全字段，故业务 error/code/message **未取得**。这不能证明服务端返回200，也不能证明400的业务字段一定是密码错误。不得为了完成分类把所有400或success:false归为认证拒绝。

初次观察后未猜测业务拒绝码。父随后明确授权采用 HTTP400 本身可支持的谨慎分类，而不是凭据对错判断：仅 login 的400映射 `IDENTITY_INPUT_INVALID`，固定提示“登录请求未被接受，请核对账号和密码后重试”。[adapter](../../../src/main/api-client.js)、[session](../../../src/main/lite-identity-session.js)、[IPC](../../../src/main/lite-identity-ipc.js) 和 [renderer](../../../renderer.js) 的登录反馈白名单贯通该 code，已有本地输入错误在IPC也用此固定文案。不修改其他 renderer 区段。401/403仍REJECTED；429、500及200业务success:false仍通用不可用，均不读取/回显服务端消息。

[集成测试](../../../scripts/check-login-feedback.js) 新增400/401/403/429/500/200false合同fixture，经实际adapter→session→IPC→Rust message投影→renderer。400先红为服务不可用，修改后各分支绿，全部带RAW_SECRET的响应字段不泄漏。身份IPC、runtime、login-transfer-intent、bridge normalization、语法及diff检查绿。运行集成测试需现有打包node_modules的NODE_PATH，未安装新依赖。请求总数仍为1，未追加生产验证、未取服务器日志，不声称已知业务body或原生新文案已验。
