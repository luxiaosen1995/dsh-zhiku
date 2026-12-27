# S5-B 外部优化需求单（F3–F6）：宿主与 openviking 记忆系统团队对接版

> 日期：2026-12-27｜对应方案：`docs/analysis/optimization-plan-2026-12-27.md`（v2.1）S5-B「F3–F6」与审计报告 `token-speed-optimization-2026-12-27.md`（v2.1，R10/R11/R12/R16/R19）。
> **定位与边界声明**：F3–F6 的改动均**不在 `dsh-zhiku` 插件仓库代码范围内**，需要 DeepSeek Harness（DSH）宿主团队与 openviking 记忆系统团队评估、排期与交付。本文件仅提出需求、一手证据与验收口径，**不进入插件侧排期承诺，也不与插件侧已交付/在做的改动重复计收益**。
> 基线快照口径：**2026-12-27 22:12（UTC 14:12）**，49 个知库工作区会话文件、**2,329 个计费步**、`totalTokens = 394,449,567`（其中 cacheRead 387,381,340，占 98.21%）；插件账本前 1,213 行。固化的复现脚本：`plugin/scripts/audit-metrics.mjs`。

---

## 一、需求总览

| ID | 需求对象 | 核心问题 | 预期收益区间（详见分项不确定性） | 插件侧分工边界 |
|---|---|---|---|---|
| **F3** | DSH 宿主团队（系统提示 / `run_code` SDK 装配） | `run_code` SDK 文档 147,968 B 占系统提示 76.8%，其中 126,521 B（85.5%）与知库任务无关，却每步全量重读 | 按报告区间省 **41.3M token（约 10.5%）**（与 F4/F6 的静态基数下降有重叠，不可简单相加） | 插件侧已维护精简的工作区 guidance（约 10 KB），**不主动删减知库工具描述** |
| **F4** | DSH 宿主团队（子代理 `subagent` 编排与系统提示模板） | 31 个 worker 携带全量 198 KB 系统提示；20/31 静态占比 ≥84%；12 个 2–5 步短任务 worker 静态占比 84.2%–97.1% | worker 精简系统提示省 **~33.7M token**；短任务不开 worker 用户侧立即可省 **~1.9M token** | 插件侧通过工具描述/批量指引减少单步 `inspect` 输出，不控制宿主 `subagent` 提示词模板 |
| **F5** | openviking 记忆系统团队（记忆注入机制） | 311 次注入 / 4,118,414 B；`user/message` 注入持续留存上下文，估算约 **23.75M token**；同一 9,003 B 块重复注入 **42 次** | 报告区间 **15–24M token（约 4–6%）** | 插件侧不注入 openviking 记忆，无法控制其块大小与频次 |
| **F6a** | DSH 宿主团队（上下文压缩 `compaction` 触发策略） | compaction 触发过稀（每 ~391 步一次），压缩后单步 cacheRead 立降约 250K token | 提高触发频率后的总节省随触发阈值而变（每次压缩收益明确为正，累计估算见 3.6） | 插件侧 F1 后台队列降低阻塞与步数增长速率，与宿主 compaction 频率正交 |
| **F6b** | DSH 宿主团队（宿主 `llm/retry` 限流退避策略） | 宿主重试忽略 `providerRetryAfterMs: 60000`，仅隔 **1.225–1.422 s** 即重试并再次 429；`llm/retry` 恒为 500 ms 起、上限 10 s、5 次 | 避免无效重试引发的重复上下文重付与 429 风暴（收益取决于 429 发生频率，不做虚假精确估算） | 插件侧 **F2** 已在仓库内处理**插件自身模型客户端**的 `max(本地退避, providerRetryAfterMs)`；宿主侧需修宿主 `llm/retry` 层 |

---

## 二、F3：按工作区裁剪 `run_code` SDK 声明（**绝不削减知库工具描述**）

