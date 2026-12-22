<p align="center"><img src="./assets/readme/banner.png" width="100%" alt="知库 dsh-zhiku —— 把 B 站收藏夹里的视频变成可回查原片秒数的本地证据笔记"></p>

<p align="center">
  <img alt="Version 0.13.4" src="https://img.shields.io/badge/version-0.13.4-C86432?style=flat-square">
  <img alt="DeepSeek Harness ^0.3.0-rc.1" src="https://img.shields.io/badge/DeepSeek%20Harness-%5E0.3.0--rc.1-4D6BFE?style=flat-square">
  <img alt="Local first" src="https://img.shields.io/badge/data-local--first-47725E?style=flat-square">
  <img alt="License MIT" src="https://img.shields.io/badge/license-MIT-2F855A?style=flat-square">
</p>

---

## 1. 它是什么

知库（`dsh-zhiku`）是运行在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）里的本地视频笔记与收藏夹工作台。收藏夹里存了很多「以后再看」的视频：教程、菜谱、评测、讲座。知库把这些视频整理成能逐句回查的笔记，并保留每句话的出处。

一条结论不只写「视频里说过」。它要带上原话、原片秒数或可回查的来源标记，并说明证据来自字幕、弹幕、评论还是外部页面。只有一处来源的说法不会冒充多方证实，互相矛盾的说法也不会被揉成一段确定答案。

> **0.13.4 是这个项目的首个公开版本。** 本次修复了窄主区打开阅读回执时，单源状态徽章越出纸面的问题：「仅一处来源」这类自然文案会换行到回执头第二行并保持右对齐；特别长的状态标签会在胶囊内换行，仍完整留在纸面与回执内。旧客户端在新加的布局探针上可复现失败。

## 2. 能做什么

| 能力 | 具体表现 |
|---|---|
| 有出处的证据笔记 | 结论按原片顺序排列，句末带时间码；可展开字幕原话、弹幕、评论与来源信息，区分已核、仅一处来源、待核与冲突。 |
| 多种取材入口 | 字幕、弹幕、评论、视频元信息是基础材料；按配置可选网页快照、低清原片备份与语音转写。材料不足时保留待核或直接说明不足。 |
| 五种内置模板 | 做法型、拆解型、评测型、康奈尔式、时间轴型。模板决定正文结构与排版，可在界面里修改、另存，历史版本可查。 |
| 四个阅读视图 | 「正文｜视频｜证据｜原网页」随时切换；已核结论的时间码能回到原片定位，也能把带出处的引用带去对话里追问。 |
| 收藏夹与账号管理 | 扫码登录或导入 Cookie 后同步 B 站收藏夹；预览新增视频、核对重复收藏、移动或取消收藏。所有线上写入先在界面预览，由人确认，有批次日志与回滚。 |
| 笔记生命周期 | 修改标题与个人补充，按模板重排，查看版本，导出 Markdown 或 HTML；删除先进回收站，可恢复。 |
| 本地优先 | 笔记、来源快照、模板都在本机知库目录里；B 站凭据交给 DSH 宿主凭据服务，插件不把 Cookie 写入知库目录。 |

## 3. 真机截图

下面三张均拍自 **Windows 上的 DSH Desktop 浅色界面，最终安装的 0.13.4 包**。画面里的「辣子鸡：复炸、糍粑辣椒与一撮糖」是随包分发的**合成演示数据**（`fixtures/demo-lajizi.json`，`demo: true`，来源标注「演示来源（未绑定 UP 主）」），不是真实 UP 主视频的证据，也不是真实 B 站账号的数据。截图只裁取知库插件区域，已去掉宿主侧栏、对话区与底部账号区，未做内容重绘。

**总览：来源、待核/冲突与最近笔记在同一页。**

<p align="center"><img src="./assets/readme/real-desktop-overview.png" width="100%" alt="知库 0.13.4 真机总览：1 个来源、1 篇笔记、待核与冲突分开汇总"></p>

**阅读与证据：点句末的 00:42，右侧展开该句的字幕原话、原片时段和证据数量；已核、待核、冲突各占各的位置。**

