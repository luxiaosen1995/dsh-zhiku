# Changelog

所有值得注意的变化记录在这里。版本遵循语义化版本；0.13.4 是首个公开分发的干净版本。

## [0.13.9] — 2026-12-24

### 修复

- **来源总览里可进入的来源行点不动。** 「1 个来源」汇总表的第 01 行 `B站笔记` 原来只是普通 `div`：没有点击处理器、按钮角色、键盘入口或悬停反馈，所以标题与数字看起来像入口，点整行却没有反应。现在分组模式下所有可用来源行都是原生 `<button type="button">`，并保留整行 `bn-kb-parent bn-kb-source` 网格与新增 `bn-kb-source--link`；未接入占位仍不渲染为来源行，调用方没有 `onOpenSource` 时也保持非交互行，不产生死按钮。
- **点击落点不清。** `KbPage` 新增 `onOpenSource`，Workbench 的 `openSourceLibrary` 复用 `selectCollection(null)`，写回 `page: 'library'`、`libraryCollectionId: null`、`libraryFilter: 'all'` 与对应 `readOrigin`，同时关闭抽屉。从收藏夹 `fav_1` 的范围回到总览再点「B站笔记」，进入的是清掉旧收藏夹范围、列出全部笔记的「笔记库」，不是只给名字加下划线或另造一页。

### 改进

- **整行可发现、可聚焦。** 可用来源行整行显示指针光标、悬停有暖纸浅底且来源标题转酒红并加下划线，按下有即时暖灰底；原生按钮可按 Tab 聚焦，沿用既有 2px 酒红 `:focus-visible` 外环，Enter / Space 由浏览器原生触发。中英文 `title`／`aria-label` 新增 `pbiKbOpenSource`（打开「{name}」的笔记库 / Open the “{name}” note library），可见标题仍为来源名。
- **兼容单来源回退。** 没有来源注册表数据的回退分支同样把整行做成按钮、使用 `bn-kb-src-title` 呈现标题并带上 `data-source`／`data-available`／`data-open-source`；标签使用可见的「B站笔记」，不回退成裸 id。
- **范围只到前端导航。** 未改来源注册表、后端接口、工具作用域、设置页、读笔记数据或宿主实现；当前唯一可用来源打开现有未筛笔记库，没有新增按来源独立筛选或跨来源聚合。

### 测试

- `plugin/tests/client-smoke.mjs`：新增来源行的原生按钮标签／类型、中文无障碍名称与提示、整行回调 id、回退布局、无回调时静态 div、不可用来源不渲染、i18n 与 pointer／hover／active／继承 focus-visible 规则断言。
- `plugin/tests/interaction-smoke.mjs`：新增真实 Workbench 用例，在默认回退与注入「可用 bilibili + 未接入 xhs」两种来源下点击整行，核对进入 `data-page="library"`、清掉预设 `fav_1` 收藏夹标签与清除按钮、全部夹具笔记可见、`xhs` 不显示为行、仅出现允许的只读刷新且无写调用。
- `plugin/tests/browser-smoke/pages.mjs`：`kb-sources` 增加整行原生启用按钮、Tab 顺序、`data-open-source`、中文 aria-label／title、宽高命中区与 `cursor:pointer`／左对齐探针；新增 `kb-source-link` 场景，在 1440×900 与 900×800 两个视口真实布局下点击到未筛笔记库，核对两篇夹具笔记、无收藏夹标签／清除按钮及面包屑。

### 验证