- **需求对象**：DSH 宿主团队（负责 `run_code` 工具全局声明注入与系统提示组装的模块）。
- **问题现象**：知库工作区每一步都把整份 `run_code` TypeScript SDK 声明与工具文档塞进系统提示。单会话 `session-a806ca40` seq=10 的 32 个系统提示 part 中，最大的一块是 `## Writing code for run_code`（part26），而大量被声明的工具（GitHub、openviking、桌面/通用工具）在该批处理任务中从未或极少使用，形成每步固定重读。

### 一手证据数字（审计报告 R10、源码清单 #16 相关实测）
- `system/message`：快照内 **68 条 / 11,593,695 B**（A7 脚本复现 `systemMessageCount = 68`）；单条文本合并典型大小 **198,839 B**（17 次）、**198,046 B**（14 次）及 193,524 B / 192,731 B 等。
- `run_code` SDK 文档块：**147,968 B**，占整条系统提示（约 192.7 KB）的 **76.8%**。
- SDK 内部构成（220 个声明 / 131,325 B）：
  - 知库相关 **24 个 / 21,447 B（14.5%）**；
  - openviking **44 个 / 23,406 B（15.8%）**；
  - GitHub **50 个 / 25,313 B（17.1%）**；
  - 通用 harness **103 个 / 61,159 B（41.3%）**；
  - 散文前言约 **16,643 B**。
  - 与知库任务无关部分合计 **126,521 B = 85.5%**。
- 对照：`request/header.tools` 仅 **3 个工具 / 约 9.8 KB**（报告记 9,831 B，A7 按 `JSON.stringify(tools)` 口径 125/127 次恒为 9,739 B，差异来自外层包装序列化）。**静态体积大头在系统提示而非工具定义列表。**
- 静态基数：31 个 worker 首步 `cacheRead` 中位 **59,011 token**（约 3.54 B/token），每步固定基数 **≈59.0K token**；全量 `Σ(首步 cacheRead × 步数)` = **133,451,075 token = 宿主总 token 33.8%、cacheRead 34.4%**。

### 具体需求
1. 支持**按工作区/会话声明的 `run_code` 内可用工具白名单或依赖清单裁剪 SDK 文档**：知库工作区默认只内联知库工具（`bili_notes.*`、`knowledge.*`）及实际需要的少量通用 SDK（如 `inspect`、定时器、必需的基础工具）声明；GitHub（50 个）、openviking（44 个）等未在工作区挂载或未被授权的声明不写入系统提示（或改为按需 `load_sdk_module('github')` 索引，成本约 1–2 KB 索引 + 按需读取）。
2. **红线：绝不削减知库工具描述（`bili_notes.*` 的 description 与参数 schema）与知库工作区 guidance（约 10,048 B）**——审计已证明工具描述直接决定 Agent 调用行为，削减它属于牺牲输出效果换 token，违反「输出效果不变」护栏。
3. 保留通用 `run_code` 语法契约说明的精简核心版（不要删除类型/返回结构约定导致代码生成错误率上升）。

### 预期收益与不确定性
- 报告估算区间：裁剪约 30% 静态上下文（约 63 KB，含部分通用 SDK 精简）≈ 每步省 **17.7K token**，按 2,335 步计约 **41.3M token（10.5%）**。
- **不确定性**：① 若严格只移除 GitHub + openviking（48,719 B ≈ 13.8K token/步），按 2,329–2,335 步估算为 **32–33M token**；要达 41.3M 还需额外精简约 15 KB 通用声明；② 若同时实施 F4（worker 精简提示），同一静态基数的下降部分**不能重复累加**；③ 裁剪后 Agent 跨工具编写代码的出错率需用小批对照验证。

### 可验收度量口径
- 用 A7 脚本 `audit-metrics.mjs` 对比改造前后同规模知库任务的 `staticContext`（`systemMessageCount`、典型系统提示字节数 `joinedTextTopByteSizes`）与 `overview.avgTokensPerBillingStep`（基线 **169,364**）、首步 `cacheRead`（基线 worker 中位 **59,011**）。
- 知库工具描述字节数与条目数保持不变（快照 diff 校验知库 guidance 与 `bili_notes.*` 声明零删减）；抽样 20 个典型知库任务，验证 Agent 使用 `tools["bili_notes.library"]` 等调用的语法成功率不下降。

---

