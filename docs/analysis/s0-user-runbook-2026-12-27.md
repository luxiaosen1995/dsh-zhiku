# S0 用户维护窗口操作单（A1–A5）：安装激活、并发与模型策略调整

> 版本日期：2026-12-27｜适用对象：知库（dsh-zhiku）使用者本人（森哥）及协助操作的人员。
> 配套方案：`docs/analysis/optimization-plan-2026-12-27.md`（v2.1）S0「A1–A5」；审计报告 `token-speed-optimization-2026-12-27.md`（v2.1）。

> **2026-12-28 02:36–02:44 真机验收已完成（用户明确指令「真机实测」）：** 已由 agent 通过官方 CLI 把 0.16.1 装入真实 `desktop` profile（0.14.6 → 0.16.1，remove/add 均 exit 0，无 `allow-version`，71/71 文件逐字节一致）；未重启/强杀宿主，通过临时空 home patch 触发 HMR 后运行中桌面宿主加载并激活 `zhiku`（0.16.1），真实宿主只读 `status`/`plan_batch(limit:2)` 通过，生产数据内容未变，临时 patch 已删除。证据 `docs/verification/desktop-install-0.16.1-2026-12-28.json`。**当前生产 profile 已是已激活的 0.16.1，本单 A1 的「安装 0.16.1」无需再执行；以下步骤保留给未来维护窗口、回滚或新机器。** 下文「desktop 仍为 0.14.6」「不得代跑 dsh plugin」等是本次授权前的历史约束，已被用户 2026-12-28「真机实测」指令对本次 0.16.1 安装的范围覆盖（A2/A5 等模型策略调整仍只能由用户在设置页操作）。

> **2026-12-28 02:48–02:56 重启后真机续测：** 用户重启 DSH Desktop 后，新宿主（PID 20944，端口 14768）冷启动自动加载 0.16.1（`zhiku` active、loader 302 条、startedBundles 30，无需任何 patch 触发）；按用户「已重启，继续实测」在真实桌面宿主/生产数据上执行 1 条真实 `start_batch`（`job_14ef0634cac7f5be`），终态 `succeeded`，真实模型调用 2 次成功，生成并落盘笔记 `note_my67jd6u_zoq2np`《南宁两家生料横评：火候决定差距》（review，11 claims / 5 refs / 9 pending，字幕 101 行，快照核心完整，原片备份 `VIDEO_UNAVAILABLE`）；`notesJson` 422→423，其余数据变化均归因于该笔记/作业（详见记录）。证据 `docs/verification/desktop-restart-real-batch-0.16.1-2026-12-28.json`。**当前生产 profile 与运行中宿主均已验证为 0.16.1；本单的安装/重启步骤仍保留给未来维护、回滚或新机器。**

---

## ⚠️ 执行前必读：权限边界与生产安全红线

1. **Agent 不会替你重启 DSH，也不会自动把新代码装进生产 profile。**
   - 本仓库代码更新只落在源码工作区（以及打包后的 `.tgz` 文件）。DSH 运行中的插件代码在**后端进程内存**里：0.14.6 在 2026-12-27 14:54 已经通过 remove+add 装进 `desktop` profile 磁盘（安装记录 `docs/verification/token-retry-0.14.6-install-2026-12-27.json`：68/68 文件逐字节一致），但宿主没有重启，内存仍是旧实例。审计 R18 实测重启前 `status`（约 51.4 KB）、`settings:get`（约 87.5 KB）、`list_notes`（约 70.4 KB）返回体积零变化。
   - 生产 `desktop` profile 当前还承载着 `session-9aeca265` 等长任务/会话，**Agent 不得代跑 `dsh plugin`、不得杀进程或重启宿主**。
2. **模型策略字段是「用户专属」，Agent 工具无法代改。**
   - `plugin/src/model-policy.js` 的 `protectedModelPolicyFields()` 明确把 `editorial.runtime`（包含 `concurrency`、`fallbackEnabled` 等全部运行时字段）以及 `editorial.synthesis/assessment` 的 `model`、`enabled` 列为 Agent 禁写项：Agent 若调用 `bili_notes.settings.update` 试图修改这些字段，会被拒绝并返回错误码 **`MODEL_POLICY_USER_ONLY`**。
   - 因此 **A2（改并发）与 A5（改备用模型开关）必须由用户在设置页手动点击并保存**，面板 HTTP `set_settings` 通道才会接受。
