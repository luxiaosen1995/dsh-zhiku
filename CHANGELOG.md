# Changelog

所有值得注意的变化记录在这里。版本遵循语义化版本；0.13.4 是首个公开分发的干净版本。

## [未发布] — 2026-12-25（本地工作区）

> 本段只记录未发布、未推送 GitHub/npm 的本地工作区修复（未推送 GitHub/npm；已按用户要求在本机构建本地安装包并安装到 desktop profile，正式归档未替换，见[本机安装证据](./docs/verification/desktop-install-2026-12-25.json)）。已发布 0.14.0 的归档、校验和、标签与 CI 记录保持原文；其中“两步确认、授权有有效期”的描述已被本段取代。

### 修复

- **账号写入授权改为单次确认、立即生效、不设过期。** 默认仍关闭；点开关只弹出一次确认面板，写明绑定当前登录账号（脱敏）、13 个动作的完整范围、部分成功/不可逆/结果未知风险及生命周期；确认前不调用任何开启接口、不写入。点「确认并开启」只调用一次 `enable_write_grant`，成功后立即 `active` 并 `writable`（登录匹配时），不再有 `begin_write_grant` / `confirm_write_grant` 两步与 5 分钟挑战过期。重复确认幂等返回既有授权。
- **授权生命周期与唯一权威。** `account-write-grants.json` schema v2 是唯一授权权威（`gates.json` 仅镜像）。授权在重启、自动同步和轮询后保持有效；仅在手动关闭（`user_revoked`）、退出登录（`logout_revoked`，包括 `clear_bili_cookie` 成功）或真实换号（`account_switch`，新 mid 认证成功）时立即撤销并持久化。已撤销授权不会因重新登录同一账号而自动恢复，需要重新开启并确认一次。短暂无法确认登录（网络超时、412/429、探针不可用）不撤销，只让 `writable=false` 并给出原因。
- **v1 迁移与损坏恢复保守处理。** 旧版只完成第一步的 `pending` 一律作废并记录原因；只有 `gates.json: accountWrites=true` 而没有完整授权记录时关闭并说明授权不完整；旧授权与总闸不一致时按撤销处理；完整的旧授权且总闸为开则保留并迁移为 v2。损坏的授权或总闸文件按未开启处理，原文件先备份为 `.corrupt-*.bak` 后再写新状态。开启时写盘失败回滚内存并报 `persist_failed`；撤销时写盘失败仍立即在内存生效、不宣称已持久化，后续状态读取会重试写盘并可恢复。
- **登录状态检查与刷新闭环。** 检查登录状态按认证探针结果区分 `authenticated` / `unauthenticated` / `expired` / 暂时未知，未知时保留上一次已证实的登录态和授权，不再把网络失败误报成退出登录。Cookie 导入成功后关闭登录面板、刷新账号区与侧栏身份；退出登录清除后同样关闭登录面板并立即撤销授权。保存自动同步后使用真实响应刷新自动状态，刷新失败不再把“已保存”误报成保存失败。
- **设置页布局与轮询刷新。** 账号写入区提升到账号工具区（同步/自动同步）与自动轮询之前；12 张动作卡与关系分组卡默认折叠、点标题展开，展开状态 `aria-expanded` / `aria-controls` / `hidden` 同步。轮询设置新增显式刷新入口与加载/刷新/空/失败状态，失败保留旧列表；监听账号数据变更事件进行软刷新，保留未保存的轮询草稿。
- **授权事件同页刷新补全（真实验收发现）。** 真实 `account_status` 同时带 `gate` 与 `gates` 两份彼此独立的总闸快照；此前 `bili-notes:gates-changed` 只更新 `gate`，导致手动撤销后同页的写入按钮和「账号写入授权尚未开启」提示要整页重载才恢复（后端当时已拒绝写入）。现在同时更新两份快照：撤销后 14 个写入提交按钮立即禁用并恢复「去开启」提示，显式重新开启后提示立即消失。interaction-smoke 的假宿主改为返回两份独立副本，已能覆盖此回归。
- **补充文案与入口。** 未登录账号区保留「检查登录状态」，登出后仍可主动确认未登录；「画面与版本」摘要改为「证据帧显示 开 · 640 px · 旧稿保留 10 份」，只修正对既有证据帧/旧稿功能的描述，未删除或隐藏该区。
- **文案与工具说明。** 同步更新中英文 i18n、设置页文案、`bili_notes.run` 帮助说明与双 README、本 CHANGELOG；移除“两次独立确认/授权会过期”的现行描述。历史 0.14.0 Release 说明保留原貌并注明已被本段取代。