## 三、F4：worker 精简系统提示与短任务合并指引

- **需求对象**：DSH 宿主团队（`subagent` / worker 系统提示组装与 `subagent` 派发策略层）。短任务不开 worker 的用户侧指引已同步写入插件用户手册 A4（立即可做，无需等宿主）。

### 一手证据数字（审计报告 R11、R16）
- `subagent/catalog` 快照内 **31 次**（`1e781c13` 17 次、`0d108e6a` 8 次、`a806ca40` 6 次），31 个 `childId` 全部对应 49 个会话中的 31 个 worker 会话文件（A7/B0 脚本已核实目录对应关系）。
- worker 侧合计：**1,063 步 / 124,875,771 token**（占宿主总 token **31.7%**、计费步数 45.3%）。每个 worker 独立携带全量 198,839 B / 198,046 B 系统提示 + 9.8 KB 工具定义。
- 纯静态重读：31 worker × 1,063 步 × 59.0K = **62,245,000 token**（报告取整值；占比：宿主 **15.8%**、worker 自身 **49.8%**）。
- **20 / 31** 个 worker 的静态 token 占比 **≥84%**；其中 **12 个只有 2–5 步的短 worker** 静态占比 **84.2%–97.1%**（极端如 `42606b9f` 仅 2 步、`121,542` token 中约 `118,000` 为静态基数，占 **97.1%**）。
- 副作用：并行 worker 高峰与 DevEco 账号级限流 429 完全重合（R16：31 worker 高峰期同时命中多会话 429，见 F6b）。

### 具体需求
1. **worker 系统提示分级模板**：对声明为「按清单顺序执行工具调用、不联网检索、不编辑代码」的子任务 worker，提供精简系统提示（保留：角色边界、指定插件工具说明、输出与汇报契约、安全护栏；去掉：Windows 桌面辅助操作、通用浏览器/CUA 使用手册、未挂载 MCP 工具散文介绍等非必要段落），目标把 worker 静态提示从 ~198.8 KB 压到 **≤60–90 KB（静态基数 59K → ≤20–28K token/步）**。
2. **短任务合并/不开 worker 的机制层支持**：宿主 `subagent` 工具描述中明确建议「预计 <10 个代理步骤即可完成的顺序工具任务，优先由主代理或少量 worker 合并执行，避免为 1–2 个视频单独派一个 worker」；或在宿主派发接口提供轻量 `inline` / `batch` 模式。

### 预期收益与不确定性
- 报告估算：worker 每步省 **~31.7K token** × 1,063 步 ≈ **33.7M token**（约宿主总 token **8.5%**）。合并 12 个短 worker 在现有模板下可省 **~1.9M token**（合并后仍需消耗主代理少量步骤 token，净节省略低于 1.9M 毛值）。
- **不确定性**：① 静态基数降低幅度取决于宿主最终保留的段落；② 若减少 worker 数量，主会话串行执行可能增加墙钟耗时或单会话上下文长度（部分抵消静态节省），建议配合插件并发设置 A2 与批量队列 F1 使用。

### 可验收度量口径
- worker 首步 `cacheRead` 中位数（基线 **59,011**，目标 <30,000）；worker 平均静态占比（`Σ(首步 cacheRead × 步数) / worker totalTokens`，基线 49.8%）。
- `<10 步` 的 worker 会话占比（基线 12 个 2–5 步 worker，建议目标压降 ≥50%）；DevEco `UserSessionLimitExceeded`（429）次数（基线 7 次，见 F6b）。

---

## 四、F5：openviking 记忆注入改为「会话首条一次 + 目录清单索引化按需读取」

- **需求对象**：openviking 记忆系统团队（负责 `<openviking-context>` / `<user-profile>` / available-memories 注入的插件或 hook），宿主侧提供 hook 注入位置配合。

### 一手证据数字（审计报告 R12）
- 快照内记忆注入共 **311 次 / 4,118,414 B**：
  - `user/message`：**176 次 / 2,136,180 B** —— 会**持续留在后续上下文**中；
  - `agent/inbox/spliced`：**135 次 / 1,982,234 B**（全部 `target="next-step"`，只存活 1 步，约 0.50M token）。