3. **先选对窗口**：A1 重启会中断正在运行的代理会话。请在**没有正在跑的轮询或成文任务**时操作（推荐先处理完当前批次，或确认长任务已主动暂停/结束）。

---

## A1｜完全退出重开 DSH，安装并激活目标版本后端

### 0. 本次该装哪个版本？（避免每个小版本都重启一次）

- **当前状态（2026-12-28 02:44 起）**：生产 `desktop` profile 已是 **0.16.1** 且运行中桌面宿主已热重载激活（见顶部「真机验收」）；无需再安装。仅在回退到 0.14.6 后想重新激活旧版时，才使用下面「完全退出并重开 DSH」的旧说明。
- **要安装未来新版本（或回退后重装）**：建议在 A6 独立隔离测试环境（见文末附 1）先验证通过，**不必每个小版本都中断生产重启一次**。当前最终版本 **0.16.1** 已真机装入；未来版本选一个无活跃任务窗口**一次性 remove+add 新 tgz**，并注意兼容性检查与备份。

### 1. 重启前检查与备份（只读保护业务数据）

1. 在知库面板或会话中确认：**没有正在执行的 `poll` 轮询批次、没有正在跑的成文 `run` 队列、没有子代理 worker 还在重试**（尤其确认 `session-9aeca265` 等长任务可以中断）。
2. 备份关键小文件（**不要整目录复制 8.54 GB 的 `snapshots/`**，快照可重抓；备份 `local/` 与索引/元数据即可）：
   - 建议复制到备份目录：
     - `C:\Users\78221\.dsh\plugin-data\dsh-zhiku\知库\B站笔记\local\`（含 `settings.json`、`assessments.json`、`watch-state.json`、`model-calls.ndjson` 等）
     - `C:\Users\78221\.dsh\plugin-data\dsh-zhiku\知库\kb.json`
   - 可选：备份 `collections/` 目录与 `templates/`（都很小）。
3. 完全退出桌面端 DSH：
   - 在窗口内正常退出（`Ctrl+Q` 或菜单退出），**再到系统托盘右键退出图标**；
   - 打开任务管理器，确认没有残留的 DSH / Electron 主进程或仍在跑模型的宿主后台进程；
   - **只有完全退出并结束进程后，重新打开 DSH 才会加载新的后端插件实例。**

### 2. 打包并 remove + add 安装新 tgz（仅在安装新版本时需要）

在 Git Bash 或 PowerShell 中执行（路径按实际仓库目录）：

```bash
cd C:/Users/78221/Desktop/workspace/dsh-bili-notes/plugin