### 验证（Windows 本机，当前工作区）

- `npm run verify` 退出码 0，`verify: 6/6 全绿`，随后 `tsc -p tsconfig.json` 通过：单元/契约 **720 pass / 0 fail / 0 skipped**（含新增 `plugin/tests/account-write-lifecycle.test.mjs` 8 项）；client-smoke PASS，i18n **1,527** 项；interaction-smoke **128 pass / 0 fail**；真实 Chrome **157.0.8103.38** browser-smoke **111 pass / 0 fail / 0 page skip**（76 页 / 111 例，另有 9 个 keyboard-only 静态项 SKIP，不计通过）。
- `plugin/client.js` **1,453,105 B**（1.386 MiB）/ 预算 **1,572,864 B**（1.5 MiB），余量 **119,759 B**（已用 92.4%），SHA-256 `b70476bea4d54fc359a362ae76939dfbb7fd0653ab16be1e00a0e8338e760906`。未提交、未发布；验证阶段在 `.gitignore` 的 `tmp` 内打过验证用 tgz 并安装到隔离 `DSH_HOME`。随后按用户要求，用当前工作区构建的本地安装包（`~/.dsh/local-plugins/dsh-zhiku-0.14.0-account-lifecycle-20261225.tgz`，784,463 B，SHA-256 `985a108889e25a6098a843f89eaa1c9db71f576b42bc2c2f0b1791b3de3e95b0`）安装到本机 desktop profile，备份在 `~/.dsh/backups/zhiku-desktop-before-account-lifecycle-20261225`；正式归档与校验和未变。详见[本机安装证据](./docs/verification/desktop-install-2026-12-25.json)。
- 真实宿主/浏览器端到端验收与证据见 [docs/verification/account-write-lifecycle-2026-12-25.json](./docs/verification/account-write-lifecycle-2026-12-25.json)。未向真实 B站账号发送写请求。

### 追加：多账号切换 / 退出 / 清除、轮询全选与设置页易用性（2026-12-25 同批本地提交）

