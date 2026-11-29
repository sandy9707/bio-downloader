# Lite 共享账号后端：客户端要求与未实现矩阵

本文件是现有本地客户端的集成契约，不是服务端已上线证明、部署说明或生产写入授权。唯一业务规则来源仍是 [会员规则](plans/2026-11-09-membership-policy.md)；此处只聚合真实 transport、共享身份/产品隔离与尚缺服务端能力，不另造第二套会员规则。所有地址必须由可信主进程 host 配置，无默认生产 URL；本轮未联网、未读凭据、未读取旧生产源码、未运行后端或写账号/权益。

## 1. 实际客户端入口和 HTTP 边界

实现：[身份 adapter](../src/main/api-client.js)、[runtime](../src/main/lite-identity-runtime.js)、[权益 adapter](../src/main/lite-entitlement-adapter.js)。导入模块不会自动安装或发送请求；runtime 显式需要 `identityBaseUrl`、`entitlementEndpoint`、`request`、`authorizeSender` 和 `ipc`。不能从 renderer/settings 接收这些可信能力。

| 能力 | 当前真实 adapter method / route | 请求体 / 状态 |
|---|---|---|
| 登录 | `POST`，HTTPS root `identityBaseUrl` + `/api/auth/login` | `username,password,source:'desktop'`；runtime 实际使用 |
| 注册 | `POST`，同 root + `/api/auth/register` | `username,password,email,source:'desktop'`；仅 adapter 能力，未接当前 Lite runtime/UI，不代表权威注册/三日试用已实现 |
| 请求重置 | `POST`，同 root + `/api/auth/password-reset/request` | `email`；仅 adapter 能力，未接当前 Lite runtime/UI |
| 确认重置 | `POST`，同 root + `/api/auth/password-reset/confirm` | `email,code,newPassword`；同上 |
| Lite 权益 | `GET`，**完整使用 host 配置的 `entitlementEndpoint`** | 无 body/query；不得发明固定 route 或默认生产地址 |
| 付款/续费/发券/兑换/通知确认 | **NOT_IMPLEMENTED：未定义 Lite transport method/route** | 不能调用旧 pay/redeem/consume 来假装完成，待权威服务契约与授权 |

身份 root 只允许 HTTPS、根路径、无 userinfo/query/hash；输入白名单字符串非空且每字段至多1024字符。身份请求10s、禁重定向、响应上限65536、body上限16384。runtime 对身份 request 注入 `proxy:false`；独立身份 adapter 本身不设置该字段，host 必须提供安全 transport。身份 adapter 只做 HTTP/业务失败处理，稳定身份校验在 private session 中完成，不可直接将原始 response 公开给 renderer。

权益 endpoint 要求 HTTPS、无凭据/query/hash，禁止旧 `/api/user/info`（含编码/尾斜杠变体）；仅独立 adapter 的显式测试选项可允许 loopback HTTP，runtime 不开启该选项。请求：

```text
GET <host.entitlementEndpoint>
Authorization: Bearer <private login token>
X-Lite-Account-Id: <stable accountId>
Accept: application/json
```

账户头至多256、token至多8192，均须无空白/控制符的可打印ASCII。transport 必须真正遵守 `maxRedirects:0` / `beforeRedirect`、`proxy:false`、AbortSignal、deadline/字节限制，不得转发凭据到下一跳。默认权益超时10s，配置范围1–60000ms，响应上限最大65536字节。401/403清会话；其它失败 fail closed 但可保留身份。禁止把 token 放 URL、公共 settings、IPC snapshot、日志、错误或持久化文件；错误不得透传 axios config/body/cause。可信主进程 transport 当然会收到凭据，这不是允许把 request trace 输出给用户。

## 2. 共享稳定 UID 与独立产品权益

[shared identity](../src/main/shared-identity.js) 要求可信登录成功返回 `token` 和已有稳定 `uid` 或 `accountId`；若两个 ID 都有必须相等。ID必须非空、无首尾空格、字符串≤256；不按用户名、token、设备或本机 profile 推导，不复制账户库，不靠旧 info 补号。缺失/冲突稳定ID即拒绝登录。服务端应直接返回原账号ID；缺号迁移必须另行设计与授权，不能由查询隐式补写。

同一个 UID 可同时有 Pro 与 Lite 权益，但 `isActive`、余额、流量额度、Pro 到期与 token 都不是 Lite 授权依据。服务端须按 token 验证真实主体，再比对账户头，不能把 `X-Lite-Account-Id` 当认证来源；存储、查询、revision 和失效策略按产品隔离。Lite不得变更 Pro 流量/会员语义，不恢复流量扣费/云下载/代理。共享账号不取消本机 Lite profile/任务隔离。

## 3. Lite 权威响应与租约

可信权益接口 HTTP 2xx 返回 JSON object，原始字段如下（示意字段不是自签授权接口）：

```json
{
  "accountId": "existing-stable-uid",
  "product": "lite",
  "status": "active",
  "serverNow": "2026-11-09T05:00:00.000Z",
  "expiresAt": "2026-12-09T05:00:00.000Z",
  "revision": "opaque-authority-revision",
  "validForMs": 60000
}
```