# 打包（不跑 prepublish 脚本），输出 JSON 查看 filename
npm pack --ignore-scripts --json
```

- 把生成的 `dsh-zhiku-<版本>.tgz` **复制或重命名为带唯一时间戳/后缀的文件名**，放到仓库外的目录，例如（当前最终版本为 `0.16.1`，一次安装即可包含 S1–S5-A 全部改动与 0.16.0 审计修复）：
  `C:/Users/78221/.dsh/local-plugins/dsh-zhiku-0.16.1-<HHmm>.tgz`
- **为什么要 remove + add，还要用新文件名 tgz？**
  - 0.14.6 安装记录已验证 `dsh plugin --profile desktop remove dsh-zhiku` → `dsh plugin --profile desktop add <新tgz绝对路径>` 干净可靠（退出码 0，安装目录为实体目录而非软链，业务 `settings.json` 哈希与 mtime 完全未变）。
  - 历史踩坑（CHANGELOG 与安装经验）：**同一个文件路径、同一个版本号直接 `add`，包管理器（pnpm 的 store/lockfile 去重机制）可能复用旧的内容寻址缓存，导致磁盘上还是旧代码**。remove + add 配合**全新文件名/新版本号**可确保内容哈希路径刷新，不命中旧缓存。

```bash
# 在 DSH 完全退出状态下执行（replace 成你的真实 tgz 绝对路径）
dsh plugin --profile desktop remove dsh-zhiku
dsh plugin --profile desktop add C:/Users/78221/.dsh/local-plugins/dsh-zhiku-0.16.1-xxxx.tgz
```

- 两条命令都应返回 exit code 0；安装完成后**再重新启动桌面端 DSH**。
  - **0.16.1 起安装兼容说明**：`plugin/package.json` 的 `engines.dsh` 已是 `^0.3.0-rc.1 || ^0.4.0-rc.1`；在本机 DSH `0.4.0-rc.1` 的全新隔离 profile 上实测 `dsh plugin add <0.16.1 tgz>` **首次 exit 0、无需执行 `allow-version`**。0.16.0 及更早的旧 tgz 仍声明 `^0.3.0-rc.1`，在 DSH 0.4.0-rc.1 上会被拒绝（需 exact-version 豁免），请安装 0.16.1。

### 3. 重启后验收清单

| 验收项 | 0.14.6 之前（实测旧行为） | 重启/升级后预期 | 怎么核对 |
|---|---|---|---|
| **`settings:update` 回执体积** | 平均 **60,888 B**（最大 80,804 B，整份回显 settings + editorial） | **< 1 KB**（只回 `ok / persisted / changed / updatedAt`） | 让用户在面板改一个无害项保存（如 A2 并发），或在会话中观察 `bili_notes.settings` `action:"update"` 的 `tool/result` 字节数（A7 脚本可看 `contextToolResults`） |
| **`list_notes` 默认返回** | 单次约 **70.4–73.8 KB**（含正文、claims、证据），多次触发宿主 spill | **默认只回摘要**（`id/title/bvid/template/createdAt/updatedAt/collectionIds/导语前 200 字` 等），无正文/claims；显式传 `payload:{includeBody:true}` 才回全文 | 让 Agent 调一次 `bili_notes.library` `{ action: "list_notes" }` 看返回大小与字段 |
| **synthesis 超时策略** | `EDITORIAL_MODEL_TIMEOUT` 后同路由自动重发整篇（最多 attempt 2/3/4，单批 405 次 attempt≥2），死信还会 1h/6h/24h 自动重跑 | **超时不再同路由自动重发整篇**：直接失败并落草稿、watch 记死信（`dead:true`）；仅当 `fallbackEnabled:true`（A5）时允许切备用一次；再想试须明确 `forceRetry:true` | 查 `local/model-calls.ndjson` 新追加行：同一 bvid 出现 `code:"EDITORIAL_MODEL_TIMEOUT"` 后，不应紧跟着同模型同阶段的自动 attempt+1 重发；同时校验重写 `validationRetries` 在未显式固化时默认降为 **1**（0.14.6 起生效） |
| **`settings:get` 体积（0.16.1 适用；0.14.6 未含 D4）** | 历史单次 **66–87.5 KB**（含全部模板提示词与模型目录） | 安装 **`0.16.1`** 后，Agent 调 `bili_notes.settings({action:"get"})` 默认只回 `settings` + `editorial` 精简块（实测种子配置约 **3.2 KB**，随自定义配置长度变化）；只有显式传 `sections:["catalog"]` 或 `["templates"]` 才回模型目录/提示词全文。**面板 HTTP `get_ai_settings` 仍返回完整形状**，不受 D4 影响 | 在会话里看 `bili_notes.settings` `action:"get"` 的 `tool/result` 字节；若 Agent 传了 `sections:["all"]` 主动拉全文，体积仍会大（属预期） |
| **批量推进阻塞时长与后台队列（0.16.0 F1；0.16.1 修复崩溃恢复首动作在跑排除与预算优雅停止）** | `poll` 默认单次阻塞 8 分钟，旧指引甚至建议设 30–60 分钟——远超宿主提示词缓存 ~5 分钟 TTL，一步过期重付数百万未缓存 input；Agent 为看进度反复轮询并 `inspect` 大返回 | ① `poll` 默认 cycle 预算降为 **180,000 ms（3 分钟）**；② 大批量（>20 条或跨夹）引导走后台作业队列：`poll({action:"plan_batch"})` 只读计划 → `start_batch`（**立即返回 `jobId` 后台推进**，带 `idempotencyKey` 去重，跨重启恢复且 `done` 不重跑）→ 短 `get_progress`（默认 `waitMs:20000` 有进展即提前返回，摘要 <8KB）或 `advance_batch`（默认 30s、上限 120s）→ `get_result` 分页取结果 | 统计会话 PTC 事件里 `bili_notes.poll` 单次调用时长：不应再出现 30–60 分钟阻塞；`start_batch` 返回应立即（毫秒级） |
| **插件侧尊重上游 Retry-After（0.16.0 F2；0.16.1 超窗保持软失败）** | 上游返回 `providerRetryAfterMs: 60000`（60 秒）后，插件本地退避仅约 1.2–1.4 秒就重试，连续再撞 429 | 同路由瞬时重试等待取 **`max(本地退避, providerRetryAfterMs)`**，不再被 30s 上限截断（如上游要求 60s，实际等待 ≥60s） | 查数据根 `local/model-calls.ndjson` 或宿主重试日志：429/限流失败后到下一次同路由尝试的时间差应 ≥ 上游给的 Retry-After |

---

## A2｜设置页把 `editorial.runtime.concurrency` 从 1 调到 3

- **为什么 Agent 改不了**：`concurrency` 位于 `editorial.runtime` 内，属 `MODEL_POLICY_USER_ONLY` 保护字段，只能用户在设置页改。生产当前实测 `concurrency = 1`（README 默认 3），串行成文拉长了每批墙钟时间。
- **前置检查（必须满足才有效）**：`orchestrator.js` 中 `editorialSettingsActive` 必须为 `true`（走 **editorial 成文路径**）。
  - 若走 legacy 路径，整条流水线（抓取 + 模型 + 快照）被包在 `runSerialized` **全局串行锁**里，改并发数**完全无效**。
  - 核对方式：确认设置页成文档位/模型策略为当前编辑档路径（生产当前 `synthesis.tier = "web"`、历史评估 `assessment.enabled = false` 时走 editorial 成文流程），或让只读检查确认插件报告的运行路径；若观察不到并行效果，先排查是否落入 legacy 锁路径。
- **操作步骤**：
  1. 打开知库设置页，找到卡片 **「批处理并发与备用模型」**。
  2. 在 **「默认并发数」**（说明：同一收藏夹内同时生成笔记的数量，允许 1–8 整数）把 `1` 改成 **`3`**，点击保存（界面提示「保存后立即生效，不修改模型」）。
- **预期收益**：报告估算同批耗时削减 **40–55%**（**需实测验证**，不是已兑现的承诺值）。
- **风险观察与回退**：
  - 关注 DevEco 是否出现 `UserSessionLimitExceeded`（429）上升或熔断（`EDITORIAL_MODEL_CIRCUIT_OPEN`）。
  - **若 429 次数上升**：先把并发回退到 **`2`** 保存观察；仍频繁出现则回退到 `1`。
  - 注意**并发叠加效应**：插件 `concurrency=3` 与同时跑的多个会话/子代理 worker 会叠加计算总模型并发（A4 同时要求压低 worker 并发）。
  - **作用范围说明**：`editorial.runtime.concurrency`（1–8）作用于 `poll` 普通轮询（`action:"cycle"`）与批量队列默认值；`0.16.0` 新增的批量作业队列（`start_batch`）自身并发硬上限为 **4**（取运行并发并夹逼到 1–4，或在 `start_batch` 时显式传 `concurrency:1..4`），以控制后台批次的账号限流风险。

---

## A3｜会话开头锁定 model + reasoningEffort，不轻易换模型

- **规则**：每个会话开始的第一句就明确指定本次使用的模型与思考等级（`reasoningEffort`），整个会话保持一致；批处理期间**不要中途让 Agent 换模型**。
- **依据**：
  - 缓存按模型路由隔离：一旦切换模型，缓存前缀立即失效。审计 R3 实测模型切换必引发未缓存 input 重付（其中明确核实的 3 次切换重付 **316,182 token**，清单 A3 验收目标为模型切换次数压到 0）。
  - `model-policy.js` 的授权策略租约（policy lease / `policyDigest`）与 `AUTHORIZED_ROUTE_CHANGED` 机制要求运行中模型路由与用户授权一致；0.14.5 起的用户专属策略已禁止 Agent 擅自改路由字段。
- **模型不可用时的正确做法（与 0.14.5/0.14.6 用户策略一致）**：
  - **「等待 / 稍后重试 / 如实报错」，而不是 Agent 自行换模型硬跑。**遇到主模型超时、429、限流或队列满（406），优先在原地等待冷却、保留进度；0.14.6 后超时不再自动重发整篇，任务失败落草稿由用户决定下一步。
  - **如果必须切换模型**：把切换动作放在**上下文最小的地方**执行——例如刚开会话、尚未累积大量工具返回时（或直接开一个新会话切换好模型再继续），不要在已累积 20–30 万 token 上下文的会话中段临时换模型（此时重付基数最小，重付成本最低）。
  - 补充：换模型后的正常重做不会被 S2 缓存误短路，因为 `materialHash`/指纹键保留了 `provider/model` 维度。

---

## A4｜短任务（<10 步）不开 worker；worker 并发压在 DevEco 账号上限内

- **证据（审计 R11 + R16）**：
  - 31 个 worker 共 **1,063 步 / 124,875,771 token**（占宿主 token 31.7%），纯静态提示重读约 **62.245M token**（占 worker 自身 49.8%）；**20/31** 的 worker 静态占比 ≥84%。
  - **12 个只有 2–5 步的短 worker** 静态占比 **84.2%–97.1%**（例如 `42606b9f` 只有 2 步，`121,542` token 里约 `118,000` 是系统提示静态重读，高达 **97.1%**）。
  - 同时，31 个并行 worker 的高峰与账号级限流完全重合：实测 **7 次 DevEco `UserSessionLimitExceeded`（429/403）** 都集中在 worker 高峰时刻，而且宿主重试忽略 `providerRetryAfterMs: 60000` 在 1.2–1.4 s 后又撞一次 429（外部需求单 F6b 已提给宿主，未落地前只能靠控并发规避）。
- **操作与给 Agent 的指令模板**（用户在会话开头直接交代，立即可做、不依赖代码发布）：
  1. **<10 步的短任务不要派 `subagent` worker**：单个或 2–3 个视频的查询、状态检查、少量重做，直接在主会话内顺序或有限并发完成。报告估算合并那 12 个短 worker 可省约 **1.9M token** 静态毛消耗。
  2. **确需 worker 时控制数量与在飞上限**：建议并行 worker **控制在 2–4 个以内**（不要再开 8–31 个 worker 齐发），并考虑与插件内 `concurrency=3` 叠加后的总模型在飞请求数；每个 worker 分配**足够的连续批量**（例如每 worker 至少 10 个以上视频批次任务）摊薄系统提示成本，避免 1–2 个视频派一个 worker。
  3. **撞见 429 的处理**：立即停止新开 worker，**等待至少 60 秒**（尊重上游 60s 窗口）再降低并发恢复，禁止让 Agent 用 1 秒间隔循环重试。

---

## A5｜评估并自选关闭 `fallbackEnabled`（**用户自主决策项，默认不替你改**）

- **当前状态**：生产 `settings.json` 中 `editorial.runtime.fallbackEnabled = true`（且生产当前配置 1 个备用模型：`doubao/acp-deepseek-v4-1-flash`）。界面上的复选框文案提示「默认关闭」，但当前生产已显式开启并保存，重启不会替你关掉。
- **关闭后的好处**：
  - 主模型超时/失败时**直接判失败（超时写死信）**，不再切换备用模型重跑一遍——单条任务的最坏耗时不再因为多试一轮备用而接近翻倍。
  - 实测备用模型 `doubao/acp-deepseek-v4-1-flash` 的模型调用成功率只有 **44.1%**（对比主力 `qwenwork/flash` 为 **64.3%**）：切到备用有一半以上概率仍然失败，白花等待时间与上下文。配合 0.14.6 超时同路由不重发，出稿节奏更快、更可控。
- **代价（必须知情）**：
  - **出稿覆盖率会下降**：主模型超时、临时限流或内容安全拒答的那一轮里，这些视频会直接失败/死信，**不会自动由备用模型兜出稿子**。
  - 由于 0.14.6 把超时失败记为死信（`dead:true`），后续需要用户在批次结束后查看失败列表，对想补做的条目**显式 `forceRetry:true` 重试**（或等主模型恢复后手动重跑）。
- **操作位置（必须用户本人勾选）**：
  1. 知库设置页 → **「批处理并发与备用模型」** 卡片。
  2. 找到复选框 **「允许主模型失败时自动切换备用模型」**（内部标识 `data-setting="runtimeFallbackEnabled"`）。
  3. **取消勾选** → 点击该区块 **「保存」**。
- **如何恢复**：任何时候重新**勾选**该复选框并点 **「保存」** 即恢复，立即生效；不会修改你的主模型选择或提示词配置。

---

## 附 1：本仓库已提供的两个零风险自检脚本（不需要重启生产即可运行）

以下脚本均在系统临时目录（`os.tmpdir()`）工作，`finally` 中自动彻底清理，**绝不修改生产 `desktop` profile 或生产数据根**（运行前后核对生产 `settings.json` / `kb.json` 的 SHA-256 与 `assessments.json` / `watch-state.json` mtime 不变）：

```bash
# 1) A6 独立隔离安装验证：npm pack + 纯 JS 解包到临时 profile + 临时数据根跑 status/list_notes/settings.get
node plugin/scripts/verify-isolated-install.mjs

# 2) A7 度量脚本纯函数单测（合成数据，不依赖 7z 或生产数据，<1 秒）
cd plugin && node --test tests/audit-scripts.test.mjs
```