- **多账号下拉切换与凭据隔离。** 新增 `plugin/src/account-sessions.js`：已保存账号的脱敏元数据存于插件状态目录 `account-profiles.json`（schema v1，原子写，损坏时备份 `.corrupt-*.bak`，绝不存 Cookie）；Cookie 仍只存宿主凭据服务，当前生效沿用 `BILI_NOTES_BILI_COOKIE`，各账号另有分键 `BILI_NOTES_BILI_COOKIE_<mid>`。设置页「账号登录与操作」新增「当前 B 站账号」下拉直接切换已登录账号（选项带昵称、脱敏 mid 与「当前使用 / 已退出」后缀），扫码/导入 Cookie 登录按钮改名「登录新账号」并与下拉职责分开；即使登录面板展开下拉也常驻上方可改选。选中已退出账号在登录面板顶部显示重登目标横幅，不假切换。新增 `list_accounts`、`switch_account`、`logout_account`、`remove_account` 四个 HTTP action（`HTTP_ACTIONS` 63→67），`bootstrap` 与 `account_status` 内嵌脱敏 `accounts`、`activeAccountMid`、`multiAccountAvailable`。
- **退出与清除边界清晰且不删本地数据。** 「退出账号」二次确认具名当前账号，清除当前 Cookie、以 `logout` 立即撤销写授权，保留脱敏记录供重登；「清除账号」确认面板带目标下拉（默认预选非当前账号、标注「当前使用/已退出」，手动选回当前账号时显示额外红色警示，聚焦取消按钮、支持 Esc 并归还焦点给触发按钮），移除所选账号凭据和列表项，清除当前账号时同时退出并撤授权；这两个动作本身都不自动删除本地笔记、收藏夹索引或磁盘文件夹；清除后可通过新增的本地清理入口显式勾选移除。切换/退出/清除互斥清理确认状态，打开或取消登录不再复活旧确认框。
- **切换后左侧文件夹与宿主工作区跟随。** `bootstrap` 顶层 `collections` 与 `sources[].collections` 均按当前账号过滤；切号前将无主遗留收藏夹认领给原账号，切换时同步宿主 `收藏夹/` 直属工作区（注销旧账号目录的工作区行但保留磁盘目录，注册新账号目录并把原会话通过 `attachSession` 挂回）。根组件在真实账号 mid 变化时才重置不属于新账号的 `libraryCollectionId` 筛选（普通刷新即使集合短暂为空也保留用户选中项），并通过 `ACCOUNT_EVENT` 重拉 `bootstrap`；`AccountWriteSettings` 按账号 key 重挂载清写表单草稿，`WatchSettings` 在账号变更时清未保存草稿/预览/运行回执，普通 `data-changed` 软刷新仍保留勾选草稿。
- **全量同步与轮询不误伤其他账号。** `syncFavoritesLocked` 给本地收藏夹写 `local.ownerMid`，`reconcile` 的归档与索引过滤按同步快照账号过滤（B 账号同步不会把 A 账号收藏夹误标 `archived`）；`watch` 增加 `collectionFilter`（只作用于自动轮询与非显式选夹），`set_bili_cookie` / `login_qr_poll` 成功后保存分键 Cookie 并维护活跃账号。
- **轮询全选/全不选与吸顶跳转。** 轮询表上方新增原生半选主复选框（`data-watch-select-all`、真 DOM `indeterminate`）、「全选/全不选」「已选 N / M」计数、「定时范围」标签和琥珀色脏标记，右侧内聚「刷新列表」；当时只改勾选草稿，沿用「保存规则」落盘与刷新手动预览契约（本轮后续已改为勾选即时自动保存，见下节）。「立即运行」预览区明确标注「手动立即运行预览 · 不受上方勾选限制」，`watchManualBypass` 与页首导语改为与 `canRun` 契约一致的说明（不再宣称 dirty 时可随时运行）。顶部吸顶条提供 8 个分组 chip（首 chip 文案与目标标题统一为「账号登录与操作」）与当前项 `data-active`/`aria-current` 高亮、滚动侦测高亮、点击自动展开父/子组、焦点移交与按实测吸顶条高度动态设置 `scrollMarginTop` 的平滑跳转；吸顶条下沿加实色遮片避免滚动内容从 margin 缝隙漏出。
- **oil-ui 独立评审与 UX 独立评审闭环（一轮存量润色评审，不打分）。** 两位无制作历史评审者分别按 oil-ui【存量已有界面润色评审】标准与交互易用性审查报告修复：切换器去内层套盒、圆角收敛 8/12px、390px chip 横滑右渐隐、切号成功提示 5 秒自动消退（错误常驻）；AI 模型配置折叠条加「判断 · 」「成文 · 」前缀并在展开顶部显示「当前配置对象」上下文行、徽标左移紧邻标题、拉开保存行下间距；授权卡英文动作码与授权编号收进默认闭合的「技术明细」（完整编号可选中复制），family 分组卡内层去嵌套盒子并在折叠态显示含「取消关注 / 移出稍后再看 / 批量写入」的副标题；移除轮询与知库文件夹内层重复标题（外层 section 已有标题/导语）；全局 toast 移至右下避免居中压住「团队协作」等表单行。所有改动均经测试锁定契约核对（保留 `canRun`、逐字上限 clamp、12+1 写卡默认折叠、`data-*` 契约属性与锁定文案子串）。