- `accountId` 必须与登录一致、`product` 必须精确 `lite`。缺字段/旧 `isActive`/wrong product均不可授权。
- `serverNow` 与非永久 `expiresAt` 是严格毫秒UTC ISO格式；`trial/active` 必须在 `serverNow + 单调经过时间` 后仍未到期。`permanent` 必须 `expiresAt:null`。`expired` 返回拒绝，不授予缓存许可。
- `revision` 为非空字符串≤256，由权威服务给出。客户端只校验/投影，不把 opaque revision 排序，也不实现跨会话防回滚；权威服务须管理变更、撤销和产品隔离，不能声称本地已有实时撤销/持久revision裁决。
- `validForMs` 整数1–300000ms，最大5分钟，即使永久也要短租约。往返耗时与缓存年龄均用 monotonic clock扣除；到边界就重新获取，离线/错误不得以旧缓存延长。租约未到期前不保证立刻感知远端撤销。
- 墙上本地时间 `Date.now()` 不授予/延长权益；服务端当前时间才决定三日试用和到期，用户改本机时间无效。校验JSON不是认证，必须来自可信已认证adapter，不能暴露 renderer 权益setter。

## 4. 业务权威与 NOT_IMPLEMENTED 矩阵

金额全部人民币整数分；规则详见唯一会员规则文档，不以报价函数代替支付事实。

| 项目 | 本地已实现 | 服务端必须实现 / 尚未实现 |
|---|---|---|
| 登录身份 | 四auth adapter、UID校验、私有session、owner IPC/runtime | 原账号稳定ID+token权威响应、token有效性/轮换/撤销；当前远端是否满足尚需另行授权只读确认 |
| Lite授权 | 产品/UID/schema校验、≤5min单调租约、失败关闭 | 独立Lite权益存储和已认证查询；当前无已确认生产endpoint |
| 注册试用 | `trial:3`及纯固定天数算术；adapter可请求注册 | **NOT_IMPLEMENTED**：每个新注册账号一次、服务端权威时钟、原子幂等发放，不能靠重装/客户端请求重置 |
| 购买与续费 | 报价/纯到期算术 | **NOT_IMPLEMENTED**：支付订单、权威回调校验、金额校验、去重、事务应用权益、退款处理；月/季/年固定30/90/365天，`max(serverNow,currentExpiry)`续期，永久不降级，trial不能叠加 |
| 首月优惠 | 显式资格true报价680分，否则980分 | **NOT_IMPLEMENTED**：每账号首次成功月购一次；并发未付款订单不可重复兑现，资格占用/成功消费/退款后恢复政策需权威定义，券是否消耗首购仍待确认 |
| 其它价格 | 季1980/年3980/永久3980（原价40000划线） | **NOT_IMPLEMENTED**：服务端独立校验套餐与实付，不相信客户端price/eligibility |
| 老用户赠送 | 严格预览、旧订单脱敏normalizer、gift-proposal-only | **NOT_IMPLEMENTED**：原UID绑定的权威历史付款/退款ledger、完整性核验、原子幂等最高档发放/兑换与审计；先只读预览再由用户确认生产写 |
| 赠送阈值 | 净实付≥4000永久；2000–3999年度券；1000–1999月券；不足1000无 | **恰40元享永久会员**；实付减成功退款、去重订单/渠道交易、排除赠送与钱包重复计数；pending/缺退款历史列待核而非0退款 |
| 券/祝贺 | 仅规则/预览 | **NOT_IMPLEMENTED**：绑定账号、仅最高档、一次性幂等兑换，券未兑换不开始计时；永久首次登录祝贺须服务端一次确认 |

离线mock成功只证明客户端接受某份可信响应，不代表注册、收款、三日试用发放、历史退款、生产迁移或端到端服务端已实现。不得为这些 NOT_IMPLEMENTED 项返回假的成功测试；本轮没有这些功能的客户端transport，也没有上线动作。

## 5. 旧代码只读已知不足 / 远端待确认

以下仅引用已有[会员规则中的先前只读摘要](plans/2026-11-09-membership-policy.md)，**本轮没有新增读取旧生产文件或远端核实**：旧login摘要未返回稳定UID；旧user/info虽有uid却补邀请码/UID并SET用户，不能当无副作用只读补救；旧存活订单有TTL/token归属问题，余额不是累计实付，未见退款台账不等于没有退款。旧实现版本和现网是否一致仍待核。

尚需用户单独授权的远端只读确认：实际服务/数据库目标与版本、登录稳定ID字段、Lite endpoint及token主体绑定、产品独立schema/revision/撤销机制、无写入的数据导出路径、支付与退款ledger及历史完整性。HTTP GET或后台页面不自动等于无副作用；不可直接调用已知可能写入的info/admin接口。这里不授SSH、secret读取、账号操作、部署、合库、迁移或生产write权限。

## 6. 最小离线验证与边界

[新增窄专项](../scripts/check-shared-backend-contract.js) 使用真实身份/权益adapter→private session、同一UID，验证Pro响应拒绝→Lite租约成功→TTL重新查询权威expired；附缺UID、401/403、过期与墙钟/脱敏组合。只注入本地 `request`，无公网/loopback/真实axios调用，主动阻断网络并stub axios导入；不会mock注册/支付成功，不复制现有完整会员suite，也不新增package入口。

```sh
NODE_PATH='/Volumes/lev/Documents/app/闲鱼业务/20260712_生信原始数据下载器/node_modules' node scripts/check-shared-backend-contract.js
node --check scripts/check-shared-backend-contract.js
git diff --check
```

既有专项已覆盖更全面的schema、超时/abort、IPC/runtime owner、重入、真实本机axios限额/redirect等；此新增专项不运行它们、不把其真实axios loopback当本轮的纯注入保证。所有结果仅为本地客户端契约证据，不是远端实现/发布验收。