<p align="center"><img src="./assets/readme/real-desktop-evidence.png" width="100%" alt="知库 0.13.4 真机阅读页：做法型模板、带时间码的结论、展开的单句证据卡、单独列出的待核与冲突"></p>

**模板库：五套内置结构，可套用到当前笔记、编辑、另存或新建。**

<p align="center"><img src="./assets/readme/real-desktop-templates.png" width="100%" alt="知库 0.13.4 真机模板页：做法型、拆解型、评测型、康奈尔式、时间轴型"></p>

## 4. 快速开始

插件只通过 GitHub Release 分发，不发布到 npm。到 [v0.13.4 Release](https://github.com/luxiaosen1995/dsh-zhiku/releases/tag/v0.13.4) 下载 `dsh-zhiku-0.13.4.tgz`，在 PowerShell 里把它加到 DSH 的 `desktop` profile：

```powershell
dsh plugin --profile desktop add .\dsh-zhiku-0.13.4.tgz
```

安装完**完全退出并重新打开 DSH Desktop**，侧栏会出现「知库」。第一次启动是空库，不包含任何真实账号的收藏或笔记。升级旧安装时先移除再添加：

```powershell
dsh plugin --profile desktop remove dsh-zhiku
dsh plugin --profile desktop add .\dsh-zhiku-0.13.4.tgz
```

| 安装项 | 说明 |
|---|---|
| DSH 版本 | `^0.3.0-rc.1` |
| 发布包 | `dsh-zhiku-0.13.4.tgz`，667,867 字节，54 个文件，解包约 2.8 MB |
| SHA-256 | `6b5789a00bcab1743a92c4c8f62a1b6da5b288199738abd7a0ea81924c7d015b` |
| 校验文件 | Release 同时附 `dsh-zhiku-0.13.4.tgz.sha256`；PowerShell 可用 `(Get-FileHash .\dsh-zhiku-0.13.4.tgz -Algorithm SHA256).Hash` 对照 |
| 包内内容 | 运行所需的服务端模块、`client.js`、图标、模板配置、迁移辅助脚本、合成 demo fixture、README 与 MIT LICENSE；不含测试、开发文档、截图或日志 |

## 5. 怎么用

1. **打开知库。** 从 DSH 侧栏进入，首次是空库。中间的「模板」可以看五套结构，「设置」里配置数据目录和来源。
2. **接入 B 站收藏夹。** 在「设置 → B站账号收藏夹」扫码登录或导入 Cookie，然后同步。同步结果、新增收藏、移动/取消收藏都会先给出预览；不会由模型静默修改你的线上收藏。
3. **在知库里让 DSH 干活。** 知识库数据根或其子目录对应的对话里，模型通过知库注册的工具取材、写作、修改与检索。例如：「把这条收藏做成做法型笔记，步骤要带原声时间码；只有一条来源的单独标待核。」换到别的目录，写入类工具会拒绝。
4. **阅读并追问。** 正文按模板排版，句末时间码和右侧证据栏指向同一条证据卡。导出时可带出处；也可以点「在对话里追问」，把这一段证据带回 DSH。

## 6. 从收藏到可回查的笔记

<p align="center"><img src="./assets/readme/flow.png" width="100%" alt="知库工作流：收藏夹取材、对齐原话、按证据写作与分级、回查原片与收藏管理"></p>

知库把「写笔记」和「证明它」放在同一条流程里。取材阶段保存来源快照与锚点；写作阶段每条要点都要指向这些锚点；核对阶段只根据手头证据标注状态，证据不够就待在待核区。阅读页上的证据卡是这条链的出口：你能看到原话、对应时段、来源类型，以及这一句究竟由哪些材料支撑。

| 核对状态 | 在界面里的含义 |
|---|---|
| 已核 | 当前有可回查的证据支撑，并保留定位；能带原片时间码的结论可直接回看。 |
| 仅一处来源 | 只有单一来源，尚不足以交叉验证；回执中的徽章会明确显示，不冒充已核。 |
| 待核 | 证据不足或只有单条表述、需要更多材料；看到的是具体待核原因，不是含糊的「可能」。 |
| 冲突 | 不同来源说法相左，分开列出各自出处与主张，不擅自替用户裁决。 |

## 7. 模板与 DSH 工具

| 模板 | 适合的内容 | 主要组织方式 |
|---|---|---|
| 做法型 | 教程、菜谱、实操演示 | 一句话结果 → 用料与关键参数 → 按时间码的步骤 → 注意事项 |
| 拆解型 | 观点、评论、科普视频 | 先给判断，再摆论据；反方、外部来源与待核单独成块 |
| 评测型 | 产品评测、工具选型、对比视频 | 结论 → 适合谁 → 测试背景 → 分项表现 |
| 康奈尔式 | 课程、讲座、阅读类视频 | 线索问题、右侧笔记、底部摘要；摘录与自己的话分开 |
| 时间轴型 | 访谈、圆桌、播客切片 | 按人或话题整理时间轴节点，只留关键金句并带秒数，末尾给行动点 |

插件注册 12 个 DSH 工具。`bili_notes.status` 全局可查状态；其余工具只在知库数据根或其子目录工作区可用，数据根之外按 fail-closed 处理。模型的常规入口是任务与查询，原子账号写操作不直接暴露给模型。

| 工具 | 用途 |
|---|---|
| `bili_notes.status` | 查看依赖、工作区、写闸、服务状态与最近任务 |
| `bili_notes.run` / `bili_notes.poll` | 创建并轮询取材、生成笔记或管理任务 |
| `bili_notes.kb_search` | 在本地知识库中检索笔记与证据 |
| `bili_notes.transcript_lookup` | 按视频与时间段查原话与转写 |
| `bili_notes.rule` / `bili_notes.conventions` / `bili_notes.skills` | 查看或编辑写作约定、规则与用户技能 |
| `bili_notes.folders` / `bili_notes.catalog` | 查看收藏夹、来源与当前可用能力 |
| `bili_notes.templates` | 查看与校验笔记模板 |
| `knowledge.sources` | 只读列出来源元数据，不返回凭据 |

## 8. 配置、路径与依赖

| 项目 | 默认位置或取值 |
|---|---|
| 插件数据父目录 | `~/.dsh/plugin-data/dsh-zhiku`，遵循 `DSH_HOME` |
| 知库数据根 | `~/.dsh/plugin-data/dsh-zhiku/知库`，可在设置里迁移；下面按来源分目录，B 站笔记在 `B站笔记` 下 |
| 可编辑数据 | `templates/` 内置模板与提示词、`notes/` 笔记 JSON 与 Markdown、`sources/` 来源快照、`collections/` 收藏夹索引；另有版本、回收站、任务与写闸状态 |
| 凭据 | B 站 Cookie 与登录态由 DSH 宿主凭据服务保存；知库目录只存非敏感状态，拒绝写入凭据形态的文件 |
| 来源注册表 | `bilibili` 可用；`xhs` 目前只是占位，调用返回 `SOURCE_UNAVAILABLE` |
| 可选依赖 | `sherpa-onnx-node@1.13.8` 用于本地语音转写；`yt-dlp` 与 `ffmpeg` 用于可选的原片备份、抽帧与转写，缺失不影响基础字幕笔记 |
| 演示数据 | 随包的 `fixtures/demo-lajizi.json` 固定标记 `demo: true`，演示模式会显示「不是真实原片证据」的提示 |

## 9. 本次修复与验证

**0.13.4 的修复。** 阅读页打开某句证据的回执时，回执头原本为单行且徽章不换行、不收缩。主区较窄或堆叠布局时，自然文案「仅一处来源」的胶囊会越过纸面右界；换成更长的状态文案时越界更明显。修复让回执头可以换行、徽章按可用宽度收缩，并在胶囊内折行；普通文案仍靠右、颜色和圆角不变。修复没有改 API、文案或统计口径，`client.js` 仍守住 1,300,234 字节的硬预算。

同版还修了两个在 Linux CI 暴露的跨平台问题：显式按 Windows 语义比较工作区路径时，代码改用 `path.win32`，不再误用宿主自身的路径实现；版本历史浮层的「关闭」按钮补上 `min-width:24px`，在回退字体偏窄时仍保有 24×24 的最小命中区。P2 快照测试的元数据 fetcher 也改为明确的离线假数据，刷新测试不再依赖 B 站实时接口能否响应。
浏览器门禁也改为在测量前等待有限时长的入场动画结束并绘出稳定帧。原先只等固定 120 ms，而命令面板入场动画是 160 ms；慢一些的 runner 会采到透明度尚未归一的过渡帧，把正常的最终对比度误报为不足。稳定后的 Windows Chrome 与 Ubuntu Chrome 结果均为 4.70:1。

| 验证项 | 结果 |
|---|---|
| 客户端字节预算 | `client.js` 1,300,217 / 1,300,234 B，余量 17 B |
| 插件包与契约测试 | 6 / 6 通过 |
| Node 测试 | 551 pass，0 fail，0 skipped |
| 交互回归 | 115 pass，0 fail |
| 真实 Chrome browser-smoke | Chrome 157.0.8103.38，82 pass，0 fail，0 page skip；另有 9 个 keyboard-only 静态项 SKIP，不计为通过 |
| 布局探针 | 1440×900 与 390×800 均跑 34 个探针；自然单源标签与压力长标签都被逐行检查留在徽章、回执与纸面内，且不与证据编号重叠 |
| 旧版对照 | 同一批新探针在 0.13.3 旧客户端上 0 pass、3 fail；换回修复版后全过 |
| 类型检查 | `npm run typecheck` 通过 |

完整变更见 [CHANGELOG.md](./CHANGELOG.md)。插件包内也有独立的 [包说明](./plugin/README.md)。

## 10. 从源码开发与边界

需要 Node.js（CI 用 Node 22）与 npm。安装锁定的类型工具并跑产品门禁：

```powershell
git clone https://github.com/luxiaosen1995/dsh-zhiku.git
cd .\dsh-zhiku
npm ci --ignore-scripts
npm run verify
```

`npm run verify` 会先跑产品测试、交互回归、真实 Chrome 冒烟，再跑类型检查；Windows 本地需要可用的 Chrome。GitHub Actions 的 [verify 工作流](./.github/workflows/verify.yml) 在 Ubuntu 上执行同一命令。自己打包安装：

```powershell
cd .\plugin
npm pack --ignore-scripts
dsh plugin --profile desktop add .\dsh-zhiku-0.13.4.tgz
```

| 边界 | 说明 |
|---|---|
| 真机覆盖 | 真机验收与上面的截图来自 Windows DSH Desktop 浅色主题。暗色与冷色宿主样式由 Chrome 合成回归覆盖，不冒充实机暗色验收。 |
| 自动化范围 | 9 个 keyboard-only 静态项目前 SKIP，未算通过；真实 Chrome 的 82 项是桌面视口的浏览器冒烟，不等同于所有分辨率与系统的穷举。 |
| 真实账号写入 | 线上收藏夹与账号操作取决于 B 站接口、登录态和宿主注入的凭据。离线演示、合成数据和干跑成功不能证明某个真实账号此刻可以写入。 |
| 未接入的能力 | 小红书来源仍是注册表占位；OCR 帧识别暂未接入；没有可靠字幕且未启用转写时，不保证能生成带时间码的完整笔记。 |
| 合成演示不等于真实证据 | `demo: true` 的辣子鸡笔记用于展示界面、模板与证据结构。它不是任何真实视频的笔记，不能拿来佐证真实做菜结论。真机截图中的账号区已裁去，复现安装后看到的是你自己的本地空库。 |

## 11. License

[MIT License](./LICENSE) © 2026 luxiaosen1995

<p align="center"><a href="https://github.com/deepseek-ai/deepseek-harness"><img alt="powered by dsh" src="https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white"></a></p>