#### 本轮合并工作区最终验证与安装（Windows 本机，2026-12-25）

- **清除账号后可选定移除该账号的本地笔记与收藏夹文件夹（新增后端与按钮）。** 账号区下方常驻轻量入口「清理本地文件」，`remove_account` 成功后会自动展开「移除账号本地文件」面板并预选刚清除的账号 mid（默认 0 勾选，绝不清账号即删文件）；已不在保存列表里的账号只要磁盘/索引仍有 `local.ownerMid` 资产也会作为归属账号列出（仅显示脱敏 mid，不伪造昵称）。新模块 `plugin/src/account-local-cleanup.js` 只接收 ID 入参、强制 `confirm: true`、逐次复核 `ownerMid` 并校验目录边界/软链接/共享目录冲突：勾选笔记走 `noteLifecycle.trashNote` 移入知库回收站（可在回收站恢复，保留防同步复活墓碑）；勾选文件夹先把其中笔记移入回收站，若仍有未移走的笔记 `.json` 则拒绝强删整个文件夹目录，否则删除目录与 `collections/<id>.json` 索引并由 `index.js` 注销对应宿主工作区行、清理会话缓存和刷新当前账号工作区。新增 HTTP action `list_account_local_assets`、`remove_account_local_assets`（`HTTP_ACTIONS` 67→69），不需要也不触发 B 站线上写授权，全程不读写 Cookie。顺带修复 `store.collectionForNote` 丢弃 `local` 导致笔记未按 `local.dirName` 写入收藏夹工作区目录的根因（无 `dirName` 遗留行保持原标题目录）。本地清理属于本地可恢复/可控文件操作：笔记随时可在回收站找回；删除文件夹目录本身不可逆，但 B 站线上收藏夹不受影响，重登同步可重新拉取列表（已进回收站笔记不自动复活）。
- `npm run verify` 退出码 **0**（`verify: 6/6 全绿` 后自动执行 `tsc -p tsconfig.json`，退出码 **0**）：`node --check plugin/client.js` PASS；`node --test` **733 pass / 0 fail / 0 skipped**；client-smoke PASS（i18n **1,586** 项）；interaction-smoke **128 pass / 0 fail**；真实 Chrome `157.0.8103.38` browser-smoke **134 pass / 0 fail / 0 page skip**（89 页 / 134 例，另有 9 个 keyboard-only 静态项 SKIP 不计通过）；`check-size` PASS，`plugin/client.js` **1,508,831 B**（1.439 MiB）/ 预算 **1,572,864 B**，余量 **64,033 B**，SHA-256 `b5e9e2684380218b9e161f7dfd9b117523d55875b1650edf328878ea28524479`。全程未向真实 B 站账号发送登录或写入测试请求。本机已用官方 CLI（remove/add 均退出码 0）重新安装本地包 `dsh-zhiku-0.14.0-account-local-cleanup-20261225.tgz`（812,163 B，SHA-256 `bb55a260e81d41f2bec824cf92494ae7cc379eead7fd3fbb2daa1b2dcfba3061`，64 个文件），备份在 `~/.dsh/backups/zhiku-desktop-before-local-cleanup-20261225`，安装目录 64 文件与解包包 **0 差异、0 多余** 且 `client.js` 哈希一致（`b5e9e268…`），并在安装副本上跑真实 Chrome 本地清理用例 **8 pass / 0 fail** 与后端真实磁盘清理冒烟通过（EXIT 0）；正式归档未动、桌面宿主未强杀重启。核验细节见[本轮本地清理安装证据](./docs/verification/desktop-install-account-local-cleanup-2026-12-25.json)。


### 追加：收藏夹勾选即时保存、双侧栏同步与 Agent 后端查询（2026-12-25 同批本地提交）

