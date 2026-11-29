# HRA首表与来源核验整改

2026-11-21，用户反馈日用HRA查询特别慢，并明确先编号清单→8行两来源表→首行探测/国内优先→列底手动全部校验。该要求覆盖历史自动推荐整列核验规则。

## 已确认责任与根因

当前安装0.2.3的后端与整改前源码都在首表之前逐Run详情、逐Run目录及缺大小HEAD。HRA专用UI绕过普通首行探测，只有裸URL与加入按钮。8行已实现，缺的是两阶段协议核验，不应归咎网络。

合成22Run44文件真实解析计数：原49次metadata（额外workbook/manifest另计），缺大小0–44 HEAD，HEAD名义12秒总预算不含所有排队；metadata经cncbPage串行单次20秒。不是线上耗时测量。已安装后端同样计数；未提取包内renderer，不冒称安装版UI逐行核查。

## 当前源码实现

- query默认project+分页清单，44文件4次metadata、0文件探测；所有官方候选保留，协议未解析单独标记。
- probe按官方run/name证据惰性解析Run详情并缓存mates及两协议，不猜地址。先首文件HTTPS/FTP各1；点击整列再检查其余43。全列后metadata共26（project1+page3+Run22）。
- 新check-hra-source贯通main/preload/Web/CLI/Tauri allowlist；取消、查询换代、provider拒绝终态保留。HTTPS HEAD，FTP仅TYPE/SIZE控制请求，不下载正文。8秒整项deadline，responseMs包含本项解析与探测、不含排队，非吞吐量。
- UI真正thead/tbody/tfoot，8行6页，pending/partial逐项状态，失败手动重试；翻页0探测、跨页勾选不被核验改变。加入仅核验可用selected，不自动入队。普通项目首Run三源只推荐，不自动整列。

## 父独立回归

使用既有staged NODE_PATH：
```sh
node --test scripts/check-project-tag-aware.js scripts/check-project-study-hra.js
node scripts/check-project-sources.js
node scripts/check-hra-first-table-ipc.js
node scripts/check-hra-probe.js
```
14/14、sources、真实IPC计数及probe全部通过，git diff --check通过。真实parser/main/controller、tag-aware DOM模型及合成transport，不是原生GUI或真实公网耗时证明。旧自动205/查询HEAD/未核验加入断言保留历史说明后按最新规范更新，不以旧绿充新契约。

## 尚待核对

- 延后MD5已补：手动整列才enrichMetadata，每代一次官方工作簿或明确manifest；首行0额外metadata。同代已available首行复用probe不重HEAD，metadataByFile按精确fileKey回填，命名冲突省略，未知不伪装MD5已验证。
- 测试隔离纠正：新增enrich默认依赖曾使部分fixture可能隐式访问真实网络，未计数，不把那轮称离线。已显式注入缺失依赖并安装fail-closed guard，连接尝试即使被业务catch也退出失败；修后后端各测试均0 attempted connections，UI另有进程内guard。不是OS级流量审计。
- 一次真实公开HRA006275只读实测已完成：17:00:09–17:00:21，首表API数据2217.9ms，44/44文件，project+3page共4GET全200、查询期0HEAD/FTP。随后首行HTTPS真实Run详情+HEAD200，responseMs1224、size16276644395；FTP单次8秒超时，未重试。整次11498.05ms，但首表不等待这段FTP探测。见[live JSON](live-readonly-result.json)和[一次性脚本](live-readonly-qa.cjs)。未全列/下载正文/登录账号；FTP默认匿名控制探测不等于SIZE已发成功。2217.9ms是源码API清单就绪，不是原生首屏像素时间。
- 原生候选实际界面尚未验；用户具体慢编号尚未提供。
- 日用安装未更新、未发布、未改Pro；不得声称用户现有版本已经修好。
