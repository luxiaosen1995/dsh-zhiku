# 知库 · dsh-zhiku

把 B 站收藏夹里的视频变成**可回查原片秒数的本地证据笔记**，也在 DeepSeek Harness（DSH）里整理你的收藏夹。一篇笔记可以整合同一视频的字幕或转写、弹幕、评论，以及联网档由模型自带搜索返回的外部网页引用。

当前版本：**0.13.9** · [MIT License](./LICENSE) · 仅从 GitHub Release 分发，不发布到 npm。

完整介绍、真机截图、开发与验证说明见[项目主页](https://github.com/luxiaosen1995/dsh-zhiku#readme)。

## 1. 安装

从 [GitHub Releases](https://github.com/luxiaosen1995/dsh-zhiku/releases/latest) 下载 `dsh-zhiku-0.13.9.tgz`，在 PowerShell 中执行：

```powershell
dsh plugin --profile desktop add .\dsh-zhiku-0.13.9.tgz
```

升级本机已有旧版时先移除旧安装，再添加新包：

```powershell
dsh plugin --profile desktop remove dsh-zhiku
dsh plugin --profile desktop add .\dsh-zhiku-0.13.9.tgz
```

安装后完全退出并重新打开 DSH Desktop。从源码构建：

```powershell
git clone https://github.com/luxiaosen1995/dsh-zhiku.git
Push-Location .\dsh-zhiku\plugin
npm pack --ignore-scripts
Pop-Location
dsh plugin --profile desktop add .\dsh-zhiku\plugin\dsh-zhiku-0.13.9.tgz
```

发布包的字节数、文件数与 SHA-256 以 Release 资产及项目主页的实测表为准；下载后可对照同页的 `.sha256` 校验文件。

## 2. 使用

1. 在 DSH 侧栏打开「知库」。首次启动是空库，可直接阅读、配置或同步。设置页纵向分为「账号登录与操作」和「笔记操作」两张主卡，外层默认展开、内层子组默认收起（可用右上角「全部展开」并记住选择）；数值项点「保存」后生效。
2. 打开「设置」页顶部的「账号登录与操作」，点登录或「切换账号」，选择扫码或导入 Cookie。登录后同步收藏夹与检查重复收藏直接可见；收藏夹与视频写入、收藏夹轮询收在各自内层子组里。**账号写操作默认关闭**，开关就在「收藏夹与视频写入」组顶部；点提示上的「去开启」只展开该组、滚动并聚焦开关。收藏夹与视频写入仍需先在界面预览并由你确认，不会由模型静默改线上收藏。收藏夹对应的本机工作区显示名会自动改为收藏夹中文名，磁盘目录 `fav_<id>` 不变。
3. 在知库数据根（或其子文件夹）对应的 DSH 对话里，让模型为视频整理笔记。读取、生成和管理都通过插件的工具完成。这些对话的 Agent 会看到一段知库工作区说明和全部 12 个插件工具；问它「你能帮我做什么？」，它应先说明这里是知库，再列出管理 B站收藏夹、做证据笔记、查收藏夹与规则等插件能力。换到其他目录的对话，Agent 既看不到也调不到任何知库工具，也不会收到这段工作区说明。
4. 在知库页面按「正文｜视频｜证据｜原网页」回查。已核结论可跳到原片秒数；仅一处来源、待核、冲突分开呈现。
5. **从来源总览直达笔记库。** 在「知库」总览的来源表里，点可用来源「B站笔记」的整行（编号、标题、类型或计数都算），直接进入该来源的未筛选「笔记库」。点之前如果停留在某个收藏夹范围，会一并清掉该范围；也可用 Tab 聚焦这一行后按 Enter 或 Space。未接入的来源不显示为行，也不可点。

## 3. 功能

| 能力 | 说明 |
|---|---|
| 多信源笔记 | 同一视频可整合有时间的字幕/转写、弹幕与评论；联网档再加入默认模型自带网络搜索返回的公开网页引用。每条结论至少绑定一条证据，档位是材料上限不凑数，冲突分开保留。 |
| 证据笔记 | 结论绑定原话、时间码与来源，区分已核、仅一处来源、待核与冲突 |
| 多种取材 | 字幕、弹幕、评论、视频信息；可选网页快照、低清原片备份与语音转写 |
| 模板成文 | 内置做法型、拆解型、评测型、康奈尔式与时间轴型，可编辑并保留历史版本 |
| 阅读与导出 | 暖纸正文、证据栏、视频/快照视图；支持导出 Markdown/HTML 与带出处引用到对话 |
| 收藏夹管理 | 扫码登录或导入 Cookie，同步收藏夹，检查重复收藏；线上写入默认关闭，开启后仍有预览确认、批次日志与可逆回滚 |
| 本地优先 | 笔记、快照、模板在 `~/.dsh/plugin-data/dsh-zhiku/知库`；B站凭据由 DSH 宿主的凭据服务保存，插件不落盘 Cookie |

## 4. DSH 工具

插件注册 12 个工具，**没有全局可见的插件工具**：包括只读的 `bili_notes.status` 与 `knowledge.sources` 在内，全部只在知库数据根或其子目录工作区对 Agent 可见；数据根之外的 Agent 会被宿主按作用域拒绝并隐藏全部 12 个工具，服务或目录无法核实时按 fail-closed 处理。锚定在 `status` 上的 `zhiku:workspace` 系统说明只在查看的 Agent 能解析该工具时渲染，告诉工作区 Agent 这里是管理 B站收藏夹与证据笔记的知库，并列出工具用途；其他目录的会话既看不到工具，也看不到这段说明。

| 工具 | 用途 |
|---|---|
| `bili_notes.status` | 依赖、工作区、写闸与服务状态 |
| `bili_notes.run` / `bili_notes.poll` | 生成证据笔记、整理任务或只读检查收藏夹；按规则跑一轮轮询 |
| `bili_notes.kb_search` | 检索本地知库 |
| `bili_notes.transcript_lookup` | 按视频与时间回查原话 |
| `bili_notes.rule` / `bili_notes.conventions` / `bili_notes.skills` | 查看或编辑轮询规则、约定与用户技能 |
| `bili_notes.folders` / `bili_notes.catalog` | 已同步收藏夹、方向目录与可用能力 |
| `bili_notes.templates` | 查看与校验模板 |
| `knowledge.sources` | 只读列出来源元数据 |

原子账号写入不直接暴露给模型。

## 5. 配置与数据

| 项目 | 默认位置或取值 |
|---|---|
| 插件数据父目录 | `~/.dsh/plugin-data/dsh-zhiku`（遵循 `DSH_HOME`） |
| 知库数据根 | `~/.dsh/plugin-data/dsh-zhiku/知库`，在设置中可迁移 |
| 目录布局 | 新装直接生成 v3：`知库/B站笔记/{notes,收藏夹,media,sources,snapshots,templates,…}`，`知库/小红书笔记` 为占位来源目录；只有空目录的旧版残留不算旧数据、不阻断 v3，也不自动删除 |
| 来源 | `bilibili` 可用；`xhs` 只是占位，返回 `SOURCE_UNAVAILABLE` |
| 依赖 | DSH `^0.3.0-rc.1`。`sherpa-onnx-node` 为可选依赖；`yt-dlp` / `ffmpeg` 用于可选的原片备份与转写，缺失不影响基础笔记 |

内置 `fixtures/demo-lajizi.json` 是标记为 `demo: true` 的合成演示数据，不是真实原片证据。

## 6. 多信源的边界

- 「判断与信源」两个开关默认开启：成文前先按默认 60 分阈值判断是否值得收录（可调 0–100）；多信源整合默认基础档，可上调为社区（再加弹幕、评论）或联网（再加模型自带搜索的公开网页引用）。
- 每条正文结论至少绑定本次允许的 `transcript`、`danmaku`、`comment` 或 `external` 证据；正文不混写时间码与 URL。弹幕保留时间可回跳，评论是无时间码引用；它们和模型报告的网页引用都不自动计为独立第二来源。
- 联网档只靠提示词要求默认模型实际使用自带网络搜索，插件不调用宿主网页检索或抓取。模型返回的 URL、标题和引文经格式校验后标为模型报告、未逐页核验；没有合法外部引用时以 `EDITORIAL_WEB_SOURCES_MISSING` 可重试失败，不降档、不伪造。
- 当前是一篇笔记围绕一个视频任务取材，不是自动把多个独立视频合并成综述，也不替代人工事实核查。网页快照与低清原片是存档材料，不作为额外独立证据。

## 7. 本版变更与验证

- **可用来源行整行可点。** 知库总览的来源表里，`B站笔记` 这一行现在是原生 `<button type="button">`：点编号、标题、类型或计数所在的整行，都会进入该来源的「笔记库」。到达的是未带收藏夹范围的笔记库根视图，与从侧栏点「笔记库」同一语义；如果此前在某个收藏夹范围，进入后会清除该范围，不再残留旧的「收藏夹：餐饮」。分组版与仅一个来源时使用的回退行都支持，未接入的来源仍不渲染为行，不会出现可点占位。
- **来得及看出来的交互反馈。** 悬停整行是暖纸浅底，来源标题转酒红并加下划线；按下有即时底色。原生按钮可被 Tab 聚焦，沿用既有的 2px 酒红 `:focus-visible` 外环，Enter / Space 由浏览器原生触发点击。鼠标提示与无障碍名称在中英文里分别为「打开「{来源名}」的笔记库」与 `Open the “{来源名}” note library`，视觉标题仍保留原来的「B站笔记」。
- **只改前端导航。** `KbPage` 新增 `onOpenSource`；Workbench 的 `openSourceLibrary` 复用 `selectCollection(null)`，写回 `page: library`、`libraryCollectionId: null`、`libraryFilter: all` 与对应 `readOrigin`。来源注册表、后端接口、读笔记数据、工具作用域与设置页均未改；不新增按来源筛选或多个独立视频的聚合。
- **最终门禁（Windows 本地）。** 插件契约 6/6；Node 规则 **552 pass / 0 fail / 0 skipped**；客户端文案冒烟 PASS，i18n **1,295** 项（新增来源跳转提示中英文各一条）；interaction **120 pass / 0 fail**，新增真实 Workbench 用例验证分组与回退按钮点击后落到未筛笔记库、清掉收藏夹范围、访问过但未保持筛选，且只发生只读刷新、没有写调用；真实 Chrome **157.0.8103.38** browser-smoke **97 pass / 0 fail / 0 page skip**，`kb-sources` 的 4 个新探针检查按钮标签／类型、可聚焦、整行命中区、`cursor:pointer` 和左对齐，新增 `kb-source-link` 场景在 1440×900 与 900×800 两个视口从真实布局走到点击后的笔记库；`npm run typecheck` 通过。9 个既有的 keyboard-only 静态项目仍 SKIP，不计为通过。
- **客户端预算。** `client.js` **1,296,451 / 1,300,234 B**，余量 **3,783 B**，SHA-256 `cfd33991b01d2d2b80611f2f2b5109ab57dedce443678fa46e7f394389faa0a0`。改动新增 1,967 字节，未触碰预算上限或扩预算。
- **证据边界。** 本版的来源行行为与视觉由真实 Chrome 的合成夹具回归及 Node 中真实事件处理器的交互测试验证；原生按钮的 Enter / Space 由浏览器标准行为与继承的焦点样式支持，没有在所有读屏器上逐一实测。仓库 0.13.4 的 DSH Desktop 产品图与 0.13.8 的运行态真机图保留为历史证据，不冒充 0.13.9 实测；0.13.9 的验收记录与截图以仓库 `docs/verification/` 与项目主页实测表为准。

## 8. 其他边界

- 当前来源注册表里只有 `bilibili` 可用；点击可用来源行打开的是现有笔记库的未筛选根视图，不新增按来源筛选或来源专属列表。未接入来源保持占位语义，不显示可点行。
- 本版新增的真实 Chrome 检查覆盖桌面 1440×900、紧凑 900×800，并重跑既有极窄主区布局回归；它是定向浏览器检查，不等同于所有分辨率、系统或真实宿主里的输入穷举。
- 小红书来源目前未接入；OCR 帧识别未接入；无法获得足够可靠材料时保留待核或说明材料不足，不生成虚构证据。
- 线上收藏夹/账号写入仍取决于 B站实时可用性、登录态与宿主注入的凭据；离线演示、合成夹具与本地点击跳转都不证明真实账号写入成功。

## 9. License

[MIT](./LICENSE) © 2026 luxiaosen1995

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