- **根因与修复。** 旧 `WatchSettings` 的勾选只改本地 `draft`，只有点「保存规则」才发 `set_watch_rules`；切换标签、收起/重开或重启即回到服务端状态（未保存时是默认全选），后端的 `bili_notes.status` / `rule get` / `folders` 也没有已保存的已选/未选名单。Agent 被问「勾选了哪些收藏夹」时只能拿默认全选，甚至转用自动电脑操作截图猜。现在单夹、全选、全不选都立即保存，失败回滚到后端已确认状态。
- **前端与接口。** `WatchSettings` 勾选后串行 POST `set_watch_rules {patch:{folders:map}}`，成功回执并按 `workspaceSync` 区分已同步/宿主不支持/失败；数值字段（间隔、单轮篇数）仍需显式保存。`get_watch_rules`、`set_watch_rules`、`bili_notes.status`、`bili_notes.folders`、`bili_notes.rule` get/set 都暴露 `selection`：`saved`、`complete`、`revision`、`selected` / `unselected`（`id`、`sourceId`、`title`）、计数与 `folders[].selected`。`watchSelectionSummary` 与宿主工作区过滤共用 `isWatchFolderSelected`（缺失默认选中，只有显式 `autoNote:false` 退出），读取失败时 `complete:false`，前端 fail-open 不把空行当全不选。
- **双侧栏即时同步。** `refreshFolderWorkspaces` 在账号过滤后再按保存的勾选过滤：未勾选的收藏夹只注销宿主工作区注册，保留 `收藏夹/` 目录、收藏夹索引、笔记和日志；重新勾选时恢复注册，并把进程内 `workspaceSessionCache` 记住的会话通过 `attachSession` 挂回（服务重启后旧会话不能凭空恢复，只能新建工作区，此点与账号切换相同）。插件左侧导航只过滤展示，全局收藏夹数据仍完整供设置页重新勾选；保存成功派发 `bili-notes:watch-selection-changed`，面板与侧边栏重新读取后端，切标签回来保持勾选。`set_watch_rules` 等宿主刷新失败会如实提示，不谎称已同步。
- **Agent 提示词。** `WORKSPACE_GUIDANCE` 与三个工具说明新增「状态查询硬规则」：问勾选/轮询/写闸先调 `bili_notes.status`、`bili_notes.rule({action:"get"})`、`bili_notes.folders({})`，以返回的 `watch.selection`/`selection` 为准并点名列已选/未选；明确禁止自动电脑操作、桌面自动化、截图、DOM、模拟点击代替后端读取。`poll` 或 `rule preview manual:true` 的 `folders[].selected` 只表示本轮手动计划范围，不能判断用户勾选；查询勾选时不要调用 poll 或 rule set，后端不可用则如实报告原因。
- **测试与文档。** 新增 `watch-selection.test.mjs`（默认选中/显式退出、摘要名单与空集、提示词契约）；host 集成覆盖 HTTP 保存、Agent 工具读取与 `rule set` 写规则后的宿主工作区注销/恢复、数据与会话挂回；interaction 新增勾选即保存、插件侧边栏实时隐藏与切页保持；client-smoke 增加快照完整性 fail-open 断言；browser-smoke 轮询用例改为验证自动保存回执且无未保存脏标记。`node --test` **738 pass / 0 fail / 0 skipped**，client-smoke PASS（i18n **1,591**），interaction-smoke **129 pass / 0 fail**，真实 Chrome **157.0.8103.38** **134 pass / 0 fail / 0 page skip**（9 个 keyboard-only SKIP），`tsc -p tsconfig.json` 退出码 0；`client.js` **1,521,137 B / 1,572,864 B**，余量 51,727 B，SHA-256 `e085987b7642d53d17d76fc22f9ce306d83a47f5c37f4cae5a216361e9242167`。本机安装证据见[轮询勾选安装证据](./docs/verification/desktop-install-watch-selection-2026-12-25.json)。

