# 知库 · dsh-zhiku

把 B 站收藏夹里的视频变成**可回查原片秒数的本地证据笔记**，也在 DeepSeek Harness（DSH）里整理你的收藏夹。一篇笔记可以整合同一视频的字幕或转写、弹幕、评论，以及联网档由模型自带搜索返回的外部网页引用。

当前版本：**0.13.5** · [MIT License](./LICENSE) · 仅从 GitHub Release 分发，不发布到 npm。

完整介绍、真机截图、开发与验证说明见[项目主页](https://github.com/luxiaosen1995/dsh-zhiku#readme)。

## 安装

从 [GitHub Releases](https://github.com/luxiaosen1995/dsh-zhiku/releases/latest) 下载 `dsh-zhiku-0.13.5.tgz`，在 PowerShell 中执行：

```powershell
dsh plugin --profile desktop add .\dsh-zhiku-0.13.5.tgz
```

升级本机已有旧版时先移除旧安装，再添加新包：

```powershell
dsh plugin --profile desktop remove dsh-zhiku
dsh plugin --profile desktop add .\dsh-zhiku-0.13.5.tgz
```

安装后完全退出并重新打开 DSH Desktop。从源码构建：

```powershell
git clone https://github.com/luxiaosen1995/dsh-zhiku.git
Push-Location .\dsh-zhiku\plugin
npm pack --ignore-scripts
Pop-Location
dsh plugin --profile desktop add .\dsh-zhiku\plugin\dsh-zhiku-0.13.5.tgz
```

## 使用

1. 在 DSH 侧栏打开「知库」。首次启动是空库，可直接阅读、配置或同步。设置页按账号登录、阅读、成文取材、画面与版本、存档、更多排列；数值项点「保存」后生效。
2. 打开「设置」页顶部的「账号登录」，点登录或「切换账号」，选择扫码或导入 Cookie。登录后展开「收藏夹同步、整理与写入」即可同步、核对重复收藏或写入。收藏夹与视频写入先在界面预览，再由你确认；不会由模型静默改线上收藏。
3. 在知库数据根（或其子文件夹）对应的 DSH 对话里，让模型为视频整理笔记。读取、生成和管理都通过插件的工具完成。
4. 在知库页面按「正文｜视频｜证据｜原网页」回查。已核结论可跳到原片秒数；仅一处来源、待核、冲突分开呈现。

## 功能

| 能力 | 说明 |
|---|---|
| 多信源笔记 | 同一视频可整合有时间的字幕/转写、弹幕与评论；联网档再加入默认模型自带网络搜索返回的公开网页引用。每条结论至少绑定一条证据，档位是材料上限不凑数，冲突分开保留。 |
| 证据笔记 | 结论绑定原话、时间码与来源，区分已核、仅一处来源、待核与冲突 |
| 多种取材 | 字幕、弹幕、评论、视频信息；可选网页快照、低清原片备份与语音转写 |
| 模板成文 | 内置做法型、拆解型、评测型、康奈尔式与时间轴型，可编辑并保留历史版本 |
| 阅读与导出 | 暖纸正文、证据栏、视频/快照视图；支持导出 Markdown/HTML 与带出处引用到对话 |
| 收藏夹管理 | 扫码登录或导入 Cookie，同步收藏夹，整理重复收藏；线上写入有确认、批次日志与可逆回滚 |
| 本地优先 | 笔记、快照、模板在 `~/.dsh/plugin-data/dsh-zhiku/知库`；B站凭据由 DSH 宿主的凭据服务保存，插件不落盘 Cookie |

## DSH 工具

插件注册 12 个工具。`bili_notes.status` 全局可用；其余只在知库数据根或其子目录工作区可见，数据根之外 fail-closed。

| 工具 | 用途 |
|---|---|
| `bili_notes.status` | 依赖、工作区、写闸与服务状态 |
| `bili_notes.run` / `bili_notes.poll` | 创建并轮询取材、生成或管理任务 |
| `bili_notes.kb_search` | 检索本地知库 |
| `bili_notes.transcript_lookup` | 按视频与时间回查原话 |
| `bili_notes.rule` / `conventions` / `skills` | 查看编辑约定、规则与用户技能 |
| `bili_notes.folders` / `catalog` | 收藏夹、来源与可用能力目录 |
| `bili_notes.templates` | 查看与校验模板 |
| `knowledge.sources` | 只读列出来源元数据 |

原子账号写入不直接暴露给模型。

## 配置与数据

| 项目 | 默认位置或取值 |
|---|---|
| 插件数据父目录 | `~/.dsh/plugin-data/dsh-zhiku`（遵循 `DSH_HOME`） |
| 知库数据根 | `~/.dsh/plugin-data/dsh-zhiku/知库`，在设置中可迁移 |
| 来源 | `bilibili` 可用；`xhs` 只是占位，返回 `SOURCE_UNAVAILABLE` |
| 依赖 | DSH `^0.3.0-rc.1`。`sherpa-onnx-node` 为可选依赖；`yt-dlp` / `ffmpeg` 用于可选的原片备份与转写，缺失不影响基础笔记 |

内置 `fixtures/demo-lajizi.json` 是标记为 `demo: true` 的合成演示数据，不是真实原片证据。

## 多信源的边界

- 「判断与信源」两个开关默认开启：成文前先按默认 60 分阈值判断是否值得收录（可调 0–100）；多信源整合默认基础档，可上调为社区（再加弹幕、评论）或联网（再加模型自带搜索的公开网页引用）。
- 每条正文结论至少绑定本次允许的 `transcript`、`danmaku`、`comment` 或 `external` 证据；正文不混写时间码与 URL。弹幕保留时间可回跳，评论是无时间码引用；它们和模型报告的网页引用都不自动计为独立第二来源。
- 联网档只靠提示词要求默认模型实际使用自带网络搜索，插件不调用宿主网页检索或抓取。模型返回的 URL、标题和引文经格式校验后标为模型报告、未逐页核验；没有合法外部引用时以 `EDITORIAL_WEB_SOURCES_MISSING` 可重试失败，不降档、不伪造。
- 当前是一篇笔记围绕一个视频任务取材，不是自动把多个独立视频合并成综述，也不替代人工事实核查。网页快照与低清原片是存档材料，不作为额外独立证据。

## 验证与边界

- 0.13.5 最终门禁：插件 6/6；Node **551 pass / 0 fail / 0 skipped**，interaction **116 pass / 0 fail**，真实 Chrome browser-smoke **84 pass / 0 fail / 0 page skip**，`client.js` **1,300,051 / 1,300,234 B**，余量 183 B；类型检查通过。9 个 keyboard-only 静态项 SKIP，不计通过。
- 本版设置页（账号登录置顶、默认展开与账号工具折叠）由真实 Chrome 的合成回归验证已登录、未登录、Cookie 导入、写入工具展开及窄主区；三张真机图来自 Windows DSH Desktop 浅色界面的 0.13.4 安装包，所展示的总览、证据、模板页在 0.13.5 未改，不把 Chrome 合成图称作真机图。
- 小红书来源目前未接入；OCR 帧识别未接入；无法获得足够可靠材料时保留待核或说明材料不足，不生成虚构证据。
- 线上收藏夹/账号写入仍取决于 B站实时可用性、登录态与宿主注入的凭据；离线演示不证明真实账号写入成功。

## License

[MIT](./LICENSE) © 2026 luxiaosen1995

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
