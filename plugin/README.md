# 知库 · dsh-zhiku

把 B 站收藏夹里的视频变成**可回查原片秒数的本地证据笔记**，也在 DeepSeek Harness（DSH）里整理你的收藏夹。

当前版本：**0.13.4** · [MIT License](./LICENSE) · 仅从 GitHub Release 分发，不发布到 npm。

完整介绍、真机截图、开发与验证说明见[项目主页](https://github.com/luxiaosen1995/dsh-zhiku#readme)。

## 安装

从 [GitHub Releases](https://github.com/luxiaosen1995/dsh-zhiku/releases/latest) 下载 `dsh-zhiku-0.13.4.tgz`，在 PowerShell 中执行：

```powershell
dsh plugin --profile desktop add .\dsh-zhiku-0.13.4.tgz
```

升级本机已有旧版时先移除旧安装，再添加新包：

```powershell
dsh plugin --profile desktop remove dsh-zhiku
dsh plugin --profile desktop add .\dsh-zhiku-0.13.4.tgz
```

安装后完全退出并重新打开 DSH Desktop。从源码构建：

```powershell
git clone https://github.com/luxiaosen1995/dsh-zhiku.git
Push-Location .\dsh-zhiku\plugin
npm pack --ignore-scripts
Pop-Location
dsh plugin --profile desktop add .\dsh-zhiku\plugin\dsh-zhiku-0.13.4.tgz
```

## 使用

1. 在 DSH 侧栏打开「知库」。首次启动是空库，可直接阅读、配置或同步。
2. 在知库的「设置 → B站账号收藏夹」扫码登录或导入 Cookie，然后同步收藏夹。收藏夹与视频写入先在界面预览，再由你确认；不会由模型静默改线上收藏。
3. 在知库数据根（或其子文件夹）对应的 DSH 对话里，让模型为视频整理笔记。读取、生成和管理都通过插件的工具完成。
4. 在知库页面按「正文｜视频｜证据｜原网页」回查。已核结论可跳到原片秒数；仅一处来源、待核、冲突分开呈现。

## 功能

| 能力 | 说明 |
|---|---|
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

## 验证与边界

- 0.13.4 最终门禁：Node **551 pass / 0 fail**，interaction **115 pass / 0 fail**，真实 Chrome browser-smoke **82 pass / 0 fail**，体积 **1,300,217 / 1,300,234 B**。9 个 keyboard-only 静态项 SKIP，不计通过。
- 真机验收覆盖 Windows DSH Desktop 浅色界面、内置演示数据的阅读与收藏夹/笔记总览；暗色与冷色宿主属于 Chrome 合成回归，不冒充实机暗色。
- 小红书来源目前未接入；OCR 帧识别未接入；无法获得足够可靠材料时保留待核或说明材料不足，不生成虚构证据。
- 线上收藏夹/账号写入仍取决于 B站实时可用性、登录态与宿主注入的凭据；离线演示不证明真实账号写入成功。

## License

[MIT](./LICENSE) © 2026 luxiaosen1995

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