## [0.14.0] — 2026-12-25

> 注：本条记录已发布的 0.14.0。其中“两步确认、授权有效期”已在文首 [未发布] 中改为单次确认、不设过期。

### 新增

- **每个生成式功能独立配置模型。** 判断（assessment）与成文（synthesis）各自保存提供方、模型、思考等级、团队协作开关及系统/用户提示词。未指定模型跟随宿主当前选择；判断默认继承宿主思考等级，成文默认显式 `low`；自定义路由与显式等级在保存和调用前都向宿主目录核实，不支持的组合不会静默降级。阶段调用结果与 `result.editorial.profiles` 记录提供方、模型、思考等级、模板哈希与配置指纹；判断记录继续按既有存储结构保存实际模型与绑定指纹。
- **提示词默认全文只读，按需显式编辑。** 设置页通过 `get_ai_settings` 获取默认系统/用户提示词全文与模型目录；默认模板存在只读输入框中，只有点「编辑」才能修改，保存/取消/恢复默认均走服务端校验；自定义不能为空，长度受限，任一提示词或模型变化都会改变指纹。
- **团队协作按功能开关与能力探测。** 开关默认关闭；宿主没有面向插件的受限、可隔离且固定 `workspace-write` 的团队执行入口时，后端拒绝执行并明确返回 `EDITORIAL_TEAM_UNAVAILABLE`，界面禁用并解释原因，不会用直连调用冒充团队，也不会创建拥有宿主全部工具的普通 Agent。当前安装的 DSH 属于这种情况。
- **账号写入改为两步授权 + 有序批量。** 授权默认关闭，旧的一键布尔开启或逐对象 `confirm` 不再足够；开启需两次独立确认，授权绑定当前登录 mid、有效期可撤销。有效授权覆盖的写入不再逐笔弹确认，按串行队列、随机间隔、限流熔断逐项执行，保留意图/完成日志、幂等键与只读核对。界面「批量写入（多个对象）」区可一次提交同一动作的多个对象（收藏到同一夹、关注/取关、加入/移出稍后再看），逐项显示结果；未知或未确认结果会停止后续项并锁住再次提交，先只读核对，不盲目重放。
- **扩充账号动作。** 写动作白名单为 13 项：收藏夹新建/重命名/删除/移动、收藏/取消收藏、关注/取关、关注分组新建/重命名/删除/移动、稍后再看加入/移除。新增相应读取与核对接口；删除关注分组等有损操作明确标注不可自动回滚，可在日志与回滚矩阵中查看哪些能回滚、哪些只能人工核对。
- **收藏夹自动同步独立于轮询和手动同步。** 新增只读的收藏夹自动同步调度器与配置 `collections.autoSyncMinutes`（`0` 关，开启为 `1–4320` 分钟，默认 30，旧的周期字段按迁移规则转换）。它使用自己的状态文件、固定网格和退避，不触发做笔记；手动设置/清理登录态会通知它。账号层手动、自动和内部调用共享同一个在途同步请求。
- **轮询改版。** 规则使用 `intervalMinutes`（`0` 关，开启为 `1–4320` 分钟）；旧 `every` 按分钟迁移，旧的 daily 或越界节奏暂停并给出迁移提示。自动轮询默认选择全部收藏夹，只有显式 `autoNote:false` 才退出；「立即运行」与对话手动请求绕过勾选，不记录/消费自动基线，也不改变自动下次运行时间。单轮总上限与每夹上限放宽到 99（默认单轮 2），超过预算的视频保留在待处理队列。

### 验证、打包与发布（Windows 本机实测）

