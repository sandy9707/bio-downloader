# 整改候选：macOS 原生成品验收

2026-11-21。**这是当前0.2.3源码整改候选，不是已发布0.2.3，也不是完整发布验收。** 原历史设计审查不改写。沿用已加载的skill-guard/impeccable及原生例外；没有浏览器重建、DOM注入、假UI数据或真实账号。

## 构建与身份

- 最初构建成功后父发现两项回归，该候选从未启动；[过程日志](candidate-build-superseded.log)。收到最终冻结和独立复核许可后重新stage、重新构建，未复用旧renderer。
- 冻结renderer SHA256 `a0a6153969667d3d16d6b893048ee39e7a0d87827dc8df3d5018ebf7860d9f77`；index SHA256 `f50b1575476f226e05983c9cd86b39ff7254a7168e6d8ebc1b076f328a7e0990`。stage前逐项断言匹配。
- package/Cargo/Tauri配置均0.2.3，identifier保持 `com.biodl.downloader.lite`。从stable配置生成临时覆盖，仅将createUpdaterArtifacts设false；CLI仅 `build --bundles app --ci --no-sign -- --locked --offline`。未运行release/publish/mac_bundle、未改版本、未构建更新制品。
- [最终构建日志](candidate-build-final.log)：exit0、114.89MiB。rust-objcopy缺libLLVM导致strip debug info警告，编译与打包成功；未擅改工具链掩盖警告。
- 将生成app复制到本轮临时根、本机ad-hoc签名，`codesign --verify --deep --strict`成功；[身份与可执行摘要](candidate-identity.json)。日用正式安装不被覆盖。

## 实际操作与结果

全部截图为原生Tauri/WKWebView，AX按控件操作，系统键盘输入。1280×800和1000×650为回读的逻辑窗口尺寸，图片为Retina双倍。部分截图右上系统浮层不是产品。

| 验收项 | 实际步骤及结果 | 原生证据 |
|---|---|---|
|8Run入队|查询公开PRJNA727404，CNCB核验8Run，点击加入队列(8)，未点击任何下载按钮。新增8，总估算118.04GB。|[查询结果AX](candidate-10-results-ax.txt)、[入队](candidate-11-added.png)|
|待开始连接|传输列表为正在0/完成0/失败0，同时常驻显示“待开始8个文件（尚未发起下载）”和“查看BioProject队列（8）”。|[摘要截图](candidate-12-pending.png)、[AX](candidate-12-pending-ax.txt)|
|回准确队列|点击摘要按钮回到下载中心BioProject，并滚至待下载队列，而非仅返回页面顶部。|[返回](candidate-13-return.png)|
|选择计数|取消第一文件，保留7/8，开始按钮显示7个文件、96.58GB。|[返回后AX](candidate-22-retained-final-ax.txt)|
|改名、重复加入保留|原生改名后，重新点击来源“加入队列(8)”，提示新增0、8已在队列。第一项改后的实际名称`renamedsra.sra`与未选状态都保留；其余7仍选。未声称输入字节与原尝试QA-renamed.sra完全一致，键盘事件/输入法影响了这次测试名称；验收的是已生效名称的重复入队保留。|[主证据：改名与勾选保留](candidate-22-retained-final.png)、[重复加入AX](candidate-21-duplicate-renamed-ax.txt)|
|全不选|队列区域“取消全选”后0/8，所有单项下载灰态；开始按钮文本0个文件，原生AXEnabled=0。没有通过点击开始来试探。|[截图](candidate-23-none-selected.png)、[禁用属性](candidate-zero-enabled.txt)|
|小窗暗色|1000×650暗色，待开始8摘要和返回按钮可见可操作；全不选仍有8待开始，是队列总数而非选择数。|[小窗暗色](candidate-24-small-dark-pending.png)、[返回队列](candidate-25-small-dark-return.png)|
|账号说明|我的显示Pro共用账号、Lite会员与Pro流量分别计算；前往官网注册按钮及浏览器打开官方用户中心后选择注册的说明。未点外链，未登录注册。|[账号页](candidate-03-account.png)、[AX](candidate-03-account-ax.txt)|
|设置更新|实际点检查更新，显示“当前已是最新版本”；只是正式feed仍为0.2.3，绝不表示候选已发布。未下载安装。|[更新提示](candidate-05-update-check.png)、[AX](candidate-05-update-check-ax.txt)|