- 留存成本估算：`Σ(注入字节 × 之后保留步数)` = **94,848,223 byte·step**，按实测平均 **0.2504 token/byte** 折算 ≈ **23.75M token**（占 cacheRead **6.13%**）。
- 重复程度：49 个会话共 176 次 `user/message` 注入（平均 **3.6 次/会话**）；同一块 **9,003 B** 内容（同一份 `user-profile` + available-memories 清单）出现 **42 次**。
- 对照：`mcp__openviking__*` 工具调用 **79 次 / 162,433 B** 均在沙箱内完成，不进上下文——**通过 `mcp__openviking__read` 按需读取不占持续上下文**，注入才是问题。

### 具体需求
1. **会话首条注入一次**：`user-profile` 与当前任务相关的核心画像只在会话启动（或会话跨天/画像版本变更时）注入一次；后续步骤仅在内容**版本号/哈希变化**时增量更新，禁止每个 turn / 每几步原样重发同一份 9,003 B 块。
2. **available-memories 改轻量索引目录**：常驻注入只保留精简索引（每条仅 `uri + 标题/一句话摘要`，控制在 ~1–2 KB），Agent 需要某条记忆细节时通过 `mcp__openviking__read` 按需拉取（已进入 `next-step` 临时通道或正常工具返回读取，用完即不被重复回灌）。
3. 去重键：以 `(sessionId, contentHash)` 或 `(sessionId, version)` 做幂等去重；跨会话缓存持久化指纹。

### 预期收益与不确定性
- 报告估算区间：**15–24M token（约 4–6%）**（上限接近全部 `user/message` 留存重付 23.75M，下限扣除首条保留注入与按需读取的少量 token 成本）。
- **不确定性**：按需读取次数上升会略微增加 `tool/result` 或沙箱日志（实测 `mcp__openviking__read` 均值约 2 KB/次，即便多发生 100 次读取也仅 ~0.2 MB 单次结果、远小于 23.75M 的持续重付，前提是不再用 `inspect` 把全量记忆反复打印进上下文）。

### 可验收度量口径
- 单会话内完全相同的 `user/message` 记忆块（按规范化文本 sha256 去重）出现次数：**目标 ≤1–2 次/会话**（基线 9,003 B 块重复 42 次、单会话均值 3.6 次）。
- `user/message` 记忆注入总字节与按 `Σ(字节 × 留存步数)` 折算的留存 token：基线 **2,136,180 B / ~23.75M token**，目标留存 token **<5–8M**（下降 ≥65%）。

---

## 五、F6：compaction 按 cacheRead 阈值触发 + 宿主 `llm/retry` 遵循 `providerRetryAfterMs`

### 5.1 F6a：提高 compaction 触发频率（cacheRead 阈值触发，如 >200K）

- **需求对象**：DSH 宿主团队（compaction / context-prune 调度器）。

#### 一手证据数字（审计报告 R19）
- 49 个会话快照内直接扫描结果：`compaction/start` **6 次**、`compaction/summary` **5 条**（合计 **69,397 B ≈ 17.4K token**）、`compaction/end` **6 次**、`compaction/prune` **59 次**（`shadowedTokenCount` 合计 **195,538 token**）。平均约 **每 391 步才触发 1 次**压缩。
- 压缩前后 `cacheRead` 对比（报告抽样的 4 组真实 seq 对）：
  - `1e781c13` seq=1847→1857：**366,020 → 112,331**；
  - `1e781c13` seq=3561→3591：**367,268 → 119,996**；
  - `a806ca40` seq=1929→1943：**373,306 → 123,066**；
  - `0dddd947` seq=870→879：**368,539 → 108,264**。
  - 即每次压缩把后续每一步的 cacheRead 基数降低约 **250K token**（压缩后系统提示也从约 192,731 B 缩到 **125,536 B**）。
