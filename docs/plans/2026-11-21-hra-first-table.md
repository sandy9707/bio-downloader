# HRA First Table Implementation Plan

**Goal:** 按用户16:12明确规范，先编号元数据来源表，8行分页，首行探测延迟，国内可用优先，用户点击列底全部校验才核验全结果。

**Architecture:** 保留现有完整工作台及查询取消generation。将HRA元数据候选与协议可用性核验拆开；首表不得等待文件HEAD或逐文件补大小。独立受控probe通道返回逐项状态/实际大小，明确challenge即停止、不得绕过受控权限。首次只探测第一文件HTTPS/FTP，不自动整列核验。一般项目同样遵循最新手动整列规则。

**Tech Stack:** Node main IPC、原renderer DOM、现有CNCB解析、Tauri共享资源。

## 已确认缺口
- renderer HRA分支直接return，表内裸URL、无两协议核验；8行已实现。
- hra-project查询内逐Run详情/目录补全及fillMissingSizes HEAD阻塞首表。
- 普通项目推荐后自动整列核验，与本次最新指令不同。

## 步骤与验收
1. 只读比较已安装包与工作树；本地fixture记录查询请求路径/数量，区分metadata与文件探测，不以静态猜测代替事实。
2. 新红测试：44文件metadata返回时0 HEAD/FTP数据探测；第一表8行、两源pending；只首行两probe；未点击时无第二文件probe。完整目录不能由猜测URL伪造。
3. 修改src/main/hra-project.js和main.js必要IPC：metadata不补大小；独立probe必须权限/来源白名单、取消、限时、失败不跨安全边界。大量Run metadata路径按实际schema优化，完整候选不能丢文件。
4. 修改renderer.js HRA状态与tfoot：逐项pending/checking/available/failed/blocked；首行延迟为响应时间非吞吐；列底全部校验覆盖所有页，逐项反馈；加入仅所选且验证可用文件，不自动入队。
5. 普通表去掉自动全列，保留首Run完整mate组与国内优先推荐；取消、跨页选择及旧query返回隔离保持。
6. 测试实际renderer函数与DOM路径，不stub关键loader/probe决策。44文件6页，末页取消后全列校验不重选、不自动入队，失败或challenge停止规则精确验证。
7. 更新共享交互契约Lite行与复现入口，不改Pro；真实只读公开编号测首表时间/请求序列（必要时用户提供其慢编号），不登录、不下载数据、不修改正式安装。原生候选验收单列，不用浏览器重构冒原生。

## 边界
用户当前日用0.2.3未被上一轮源码整改替换。禁止覆盖日用/发布/修改Pro。现有dirty tree保留，不重置、不自动commit。先fixture红绿再少量公开元数据检查，不绕过验证码/访问限制。用户已要求修正，无需再次询问执行模式。
