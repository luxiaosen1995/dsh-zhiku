# 知库 · dsh-zhiku

把 B 站收藏夹里的视频变成**可回查原片秒数的本地证据笔记**，也在 DeepSeek Harness（DSH）里整理你的收藏夹。一篇笔记可以整合同一视频的字幕或转写、弹幕、评论，以及联网档由模型自带搜索返回的外部网页引用。

当前正式发行版本：**0.16.1**（2026-12-28，[GitHub v0.16.1 Release](https://github.com/luxiaosen1995/dsh-zhiku/releases/tag/v0.16.1)） · [MIT License](./LICENSE) · 仅从 [GitHub Releases](https://github.com/luxiaosen1995/dsh-zhiku/releases/tag/v0.16.1) 分发，不发布到 npm。

> **v0.16.1 · 异步批量作业队列与审计缺陷修复（正式发行）：** `bili_notes.poll` 新增 `plan_batch`/`start_batch`/`get_progress`/`get_result`/`cancel_batch`/`advance_batch`（持久化后台队列、幂等键去重、崩溃恢复 `done` 不重跑、共享模型租约预算、轻量进度与分页结果），普通 `cycle` 默认预算降为 **3 分钟**（低于宿主提示词缓存 ~5 分钟 TTL）；插件侧模型重试退避取 `max(本地退避, providerRetryAfterMs)`（300s 内完整服从上游提示）。0.16.1 修复：`engines.dsh` 兼容 DSH 0.4.0-rc.1（全新 profile 实机 `dsh plugin add` 首次 exit 0）、崩溃遗留 job 首动作前队列初始化（自动 key/计划正确排除在跑 BV、计划 empty 补 `inFlightJobIds`）、F2 超窗不白睡且保持软失败（不再一次 429 死信）、N3 严格数值解析、批次预算耗尽边界优雅停止且未执行条目可续跑（`cancelled/BATCH_BUDGET_PAUSED`，不罚 watch，`batchModelCallBudget/budgetHint`）、`autoStart:false` 重启不自动续跑、`plan_batch` 共享 `limit` 作为预览别名、`dryRun+refresh` 警告文案准确。全量 verify 935 pass/0 fail、client-smoke/interaction/真实 Chrome browser-smoke 通过、隔离安装与 S3 e2e PASS、隔离实机复测通过；本机 DSH 0.4.0-rc.1 的 desktop profile 已装入 0.16.1，运行中宿主热重载与重启后冷启动自动加载均验证，真实 `start_batch` 1 条成功生成 1 篇 review 笔记（真实模型调用 2 次成功、字幕侧车 101 行、快照核心完整、原片备份 `VIDEO_UNAVAILABLE`）。完整说明见 [CHANGELOG.md](https://github.com/luxiaosen1995/dsh-zhiku/blob/main/CHANGELOG.md)。

> **0.15.1 · 成文共享指南去重、长材料分块断点续跑与局部 diff 重试（2026-12-28）：** `auto` 7 套模板指南共享段只注入一次（-10,315 字符）且体裁多样性不变；超字节预算材料 map-reduce 并逐块原子 checkpoint（崩溃/超时后跨实例只补未完成块，提交后清理）；字幕引文保守模糊对齐带告警且不虚构，claim 级错误局部精简重试加严格槽位护栏。完整说明见 [CHANGELOG.md](https://github.com/luxiaosen1995/dsh-zhiku/blob/main/CHANGELOG.md)。

> **0.15.0 · 工具返回契约与语义设置门禁（2026-12-28）：** Agent `list_notes` 的字符串 bvid 过滤真正生效并默认游标分页；`get_note` 支持 `fields` 投影、`settings.get` 默认精简并支持 `sections` 按需读取（模型目录 30s TTL 缓存）；`status` 与 Agent `bootstrap` 默认轻量（`watch.selection` 契约不变），面板路径保持原样；`poll` 按 reason 聚合跳过项并从只读缓存分页（翻页不重跑轮询），`watch-state` 按批落盘；`tier`/提示词修改须用户确认（`confirmSemanticChange:true`+`userIntent`），面板自改不受影响。完整说明见 [CHANGELOG.md](https://github.com/luxiaosen1995/dsh-zhiku/blob/main/CHANGELOG.md)。

> **0.14.7 · 快照规范化指纹与轻量探测复用、included 缓存穿透护栏、评估缓存扩容与 ASR 断点缓存（2026-12-28）：** 快照 `hashVersion:2` 剥离 `capturedAt` 与动态页面字段，探测一致时直接复用 capture 与视频备份（`refresh` 穿透）；自动轮询对同指纹有效笔记短路复用、显式 `run`/`forceRetry`/`refresh` 一律穿透，指纹保留模型/tier/提示词并支持旧记录读时迁移；评估记录 300→5,000 加索引 LRU 与单 bvid 终身尝试闸门（默认 12）；ASR 逐块 checkpoint 落盘缓存命中仍写侧车；另交付度量基线脚本、116 重复 run 场景分解与隔离安装验证。完整说明见 [CHANGELOG.md](https://github.com/luxiaosen1995/dsh-zhiku/blob/main/CHANGELOG.md)。生产激活仍需在维护窗口安装新 tgz 并重开 DSH。

> **0.14.6 · 省时省 token（2026-12-27）：** 复核真实调用审计后：成文写作占累计等待 89.4%、占直连 token 52.6%，成功率 33.5%；329 次超时占等待 58.8%；重试尝试（`attempt>1`）占直连 token 31.8%、等待 49.4%。本版让完整超时不再同路由自动重发整篇（仅用户显式开启的备用可切一次，`retryable:false` 直接死信，不自动轮询重跑）；字幕引文接受规范化连续子串（可在一行中部或跨行命中，回映原文与秒数并保留紧邻标点，歧义/伪造仍拒绝）；`validationRetries` 默认 1；`settings.update` 只回 `changed` 摘要，`library list_notes` 默认只回摘要；工作区说明引导集中批量调用减少 `run_code` 步数。后台作业队列仍是后续项。完整说明见 [CHANGELOG.md](https://github.com/luxiaosen1995/dsh-zhiku/blob/main/CHANGELOG.md)。

> **0.14.5 模型授权修复。** 模型路由、思考等级、阶段启用、团队开关、备用策略与调用/重试预算只由用户在设置页修改，Agent 的 `bili_notes.settings.update` 对这些字段一律返回 `MODEL_POLICY_USER_ONLY` 且不保存。手动运行和整轮轮询冻结授权摘要，运行中变化即停；不再自动降低思考等级或静默切备用。备用默认关闭，仅用户勾选「允许主模型失败时自动切换备用模型」并保存后生效。插件独立审计见第 5.1 节。

完整介绍、真机截图、开发与验证说明见[项目主页](https://github.com/luxiaosen1995/dsh-zhiku#readme)。

## 1. 安装

从 [v0.14.0 Release](https://github.com/luxiaosen1995/dsh-zhiku/releases/tag/v0.14.0) 下载 `dsh-zhiku-0.14.0.tgz` 与同名 `.sha256` 到同一目录，在 PowerShell 中执行（路径按实际位置替换）：

```powershell
dsh plugin --profile desktop add .\dsh-zhiku-0.14.0.tgz
```

升级本机已有旧版时先移除旧安装，再添加新包；前一个公开版 [v0.13.9](https://github.com/luxiaosen1995/dsh-zhiku/releases/tag/v0.13.9) 保留作回滚：

```powershell
dsh plugin --profile desktop remove dsh-zhiku
dsh plugin --profile desktop add .\dsh-zhiku-0.14.0.tgz
```

安装后完全退出并重新打开 DSH Desktop。全新安装首次启动会生成空的知库数据目录与默认模板，不包含任何真实账号、收藏夹或笔记。从源码构建（产物不入库）：

```powershell
git clone https://github.com/luxiaosen1995/dsh-zhiku.git
Push-Location .\dsh-zhiku\plugin
npm pack --ignore-scripts
Pop-Location
dsh plugin --profile desktop add .\dsh-zhiku\plugin\dsh-zhiku-0.14.0.tgz
```

包的字节数、文件数与 SHA-256 记录在项目主页的 0.14.0 实测表与 Release 说明；请以所下载 Release 资产及 `.sha256` 的实测校验为准。

## 2. 使用

1. 在 DSH 侧栏打开「知库」。首次启动是空库，可直接阅读、配置或同步。设置页纵向分为「账号登录与操作」和「笔记操作」两张主卡，外层默认展开、内层子组默认收起（吸顶快捷跳转条提供常用分组直达 chip 与「全部展开 / 全部收起」，跳转会自动展开目标分组并避开吸顶遮挡）；多数开关即时生效；轮询的每夹勾选在点击时立即保存并同步两侧栏，只有轮询间隔分钟、单轮篇数等数值项点「保存规则」后生效。判断与成文两个功能各自在带「判断 · 」「成文 · 」前缀的「模型、协作与提示词」折叠条内配置，展开后顶部标明当前配置对象；提示词默认全文显示在只读框里，点「编辑」后可改、保存、取消或恢复默认。
2. 打开「设置」页顶部的「账号登录与操作」，点「登录」或「登录新账号」，选择扫码或导入 Cookie。保存过多个账号后，身份卡内常驻「当前 B 站账号」下拉可直接切换已登录账号（登录面板展开时下拉仍在上方可直接改选），选项带昵称、脱敏 mid 与「当前使用 / 已退出」状态后缀；选中已退出账号不会假切换，而是在登录面板顶部提示重登目标。退出面板再取消不会复活之前关掉的确认框。
   - **退出账号与清除账号分开**：「退出账号」内联二次确认写明当前目标账号（昵称 + 脱敏 mid），确认后清除当前登录 Cookie 并撤销写授权，账号以脱敏记录留在列表中方便重登；「清除账号」内联确认带目标下拉（默认预选非当前账号，选项标注「当前使用 / 已退出」，若手动选回当前正在使用的账号会出现额外红色警示，支持 Esc 或取消按钮关闭并把焦点还给触发按钮），确认后移除所选账号的已保存凭据和列表项，若清的是当前账号会同时退出并撤授权。这两个操作本身都**不自动删除本地已生成的笔记、收藏夹索引或文件夹**。清除之后如需清理遗留本地文件，界面会自动展开「移除账号本地文件」面板（也可随时点独立的「清理本地文件」按钮打开）：先选归属账号（含已被移出账号列表、但在磁盘/本地索引仍有 `ownerMid` 资产的账号），再勾选具体收藏夹文件夹或笔记文件，二次确认后由后端执行本地移除——笔记通过笔记回收站移入「回收站」（可恢复，且不会被同步立即复活），文件夹先将其内部笔记移入回收站再删除目录与本地索引并退休对应宿主工作区行。全程只传 ID、服务端复核 `ownerMid` 与路径防逃逸/软链/共享目录安全，**永不触碰 B 站线上收藏或删除线上账号数据**。多账号 Cookie 存于宿主凭据服务分键（当前生效键仍为 `BILI_NOTES_BILI_COOKIE`，各账号分键 `BILI_NOTES_BILI_COOKIE_<mid>`），插件状态目录的 `account-profiles.json` 只存脱敏 mid、昵称与活跃时间等元数据，不落 Cookie。
   - **切号后左侧文件夹跟随**：切换成功后左侧导航树的收藏夹列表、知库收藏夹筛选（若原选中文件夹不属于新账号）以及宿主 `收藏夹/` 下的文件夹工作区注册随之切到新账号名下；切换过程不重挂会话时把原会话目录挂回对应工作区，旧账号的文件夹与本地数据保留不删除。切号会自动撤销写授权并清空上一账号残留的写操作草稿、同步计划、自动同步草稿、轮询未保存草稿/预览与运行回执。登录后立即同步收藏夹与检查重复收藏直接可见；「收藏夹与视频写入」位于「收藏夹自动轮询」之前，两者收在各自内层子组里。写入区内 12 张动作卡与 1 张「关注、分组与稍后再看」分组卡默认折叠，点卡片标题展开。**账号写操作默认关闭**；开启只需确认一次，弹框列出绑定当前登录账号（脱敏）、13 个动作的完整范围、风险与生命周期，确认后立即生效并显示「已开启」；授权不设过期，只在手动关闭、退出登录或切换账号时立即撤销，重新登录同一账号不会自动恢复已撤销的授权。B站登录短暂过期或暂时无法确认登录只暂停写入、不撤销授权，重新登录原账号即恢复。有效授权覆盖的写入按串行队列执行，不再逐笔确认，仍保留随机间隔、限流熔断、意图/完成日志和只读核对。关注、取关、关注分组管理与稍后再看，以及收藏夹新建、重命名、移动与取消收藏都在这个面板；删除分组等不可自动回滚的操作会明确警示。「批量写入（多个对象）」区支持把同一动作按顺序发给多个对象（批量收藏到同一夹、关注/取关多个 UP 主、加入/移出稍后再看多个视频），逐项显示结果；结果未知或未确认时停止后续发送并锁住重提，只读核对确认前不会盲目重放。账号写入不直接暴露给模型，也不会由模型静默改线上收藏。收藏夹对应的本机工作区显示名会自动改为收藏夹中文名，磁盘目录 `fav_<id>` 不变。
3. **自动同步与自动轮询分开。** 「立即同步收藏夹」只刷新本地收藏夹，手动操作与自动同步共用在途请求，手动不会重置自动下次时间或退避。自动同步间隔为 `0`（关）或 `1–4320` 分钟，与收藏夹自动轮询各自保存。轮询间隔同样为 `0` 或 `1–4320` 分钟，单轮篇数 `1–99`（默认 2，建议 2–20）；每夹默认参与，只有显式 `autoNote:false` 才退出自动选择；列表上方提供带原生半选横线的「全选/全不选」主复选框、已选 `N / M` 计数和「定时范围」标签。全选、全不选或单夹勾选会立即保存到后端，成功后显示回执并同步两侧边栏，不再显示「有未保存的修改」；修改间隔分钟或单轮篇数等数值仍标「有未保存的修改」，点「保存规则」后落盘并自动刷新预览。未勾选的收藏夹会从插件左侧导航和宿主工作区侧边栏隐藏（宿主只注销对应工作区注册，不删除目录、笔记或会话日志）；重新勾选后恢复注册并挂回原会话。首次自动轮询只记基线；「立即运行」和对话里的手动请求不受每夹勾选限制，不消费基线，也不改变自动下次时间——因此即使「全不选」已保存（0/N），手动预览区也会明确标注「手动立即运行预览 · 不受上方勾选限制」，并如实显示待运行内容。为防止按旧参数误跑，数值有未保存修改、或刚跑完一轮消耗掉预览时，「立即运行」按既有契约保持禁用，保存规则并完成预览后自动解锁；勾选本身会立即落盘，保存失败则回滚到后端已确认的勾选并保留数值草稿。普通收藏夹同步触发 `data-changed` 软刷新时保留未保存的数值草稿，已保存勾选与侧边栏以服务端返回为准，账号切换则重置草稿与回执。
4. 在知库数据根（或其子文件夹）对应的 DSH 对话里，让模型为视频整理笔记。读取、生成、设置、笔记/资料库维护和已获授权的账号写入都通过插件的工具完成；不得用自动电脑操作、CUA、截图、DOM 或模拟键鼠进入或操作知库设置页，也不得读 `.credentials.yaml`/Cookie 或直连 B 站写接口。这些对话的 Agent 会看到一段知库工作区说明和全部 15 个插件工具；问它「你能帮我做什么？」，它应先说明这里是知库，再列出管理 B站收藏夹、做证据笔记、查收藏夹与规则等插件能力。换到其他目录的对话，Agent 既看不到也调不到任何知库工具，也不会收到这段工作区说明。问它「我勾选了哪些收藏夹」或插件状态时，它应先读 `bili_notes.status`、`bili_notes.folders` 或 `bili_notes.rule({action:"get"})` 返回的 `selection`（已选/未选名单与计数），不能用截图、页面 DOM 或自动电脑操作猜测；`bili_notes.poll` 与 `rule preview manual:true` 的 `folders[].selected` 只是本轮手动计划范围，不代表用户勾选。
5. 在知库页面按「正文｜视频｜证据｜原网页」回查。已核结论可跳到原片秒数；仅一处来源、待核、冲突分开呈现。
6. **从来源总览直达笔记库。** 在「知库」总览的来源表里，点可用来源「B站笔记」的整行（编号、标题、类型或计数都算），直接进入该来源的未筛选「笔记库」。点之前如果停留在某个收藏夹范围，会一并清掉该范围；也可用 Tab 聚焦这一行后按 Enter 或 Space。未接入的来源不显示为行，也不可点。

## 3. 功能

| 能力 | 说明 |
|---|---|
| 多信源笔记 | 同一视频可整合有时间的字幕/转写、弹幕与评论；联网档再加入默认模型自带网络搜索返回的公开网页引用。每条结论至少绑定一条证据，档位是材料上限不凑数，冲突分开保留。 |
| 证据笔记 | 结论绑定原话、时间码与来源，区分已核、仅一处来源、待核与冲突 |
| 多种取材 | 字幕、弹幕、评论、视频信息；可选网页快照、低清原片备份与语音转写 |
| 模板成文 | 七种内置模板全部 0.14.4 重写：做法型、教程型按「总—分—总」并在步骤后收束到 `summary`，拆解、评测、康奈尔、时间轴、复盘同步去小上限并保留解释/条件/边界。成文时模型先拉全关键信息再整理重写，自行从全部内置说明选体裁；模板可编辑并保留历史版本 |
| 阅读与导出 | 暖纸正文、证据栏、视频/快照视图；支持导出 Markdown/HTML 与带出处引用到对话 |
| 收藏夹与多账号管理 | 扫码或导入 Cookie 登录，多账号下拉直接切换已登录账号（工作区文件夹随账号切换）、退出账号（保留记录供重登）与清除账号（动作本身不删本地数据）分离并二次确认，清除后可显式勾选移除该账号的本地笔记（进回收站）与收藏夹文件夹（删目录与本地索引）；立即同步或按独立间隔自动同步收藏夹，检查重复收藏；线上写入默认关闭，单次确认开启不设过期的授权后由人执行受覆盖的收藏夹与关系写入，保留批次日志、只读核对及有边界的回滚 |
| 模型与提示词 | 判断从宽区分玩笑/吐槽与故意说错，联网档先真实检索；成文先取全、再整理、写成自己的话并保留原链接；判断/成文分别选择模型、思考等级、团队协作开关与提示词；跟随宿主（未指定模型）时两阶段都继承宿主当前模型和思考等级，不再强制 `low`；自定义模型的显式思考等级才按目录校验，不支持报错不降级；提示词默认只读全文展示，编辑保存后生效；不支持安全隔离团队的宿主会明确显示不可用 |
| 本地优先 | 笔记、快照、模板在 `~/.dsh/plugin-data/dsh-zhiku/知库`；B站凭据由 DSH 宿主的凭据服务保存，插件不落盘 Cookie |

## 4. DSH 工具

插件注册 15 个工具，**没有全局可见的插件工具**：全部只在知库数据根或其子目录工作区对 Agent 可见；数据根之外的 Agent 会被宿主按作用域拒绝并隐藏全部 15 个工具，服务或目录无法核实时按 fail-closed 处理。锚定在 `status` 上的 `zhiku:workspace` 系统说明只在查看的 Agent 能解析该工具时渲染，告诉工作区 Agent 这里是管理 B站收藏夹与证据笔记的知库，并列出工具用途；其他目录的会话既看不到工具，也看不到这段说明。硬规则：一切插件运行、设置、状态与排障都在对话内用插件工具完成，禁止 CUA/桌面自动化/截图/DOM/模拟键鼠进入或操作知库设置页，禁止用 shell/Node/Python 直读凭据、直连 B 站写接口或修改 local 授权/状态文件绕过；权限开关（写授权/写闸与授权流程）、Cookie 导入/清除、二维码登录/轮询、语音 API key 写入/清除是仅限用户本人操作的安全边界；已保存账号列表/切换/退出/移除与移动知库数据根已有 Agent 工具入口，但只可按用户明确要求、先说明影响并带 `confirm:true` 调用，其余可由工具完成的不得推给用户。

| 工具 | 用途 |
|---|---|
| `bili_notes.status` | 依赖、工作区、写闸与服务状态；同时承载工作区说明 |
| `bili_notes.run` / `bili_notes.poll` | 按功能模型配置生成证据笔记、整理任务或只读检查收藏夹；`poll` 默认 `action:"cycle"` 按规则手动跑一轮轮询（不受每夹勾选限制且不消费自动基线），单次默认预算 **180,000 ms（3 分钟）**（低于宿主缓存 TTL），到点保留进度返回 `stoppedBy:"TIME_BUDGET"` 再调即续跑；支持 `concurrency`（1–8）与 `forceRetry`。大批量用 `action` 的 `plan_batch` → `start_batch`（后台持久化作业队列，立即返回 `jobId`，幂等键去重、崩溃恢复 `done` 不重跑）→ `get_progress`（默认 20s 长轮询、轻量摘要）/`advance_batch`（默认 30s、上限 120s）→ `get_result` 分页，或 `cancel_batch` 取消。取消时 `signal` 直达模型流且取消不计失败 |
| `bili_notes.kb_search` | 检索本地知库 |
| `bili_notes.transcript_lookup` | 按视频与时间回查原话 |
| `bili_notes.rule` / `bili_notes.conventions` / `bili_notes.skills` | 查看、预览或编辑轮询间隔与 1–99 上限的规则，以及约定与用户技能 |
| `bili_notes.folders` / `bili_notes.catalog` | 已同步收藏夹、方向目录与可用能力 |
| `bili_notes.settings` | `get` 读全部设置、宿主模型目录/真实支持的思考等级、判断/成文可用性与回退原因；`update` 只保存非模型字段（提示词、阈值、多信源档位、快照、阅读、同步间隔等）。阶段启用、模型、思考等级、团队、备用策略及整个 `editorial.runtime` 仅用户可写；Agent 请求会整包拒绝并留审计；合法段保存到 `local/settings.json`，即时生效且不重载插件 |
| `bili_notes.account` | `status` 看账号/写闸/授权；`write` 在用户已开启授权时走真实 `writeAction` 执行收藏夹、视频、关注、分组、稍后再看写入（含 `fav-move`/批量/幂等键），仍受写闸、串行队列、抖动、日志、读回保护；`journal`/`reconcile`/`rollback` 审计与回滚、`relation_groups` 读分组；未授权只如实拒绝，不能代开、代点或绕过 |
| `bili_notes.library` | 经面板同一后端 dispatcher 管理资料库：读取/导出/编辑笔记、回收站、历史版本、重新套用模板、快照刷新与清理、bundle 导出导入、收藏夹同步/重复检查、账号状态与分组/本地资产读取、语音模型准备/取消/移除；按后端要求确认，action 白名单不含权限/凭据/设置/账号写入 |
| `bili_notes.templates` | 查看与校验模板 |
| `knowledge.sources` | 只读列出来源元数据 |

账号写入不直接绕过授权：只有用户主动开启有效写授权时，`bili_notes.account` 才能通过写闸执行；开启/撤销授权、扫码或导入 Cookie、登录/切换/清除账号、清理语音 API key、迁移工作区位置仍只由用户在设置页操作或由宿主完成，模型没有对应绕过入口。修改设置、查看授权/写闸状态与读取凭据也各有专用工具或只读视图，不需要 CUA。

## 5. 配置与数据

| 项目 | 默认位置或取值 |
|---|---|
| 插件数据父目录 | `~/.dsh/plugin-data/dsh-zhiku`（遵循 `DSH_HOME`） |
| 知库数据根 | `~/.dsh/plugin-data/dsh-zhiku/知库`，在设置中可迁移 |
| 目录布局 | 新装直接生成 v3：`知库/B站笔记/{notes,收藏夹,media,sources,snapshots,templates,…}`，`知库/小红书笔记` 为占位来源目录；只有空目录的旧版残留不算旧数据、不阻断 v3，也不自动删除 |
| 本地运行态 | 轮询规则与状态、自动同步状态、账号写授权、写入日志与幂等账本保存在插件非敏感状态目录或知库数据根；`account-profiles.json` 只记录已保存账号的脱敏元数据（mid/昵称/时间），不保存 Cookie；模型/提示词配置随插件设置保存，B 站 Cookie 与模型凭据仍由宿主凭据服务管理 |
| 来源 | `bilibili` 可用；`xhs` 只是占位，返回 `SOURCE_UNAVAILABLE` |
| 依赖 | DSH `^0.3.0-rc.1`。`sherpa-onnx-node` 为可选依赖；`yt-dlp` / `ffmpeg` 用于可选的原片备份与转写，缺失不影响基础笔记 |

内置 `fixtures/demo-lajizi.json` 是标记为 `demo: true` 的合成演示数据，不是真实原片证据。

### 5.1 批处理并发与失败自愈

批量转笔记默认开启同收藏夹并发 3：抓取、模型调用与快照下载在锁外并行，只有写笔记/`kb.json`/评估记录/`watch-state.json` 进短提交锁串行（共享内存状态由主协调循环统一更新），`limit` 按在途预留不会超上限；同一 BVID 并发请求共享同一流水线，重试时复用 15 分钟内的成功材料缓存。

自愈机制（无需外部 agent 写重试循环）：
- **超时一次即止，其他瞬时失败有限重试，不降档**：`EDITORIAL_MODEL_TIMEOUT` 已耗尽单次 240 秒（评估 120 秒）等待预算，**不再向同一路由自动重发整篇**，并返回 `retryable:false` 直接进入死信，不按 1h/6h/24h 自动重跑；只有用户显式开启的备用模型可切换尝试一次，之后仍失败立即停止。需要再试时由用户明确 `forceRetry:true`。网络/5xx、空回复、max-tokens 截断、排队 406（`WaitingInLine`）仍按 `modelTimeoutRetries`（默认 2）指数退避，只在同一授权路由、同一思考等级上重试；不再自动降低推理等级，等级不受支持如实失败。单阶段耗时超过 1.5 倍单次超时后不再发起新瞬时重试。每次实际发出的请求（含失败）都计入运行预算并写审计。
- **区分两类 406**：排队 406 退避重试；内容安全 406（如 `content safety`/`Session blocked`）不向同一模型重发原 prompt、不计入熔断。只有用户显式开启备用时才尝试备用候选，默认直接如实失败并保留草稿。
- **熔断与用户显式开启的备用列表**：按 `阶段:provider/model` 统计连续上游故障（默认 3 次熔断 180 秒，半开恢复）。备用默认关闭，旧存盘有 `fallbackModels` 但缺 `fallbackEnabled:true` 也不会调用。仅用户在设置页勾选并保存后，主模型熔断/限流/内容安全拒答才按列表尝试备用；仍受同一租约、同一预算约束，不改持久化主模型、不重载插件。
- **授权租约与硬预算**：每次手动 `run` 或整轮 `poll` 开始时冻结模型策略摘要（规范化阶段启用/路由/团队/备用/运行时预算及宿主当前选择）。每个真实请求发送前重新验证；任何字段或宿主选择变化即返回 `AUTHORIZED_ROUTE_CHANGED`、不派发下一请求，poll 整批暂停。单条默认最多 8 次、整批默认最多 200 次；预算在派发前预留，仅 `requestSent!==true` 时归还，触线返回 `EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED` 且不会自动换模型或加预算。
- **独立审计**：数据根 `local/model-policy-audit.ndjson` 记录策略变更前后摘要、Agent 越权拒绝、租约漂移；`local/model-calls.ndjson` 每次真实模型请求一条，记录 `runId`、`policyDigest`、阶段、尝试、实际/规划提供方与模型、思考等级、`fallback`、`requestSent`、结果码/HTTP 状态、耗时和数值清洗后的 `usage`。不写提示词、凭据、原始响应或其他 usage 字段。审计写失败不抛入模型执行。该审计只覆盖知库自身编辑模型调用，不替代 DSH 宿主的用量账本。
- **引文确定性修复与失败草稿**：字幕引文按标点/空白规范化后在整份字幕中查找连续子串，可从一行中部开始/结束或跨相邻行，并回映为字幕原文精确片段与覆盖到的起止秒数、保留紧邻标点；必须唯一命中，改写后对不上/歧义（`QUOTE_AMBIGUOUS`）仍拒绝。弹幕/评论引文写歪时对齐到该 id 的真实原文 `row.text`（或反查正确 id），无法救回的多余社区旁证在该 claim 仍有 ≥1 条合法证据时剔除并记 `EVIDENCE_QUOTE_REPAIRED`，绝不伪造引文或自动降 `tier`；最终失败的草稿落盘 `local/drafts/<bvid>.json`，下次成功自动清除。
- **死信与强制重试**：硬失败（`retryable:false`）或连续 4 次软失败进入死信（`skips` 返回 `DEAD_LETTER`），普通轮询不再反复空耗预算；传 `forceRetry:true` 立即重跑，`dryRun:true` 同样可预览。
- **取消即停且不记过**：`signal` 贯通到模型流和退避 sleep，`EDITORIAL_MODEL_ABORTED` 不写失败退避、不消耗 `limit`。

`editorial.runtime` **只能由用户在设置页界面修改**，持久化到 `local/settings.json` 并即时生效（不重载插件）。设置页路径：「设置 → 笔记操作 → 判断与信源 → 批处理并发与备用模型」折叠卡：可改默认并发数（1–8），在“兜底备用模型（默认关闭）”中勾选「允许主模型失败时自动切换备用模型」后再增删最多 4 条备用模型（下拉选提供方/模型/思考等级，点保存后写盘并回读服务端结果）。只保存休眠列表不生效；用户勾选才启用，取消勾选保存即关闭。保存失败时保留草稿并显示具体原因；用户策略变更会记入审计。

Agent 写入该对象的任何字段都会整包失败且不保存：`bili_notes.settings({action:'update', patch:{editorial:{runtime:{concurrency:4}}}})` → `ok:false`、`MODEL_POLICY_USER_ONLY`、`requiresUser:true`，并追加 `model-policy-denied` 审计；混合合法非模型字段的请求也不会部分保存。

**精简回执与批量指引（0.14.6）。** `bili_notes.settings` 的 `update` 成功默认只回 `ok/persisted/changed/updatedAt`，不再带整份 `settings` 与 `editorial`（此前约 40–50 KB/次）；确需从设置页同款回显才传 `includeSettings:true`，平常另调 `get`。`bili_notes.library` 的 `list_notes` 默认只回摘要（`id/title/bvid/模板/时间/归属/导语前 200 字`），正文/`claims`/证据/模板数据用 `get_note`，确需完整列表才传 `payload.includeBody:true`。工作区说明与 `poll` 描述要求批量时在同一次 `run_code` 内集中调度，逐条 `run` 在同一程序里循环并只输出精简字段，失败不要立即换模型或反复 `forceRetry`。注：早期 0.14.6 曾建议把 `poll` 的 `maxDurationMs` 设到 30–60 分钟——该做法会越过宿主约 5 分钟提示词缓存 TTL 导致整段缓存重付，自 **0.16.0** 起已不再推荐：`poll` 默认预算改为 3 分钟，插件后台作业队列/异步进度也已落地（`poll` 的 `start_batch`/`get_progress`/`get_result` 等动作）。

用户可写字段如下：

| 字段 | 默认 | 范围 | 说明 |
|---|---|---|---|
| `concurrency` | 3 | 1–8 | 轮询同夹默认并发数（`poll` 参数可单次覆盖） |
| `modelTimeoutRetries` | 2 | 0–4 | 非超时瞬时失败（网络/5xx/空回复/截断/排队 406）的额外重试次数；**超时不再自动重发** |
| `validationRetries` | 1 | 0–3 | 输出校验失败后的额外整篇重写次数（0.14.6 起默认 1；已保存的显式旧值保留） |
| `retryBackoffMs` | 3000 | 0–60000 | 瞬时失败基础退避毫秒 |
| `circuitBreakerThreshold` | 3 | 0–10 | 连续上游故障熔断阈值（0 关闭） |
| `circuitBreakerCooldownMs` | 180000 | 1000–600000 | 熔断冷却毫秒 |
| `fallbackEnabled` | `false` | 布尔值 | 显式开启备用；缺省/false/非布尔 true 均按关闭归一化 |
| `fallbackModels` | `[]` | 最多 4 项 | 备用路由 `[{provider, model, reasoningEffort?}]`；默认关闭时列表仅休眠保存 |
| `maxModelCallsPerRun` | 8 | 1–32 | 单条笔记跨阶段及重试的硬调用上限 |
| `maxModelCallsPerBatch` | 200 | 1–5000 | 整轮轮询共享的硬调用上限 |

长批次示例（一次调用跑 30 分钟、并发 3；每轮仍严格受批次预算约束，仅当用户已显式开启备用时才可能切换）：
```json
{ "folderIds": ["1754825275"], "concurrency": 3, "maxDurationMs": 1800000, "limit": 99 }
```
到点或中止后再次调用 `bili_notes.poll` 即可跳过已完成项续跑。边界：不支持多进程各自并发写同一数据根；若上游提供方有严格 RPM 限制，应调低 `concurrency` 而非盲目开大。

## 6. 多信源的边界

- 「判断与信源」两个开关默认开启：成文前先按默认 60 分阈值判断是否值得收录（可调 0–100）；多信源整合默认基础档，可上调为社区（再加弹幕、评论）或联网（再加模型自带搜索的公开网页引用）。0.14.4 判断对玩笑、口味偏好、换碗/步骤麻烦等社区小抱怨从宽，只对故意混淆事实、明显事实错误、空洞或跑题低分；联网档需先实际检索多方向、读原页再评。成文执行「先拉全关键信息 → 整理论证 → 用自己的话重写」，禁止照抄和「网络资料」式空归属，原话、完整标题与原链接收进证据结构并由界面来源卡/导出自动呈现。
- 每条正文结论至少绑定本次允许的 `transcript`、`danmaku`、`comment` 或 `external` 证据；正文不手写时间码与 URL，来源由证据自动呈现。原片人工字幕是讲解主来源，直接支持的数字/步骤不再因没有第二个外部来源自动待核；仅评论/弹幕、仅模型报告或 AI 转写支撑的高风险细节仍待核。弹幕保留时间可回跳，评论是无时间码引用；它们和模型报告的网页引用都不自动计为独立第二来源。
- 联网档只靠提示词要求默认模型实际使用自带网络搜索，插件不调用宿主网页检索或抓取。模型返回的 URL、标题和引文经格式校验后标为模型报告、未逐页核验；没有合法外部引用时以 `EDITORIAL_WEB_SOURCES_MISSING` 可重试失败，不降档、不伪造。
- 当前是一篇笔记围绕一个视频任务取材，不是自动把多个独立视频合并成综述，也不替代人工事实核查。网页快照与低清原片是存档材料，不作为额外独立证据。
- 判断与成文各自保存模型、思考等级、团队协作开关与提示词。未单独指定模型时跟随宿主当前选择：两阶段都继承宿主当前模型与思考等级（宿主选择未带等级时不传该字段，交给模型默认），保存的旧 `reasoningEffort` 在跟随宿主路径被忽略，因此不会再发送旧默认 `low` 给不支持它的模型。只有选择自定义模型后，思考等级才是显式值：未选时用模型默认；显式等级在保存和调用前都向宿主目录核实，不支持时报错不降级。
- 默认提示词全文在只读框展示，点「编辑」后才可修改；保存、取消、恢复默认都按功能生效。模型、思考等级、团队协作或提示词变化会产生新配置指纹，不沿用旧缓存。
- 团队协作固定要求工作区写入权限与隔离执行入口；当前宿主没有该公开安全入口时后端拒绝并显示不可用，不回退成直连、不冒称团队。

## 7. 本版（0.14.0）变更与验证

- **分功能模型、思考与提示词。** 「判断」「成文」各自选择模型提供方、模型、思考等级、团队协作开关和系统/用户提示词。未单独选择模型时跟随宿主当前选择，判断与成文都继承宿主当前思考等级；旧版曾强制成文默认 `low`，现已改为跟随宿主并忽略旧保存值。自定义模型的显式等级保存与调用前向宿主目录核实，不支持时报错不降级。模型、思考等级、团队开关或模板变化会改变配置指纹，不复用旧的笔记缓存。
- **安全边界内的团队开关。** 团队协作固定要求工作区写入权限与隔离执行入口。当前宿主没有可供插件使用的受控隔离 worker 入口，界面禁用团队开关并显示原因，服务端也拒绝启用，报 `EDITORIAL_TEAM_UNAVAILABLE`；不会降级为单模型调用冒充团队，也不会自行创建带完整宿主工具的普通 Agent。
- **单次确认授权、批量与回滚（0.14.0 之后、已推送 main 的修复）。** 账号写操作默认关闭；点「开启」只弹一次确认，用户确认一次即立即生效并绑定当前登录账号，不再有两步挑战。授权不设过期，只在手动关闭（`user_revoked`）、退出登录（`logout_revoked`）或切换账号（`account_switch`）时立即撤销并持久化；已撤销的授权重新登录不会自动恢复。短暂无法确认登录、网络失败或 B站登录过期只让人不可写，不撤销授权；重新登录原账号即恢复。旧版 v1 记录按保守规则迁移：仅第一步的待确认记录作废，仅总闸无完整授权关闭，完整授权且总闸为开则保留为 v2；损坏文件按未开启处理并备份原文件。授权状态以 `account-write-grants.json` 为唯一权威，`gates.json` 仅镜像。有效授权覆盖的 13 类动作按有序队列执行，不再逐笔确认；包含意图/完成日志、幂等键、随机间隔、限流熔断与只读核对。界面「批量写入（多个对象）」可把同一动作一次发给多个对象，逐项显示结果；批量不是事务，unknown/unconfirmed 会停止后续发送并锁住重提。回滚只处理已核对确认的写入，仍有未知项时拒绝；删除关注分组等有损动作不承诺自动恢复。
- **多账号切换、退出/清除与轮询全选（本次追加）。** 后端新增 `list_accounts` / `switch_account` / `logout_account` / `remove_account` 四个 HTTP action，并在 `bootstrap` / `account_status` 中按当前账号过滤 `collections` 与 `sources[].collections`、返回 `activeAccountMid` 与脱敏 `accounts`；切换时若新 Cookie 不可用不切换、写授权因 `account_switch` 立即撤销、无主遗留收藏夹在切号前认领给原账号；全量同步 `reconcile` 按快照归属账号过滤，防止 B 账号同步把 A 账号收藏夹误标归档。前端新增下拉切换、退出/清除二次确认、吸顶跳转条与轮询全选/半选，并经 oil-ui【存量已有界面润色评审】与独立 UX 评审后完成一轮闭环（区分「登录新账号」按钮与已保存账号下拉、清除默认预选非当前、确认框聚焦取消+Esc+触发者焦点归还、登录时不藏切换器、切号清理子组件草稿与运行回执、AI 模型配置加功能前缀与上下文提示、授权技术明细折叠、family 内层去盒子化与副标题、吸顶条实色遮底与动态 `scroll-margin-top`、toast 移至右下不压表单、统一琥珀脏标记等）。既有测试锁定的状态契约（如 `canRun` 未保存/跑完一轮需新预览、数值逐字上限 clamp、12+1 写卡默认折叠）保持不变，仅对齐说明文案。
- **独立自动同步与轮询。** 收藏夹自动同步使用独立配置 `collections.autoSyncMinutes`（`0` 关、`1–4320` 分钟，默认 30）、自己的状态与退避，只读刷新且不做笔记。手动、自动与内部同步共用一个在途请求，手动操作不重置自动计划。轮询使用 `intervalMinutes`；默认所有收藏夹参与，显式 `autoNote:false` 才退出自动选择；手动运行不受勾选限制、不消费自动基线；单轮与每夹上限 99，默认单轮 2。

- **收藏夹勾选即时保存、双侧栏同步与 Agent 后端查询（本轮修复）。** 旧前端只在本地草稿里改勾选、点「保存规则」才发请求，导致切页或重启回到全选、后端与 Agent 看到默认全选；Agent 也缺少已保存名单，曾用截图猜。现在 `WatchSettings` 的单夹、全选、全不选都会立即串行 `set_watch_rules`，成功后显示回执并按 `workspaceSync` 如实提示，失败回滚到后端已确认的勾选并保留数值草稿；间隔分钟与单轮篇数仍需显式保存。`get_watch_rules`、`set_watch_rules` 与 `bili_notes.status`、`bili_notes.folders`、`bili_notes.rule` 的 get/set 统一返回 `selection`（`saved`、`complete`、`revision`、`selected` / `unselected` 名单与计数、`folders[].selected`）；`watchSelectionSummary` 与工作区过滤复用 `isWatchFolderSelected`（缺失默认选中，只有显式 `autoNote:false` 退出）。取消勾选同步注销宿主工作区注册，保留磁盘目录、笔记、索引和日志；重选恢复注册并把进程内记住的会话 `attachSession` 挂回。插件左侧导航与宿主工作区侧边栏使用同一保存结果，取消或全部取消的收藏夹即时隐藏；读取不完整（`complete:false`）或旧宿主空列表时 fail-open，不伪装成全不选。`WORKSPACE_GUIDANCE` 与工具说明要求先读后端 `watch.selection` / `selection`，严禁用自动电脑操作、截图、页面 DOM 或模拟点击判断勾选、授权或插件状态；`poll` 与 `rule preview manual:true` 的 `folders[].selected` 只是本轮手动计划范围，不能当用户勾选。边界：Agent 用 `rule set` 改勾选会刷新宿主工作区，但尚未做向已打开插件面板的主动推送，面板重读或重开即一致。


- **全功能 Agent 工具化与禁 CUA（0.14.0 之后、已推送 main 的修复；尚未另发 Release）。** 复盘 一次本地问题会话（会话标识不公开）：勾选没问题；Agent 已用 `bili_notes.status/folders/rule` 读到已选收藏夹，失败点是宿主默认模型 `qwenwork/kimi-k3.2-flash` 不支持成文默认 `low` 导致 `EDITORIAL_MODEL_UNAVAILABLE`，而当时没有设置工具，旧指引也只禁止 CUA 查状态，于是它去点设置页。更早一轮还因没有账号写入工具而读凭据直连 B 站写接口。现在：
  - `bili_notes.settings`：把 HTTP `set_settings` 的白名单与范围校验抽到共享 `settings-patch.js`，`get` 返回全部设置、`editorial.catalog` 的提供方/模型/`reasoning.efforts`、判断与成文 stages 可用性/实际模型/思考等级/`effortSource`；**0.14.5 已收紧：当前 `update` 只持久化获准的非模型字段（提示词、阈值、多信源 tier、快照、阅读、同步等）；模型、思考等级、阶段启用、团队、备用/调用预算只能由用户设置页写，Agent 请求返回 `MODEL_POLICY_USER_ONLY` 且不保存。** `get` 仍只读全部配置与能力。跟随宿主（`provider/model=null`）时两阶段继承宿主当前等级并忽略保存值；只有自定义显式等级才校验报错。
  - `bili_notes.account`：`status`、`accounts`（已保存账号，不含 Cookie）、`switch`/`logout`/`remove`（真实会话变更，均须顶层 `confirm:true` 且仅在用户明确要求时调用）、`write`（只调用注入的 `account.writeAction`，写授权未开时原样返回 `TOTAL_GATE_OFF` 等写闸拒绝，不代开、不绕过；仍经过串行队列、2–5 秒抖动、意图/完成日志、读回、幂等与熔断）、`journal`、`reconcile`、`rollback`、`relation_groups`。会话切换/退出/移除必须用户明确要求并顶层 `confirm:true`；没有暴露 enable/revoke grant、gate、Cookie、二维码登录、语音 key 写入/清除等仅本人安全边界。
  - `bili_notes.library`：通过 HTTP handler 暴露的同一 `dispatchAction` 完成资料库与运行维护（白名单 36 个动作）：`bootstrap`（首屏聚合只读）、`list/get/export` 笔记、编辑/回收站/版本/重新套用模板、快照/原片播放票据/`evidence_frame`（工具把后端 JPEG 写到数据根 `local/agent-evidence-frames/`，仅返回 `framePath` 与提示，由 `read_image` 查看，不把 base64 灌进文本）、bundle 导出导入、收藏夹同步/重复检查/`organize_favorites`（`dryRun:true` 只读预览，应用需 `dryRun:false`+`planId`+顶层 `confirm:true`）、`list/get_collection`、账号状态/关注分组/本地资产读取、`remove_account_local_assets`（顶层 `confirm:true`）、`update_workspace_location`（移动整个数据根并改宿主配置，只在用户明确要求时顶层 `confirm:true`）、语音模型准备/取消/移除。权限、凭据、设置、轮询、账号写入与账号会话动作不在本工具内；后端要求确认的动作会注入 `payload.confirm`，失败/部分成功按真实结果返回。
  - 指引：`WORKSPACE_GUIDANCE` 与工具说明从“禁止 CUA 查状态”升级为“一切插件功能、设置、排障只走对应插件工具”，明确禁止 CUA/桌面自动化/截图/DOM/模拟键鼠进入设置页或插件页、禁止 shell/Node/Python 读 `.credentials.yaml`/Cookie/直连 B 站写接口或改 local 状态文件；工具报错先读 status/settings，能用工具修的最小修，不能修如实报告。权限开关、Cookie/二维码登录、语音密钥仍仅本人操作；账号会话变更与工作区搬移必须用户明确要求并确认；完成后不得自动关闭授权。
  - 真正跟随宿主与错误扩散：旧“跟随宿主模型”只跟随 provider/model，成文 UI/默认仍强制 `low` 并显式发送，而宿主对话使用它当前选择的思考等级，所以遇到只允许 `high/xhigh/max` 的 `qwenwork/kimi-k3.2-flash` 时被模型服务拒绝；初次增加的 `low`→`model-default` 回退不能跟随宿主具体等级，已被本轮取代。现在 `synthesis`/`assessment` 在跟随宿主时都继承宿主当前等级（无等级则不传字段用模型默认），跟随宿主忽略保存的 `reasoningEffort`；只有自定义模型的显式等级校验不支持才报 `EDITORIAL_EFFORT_UNSUPPORTED`，不静默降级。运行时与 `result.editorial.profiles` 会带 `effortSource:"host"` 与 `inheritedFromHost:true`。轮询（手动或自动）遇到 `EDITORIAL_MODEL_UNAVAILABLE`/`EDITORIAL_TEAM_UNAVAILABLE`/`EDITORIAL_TEMPLATE_INVALID` 配置级错误时首条即停并写 `stoppedBy`，不再用 `limit:1` 扫完整夹；其它视频级失败与重试回退行为不变。
  - 验证：`npm run verify` 6/6 全绿 + `tsc -p tsconfig.json` 通过；单元/契约 **746 pass / 0 fail / 0 skipped**（更新宿主跟随与显式等级用例、完整两阶段成文验证实际传宿主 `high` 而非 `low`；新增账号会话确认门、组织重复收藏预览/应用确认、本地清理/工作区调位确认、画面证据导出路径等断言）；client-smoke PASS（i18n **1,590**，删除失效键 `aiEffortSynthDefault`）、interaction **129 pass / 0 fail**（合成两阶段跟随宿主显示并保存 `null`）、真实 Chrome browser-smoke **134 pass / 0 fail / 0 page skip**（9 keyboard-only SKIP）；`client.js` 1,520,771 B（余量 52,093 B），SHA-256 `a62d2aed0445502596100699671c0e1a893f152ff511a9068b66412c503c77d8`。已通过官方 CLI 把按公开源码与去标识文档重打的最终本地包 `dsh-zhiku-0.14.0-agent-aligned-20261225.tgz` 装入 `desktop` profile（remove/add 均退出码 0）。安装副本与包及仓库对应文件逐字节一致；归档字节数、SHA-256、配置差异、安装过程边界与安装副本 smoke 见 `docs/verification/desktop-install-agent-aligned-2026-12-25.json`，逐项工具对齐矩阵见 `docs/verification/agent-tool-alignment-2026-12-25.json`；旧正式归档未改。未向真实 B 站账号发送任何写入，未做真实计费模型调用，未验证真实计费模型输出质量。
### 7.1 验证与边界

- main 最新源码（已推送、尚未另发 Release；提交哈希见 GitHub 当前 main）在 Windows 本地 `npm run verify` 通过（退出码 0，含 `tsc -p tsconfig.json`）：单元/契约 **746 pass / 0 fail / 0 skipped**（历史回归全部保留，原 5 项 `agent-control-tools.test.mjs` 扩展了本轮对齐断言；host 集成仍验证 `apply` 的真实 HTTP dispatcher 接到 `bili_notes.library`）；client-smoke PASS、i18n **1,590** 项；interaction-smoke **129 pass / 0 fail**；真实 Chrome **157.0.8103.38** browser-smoke **134 pass / 0 fail / 0 page skip**（89 页 / 134 例，9 个 keyboard-only 静态项 SKIP，不计通过）；类型检查通过。`client.js` **1,520,771 B / 1,572,864 B**（1.450/1.5 MiB，已用 96.7%），余量 **52,093 B**，SHA-256 `a62d2aed0445502596100699671c0e1a893f152ff511a9068b66412c503c77d8`，未删除既有功能。`HTTP_ACTIONS` 仍为 69（新增的是 Agent 入口，不含新的 HTTP 动作）；新增库维护代码不改写旧 API。已发布 0.14.0 的旧包实测（712 项 / 1,510 keys / 112 例 / 1,433,719 B）与归档校验保持原样，不含本次工作区改动。当前最新本机安装核验见 `docs/verification/desktop-install-agent-aligned-2026-12-25.json`；前一轮安装与回退补丁证据 `docs/verification/desktop-install-agent-tools-2026-12-25.json` 仅作历史记录，其 `low` 回退已被本轮真正跟随宿主取代。
- 以上自动化使用离线单元、fake fetch、fake transport、注入的假模型流与合成夹具；真实 Chrome 的 browser-smoke 使用离线夹具验证布局与交互，不等同于真实 B 站账号写入验收。另以隔离 `DSH_HOME` + 本机 Edge 对实际安装包做只读/账号设置端到端验证，范围与原始证据见仓库 `docs/verification/account-write-lifecycle-2026-12-25.json`；最终本地安装包已按用户要求装入本机 desktop profile，安装核验、备份与边界见 `docs/verification/desktop-install-2026-12-25.json`。未向真实账号发送任何线上写入请求。最终修复后的真实端到端验证了撤销/同号重登不恢复/显式重新开启；期间一次同步遇到真实 B站限流并如实提示冷却，冷却后手动同步成功、轮询设置自动重读并保持 4 个勾选，详情与边界见证据 JSON。已发布 0.14.0 的归档与安装记录见 GitHub Release、项目主页与根目录 `CHANGELOG.md`。
- 团队协作入口在当前宿主明确不可用，不能把本版描述为已具备可执行的团队协作。

### 7.2 上一轮：笔记模板重做：教程型 / 复盘型新增，其余四类写深（2026-12-26，已被 0.14.4 续轮更新）

- **根因。** 旧提示词把简略当纪律：拆解型只允许 3–5 条论证、时间轴 3–5 个时刻、评测优点/缺点各至多 3 条、康奈尔式线索 6 条以内；教程/实操内容直接套用为菜谱写的做法型，字幕里的界面路径、命令、预期结果与失败信号没有字段可放，只能压成几句口号。旧客户端只认识 5 个硬编码模板，评测优点/缺点读取 `.left/.right` 而提示词写的是 `{pros,cons}`，导致优缺点整块消失；拆解型的背景/边界/疑问、时间轴型的结论与链接也没有渲染位置。旧 `seedDefaultTemplates` 只升级 `recipe`，内置模板改版不会自动下发。
- **模板体系（共 7 个内置）。** `recipe` 的 JSON 与提示词字节级未动（version `sha256:61888f3d…`、promptDigest `sha256:133261e0…` 与改动前一致）。新增 `tutorial`（教程型）：`outcome` 必填，`prerequisites`、`principles`、`params`、`steps`（必填，不设步数上限，每步 title + 做什么 text + 预期/判断 detail）、`pitfalls`、`practice`、`cautions`、`questions`；新增 `experience`（复盘型）：`outcome` 必填，`background`、`approach`、`decisions`、`results`、`pitfalls`、`lessons`、`cautions`、`questions`。重写 `opinion`/`review`/`cornell`/`timeline`：拆解型加 background/boundaries/arguments 去掉 3–5 条上限；评测型加 alternatives、放宽 setup/scores 上限；康奈尔式加必填 `notes`（自己的话）+ cues/excerpts/terms/doubts，summary 必须自己的话；时间轴型加 takeaways/links、去掉 3–5 个时刻上限。中文提示词集中在 `plugin/src/template-prompts.js`：先读懂再写、理解优先原话其次、写深写全、忠于证据、正文纯净、不写空话；不设小上限，也不为凑数重复。
- **模型真正按内容选模板。** 新增 `templateChoiceRule` 变量与 `templateChoice:'auto'`：未显式指定 `templateId` 时，成文提示词列出全部内置模板的填写说明，模型自己选体裁并返回所选 `templateId` + `templateData`；标题/请求关键词只作为示例推荐值，模型可改选。显式指定模板、或候选是非内置自定义模板时仍强制单一模板。服务端在 `askJson` 的重试循环里就按模型所选模板做 `validateTemplateData`：字段错误、不存在的 claimId、缺必填项会带具体错误重试（最多 3 次），不再静默丢结构化数据。关键词路由 `detectTemplateId` 仍用于推荐：菜谱 → recipe、评测 → review、复盘/经营 → experience、观点 → opinion、教程 → tutorial；旧 `template:'tutorial'` 在客户端渲染为 `templateId:'tutorial'`（旧笔记 `templateId:'opinion'` 继续渲染为拆解型）。
- **升级与保留。** `seedDefaultTemplates` 增加 `isLegacyReworkedBuiltin`：旧默认 `opinion`/`review`/`cornell`/`timeline`（旧 version + promptDigest 同时匹配才算未改动）自动升级，旧 JSON 与提示词先备份到 `templates/.history/`；用户改过的模板保持原样；`tutorial` 与 `experience` 自动新建；`recipe` 仍走原升级判断。
- **客户端渲染修复与补全。** `buildTemplateModel` 新增 `sections`（分组列表，带 placement pre/post）与 `blocks`（背景段落）；拆解型渲染背景、论证链、边界、疑问；评测型由 `proscons` 的 `{pros,cons}`（兼容旧 `{left,right}`）渲染独立的优点/缺点分组，不再混进分项表现，也不再见不到；康奈尔式有 `notes` 时以学习笔记为主行，线索问题在前、原文摘录/关键术语/疑问在后，旧只有 cues+excerpts 的笔记保持旧版式；时间轴型渲染话题脉络、金句、结论、链接（保留说明）；教程型渲染准备/原理/参数/逐步操作/每步做完的提醒（`detail`）/避坑/自检/疑问；复盘型渲染背景、做法、决策、结果、踩坑、可迁移经验、疑问。导出同步保留列表与两栏的 `detail`（修复了只导出标题的问题），并在标题已有句末标点时不再重复加冒号。
- **验证（Windows 本机）。** `node --test plugin/tests/*.test.mjs` **754 pass / 0 fail / 0 skipped**（新增：模板重做与冻结 recipe/旧内置自动升级备份/自定义保留、路由、模型选模板 → tutorial 保存、错误模板数据触发重试、客户端 7 模板模型与真实阅读页渲染、导出保留 detail）；client-smoke PASS（i18n **1,630**）；interaction-smoke **129 pass / 0 fail**；真实 Chrome browser-smoke **134 pass / 0 fail / 0 page skip**（9 个 keyboard-only 静态项 SKIP）；`client.js` **1,535,749 B / 1,572,864 B**（1.465/1.5 MiB，余量 37,115 B，未提高预算）。未真实调用计费模型；人工按新教程提示词与真实 Cloudflare 字幕做的模拟样例仅用于验证字段/校验/渲染，不是模型实测输出。

### 7.3 判断与成文再校准、七套模板续写与来源卡（0.14.4，2026-12-26，本机构建未发布）

- **判断从宽，不混淆是非。** `plugin/src/editorial-prompts.js` 重写判断口径：玩笑、反讽、夸张、个人口味和故意混淆事实分开；换碗频繁、步骤麻烦等评论/弹幕小抱怨权重低、通常不扣分；故意把关键事实说错、伪造数据或货不对板才重罚。评分从正向证据出发，不因没有外链、没附论文、没用高级术语或形式朴素扣分；低分只给事实明显错误、空洞或跑题。联网档要求先实际用自带网络搜索，围绕数字、步骤、条件、版本等多方向检索并读了真实页面才评分，不凭记忆补依据。各维权重保持，理由按需要写足（保留上限 24 条）。
- **成文先拉全、再整理、重写。** 第一步抽齐关键信息，第二步把 claims 与已读原文整理为自洽正文，禁止照抄、只换近义词、把整段网页或评论堆进正文，也禁止用“网络资料”四个字代替来源。一致写加强、互补写补全、冲突各留主张与出处；主来源按原片人工字幕/原声 > 官方一手 > 第三方长文 > 评论/弹幕排列，AI 转写只作旁证。联网段要求真实检索并给出逐字原文 `quote` 与原始链接 `url`；插件只校验结构、仍标模型报告、不逐页抓取，缺合法外部引用报 `EDITORIAL_WEB_SOURCES_MISSING`。
- **高风险数字的已核/待核边界。** 原片人工字幕直接说出的数字或步骤支持自身讲解，不再因没有第二个外部来源自动待核，仍保留 `resolved` 与原片秒数引用；仅评论/弹幕、仅模型检索报告或 AI 转写支撑仍谨慎待核，社区材料不充当独立佐证。`EDITORIAL_POLICY_VERSION` 1→2，改变缓存指纹，旧口径负面记录失效重新判断。`maxTokens` 2048→8192；技术护栏保留，导语上限 12000，claims 最多 500 条/单条 4000 字，外部引文 2–2000 字；`bili_notes.run` 说明与 schema 去小上限。
- **七套模板全部重写，总—分—总。** 新增 `plugin/src/template-prompts.js` 承载七套中文提示词，`templates.js` 统一导入并删除内置字段全部 `max` 小上限。做法型：要点 → 用料与参数（开头列全材料）→ 步骤 → **收束总结 `summary`** → 注意 → 练习；教程型：路线 → 准备（全材料/前置）→ 原理 → 参数 → 步骤 → **收束总结 `summary`** → 避坑 → 练习 → 注意 → 疑问。拆解、评测、康奈尔、时间轴、复盘提示词也加厚因果、条件、代价与边界；评测优缺点支持带 `detail`/`claimId` 的对象。上一轮七套未改动默认指纹固定在 `plugin/tests/fixtures/legacy-builtins-v3/`，自动升级前把旧 JSON/提示词备份进 `templates/.history/`；更早旧默认也兼容升级，自定义模板保持原样。
- **来源不抢正文但随时可回查。** `note-export.js` 的步骤、列表、提醒、两栏等在正文后追加 `主来源：… 时间 原链接；另：…`，表格/用料只留短角标；HTML 导出把原始 URL 转成已转义的安全可点外链。`client.js` 的 recipe/tutorial 渲染 `summary` 块，带证据的步骤/提醒在正文下显示可点的「主来源：原片 00:42 ↗」胶囊与默认收起、原生 `details` 的「＋ 来源卡 · N」；展开逐项显示标题、角色、原文、时间、证据 id 与完整原 URL，AI/未知外部来源标「模型检索报告，未逐页抓取」。展开卡占满整行，原链接命中高度≥24px，窄容器用料折排；模板人工待核说明（如蛋的大小影响时间）保留原文，不再被通用「待人工确认」吞掉。i18n 1634 键。
- **验证。** `npm run verify` 退出码 0、6/6 全绿且 typecheck 通过：单元/契约 **771 pass / 0 fail / 0 skipped**；client-smoke PASS（i18n **1634**）；interaction **129 pass / 0 fail**；真实 Chrome **157.0.8103.38** browser-smoke **138 pass / 0 fail / 0 page skip**（91 页 / 138 例；9 个静态 keyboard-only SKIP 不计通过）。新增 `reading-source-cards` 浅色三档和暗色一档共 4 例、112 条探针，审计最小字 12.5px、对比度 4.70:1（暗色6.70:1）且手机无横向溢出。`client.js` **1,544,853 B / 1,572,864 B**（余 28,011 B，已用 98.2%），SHA-256 `aadf44c962671e45657ded8df6facbe0e5069fa54dd3105fab57631e0b51d618`。截图与原始验证摘要保存在源码仓库 `docs/verification/reading-source-cards-0.14.4/` 与 `docs/verification/prompt-template-evidence-first-0.14.4-2026-12-26.json`（随包 README 不带测试证据目录）。
- **边界。** 真实 Chrome 使用合成水煮蛋夹具，来源为演示数据，不是实际发布证据；未真实调用付费模型、未真实联网检索（行为靠提示词与结构/假模型测试约束）；未 push GitHub、未发 Release。

## 8. 其他边界


- 当前来源注册表里只有 `bilibili` 可用；点击可用来源行打开的是现有笔记库的未筛选根视图，不新增按来源筛选或来源专属列表。未接入来源保持占位语义，不显示可点行。
- 小红书来源目前未接入；OCR 帧识别未接入；无法获得足够可靠材料时保留待核或说明材料不足，不生成虚构证据。
- 线上收藏夹/账号写入取决于 B站实时可用性、登录态与宿主注入的凭据；离线演示、合成夹具、真实 Chrome 夹具与本地安装验收都不证明某个真实账号的写入或回滚成功。
- 模型服务、计费与团队运行由宿主和所选提供方决定；本版只覆盖走宿主 LLM 的「判断」「成文」两阶段。无字幕转写沿用既有本地/云端语音提供方设置，不纳入这两个编辑阶段的模型、思考等级或团队配置。

## 9. License

[MIT](./LICENSE) © 2026 luxiaosen1995

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