- `npm run verify` 退出码 0，`verify: 6/6 全绿`，随后 `tsc -p tsconfig.json` 通过：单元/契约 **712 pass / 0 fail / 0 skipped**；client-smoke PASS，i18n **1,510** 项；interaction-smoke **128 pass / 0 fail**（含两步授权、直接写入、三类批量、只读核对、自动同步、分功能模型/思考/提示词/团队不可用等真实事件处理器用例）；真实 Chrome **157.0.8103.38** browser-smoke **112 pass / 0 fail / 0 page skip**（77 页 / 112 用例，另有 9 个 keyboard-only 静态项 SKIP，不计通过）。
- 专项包括：模型配置/运行/编辑流程与接线 **63 pass**；账号、日志与新增 v2 写入矩阵 **83 pass**；写入动作 transport **40 pass**；其余契约与接线用例计入上述 712 项。真实 Chrome 还抓到并复测了三处界面问题：批量目标下拉与账号区内下拉的命中高度不足、团队协作复选框 label 仅 20px 高、以及未授权/撤销后 4 个分组下拉仍可操作；均已修复并进入正式包。
- `plugin/client.js` 最终 **1,433,719 B**（1.367 MiB），SHA-256 `7195e0ec5c804918578b36d2dc046896462a5f76b0a1acb8373cd6a6888df271`；单项 JS 预算由 1.24 MiB 明确提高至 **1.5 MiB / 1,572,864 B**，余量 **139,145 B**（已用 91.2%）；没有删除既有界面功能来挤预算。版本同步到根与插件 `package.json`、`package-lock.json`、双 README、`CHANGELOG` 及重新渲染的 `banner.png` / `flow.png`；流程图原来的「先预览、再确认」已更新为两步授权、执行不再逐笔确认，并明确团队当前不可用。
- **正式归档。** 用 `npm pack --ignore-scripts` 从 `plugin/` 构建，发布资产为 `dsh-zhiku-0.14.0.tgz` **771,277 字节、62 个文件、解包 3,256,664 字节**，SHA-256 `697d8ff744a95ebc7e25f0d6ba1f6f8c7dc1e329cdd10b3a22cf56b75a6a35f7`；npm shasum `56b04f4b0c7592d11d757b17adcf212eb2fa1fc1`，integrity `sha512-qmkjIMBjRMpDZBAyTInmmkyL1+P4Ox74gugpA7u/s0Jvg/8cNqs2aaVn9SCli49h/VMogFgZWCtBD+k1Yn7/lQ==`。同名 `.sha256` 为 87 字节，内容与 tgz 实际摘要、文件名逐项核对一致。
- **归档内容校验。** 解压出的 62 个文件与仓库 `plugin/` 逐字节一致（0 差异、0 缺失、0 多余）；包内 `package.json` 与说明均为正式版 0.14.0，说明写明从 GitHub Release 安装及当前宿主团队不可用边界；含新增服务端模块，不含测试、开发文档、截图、日志或归档，文件名与凭据/本机用户路径扫描零命中。
- **GitHub Release 与 CI。** 已创建 Latest Release [知库 v0.14.0 · 分功能模型、授权批量与自动运行](https://github.com/luxiaosen1995/dsh-zhiku/releases/tag/v0.14.0)（非草稿、非预发布），附注标签 `v0.14.0` 指向正式发布提交 `426a9d53d18eb88c29446a555b2638dc863a879a`；只有正式 tgz 与 `.sha256` 两资产，GitHub 下载回本机后与本地资产逐字节、SHA-256 一致。正式提交的 main run `51642019839` 与标签 run `51642024944` 均 `completed / success`；CI 只跑验证与类型检查，不构建或上传归档。未发布 npm。
- **清除旧安装、旧运行数据与旧工作区。** 本机官方 `dsh plugin --profile desktop remove dsh-zhiku` 退出码 0，profile 依赖 21→20、锁文件出现次数 0、`node_modules/dsh-zhiku` 不存在，profile 的 `cordis.patch.yml` 哈希与清理前一致。旧插件数据 22 文件 / 443,094 字节、6 个历史备份目录、profile 遗留旧 tgz、6 条旧插件工作区注册均移入仓库和活动 `.dsh` 之外的私有备份；凭据文件只在原文移除 `BILI_NOTES_BILI_COOKIE` 引用（引用 3→2，文件 18,218→17,839 字节），其他记录 YAML 语义不变。私有备份 46 文件 / 8,562,076 字节含敏感旧凭据副本，未入库、未发布。
- **正式归档全新安装与运行态。** 官方 `dsh plugin --profile desktop add .\dsh-zhiku-0.14.0.tgz` 退出码 0；安装目录为真实目录，版本 0.14.0，62 文件与解包正式归档逐字节一致，`client.js` / `index.js` 哈希与发布门禁相同。运行中的宿主自动重载并首次激活，新的 `plugin-data/dsh-zhiku` 只有 13 个默认文件 / 27,010 字节（两份来源清单、一份空轮询状态、五套模板 JSON 与提示词），无旧收藏索引、笔记、账号、授权或自动同步状态。真实 DSH Desktop 只读打开见空知库（0 收录 / 0 笔记 / 0 待核 / 0 冲突）、登录状态未知；自动轮询已关闭且间隔 0、立即运行灰显；账号写操作关闭且授权未开启；判断跟随宿主模型与当前思考等级、成文跟随宿主模型且默认 `low`，团队勾选禁用并说明宿主缺少受控隔离入口。未点保存、登录、同步、轮询、授权或模型生成。原始截图含宿主/私人侧栏只留本机；去敏记录见 [fresh-install-0.14.0.json](./docs/verification/fresh-install-0.14.0.json)。
- **发布范围。** 正式版本通过 GitHub Release 分发，不发布到 npm；本机 `release/` 仅构建输出且被 Git 忽略，公开下载只使用 Release 资产。
- **未做/未证明。** B站真实写入、关注/分组/稍后再看回滚与真实自动同步只用 fake transport / fake fetch 覆盖，未向真实账号发写请求；真实编辑式模型调用用注入的假模型流验证，没有真实计费调用。团队协作开关、能力探测与拒绝路径已完成，但当前宿主没有受控隔离入口，界面禁用、服务端返回 `EDITORIAL_TEAM_UNAVAILABLE`，未做真实团队执行验收；无字幕转写仍沿用既有本地/云端语音提供方，不属于这两条 LLM 编辑阶段配置。正式归档后的只读空库验收未登录、未同步、未授权写入、未触发自动同步或轮询、未调用真实计费模型。为保留当前会话，没有强行结束或另建全新宿主进程，也没有删除宿主对话历史、日志、附件；自动重载时宿主把两个允许的默认工作区条目连同旧宿主元数据（`createdAt` 与会话关联）写回，旧私人收藏工作区没有复活，侧栏仍保留的旧对话标题属于宿主历史。因此本记录证明插件旧安装/运行数据已清空且正式包在真实界面呈全新默认态，不声称整个宿主 profile 从未使用。

## [0.13.9] — 2026-12-24

### 修复

- **来源总览里可进入的来源行点不动。** 「1 个来源」汇总表的第 01 行 `B站笔记` 原来只是普通 `div`：没有点击处理器、按钮角色、键盘入口或悬停反馈，所以标题与数字看起来像入口，点整行却没有反应。现在分组模式下所有可用来源行都是原生 `<button type="button">`，并保留整行 `bn-kb-parent bn-kb-source` 网格与新增 `bn-kb-source--link`；未接入占位仍不渲染为来源行，调用方没有 `onOpenSource` 时也保持非交互行，不产生死按钮。
- **点击落点不清。** `KbPage` 新增 `onOpenSource`，Workbench 的 `openSourceLibrary` 复用 `selectCollection(null)`，写回 `page: 'library'`、`libraryCollectionId: null`、`libraryFilter: 'all'` 与对应 `readOrigin`，同时关闭抽屉。从收藏夹 `fav_1` 的范围回到总览再点「B站笔记」，进入的是清掉旧收藏夹范围、列出全部笔记的「笔记库」，不是只给名字加下划线或另造一页。