- Windows 本地 `npm run verify` 退出码 0（6/6 + 类型检查）：规则 **552 pass / 0 fail / 0 skipped**；客户端文案冒烟 PASS，i18n **1,295** 项；interaction **120 pass / 0 fail**；真实 Chrome **157.0.8103.38** browser-smoke **97 pass / 0 fail / 0 page skip**（9 个既有 keyboard-only 静态项仍 SKIP，不计通过）；`tsc -p tsconfig.json` 通过。
- `client.js` **1,296,451 / 1,300,234 B**，余量 **3,783 B**（新增 1,967 B，未扩预算），SHA-256 `cfd33991b01d2d2b80611f2f2b5109ab57dedce443678fa46e7f394389faa0a0`；`plugin/src/tools.js` 与 `plugin/index.js` 未变。
- 最终归档 `dsh-zhiku-0.13.9.tgz` 作为 [v0.13.9 Release](https://github.com/luxiaosen1995/dsh-zhiku/releases/tag/v0.13.9) 资产发布：**672,452 字节、54 个文件、解包 2,821,708 字节**，SHA-256 `835c6965cd13274beb69a2fb7fce60d76e44690c1ea88ff3de72a5baa7b1558c`，`.sha256` 同时上传且 `sha256sum -c` 通过；解包 54 个文件与仓库逐字节一致，前一个公开版 `0.13.7` Release 保留作回滚。包内 README 已更新为 0.13.9，SHA-256 `199252d9d4699bcca4225998132f8a5f8ca2eb1f15b69e1fb4474e744ed6d3c7`。
- README 首图与流程图沿用原「杂志编辑 / sunset」设计重渲，仅更新版本等文案；banner 105,972 B（SHA-256 `c3e01556b4302bd962154717b434c7f230ae9155eb83e75505f6b0014bbbba8c`），flow 315,538 B（SHA-256 `92a3ed7d03520eb7d440b8b3e523e40559fae6e07c68479e2690b00578e11f73`），已逐张查看确认设计一致。
- 发布：本版将自 v0.13.7 以来的累计改动提交到 `main`、推送 GitHub，打 `v0.13.9` 标签并创建 GitHub Release，上传 tgz 与 `.sha256`；不发布到 npm。

### 本机安装与点击验收

- 先备份 desktop profile 的 `package.json`、`pnpm-lock.yaml` 与 `cordis.patch.yml`（备份仅在本机、不入库），再用官方 CLI 对 `desktop` profile 执行 remove 与 add 最终 tgz，两次退出码 0。安装后的 `client.js`、`index.js`、`src/tools.js`、`README.md`、`package.json` 与仓库 SHA-256 逐一相同；`cordis.patch.yml` 与备份逐字节相同；依赖列表只改 `dsh-zhiku` 指向 0.13.9，lockfile 只改本包路径、版本、integrity。安装日志中原有的其他插件兼容告警与本包无关。
- 安装后从运行中的 DSH Desktop 固定入口打开知库总览，宿主无障碍树读到 `Button "打开「B站笔记」的笔记库"`，边界 894×47 覆盖整行。通过该按钮的辅助功能操作激活，界面切到「笔记库 0 篇笔记」「全部 / 待核 / 冲突」「还没有笔记」，来源行消失。本机知库是空库，因此真机证明实际跳转与空态；有笔记时的完整列表由真实 Chrome 合成夹具和交互回归证明。真机原图只裁取知库插件区域（1275×945），保存为 `docs/verification/zhiku-source-row-live-before-0.13.9.png`（SHA-256 `3f96500e…`）与 `zhiku-source-row-live-after-0.13.9.png`（SHA-256 `5ecdd1c8…`），不含宿主侧栏、对话区、用量或账号区；四张 Chrome 证据在 `docs/verification/zhiku-source-row-chrome-*.png`。
- **证据边界。** 真机按钮由无障碍 Invoke 激活，没有用系统指针或系统键盘发送输入；后台窗口消息的指针移动没有触发真实 `:hover`，故不把悬停配色伪称为真机实测。悬停／按下规则、焦点环继承、原生按钮键盘语义与整行命中区由代码、样式断言、交互回归、真实 Chrome 探针和宿主按钮角色证据支撑；没有穷举读屏器或所有分辨率。

## [0.13.8] — 2026-12-24

### 修复

- **新装误入平铺 v2。** 0.13.7 本身没有改动工作区注册逻辑；问题来自更早版本遗留在 `profiles/desktop/node_modules/bili-notes` 的空目录骨架。旧判定只看 `notes/` 等目录是否存在，把空骨架当成待迁数据，导致首次初始化放弃 v3、落入平铺根。`plugin/src/paths.js` 新增 `legacyRootHasContent`：只有旧库根内确实存在至少一个文件才算待迁移；`plugin/index.js` 的迁移门槛、待迁移探测与迁移循环都改用它。空旧骨架不再阻断 v3，也不会被 move 成新根；有真实文件的旧库仍保留原样并报告待迁移，不自动重组或删除。
- **宿主「知库」被来源名改成「B站笔记」。** 平铺布局里来源根等于数据根，`chatTargetsFromBootstrap` 曾把来源标题直接交给标题同步，`workspaces.rename` 于是改写了唯一根工作区。现在规范化路径相同的来源目标复用根标题；`createChatCompanion` 记录 kb 根，`syncWorkspaceTitle` 对根路径只接受 kb 标题，`prepare` 与后台 `syncTitles` 两条路径都受保护。v3 下「知库 → B站笔记」子工作区和各收藏夹标题不受影响。旧版本已被改错标题的平铺安装，在下次加载时会把根标题同步回配置的「知库」。
- **本机遗留清理（部署动作，不在安装包内）。** 0.13.8 安装前离线备份并移走空的旧骨架目录与空的平铺数据根，删除本轮误创建的工作区和测试会话，再由插件在重启后正常生成 v3 骨架与子工作区。详细实测见本节末尾。
- **Agent 不认识知库工作区，且 `status` 仍是全局工具。** 旧会话原始日志显示工作区模型早已拿到全部 12 个工具（PTC `tools:sdk`），缺的是用途说明：系统里没有介绍知库，模型把「你能帮我做什么？」当成通用编码助手能力问题，只列通用能力。同时旧的 `GLOBAL_TOOL_NAMES` 还把 `bili_notes.status` 提供给所有工作区的 Agent。现在 `GLOBAL_TOOL_NAMES = []`，`status` 并入 `SCOPED_TOOL_NAMES`，12 个工具全部只在知库数据根或其子目录的 Agent 作用域可见；外部 Agent 被宿主 deny 全部 12 个，服务或目录无法核实即 fail-closed 清空注册。`plugin/src/tools.js` 新增冻结文本 `WORKSPACE_GUIDANCE`（939 字符），经 `bili_notes.status` 的原生 `guidance` 挂载为 `zhiku:workspace`（order 0，与 `DEPLOYMENT_PERSONA_PREFIX` 同序，紧跟人设前缀）；宿主只在查看 Agent 实际能解析该工具时渲染，故说明与工具同生同灭。说明写明知库用途、12 个工具各做什么、账号写入边界，并要求被问能力时先介绍知库再列插件工具。未改宿主。
- **真机调用暴露 `bili_notes.catalog` 输出 schema 不匹配。** `describeCatalog()` 的 `version` 是数值 `CATALOG_VERSION = 1`，但模板／约定／技能共用的 `agentContentOutputSchema` 只声明 `version: string | null`，DSH 的 PTC 输出校验以 `"value.version" must match exactly one oneOf branch (matched 0)` 拒绝整个结果。`plugin/src/tools.js` 给 `version` 增加 `integer` 分支（字符串版本与 null 保留），并在 `agent-runtime.test.mjs` 加回归断言：`catalog/list` 的版本等于整数 1，输出 schema 恰有一个 `integer` 分支。旧安装包首轮真实调用复现该错误；修复重装后同一会话实际调用成功返回 `ok:true`、`version:1`、6 组 19 个条目。

### 改进

- **设置页改为「安静的信纸账本」纸卡分层。** 保留原有酒红强调与暖纸底，不改业务顺序、文案或 `data-*` 钩子。两个顶层分组成为带边框、14px 圆角与轻投影的纸卡，展开标题与正文用 1px 实线分隔，折叠态标题与描边降低对比；8 个嵌套子组全部是有边框、圆角 12、浅底的内嵌卡片，展开头是比正文底更深一档的暖纸色头带并以实线分隔，间距统一。
- **账号 01–04 步骤卡。** 由无边框横排改为 `repeat(auto-fit,minmax(230px,1fr))` 的等高卡片网格；独立酒红浅底编号胶囊、标题下紧跟主按钮、状态与提示留在按钮下；不可用步骤用虚线边框与淡底。窄容器与 `data-main-mini` 自动单列。
- **收藏夹与视频写入。** 顶部说明与「查看日志 / 撤销」「刷新结果」成为独立头条并有底线；「账号写操作」开关成为浅底边框许可条；五个写操作各为独立实线卡片、固定间距，空字段时卡片仍保持实线（仅按钮呈禁用态）。每张卡的字段与按钮用显式 CSS Grid 底对齐：宽屏一行；中宽（容器 ≤900px）重命名保持一行，两个视频表单让带搜索框的视频字段占满一行，其余下拉与按钮在下一行底对齐；≤600px 单列，避免按钮孤行与窄列截字；确认区与回执仍紧跟各自操作卡。禁用按钮与下拉改为灰纸底配可读的静音字色，不再叠加整体透明度冲淡文字。步骤编号字号 12.5px，满足既有字号下限。

### 测试

- `host.test.mjs` 新增空旧骨架（仅空 marker 目录）不算数据、写入一个真实文件后仍视为待迁移、空 v3 目录不算数据的直接单测；`client-smoke.mjs` 新增平铺 v2 下来源标题复用「知库」、`prepare/open/syncTitles` 不发出根改名且会话仍落在根路径的回归；v3 与收藏夹既有断言全部保留。
- `browser-smoke/pages.mjs` 新增计算样式与几何探针：两张顶层卡有边框／圆角／轻投影，8 张嵌套卡有边框／圆角／实线底，展开头底色与分隔线，步骤卡边框样式与编号胶囊，窄容器单列，写入五卡独立实线、10–16px 间距、按钮与输入底对齐、禁用标签保持不透明、许可条与展开头分层。展开头回归还用计算色亮度要求标题带确实比所在组更暗，不只比较颜色不相等。原有设置页数量、顺序、文案与钩子断言保留。
- 作用域与引导：`agent-contract.test.mjs` 与 `host.test.mjs` 断言 `GLOBAL_TOOL_NAMES` 为空、`SCOPED_TOOL_NAMES` 与 `TOOL_NAMES` 均含 `status` 在内 12 项且并集一致、外部受限列表含全部 12 个工具、缺服务／无限制接口时 `activeToolNames` 为空；只有 `status` 带 `guidance`，section 为 `zhiku:workspace`、order 为 `DEPLOYMENT_PERSONA_PREFIX`，文本包含全部 12 个工具名以及「知库」「B站收藏夹」「证据笔记」「只在本工作区对你可见」「你能帮我做什么」。`host-security.test.mjs` 的缺服务与不挂限制断言同步为全工具移除。
- 目录输出：`agent-runtime.test.mjs` 断言 `bili_notes.catalog({action:"list"})` 的数值版本为整数且共享输出 schema 恰有一个 `integer` 分支，防再次被宿主输出校验拒绝。

### 验证

- Windows 本地最终 `npm run verify` 退出码 0（6/6 + 类型检查）：插件规则 **552 pass / 0 fail / 0 skipped**（含零全局工具、全 12 工具作用域、guidance 挂载与文本、catalog 整数版本输出 schema 的断言）；`client-smoke` **PASS**（i18n 1,294 项）；interaction **119 pass / 0 fail**；真实 Chrome **157.0.8103.38** browser-smoke **95 pass / 0 fail / 0 page skip**（9 个 keyboard-only 静态项 SKIP，不计通过）；`tsc -p tsconfig.json` 通过。
- `client.js` **1,294,484 / 1,300,234 B**，余量 **5,750 B**，SHA-256 `1c4ad24d53c29948de669ed9e76f0c62281a065e9712d47a4af710173a363669`。
- 最终归档 `dsh-zhiku-0.13.8.tgz` 为 **673,183 字节、54 个文件**，解包 **2,822,792 字节**；SHA-256 `6c062db8a99512a3836c9fdae006c6f9fb3e499dbc901208342bfb856a77a214`，同时生成 `.sha256` 且 `sha256sum -c` 通过。解包 54 个文件与仓库逐字节一致；`plugin/src/tools.js` 为 101,128 字节、SHA-256 `ce9a37a8017e452144a7ed150032c52fcbcaef98ec622966b6526bd5d7679568`。保留 `dsh-zhiku-0.13.7.tgz` 作回滚。README 首图与流程图已重渲为 0.13.8。
- 独立视觉评审只读查看真实 Chrome 合成截图并取色／量测，结论**无阻断项**。其指出的可改进项已处理：① 展开头实际偏亮——`--bn-sheet-deep` 被宿主别名解析为纯白，改用 `sheet-soft` 与 `paper` 混合作头带，实测 `#f2f0ec` 对比正文底 `#faf9f8`，探针改为亮度比较；② 禁用按钮／下拉文字被整体透明度冲淡——改为灰纸底 `#faf9f8` 配静音字色 `#61666b`、不透明；③ 中宽按钮掉行与标签错位——按操作重排为上述网格。Cookie 面板三种登录方式标签的既有外观与未登录态留白未改，属既有非阻断项。修正后重拍截图、重跑全量门禁并重打归档。
- 0.13.8 是进入 0.13.9 公开发布前的累计迭代版本，未单独打标签或发布；其全部改动包含在 v0.13.9 的提交与 Release 中。设置页视觉证据来自真实 Chrome 的合成夹具，三张页面级 DSH Desktop 真机图仍来自 0.13.4 安装包，不冒充 0.13.8 设置页真机图；工作区运行态的公开证据为 `docs/verification/runtime-workspace-0.13.8.json` 的去敏摘要与两张仅保留插件主内容的局部截图，只作工作区隔离与工具调用的验收证据。

### 本机安装与运行态验收

- **离线修复（部署动作，仅本机）。** 先备份，再清理旧平铺空根、空骨架、误注册工作区与测试缓存；重启后由插件生成 v3 布局并重新安装。独立证据确认：重装后 `bili_notes.status` 实测 `layout:"v3"`，`workspace.path` 位于知库数据根、`title:"知库"`、`registered:true`、`sourceRoot` 指向 `知库\B站笔记`，`gates:{accountWrites:false,allowDownloads:true,noteMaking:true}`；磁盘只生成 v3 子目录（B站笔记与小红书占位、模板 10 个文件），`local/gates.json` 不存在并走默认，watch 状态为默认空。修复前备份仅留本机、不入库。
- **最终包装入 desktop profile。** 为避免 pnpm 对同版本路径复用旧内容，先 `remove dsh-zhiku` 再 `add` 最终 tgz；两次退出码均为 0。安装目录 `src/tools.js`、`client.js`、`index.js`、`package.json`、`README.md` 与归档及仓库逐字节一致（`tools.js` SHA-256 `ce9a37a8…`，`client.js` 仍 `1c4ad24d…`）；`cordis.patch.yml` 与重装前逐字节相同（含 `dsh-zhiku` 配置），profile 依赖列表未变，lockfile 只更新本包 tarball integrity。备份仅留本机、不入库。安装日志中原有的其他插件兼容告警不是本包引入；DSH 进程保持运行并自动加载新插件，没有为验收重启或终止用户任务。
- **原始问题的真实会话复验（最终代码安装后）。** 在运行中的 DSH Desktop，新建只属于知库数据根的真实会话，只问「你能帮我做什么？」。实时会话投影显示工作目录为知库数据根；系统段按 `harness:identity` → `deployment:persona-prefix` → `zhiku:workspace`（order 0、939 字符）排列，`tools:sdk`（130,485 字符）包含全部 12 个工具（`bili_notes.status/catalog/run/poll/folders/rule/kb_search/transcript_lookup/templates/conventions/skills` ＋ `knowledge.sources`）；顶层只有 `run_code` 是 PTC 正常封装。模型经 PTC 两轮实际调用 `bili_notes.status`、`knowledge.sources` 与 `bili_notes.catalog`；前两者成功，最终回复 1,244 字符，先说明这里是知库、替用户管理 B站收藏夹并整理可回查原片秒数的本地证据笔记，再分四类列出所有 12 个工具名、用途、写闸边界和开始方式，并汇报刚查到的 0 篇笔记／0 收藏夹／0 待核、`noteMaking:true`、`allowDownloads:true`、`accountWrites:false`、自动轮询未开启、依赖中仅缺 OCR 等实况。公开记录见 `docs/verification/runtime-workspace-0.13.8.json` 的去敏摘要与两张局部截图；原始会话投影、会话标识、本机路径、个人称呼与其他工作区信息不入库。
- **`catalog` 真机报错与修复后复测。** 首轮 `bili_notes.catalog({action:"list"})` 被宿主输出校验拒绝为 `returned invalid output: "value.version" must match exactly one oneOf branch (matched 0)`；本轮给共享 `version` 增加 `integer` 分支并加单测后重打重装。随后在同一真实会话追问目录，模型实际调用 `bili_notes.catalog({action:"list"})`，真实工具结果 `ok:true`、`action:"list"`、`version:1`、6 组（读笔记 4、核对证据 4、配置轮询 3、账号写入与回滚 3、排障 3、归档清理 2）共 19 个条目，回复正确列出版本与各组；轨迹为第 2 轮完成，无校验报错。最终归档在通过此复测后只再更新了包内 README 并重新打包重装，`tools.js` 始终是已实测的 `ce9a37a8…`。
- **隔离反证。** 同一时刻代码仓库会话及默认工作区的 `systemSections` 均无 `zhiku:workspace`，`tools:sdk` 中 12 个插件工具与引导文本均零命中；代码仓库 Agent 侧 `tools["bili_notes.status"]` 为 `undefined`（修复前该会话能调用全局 `status`）。真机会话位于知库数据根；`B站笔记` 等子目录的父路径继承与缺服务清空由作用域单测覆盖，本轮未另建子目录测试会话。测试只问能力并调用只读目录工具，不涉及真实账号写入或笔记生成。

## [0.13.7] — 2026-12-24

### 改进

- 设置页外层重构为「账号登录与操作」（置顶）与「笔记操作」两大主卡（默认展开），内部 8 个子组默认收起并显示一行摘要，保留可本地记忆的「全部展开 / 全部收起」并兼容旧 `settingsOpen` 折叠键。
- 开关跟随操作走：「账号写操作」归入「收藏夹与视频写入」顶部，「笔记生成」归入「判断与信源」顶部，「允许下载」归入「网页存档」顶部，撤掉原独立「写入许可」筐；「知库文件夹」保留位置迁移设置。子组摘要用真实子组标题拼接，内层标题字重与表单标签对齐统一。
- 已登录时同步收藏夹与检查重复收藏直接可见；未登录稳态不再挂载「同步收藏夹」黑主按钮和收藏夹数量。「去开启」只展开对应分组、滚动聚焦真实开关，不发 `set_gate`、不代勾选确认。
- 收藏夹对应的本机 DSH 工作区显示名自动同步为收藏夹中文名（启动、数据加载与刷新时调用宿主 `workspaces.rename`），磁盘目录仍为 `fav_<id>`，不改动会话 cwd；宿主拒绝（如同名冲突）时静默容错。

### 修复

- 已登录身份条去掉酒红底、红轨与红影，改为浅色中性面配墨绿「已连接」胶囊；酒红仅保留在账号写入门控警示开关与二次确认条，身份「已开启」状态文字统一酒红。
- 写入门控关闭时写表单所有输入框、下拉与提交按钮统一禁用并采用一致的浅灰禁用样式；提示文案不再自指目录或要求去不存在的分组开启。「查看日志 / 撤销」和只读刷新保持可用。
- 「全部展开 / 全部收起」改为带浅描边、间距 10px 的两枚独立按钮；清理写组内重复标题与多余底部提示。

### 验证

- Windows 本地 `npm run verify` 退出码 0（6/6）：Node 规则 **551 pass / 0 fail**；`client-smoke` **PASS**；interaction **119 pass / 0 fail**；真实 Chrome **157.0.8103.38** browser-smoke **95 pass / 0 fail / 0 page skip**（新增笔记生成与网页存档门控位置场景，9 个 keyboard-only 静态项 SKIP 不计通过）；`tsc -p tsconfig.json` 通过。
- `client.js` 为 **1,286,058 / 1,300,234 B**，余量 **14,176 B**，SHA-256 `b55428561e8ebbf6e754da1e0058f143819992c76aaa679cd7cbc67bc80e5a3b`。
- 两轮独立视觉评审由 8/10 提升至 9/10，截图检查 lint 与 issues 均归零。设置页改动由真实 Chrome 合成状态覆盖，三张 DSH Desktop 真机图仍来自 0.13.4 安装包，不冒充 0.13.7 真机截图。
- 本版归档 `dsh-zhiku-0.13.7.tgz` 为 **666,869 字节、54 个文件**，解包 **2,803,648 字节**；SHA-256 `8337ca07a55f928f250fd88a28b41dbd9d5d4bb394b7958db3a81e20b490c76a`，Release 同时附 `.sha256` 校验文件。发布前以内存方式对本机凭据特征做零命中扫描（包内与待发 diff 均为 0 命中）。

## [0.13.6] — 2026-12-23

### 修复

- Cookie 导入恢复按内容定高：纵向登录面板的输入字段不再继承横向写入表单的弹性基准，输入框与保存／清除／取消紧邻。真实 Chrome 在 1440×900、900×800、390×800 三个视口断言字段高度和输入框到动作行的间距。
- 默认关闭的账号写入保留原安全边界，但不再向用户显示内部键名。写入区与整理区统一说明「账号写操作尚未开启」，文案指向「更多设置 → 写入许可」，并提供「去开启」按钮；点击只展开并滚动聚焦到真实开关，不发送 `set_gate`，也不绕过原有勾选确认。五个写入动作在开启前仍然禁用，日志与刷新仍可用。
- 已登录稳态身份区收为 60px 紧凑条，酒红竖轨只属于身份表面，外层账号卡与展开的写入工具不再带红轨。默认收起的「收藏夹同步、整理与写入」改为整行按钮式入口，带悬停、展开、键盘焦点反馈；窄屏时身份操作自动换行，不挤压账号名或溢出。
- 收藏夹写入标题旁新增「查看日志 / 撤销」，默认写入门控关闭时也可直接打开。日志的动作、结果、发送状态与可撤销批次摘要改为中文主显，原始枚举仍保留在 `data-*` 供诊断；回滚未知结果确认中的动作也改为中文并保留视频标识。
- 精简设置页、写入设置与日志弹窗的说明型导语：删去版式解释和 `intent / done` 等开发术语，保留门控、实际发送与撤销前复核的说明。
- 为守住客户端 1.24 MiB 硬预算，删除 29 段非许可证的说明性注释并清理空行，未改运行逻辑、凭据处理或预算上限。

### 验证

- 最终 Windows 本地全量门禁：插件 6/6；规则测试 551 pass / 0 fail / 0 skipped；交互回归 119 pass / 0 fail；真实 Chrome 157.0.8103.38 共 91 pass / 0 fail / 0 page skip；类型检查通过。9 个 keyboard-only 静态项仍为 SKIP，不计入通过。
- 新增回归覆盖：Cookie 字段几何、身份条可读性与红轨归属、窄屏操作换行、默认门控文案与按钮、快捷入口只导航不启用、就近日志入口，以及日志动作／结果／批次的中英文映射。旧版要求日志显示原始英文枚举的断言已改为断言中文主显且原值仅保留在数据属性。
- `client.js` 1,298,979 B / 1,300,234 B，余量 1,255 B；SHA-256 `502585528e466d5bdd0fccb712ebd17380b70c5ac3673bb6250dfec3a67ce2d8`。
- 真实 Chrome 复核截图为当前 bundle 的合成状态，8 个最终状态覆盖 1440×900 桌面、900×800 紧凑、390×800、700px 侧栏堆叠与 280px 极窄主区；均无 console error 或横向溢出。未新增 DSH Desktop 真机截图，不把 Chrome 合成图称作真机验收。
- 本版归档 `dsh-zhiku-0.13.6.tgz` 为 667,539 字节、54 个文件，解包 2,816,170 字节；SHA-256 `189bed3259850e893df7bf355b886f53481992eae35469687d872db73d10d531`，Release 同时附 `dsh-zhiku-0.13.6.tgz.sha256`。根 README、包 README 与版本化首图／过程图同步到 0.13.6。

## [0.13.5] — 2026-12-23

### 改进

- 设置页重新分组排序：账号登录成为首位、独立且默认展开的主分组，卡片左侧以品牌红细线强调；阅读保持默认展开，其后为判断与信源、无字幕转写、证据与备份、画面与版本，最后是更多（数据位置、写入许可、收藏夹轮询）。旧版嵌套的 `more.account` 存储键被忽略，其他已存分组偏好保留。
- 登录卡优先呈现账号状态与直接动作：已登录显示检查登录状态、切换账号；未登录直接显示登录说明与主按钮。收藏夹同步、检查重复收藏、整理与五类账号写入工具移入默认收起的「收藏夹同步、整理与写入」，点摘要可独立展开或收起，不改变原有后端能力与写入确认流程。
- 登录面板改为暖底圆角内嵌卡，继续覆盖扫码、Cookie、账号密码、手机号入口；中英文的长度、折叠说明和设置导语同步更新，保留原有字节硬预算。

### 文档

- 根 README 与包 README 明确写出「一篇笔记可以整合多个信源」，补上判断开关与默认 60 分阈值、基础／社区／联网档的允许材料、每条结论至少绑定一条证据、冲突保留双方、高风险说法缺独立佐证降级待核的规则。
- 写明联网档只靠默认模型自带搜索、插件只校验模型报告的 URL／标题／引文格式而未逐页核验、不计作独立佐证，无合法外部引用会可重试失败而不降档伪造；同时标明当前是一个视频任务内的多材料整合，不是自动合并多个独立视频。此处是补文档，不宣称本版改写了成文算法。

### 发行与安全复核

- 发布前对既有公开交付做只读凭据暴露核查：本机凭据只在内存中派生匹配项，对 0.13.4 公开仓库新鲜克隆的全部 181 个可达历史对象、该 Release 原始资产与归档解压后的 237 个成员（11,654,090 字节）检查，185 个派生候选零命中；公开 Secret scanning 告警与 Actions artifacts 均为空。未测试、输出或改动本机凭据，未保存秘密值。此核查是公开字面内容的精确匹配，不是全网扫描或像素级取证；0.13.5 上传后再以全新克隆与下载资产按同一方法复扫。

### 验证

- 最终 Windows 本地全量门禁：插件 6/6；Node 551 pass / 0 fail / 0 skipped；interaction 116 pass / 0 fail；真实 Chrome 157.0.8103.38 共 62 个页面套件、84 个 case：84 pass / 0 fail / 0 page skip；类型检查通过。
- `client.js` 1,300,051 B / 1,300,234 B，余量 183 B；SHA-256 `f00b5324d0c3a7a8b1b87935c02d69418c9e6649cbde3ffb70bb178fe97b4890`。
- 设置交互新增独立回归并通过；真实 Chrome 定向审阅覆盖已登录、未登录主 CTA、Cookie 导入、账号工具展开与写入确认、日志弹窗、700px 侧栏、280px 极窄主区。9 个 keyboard-only 静态项仍为 SKIP，不计入通过。
- 本版归档 `dsh-zhiku-0.13.5.tgz` 为 668,732 字节、54 个文件，SHA-256 `8fa35bb7452dc1d17339abcc7636491aaff9b05848804bad23cf85b2eda739ef`；根与包 README 记录实测数字。三张真机截图保留自有最终 0.13.4 安装包的实拍，并明确标注来源与未改动页面，不用合成图冒充真机图。

## [0.13.4] — 2026-12-23

### 修复

- 修复窄主区打开回执时单源状态徽章越出纸面的问题。回执头现在可在空间不足时换行；徽章可收缩到纸面内容宽度以内，并在文案特别长时在胶囊内换行。正常文案仍保持右对齐，颜色与圆角不变。
- 增加对应的 CSS 防回归断言与真实 Chrome 探针：覆盖自然单源标签在 1440px narrow 与 390px stacked 的布局，以及超长压力标签逐字留在徽章与纸面内、不与证据编号重叠且不产生横向溢出。旧 0.13.3 客户端在这些探针上复现失败。
- 修复显式按 Windows 路径语义判断工作区归属时误用宿主默认 `path` 实现的问题，win32 分支改用 `path.win32`。在 Linux 上检查 Windows 大小写折叠语义时不再误判；Windows 上的行为保持不变。
- P2 刷新快照测试改用明确的离线元数据 fetcher，不再因演示笔记的 `aid` 为 0 而落到真实 B 站接口；测试在无外网响应时也保持确定性。
- 版本历史浮层的「关闭」按钮补上 `min-width:24px`：Linux 回退字体下旧布局量得 19×24，低于 24×24 最小命中目标；现在两种平台都满足尺寸要求，并加 CSS 断言防回归。
- 真实浏览器门禁在采样前等待有限的 CSS 动画／过渡完成并绘出稳定帧；修复固定等待 120 ms 撞上 160 ms 命令面板入场动画时，慢 runner 把过渡中的半透明误判为最终对比度不足的偶发失败。产品 UI 与颜色未因此改动。

### 发行与整理

- 首个公开源码仓库与 GitHub Release：采用 MIT License；发布归档仅包含运行所需代码、内置合成 demo fixture、迁移辅助脚本和 README。
- 明确包元数据、运行时文件白名单与贡献者验证工作流；保持 `plugin/client.js` 的 1.24 MiB 硬预算。
- 公开测试夹具改用中性的演示身份与占位路径，真实凭据形状仅作为明确标记的测试替身出现。

### 验证

- 最终门禁：插件 6/6；Node 551 pass；interaction 115 pass；真实 Chrome browser-smoke 82 pass / 0 fail / 0 page skip；`client.js` 1,300,217 B / 1,300,234 B，余量 17 B。
- 9 个 keyboard-only 静态渲染项 SKIP，不计入通过。

## 早期版本

| 版本 | 摘要 |
|---|---|
| 0.13.3 | 暖纸配色校准为宿主基底与知库暖色颜料混色；阅读顶栏核对统计在窄栏、紧顶栏、堆叠与收起侧栏时保持可见 |
| 0.13.2 | 阅读页标题旁增加「修改」入口，复用既有编辑弹窗、revision 校验与保存路径 |
| 0.13.1 | 修正收藏夹口径、回收站侧栏入口与弹窗提示 |
| 0.13.0 | 笔记编辑、个人补充、历史版本与回收站生命周期；侧栏工具行 |
| 0.12.x | 界面与稳定性修复、证据收录判断、真实浏览回归与自适应布局 |
| 0.11.x | 语音模型目录、校验下载、云端转写配置与证据帧 |
| 0.10.x | 编辑、引用回查与模板体系增强 |
| 0.8–0.9 | 收藏夹轮询对账、网页快照与原片备份、模板、证据链、本地视频播放 |
| ≤0.7 | 初代 B 站笔记采集、知库统一工作台、B站收藏夹管理与本地存储布局 |

旧版本的完整私有开发日志、审计和真机记录不随公开仓库分发。