- **口径冲突标注（诚实披露）**：报告 R19 注明，另一独立复核曾报告「49 个会话 `compaction/*` 记录数为 0」，与上述直接扫描（start 6 / summary 5 / end 6 / prune 59）冲突。**本需求单以直接扫描事件类型记录数为准**（我方 B0/A7 直接流式扫描会话 JSONL 时亦在真实事件中观测到 `compaction/start/summary/end/prune` 事件，例如 `a806ca40` 单个会话即有 `compaction/prune` 21 次、`start/summary/end` 各 1 次）；建议宿主团队复核「0 次」报告是否因过滤了错误的字段路径或事件前缀导致漏检。

#### 具体需求与建议
- 将 compaction 触发条件从「固定长步数间隔（~391 步）或接近窗口硬上限」增加一条**主动触发阈值**：当连续 N 步的 `cacheRead` 超过阈值（建议默认 **>200,000 token**，且距上次压缩后未压缩增长超过一定幅度以避免抖动）时，在**安全步边界**触发摘要压缩；同时提高 `compaction/prune` 对重复大工具输出/重复读取的去重积极性（prune 是纯确定性、不损语义的步骤）。
- 触发压缩后维持稳定的静态前缀结构（保留 system 头部与知库 guidance 的前缀一致性），减少压缩后缓存重建成本。

#### 预期收益与不确定性
- 单次压缩后，每后续一步可省约 **250K cacheRead**（实测压缩前后差值 244K–255K）；但压缩本身消耗一次摘要生成（输入长上下文 + 输出约 17.4K/5≈3.5K token/条 summary 对应字节的模型生成）。
- **净收益估算**（推导值，非报告实测总账）：若在当前平均上下文下从「每 391 步一次」提高到「cacheRead >200K 即压缩」，压缩频率可能增加 2–4 倍（例如从 6 次增至约 15–25 次/49 会话规模）；假设每次压缩后平均影响后续 **60–120 步**，毛节省约 `15 次 × 80 步 × 250K ≈ 300M` 量级——但这是**未做反事实实验的粗估**，实际会因触发点提前导致压缩时上下文更小、以及多次压缩摘要开销而显著打折。**本项不给承诺性 M 数，只给每次压缩的确定收益（~250K cacheRead/后续步）与触发频率改进目标**。

#### 可验收度量口径
- 计费步平均 `cacheReadTokens`（基线 `387,381,340 / 2,329 ≈ 166,330` token/计费步）与单会话峰值步 `cacheRead`（当前常见 350K–370K 才压缩）。
- `compaction/start` 触发间隔步数中位数（基线约 391 步）；压缩摘要 token 开销与压缩后缓存回退（`cacheRead` 骤降/归 0）次数（确保提高频率不引入额外缓存失效——R3 曾观察到 `3cb824a2` 压缩后 seq=1130 `cacheRead=0 / input=105,873`）。

### 5.2 F6b：宿主 `llm/retry` 遵循 `providerRetryAfterMs`（与插件侧 F2 分工明确）

- **需求对象**：DSH 宿主团队（宿主 LLM 适配器与 `llm/retry` 重试策略执行器）。

#### 一手证据数字（审计报告 R16）
- `assistant/attempt` 共 **16 次**，其中失败 **9 次**：DevEco **`UserSessionLimitExceeded`（429/403）7 次**（`1e781c13` seq=3437/3497/3527/3530、`833bb8ea` seq=648、`d0ae850f` seq=508/511、`1ad9f654` seq=432），另有 1 次 406 排队、1 次 QwenWork 502。
- 429 与 **31 个并行 worker 高峰完全重合**（如 13:49:43–46 同时命中两个会话、14:01:07–22 同现）——属于账号级会话并发限流。
- **重试忽略上游退避提示**：上游错误明确返回 `providerRetryAfterMs: 60000`（60 秒），但实测：
  - `1e781c13` seq=3527 → 3530 仅隔 **1.422 s** 即重试，双双再 429；
  - `d0ae850f` seq=508 → 511 仅隔 **1.225 s** 即重试，双双再 429。
- 宿主 `llm/retry` 记录显示策略恒为：**最多 5 次、初始 500 ms、上限 10 s** 的本地退避——在 60 秒 `Retry-After` 窗口内连发最多 5 次，不仅注定再 429，还把账号限流窗口不断顺延，并可能让每次失败重试前的上下文处理继续累积。

