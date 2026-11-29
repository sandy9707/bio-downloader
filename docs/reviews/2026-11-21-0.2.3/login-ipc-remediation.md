# 登录错误分类 IPC 补漏

2026-11-21。Mac 原生首次登录失败已由 A 确认属 AX 输入问题，准确粘贴后成功试用，本修正不将其追认成产品登录失败。只读链路检查另发现真实错误分类损失，父授权最小修正。

## 缺陷及修正

[身份 session](../../../src/main/lite-identity-session.js) 已产生安全 `IDENTITY_REJECTED` / `IDENTITY_TIMEOUT`，但 [身份 IPC](../../../src/main/lite-identity-ipc.js) 原白名单遗漏两者，再映射为 `IDENTITY_UNAVAILABLE`。Rust 桥只保留 message，使 renderer 精确中文回退也无法辨别。

IPC 现仅在 login 通道增加这两个 code，并独立生成固定安全中文，绝不转发传入 error.message。其他通道、未知 code、敏感前后缀仍维持原通用错误。未修改 renderer、index、API 客户端或 Rust 桥，未进行真实登录/网络请求/构建。

## 回归与首轮测试遗漏

首轮 [check-login-feedback.js](../../../scripts/check-login-feedback.js) 直接 mock window.api rejection，绕过 IPC，未发现二次净化损失，不能以原绿结果声称整链分类通过。

现在补实际 session → 实际 IPC → sidecar JSON → Rust message-only 投影 → 实际 renderer 监听器的合成集成测试，包含拒绝/超时及未知/敏感前后缀。模拟 Rust 投影前检查当前桥确实取 error.message；没有运行 Rust 原生实例。调用时按 preload 的同步解构语义复制 credentials，避免 renderer 清空原对象造成测试假缺陷。

已先红；调整 harness 的 preload 同步复制后，再以只在内存禁用新白名单的旧语义运行，确认仍红于 REJECTED 显示通用错误（exit 1），不改磁盘产品文件。新实现绿。直接 IPC、identity-runtime、login-transfer-intent、语法和 scoped diff 检查通过。runtime 首次缺根目录 axios，使用现有打包 dependencies 的 NODE_PATH 重跑通过，无安装依赖。

HTTP200 success:false/error 目前在 API adapter 归类 UNAVAILABLE，尚无可信业务拒绝协议证据，不在本修正中猜测改成密码错误。下一候选需同步重构建 Mac/Windows，再验安全错误分类；当前候选成功传输证据不因此作废，亦不能冒充新错误分类已原生验证。