### 工具问题与观察限制

- 第一轮查询尚未完成即转去我的/设置，返回项目显示“已取消；未完成的编号仍待核验，迟到结果不会写入或入队”。当时找不到加入8按钮是预期取消状态，不是产品按钮故障。留在项目页重查成功。
- 首次AX输入未形成生效改名，随后用原生键盘完成真正改名；只以最终截图/AX验证保留，不把前一尝试写为通过。
- 同名“取消全选”在项目表和队列各有一个。为防止误点项目表，在临时目录编译小型AX辅助器，将查找范围从可读“待下载文件队列”节点后开始；只是原生可访问性查找，不改UI、不注入脚本。辅助器随临时根清理。
- 小窗截图继承了既有滚动位置，顶部标题部分出界；没有重置滚动后重现，不将其扩大为固定裁剪bug。新增待开始摘要实际可见，回队列确实滚到正确区域。

## 明确未验证

- **没有下载118.04GB或任何数据文件，没有登录、注册、支付、安装更新、插件变更或生产写入。** 元数据/来源可用性查询与检查更新会访问公共服务。
- 下载完成A后追加B不重复提交、暂停中的worker状态、失败重试、断点恢复、已有文件保护等，由父的独立源码/真实IPC回归覆盖；本次原生未执行下载，不能把这些提升为原生成品PASS。
- 暂停后更新安全锁提示需要活跃/暂停worker；本轮没有创造该状态，只看普通检查更新。文件→父目录的原生打开、真实注册外链浏览器唤起、登录错误时序未操作，不借源码绿结果冒充UI端到端通过。
- 仅macOS arm64，未验Windows/Linux；本轮未再跑detector、不重新给整产品设计评分。

## 日用安全、隔离与清理

1. [退出前基线](candidate-daily-before.json)：正式PID6074，active0，completed/failed/extraction也0；保存了整个transfers对象规范SHA和四个历史集合规范SHA。确认无活动后原生Quit菜单正常退出，无kill。
2. 临时根 `/tmp/biodl-remediation-20261121.8QZIB2`，成功候选PID20678；通过`open -n --env BIODL_LITE_DATA_DIR=…/profile`启动。后端profile独立，但原identifier仍共用单实例及潜在WebKit存储；不宣称完整新系统用户隔离。没有清日用WebKit。结束前将暗色恢复亮色。
3. 候选正常Quit后验证进程退出、profile无活动/完成/失败传输：[测试末态](candidate-test-final-state.json)。解析绝对路径等于预期根后撤销本轮app登记，删除本轮app/profile/modules/配置/辅助器整个临时根。没有本轮DMG需要弹出。
4. 重新登记并打开正式安装，PID39441，active0；四历史集合摘要与退出前一致。本轮临时根不存在，LaunchServices不含本轮路径且含正式路径：[恢复清理回执](candidate-cleanup.json)。
5. **整个transfers对象SHA与退出前不一致**，除四集合外当前对象还有version/revision。未保留原revision值，故只如实记录全对象哈希差异，不宣称逐字段证实唯一revision变化；能证实的是任务历史四集合完全一致。更早已有其他QA/Trash登记不属本轮，没有清理或声称系统只剩一条。
6. 历史[会话路径记录](candidate-session.json)指向的本轮临时根现已清理，不是可运行交付。构建输出仍在工程target构建缓存，非日用安装、未启动/登记该路径，未发布。

**结论：本轮指定的无下载原生队列连续性、传输入口、账号说明及普通更新检查通过；完整下载和暂停更新等边界仍按上述未验项记录。**