#### 具体需求
- 宿主 `llm/retry` 计算退避延迟时，**统一取 `delayMs = Math.max(localBackoffMs, providerRetryAfterMs ?? 0, retryAfterHeaderMs ?? 0)`**（其中 `Retry-After` HTTP 头需从秒或 HTTP-date 正确换算为毫秒，加少量随机抖动 ±5% 防多会话同步重试共振）。
- 对 **429 / `UserSessionLimitExceeded` / 403 配额类错误**，若尊重 `providerRetryAfterMs` 后超出单次步骤预算，应**让任务进入延迟排队/挂起状态或返回结构化可重试错误**，而不是在 10 s 上限内空转重试 5 次；并增加**跨会话账号级并发闸/信号量**（同一 provider 账号在飞会话数达到上限时主动排队，避免 31 个 worker 同时冲击限流阈值）。

#### 预期收益与不确定性
- 直接收益：消除「1.2–1.4 s 后必然再 429」的无效重试（观测到的 2 组连发失败共 4+ 次无效请求）；减少重试期间宿主代理循环步与上下文重读。因现有账本/会话未记录每次宿主 `llm/retry` 伴随的精确 token 消耗，**不虚构 M 数收益，以 429 失败次数与重试间隔达标率验收**。

#### 可验收度量口径与 F2 分工边界
- 验收：新日志中所有带 `providerRetryAfterMs`（或 `Retry-After` 头）的失败重试事件，`实际重试间隔 >= providerRetryAfterMs * 0.95` 的比例 **≥99%**（基线存在 1.225 s 对 60,000 ms 的严重违背）；`UserSessionLimitExceeded` 次数在用户侧压控并发后目标 **7 → 0**（配合用户手册 A4）。
- **与插件侧 F2 的边界**：
  - **F2（插件仓库内交付）**：修改插件**自身发起模型 HTTP 请求的重试逻辑**（`model-policy.js` / `model-runner` 等插件侧调用链），保证插件直连 provider 时不忽略 `providerRetryAfterMs`。插件侧可自行交付并验收（「插件侧不再出现忽略上游退避的重试」）。
  - **F6b（外部依赖，本文档）**：修改 **DSH 宿主 `llm` 服务/适配器层的 `llm/retry`**（会话日志中 `type: "llm/retry"` 记录所属层），覆盖宿主自身辅助调用（如 `session/title-llm-request`、`timeline`、通过宿主 `ctx.llm` 发起的请求）及宿主代理主循环的模型重试。若插件的模型调用底层也复用了宿主 `ctx.llm`，则两层需对齐，避免「插件等 60s、宿主内层每 0.5s 偷偷重试」的内重试穿透——建议宿主与插件团队联调确认调用栈归属。

---

## 六、联合验收与去重口径（避免把同一笔节省算四遍）

1. F3（静态 SDK 裁剪）、F4（worker 精简系统提示）与 F6a（更高频 compaction）**共同作用于静态上下文基数与每步 cacheRead**，三者的 token 节省存在结构性重叠，**不可直接把 41.3M + 33.7M 相加后当成独立净收益**。建议在同一基线快照规模（或同收藏夹对照实验）下，使用仓库固化的 A7 脚本统一验收：
   ```bash
   node plugin/scripts/audit-metrics.mjs --sessions-root <测试会话根> --ledger <测试账本路径> --out metrics-after.json
   ```
   对比核心字段：`overview.billingSteps`、`overview.totalTokens`、`overview.cacheReadTokens`、`overview.inputTokens`（未缓存重付）、`overview.avgTokensPerBillingStep`、`staticContext.joinedTextTopByteSizes`、`cache.cacheReadZeroSteps` / `cacheReadZeroInputTokens`（基线 3,819,634 未缓存 input）。
2. **记账口径提醒**：宿主总 token 中 98.21% 是 cacheRead，账面 token 下降 ≠ 等比例费用下降；未缓存 input 通常按 cacheRead 单价的 10–25 倍计价，但具体单价未取得，所有需求单**均不做金额结论**。
