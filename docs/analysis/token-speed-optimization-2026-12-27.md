# 知库插件 token 与速度优化审计报告（v2.1）

> **v2 说明**：本版在 v1 基础上完成一轮「查漏补缺 + 独立复核」。新增 R8–R19 与源码清单 #10–#17；按独立复核修正了 14 处数字/口径（最重要的一处是 R1 的上下文字节口径）；按建议弱化了 5 处过度乐观的收益估算；补齐了 9 处此前缺失的机制。**v2.1（评审后修订）**：补测上下文 `tool/result` 分布后发现 P1 直接瘦身收益被高估，已下调 P1 收益并明确「总降幅主要来自减步数」；为 `included` 短路补齐显式重做穿透与模型维度护栏；给缓存算法变更补灰度迁移要求；修正 `tool/result` 为 `util.inspect` 格式的表述（Agent 侧 `slice` 截断、宿主 spill 截断、缓存 TTL、静态上下文真实体积、worker 固定开销、记忆注入、账号级限流、计费口径、验收实验设计）。
>
> **快照与移动靶**：主数字取 **2026-12-27 22:12** 快照（49 个会话、2329 个计费步、`model-calls.ndjson` 1213 条、387 篇笔记、445 份 manifest、75 个草稿）。复核时刻（22:50）数据仍在增长：1230 个计费步、1219 条账本、388 篇笔记、446 份 manifest、74 个草稿。**所有比例结论不受影响，绝对值请以快照口径为准。**
>
> **证据来源**（全部为本机落盘一手记录）：
> - 49 个 DSH 会话：`C:\Users\78221\.dsh\sessions\*zhiku*\**\session.v4.jsonl.zstd`（zstd JSONL；无 zstd CLI / python zstandard，用 `C:\Program Files\7-Zip\7z.exe x -so` 流式解压）
> - 插件账本与状态：`local/model-calls.ndjson`、`local/assessments.json`、`local/watch-state.json`、`local/settings.json`、`local/drafts/`
> - 数据根：`知库/B站笔记/{收藏夹,notes,snapshots,templates,collections}`、`知库/kb.json`
> - 源码与发布记录：`plugin/src/`、`README.md`、`CHANGELOG.md`、`docs/verification/token-retry-0.14.6-install-2026-12-27.json`

---

## 一、结论摘要

| 结论 | 依据 |
|---|---|
| **钱主要花在宿主代理循环，不在插件模型调用** | 宿主 394,449,567 token（98.21% cacheRead，步均 169,364）；插件 1213 次调用仅 30,216,126 token（7.7%） |
| **慢和费 token 是同一根因** | `run`/`poll`/`wait_agent` 同步阻塞 76.08 h，占 step 时长 79.4%；且单步阻塞一旦越过宿主缓存 TTL（约 300–420 s），下一步**整段上下文按 input 全价重付**（30 步 / 3.82M 未缓存 input） |
| **上下文里真正的工具返回只有 6.42 MB，不是 76 MB** | `tool/result` 2309 条合计 6,418,985 B；插件在沙箱内产出的 76.0 MB 子调用日志中仅 8.4% 进入上下文，其余被 Agent 的 `inspect(JSON.stringify(x).slice(0,N))` 与宿主 spill 截断丢弃 |
| **最隐蔽的浪费是「截断盲区」** | 512 次工具返回被宿主截断（丢弃 235.9 MB），落盘 511 个 spill 文件 269.8 MB，**二次读取 0 次**；截断文本是头尾拼接的非法 JSON，`list_notes` 只露出 19 条笔记 |
| **静态上下文被低估 7.7 倍** | 系统提示实测 190–199 KB/步（其中 run_code SDK 文档 147,968 B = 76.8%，85.5% 与知库无关），每步固定基数 **59.0K token**，合计 133,451,075 token = 宿主 33.8% |
| **重复劳动已被机制性解释** | 116 个 bvid 在已有成功 run 后重复发起（1060 次 / 25.91M token / 37.84 h），根因是评估指纹含顺序敏感的弹幕/评论全文与 `provider/model`，且 `included` 命中不短路、缓存 300 条封顶 |
| **一次语义误读造成 42 篇返工** | 8 个错误 worker 5,593,894 + 6 个修复 worker 74,615,665 + 主会话 52,735,250 = **132,944,809 token（33.70%）** |
| **最快的动作是重启 DSH** | 0.14.6 已安装但宿主未重启，实测 3 个 action 返回体零变化；重启即得精简回执 |
| **收益测算经两轮下调** | v1 声称总降幅 75–85% → v2 修正为 60–80% → **v2.1 补测上下文分布后：P1 直接瘦身只能省约 15–40M cacheRead（4–10%），总降幅 65–70% 主要来自减少步数与阻塞，不是返回体瘦身** |

---

## 二、成本结构与口径定义

**口径定义（v2 新增，避免 v1 的三套步数混用）**：
- **计费步** = 带 `usage` 的 `assistant/message` 条数（快照 2329 条；复核时 2330 条）。
- 事件步：`step/start` 2350、`step/end` 2349（复核时）；`assistant/message` 2336（含 6 条无 usage）。
- 会话「步均 token」一律用 **计费步** 作分母；`a806ca40` 的 240,800 = 52,735,250 ÷ **219 次 run_code**（非步数），引用时需注明。

| 层级 | 规模 | token / 耗时 | 说明 |
|---|---:|---:|---|
| **DSH 宿主代理循环** | 2329 计费步、2209 次 `run_code` | **394,449,567 totalTokens**：cacheRead 387,381,340（**98.21%**）、input 5,165,584、output 1,902,643；步均 **169,364** | 真正的大头。单会话 `1e781c13` 87.12M / 352 步；`a806ca40` 52,735,250 与 CHANGELOG 逐位吻合 |
| **插件自身模型调用** | 1213 次 / 200 bvid / 347 `(bvid,stage)` 组 / 490 runId | **30,216,126 token**，累计等待 **41.69 h** | 仅占宿主 7.7%，但决定流水线墙钟进度 |
| **宿主额外 LLM 调用** | **302 次**（v1 记 271，漏了 31 次） | timeline-report 271（失败 89，其中**仅 58 次是超时**）、`session/title-llm-request` 24、`web/deepseek-search-llm-request` 4、`plugin:translator/request` 3 | 另有 `plugin:timeline/tree` 71 次未计入任何统计 |
| **静态上下文基数** | 每步 190–199 KB 系统提示 + 9,831 B 工具定义 | **59.0K token/步**；全量 Σ(首步 cacheRead × 步数) = **133,451,075 token = 宿主 33.8%** | v1 误把 25.8k 字符工具定义当作主体，实际只占 198.8 KB 的 13% |
| **上下文内工具返回** | `tool/result` 2309 条 | **6,418,985 B（6.42 MB）** | 插件沙箱内子调用日志 76.0 MB 中仅 8.4% 进入上下文 |

**计费口径提醒（v2 补）**：98.21% 是 cacheRead 意味着**账面 token 数不等于成本**。未缓存 input 通常按 cacheRead 单价的 10–25 倍计费，因此「省 1 个未缓存 input token」的价值远高于「省 1 个 cacheRead token」。本报告在涉及未缓存 input 的地方均给出等价折算区间，但**具体单价取决于宿主账本定价，本次未取得，不做金额结论**。

---

## 三、根因（R1–R19）

### A. 上下文与缓存

#### R1. 工具返回文本被后续每一步缓存重读（按 `tool/result` 口径 6.42 MB）

- **拟合**：以「截至该步结束的 `tool/result` 累计字节 × 步数」为自变量、`cacheReadTokens` 为因变量，无截距最小二乘得 **k = 0.4046 token/(byte·step)**（v1 记 0.410，吻合）；**按此记账口径可归因约 2/3 的 cacheRead**（v1 记 69.4%，复核为 66.4%）。
- **R² 口径必须标明**：49 会话汇总 R² = **0.733**，逐会话中位 R² = **0.880**；把 assistant/user 文本也计入自变量才到 0.974。v1 写的「R²≈0.93」无法复现。
- **这是记账分解，不是因果**：自变量与因变量都随步序单调递增，任意两条单调序列回归都会给出高 R²；本报告未做消融/反事实实验。
- **上下文单调累积**：仍在运行的 `session-9aeca265` 第 6–7 轮单步 token 从 187,523 连续递增到 281,987（+50.3%），中间无下降。
- **上下文工具返回的真实大小分布（v2.1 补测，2310 条 `tool/result`）**：合计 **6.419 MB**，中位 **1,272 B**、p90 **7,062 B**、p99 **20,929 B**；超过 spill 阈值（24,847 B）的只有 **13 次（0.6%）、合计 0.472 MB（7.3%）**；超过 20 KB 的 26 次（11.7%）；超过 10 KB 的 145 次（**36.7%**，2.359 MB）。
- **关键事实：这 6.42 MB 的格式是 `util.inspect` 输出（单引号、带缩进），不是 JSON**。抽样形态：`{ elapsedSec: 568, res: { ok: false ... }`、`CATALOG { ... }`、`insufficient records: 47 ...`。它们是 **Agent 在 `run_code` 里用 `inspect(...)` 主动打印的内容**，不是插件直接回给模型的字符串。去掉缩进与换行实测仅省 **4.9%**（6.419 → 6.106 MB）——紧凑序列化不是杠杆。
- **结论**：上下文工具字节的大小由 **Agent 打印什么、打印多少次** 主导；插件返回体瘦身是必要条件（减少可打印的体量），但不是充分条件。
- **按工具的分布**（`tool/ptc-dispatch` 记录口径，76.0 MB；注意这是**沙箱内日志**，非上下文字节）：

| 工具 / action | 调用 | 记录内字节 | 被宿主截断 | omitted 字节 | **真实单次均值** | 问题 |
|---|---:|---:|---:|---:|---:|---|
| `library:get_note` | 633 | 32.56 MB | 113 | 0.67 MB | 52.5 KB | 347 个 note id 被读 633 次，156 个被读 ≥2 次（最高 8 次跨 5 会话） |
| `library:list_notes` | 210 | 14.57 MB | **201（95.7%）** | 178.04 MB | **917 KB** | v1 按截断后记 69.4 KB，**低估 13.2 倍**；`filter` 失效（见下） |
| `settings:get` | 96 | 6.14 MB | 27 | 0.19 MB | 66.0 KB | 整份设置 + 模型目录 + 全部提示词；`settings.json` 磁盘仅 11.5 KB |
| `status` | 94 | 4.10 MB | 70 | 19.14 MB | 247 KB | 每次读 445 个 manifest.json 并全量回显 |
| `settings:update` | 42 | 2.56 MB | 19 | 0.74 MB | 78.6 KB | v1 记「40–50 KB」偏低，实测平均 **60,888 B**、max 80,804 |
| `library:list_assessments` | 28 | 1.38 MB | 16 | 1.94 MB | 118.7 KB | 全量评估表 |
| `library:bootstrap` | 21 | 1.13 MB | 17 | 32.51 MB | **1.60 MB** | 面板聚合体直接给 Agent |

- **`list_notes` 的 `filter` 为什么失效（v2 定位到精确机制）**：`http.js:1284` 只接受 `isPlainObject(payload.filter)`，而 Agent 传的是**字符串** `{"filter":"BV1RBTh6AEyg"}`，被静默丢弃；更深一层 `store.js:855-885 listNotes(filter)` 只支持 `template/demo/pending/query/collectionId`，**根本没有 bvid 过滤**。实测 7 次字符串 filter 与 8 次无参返回**完全同字节（73,793 B）**；而 13 次 `collectionId` 是**生效**的（71.6–76.9 KB 随收藏夹变化）。工具描述 `tools.js:2681` 写 `list_notes{filter?,collectionId?,includeBody?}` 却未说明 filter 必须是对象——这是契约文档缺陷。
- **Agent 端手写确定性过滤的铁证**：2209 次 `run_code` 中 645 次（29.2%）含 `.filter(`、555 次（25.1%）含 `for ... of`、481 次（21.8%）含收藏夹归属逻辑：

```js
const all = await tools["bili_notes.library"]({ action: "list_notes", payload: {} });
const notes = all.notes || [];
const hits = notes.filter(n => n && n.source && String(n.source.bvid || "").toUpperCase() === "BVRBTH6AEYG");
```

#### R2. 两层截断造成的「盲区」（v2 新增，P1 立论的关键）

插件返回体与进入上下文的字节之间有两层截断，v1 完全没提：

1. **Agent 侧（主导）**：Agent 在 `run_code` 中决定 `inspect(...)` 什么——常写成 `inspect(JSON.stringify(x).slice(0, N))` 或直接 `inspect(整个对象)`。插件在沙箱内产出 76.0 MB 子调用内容，只有 **8.4%（约 6.42 MB）** 进入宿主上下文。**插件返回体再瘦，若 Agent 仍 `inspect(整个对象)` 或 `slice`，上下文字节不会按插件瘦身比例下降**——这是 v1 与 v2 收益测算共同的漏洞。
2. **宿主侧 spill**：返回超过约 24,847 字符即被截断并写临时文件，提示「Use read with offset/limit, or grep this path」。实测 **512 次截断**（`ptc-dispatch` 508、`tool/result` 4），omitted 合计 **235,851,337 B**；落盘 **511 个文件 / 269,802,785 B（≈257 MiB）** 仍在 `%TEMP%\dsh-spill-*`。**二次读取 0 次**——2250 次 `tool/call` 参数中 `dsh-spill` 命中 0，511 条路径在后续 `read`/`grep`/`fl_bash` 中出现 0 次。截断文本是**头 24,844 + 尾 24,853 字符拼接**；它也不是合法 JSON（注：宿主 `run_code` 结果本就采用 `util.inspect` 格式而非 JSON，所以「非 JSON」本身不能全归因于截断，但截断后的结构残缺与信息缺失是确定的），`list_notes` 只露出 **19 条笔记**。

**含义**：Agent 一直在「看不全」的状态下决策（以为只有 19 条笔记），而完整数据被写进临时文件后无人问津。工具返回体瘦身的价值不仅是省 token，更是**消除这个决策盲区**。

#### R3. 缓存 TTL 与单步阻塞的因果链（v2 新增，把 R4 与 token 成本连起来）

- **未命中分布**：2335 条 `assistant/message` 中，1894 步（81.1%）`inputTokens` 为 1–2（完全命中）；435 步 >100，**242 步（10.4%）>1000**；未缓存 input 合计 5,165,584，其中 **95.0% 集中在 242 步**。
- **整段重付**：`cacheRead=0` 共 **30 步 / 3,819,634 未缓存 input**（`qwenwork/flash` 23 步 3,521,699；`deepseek-v4.1-flash` 4 步 190,394；`qwenwork/deepseek-flash` 2 步 105,864；doubao 1 步 1,677）。缓存回退事件（cacheRead 骤降 >2000）28 次，重付 2,248,862。
- **根因是间隔而非内容**：`cacheRead=0` 步与上一步的间隔中位 **1625.1 s**（p90 1966.0 s，最大 4359.9 s），而 `cacheRead>0` 步间隔中位 **9.1 s**、最大 **281.2 s**；`cacheRead=0` 的最小间隔 **416.5 s**。
- **分层验证（v2.1 补测，排除「路由本身不支持缓存」的替代解释）**：固定同一模型 `qwenwork/flash` 后仍呈同样规律——间隔 **10.0/13.0/24.1/30.5/32.7 s** 的步全部命中（cacheRead 180,960–278,047），间隔 **752.1/1556.9–1966.0 s** 的步 `cacheRead` 全为 0（未缓存 input 185K–283K）。**TTL 存在性成立**；但 TTL 精确值只是由间隔分布夹逼推断（大致落在 **300–750 s**，此前记 300–420 s 偏窄），未从宿主配置实测。
- **而 R4 实测 `bili_notes.run` 平均阻塞 275.9 s、`poll` 平均 581.5 s（最大 3500 s）**——单步阻塞一旦越过 TTL 窗口，下一步整段上下文缓存失效、全量按 input 重付。
- **同时性**：模型切换必失效（3 次切换重付 316,182）；compaction 致失效（`3cb824a2` seq=1121 压缩 → seq=1130 `cacheRead=0 / input=105,873`）；`agent/inbox/spliced` 注入**无关联**（135 次全为 `next-step`）；请求头不是失效源（127 次 `request/header` 中 tools 字节 125 次恒为 9,831 B）。
- **收益**：把单步阻塞压到 <5 分钟 → 消除 3.82M 未缓存 input，按 10–25 倍单价折算等价 **38–95M cacheRead**；或长阻塞期间每 ~4 分钟发一次 1–2K token 的轻量保活请求维持前缀。

#### R4. 同步阻塞调用吃掉 79.4% 的代理步时间（v1 的 R2，数据经复核逐位精确）

| 工具 | 次数 | 累计阻塞 | 平均 | P95 | 最长 |
|---|---:|---:|---:|---:|---:|
| `bili_notes.run` | 640 | **49.06 h** | 275.9 s | 600.0 s | 854.2 s |
| `bili_notes.poll` | 126 | **20.35 h** | 581.5 s | 1808.7 s | 3500.3 s |
| `wait_agent` | 214 | 6.67 h | 112.2 s | 300.0 s | 300.0 s |

合计 **76.08 h**，占 step 时长 95.86 h 的 **79.4%**。`poll` 细节（复核后）：126 次中 41 次 `dryRun`、85 次真实执行（中位 721.9 s）；**108 次非错误返回**（v1 记 66 次有误），其中 **62 次 `stoppedBy:"TIME_BUDGET"`**；`tool call aborted` 在 `ptc-dispatch` 内容里 13 次、`tool/result` 里 28 次（v1 记 18）；`wait_agent({timeout_ms:300000})` 实测 **67 次**（v1 记 60）；`setTimeout(res, 60000) + "waited 60s"` **18 次**；单次最大 **49,931 字符**。

### B. 重复劳动

#### R5. 重复调用大模型：成功之后又重做（v1 的 R3，证据链经复核成立）

- 账本 1213 次覆盖 200 个 bvid、347 个 `(bvid,stage)` 组、**490 个 runId**；**226 组发生重复**（1092 次 / 26,822,292 token = 88.8%）。单组最高 29 次（`BV1qz4y1t7AE`，16 次成功、1.42 h）。
- **决定性证据**：**116 个 bvid 对应 >1 个 runId**，涉及 **1060 次 / 25,907,370 token / 37.84 h**，且 **116/116 全部至少有一次成功 run**。
- `bili_notes.run` 侧：333 个 bvid 被 run 637 次，154 个 ≥2 次（`BV1raRmBME5G` 11 次跨 4 会话）。
- 评估侧：`assessments.json` 300 条 / 266 bvid / 32 个多条 / **300 个不同指纹（300/300 满，持续淘汰）**；`BV1vLR9B5EGQ` 评估 18 次（6 次成功）。当前 `assessment.enabled:false`，历史已耗 479 次 / 12.69M token。
- **v2 补充：重复需按意图分类**。116 个 bvid 中包含 R9 那批**用户纠偏导致的必要重做**（42 篇），因此「可消除的浪费」低于 116 个 bvid 的总量。独立复核按「每 `(bvid,stage)` 组保留首个成功 run、其余成功调用记冗余」口径实测 **377 次 / 15,835,699 token / 7.21 h / 52.4%**（v1 源码清单 #1 记的「312 次 ≈12.71M / 42%」无法复现，已改用此口径）。

#### R6. 语义误读引发 42 篇返工，单场 132,944,809 token（v1 的 R7，数字与时间已修正）

- 12-26 `0d108e6a` 把「注意事项中没有网络搜索网络资料进行核对」读反，**tier web→community 的真实调用是 seq=403 @14:43:25**（v1 引用的 seq=383/444 是 `plugin:timeline/report` 生成的摘要，非一手记录）；15:36:37–15:36:39 派发 **8 个 worker**（v1 记 15:47），按 community 档重写 60 条旧笔记 + 216 条新视频，**合计 5,593,894 token**；累计 42 篇被改成无联网核对版本。
- 12-26 `a806ca40` 纠偏（**改回 web 的真实调用 seq=796 @17:06:57**），17:18:11–17:18:13 派发 **6 个修复 worker**（v1 记 17:29），**合计 74,615,665 token（v1 记 74,601,665，差 14,000）、339 次 `bili_notes.run`（v1 记 312）**；主会话自身 52,735,250 token。
- 三条线合计 **132,944,809 token = 宿主 33.70%**，不含误读会话自身 16,022,220 与后续审计主线 87,124,913。同一「做成笔记」任务在 12-25 23:27 → 12-27 16:52 被重复下达 **14 次**，跨至少 14 个会话（25 个真实话轮）。
- **v2 修正一处逻辑错误**：v1 建议「web 档笔记必须含外部来源链接的落盘门禁」——但这 42 篇是**在 community 档产出**的，该门禁不会触发。真正的拦截点是**「tier / 提示词这类语义约束变更需用户确认」**（对应 P4-4 已改写）。

#### R7. 快照指纹必然失效：把 `capturedAt` 写进了 `contentHash`（v2 新增）

- `snapshots.js:510-520` 的 `contentHash = hashObject({ ..., capturedAt, files, counts, videoBackup, meta })` —— **第 514 行把 `capturedAt` 放进哈希输入**。
- `orchestrator.js:3064-3085`（legacy `:4133-4160`）的复用**只检查「笔记自身是否已带 snapshot 引用」**，没有「该 bvid 是否已有可用 capture」；`snapshot-collect.js:940-1233 collectForNote` 入口不做已存在性判断。
- `snapshots.js:1985-1986 pruneSnapshots` 对含视频的 capture 调 `pruneCaptureContentsPreservingVideo`，**重复原片永不回收**；`pruneSnapshots` 全仓只有 `http.js:2567` 手动触发。
- **实测**：40 个 bvid 有 2–4 份快照，**`contentHash` 40/40 全变**；同 bvid 两份 `subtitles.json` **唯一差异字段就是 `capturedAt`**；弹幕 `danmaku.ndjson.gz` sha256 **完全相同**；**30 个 bvid 的视频备份 sha256 完全相同，重复下载 1,041.5 MB**。快照分布 (1:347, 2:24, 3:14, 4:2) 与笔记版本分布 (1:347, 3:24, 5:14, 7:1, 8:1) 一一对应——**每次重做成文都先重抓一份完整快照（含视频下载），再写一份全量新版本**。
- **体积结构**：快照 8.54 GB 中 **8.464 GB（99.1%）是视频备份**（270 个文件），模型实际需要的证据（字幕 7 MB、热评 29 MB、弹幕 1 MB、page.html 38 MB、meta 1 MB）合计仅约 **76 MB**；445 次抓取 / 387 bvid = **58 次重复抓取**。另一口径（全部冗余 capture 内容）：0.98 GB / 7.98 GB（12.3%）。

#### R8. 评估缓存键含弹幕/评论全文与 `provider/model`，且 `included` 不短路（v2 新增）

`orchestrator.js:2639-2649` 的 `materialHash = sha256(JSON.stringify({ bvid, part, title, description, provenance, transcriptRows, danmaku: danmaku.map(r => r.text), comments: comments.map(r => r.text), external: [] }))`；`:2650-2659` 再叠加 `policyVersion/threshold/tier/provider/model`；`:2661-2664` 只有 `not_worthy`/`insufficient` 短路，**`included` 不短路**。配合 `editorial-store.js:21` 的 300 条上限与滚动淘汰，缓存几乎必然 miss——这正是 R5 的机制性根因。

#### R9. 本地 ASR 无落盘缓存、无分块断点（v2 新增）

`speech.js:350-446`：`:394` 每次重下音频、`:398` 每次重解码、`:409-422` 串行分块且**首个失败即丢弃全部已完成分块**；唯一缓存是 `orchestrator.js:2428` 的 15 分钟内存 `cachedMaterial`，且 `:1822` **只缓存 `ok===true`**；字幕侧车仅在笔记提交成功时写盘（`:3036`、`:4115`）。实测 388 个侧车中 14 个 `local_asr`（374 个为平台字幕，「字幕优先」已实现），其中 **6 个 bvid 在账本中全部为重复调用（2/3/4/13/3/28 次，合计 53 次）**。**待进一步验证**：53 次中有多少次真的重跑了 ASR。

### C. 静态上下文、子代理与记忆注入

#### R10. 静态上下文实测 190–199 KB/步，59.0K token，占宿主 33.8%（v2 新增，修正 v1 的 7.7 倍低估）

- `system/message` 68 条 / 11,593,695 B，单条典型 **198,839 B**（17 条）、**198,046 B**（14 条）、193,524 B（3 条）、192,731 B（3 条）。
- `a806ca40` seq=10 的 32 个 part 中：**part26「## Writing code for run_code」147,968 B（76.8%）**、part22 Windows accessibility 17,769 B（9.2%）、part2 知库 guidance 10,048 B（5.2%）、MCP context7+github 3,613 B、其余 ~11 KB。
- **run_code SDK 文档内部**（220 个声明共 131,325 B）：知库相关 24 个 **21,447 B（14.5%）**、openviking 44 个 23,406 B（15.8%）、github 50 个 25,313 B（17.1%）、通用 harness 103 个 61,159 B（41.3%）、散文前言 ~16,643 B → **85.5%（126,521 B）与知库任务无关**。
- `request/header.tools` 只有 **9,831 B / 3 个工具**（125/127 次恒定）——**静态体积的大头在系统提示，不在工具定义**；v1 源码清单 #9 把 `tools.js` 的 25,795 字符工具定义当作主体，实际只占 198.8 KB 的 13%。
- **每步固定基数实测 ≈ 59.0K token**（31 个 worker 首步 cacheRead 中位 59,011；208,670 B ÷ 59,011 ≈ 3.54 B/token）。全量 Σ(首步 cacheRead × 步数) = **133,451,075 token = 宿主 33.8%、cacheRead 34.4%**。
- 压缩后 SDK 文档缩至 125,397 B（−22,571 B ≈ −5.6K token/步）。
- **收益（已按复核弱化）**：按工作区裁剪 SDK 声明（移除 GitHub 50 个 / openviking 44 个 / 与知库无关的通用声明），静态上下文减 30%（~63 KB ≈ 17.7K token/步）→ 2,335 步省 **41.3M token（10.5%）**。注意：**工具描述直接决定 Agent 行为**，v1 声称「静态减 10–15k token/步」相当于砍掉一半以上工具描述，与「输出效果不变」护栏冲突，故改为「裁剪与知库无关的 SDK 声明」而非削减知库工具描述。

#### R11. 子代理并行模式的固定开销放大（v2 新增）

- `subagent/catalog` **31 次**（`1e781c13` 17、`0d108e6a` 8、`a806ca40` 6），31 个 childId 全部能定位到 worker 会话；协作类子调用 `send_message` 235、`wait_agent` 214、`list_agents` 152、`subagent` 31、`interrupt_agent` 10。
- **worker 侧合计 1,063 步 / 124,875,771 token（占宿主 31.7%、占步数 45.3%）**；每个 worker 独立携带同一份 198,839 B 或 198,046 B 系统提示 + 9,831 B 工具定义。
- **31 worker × 1,063 步 × 59.0K = 62,245,000 token = 宿主 15.8%、worker 自身 49.8%**，纯粹是同一份静态上下文的重复重读；**20/31 个 worker 静态占比 ≥84%**，12 个 2–5 步的短 worker 静态占比 84.2%–97.1%（`42606b9f` 2 步 121,542 中 118,000 = 97.1%）。
- **收益**：<10 步的任务不开 worker（合并 12 个短 worker 省 ~1.9M）；worker 用精简系统提示（每步省 ~31.7K → 1,063 步省 **33.7M**）。

#### R12. openviking 记忆注入反复进入上下文（v2 新增）

注入 **311 次 / 4,118,414 B**：`user/message` 176 次 / 2,136,180 B、`agent/inbox/spliced` 135 次 / 1,982,234 B（全部 `target=next-step`，只存活 1 步 ≈0.50M token）。`user/message` 注入会**持续留在上下文**：Σ(注入字节 × 之后步数) = 94,848,223 byte·step × 0.2504 ≈ **23.75M token，占 cacheRead 6.13%**。49 会话共 176 次（均 3.6 次/会话），**单块 9,003 B 出现 42 次**（同一份 user-profile + available-memories 清单被反复注入）。`mcp__openviking__*` 79 次 / 162,433 B 全在沙箱内，不进上下文。**收益**：改为会话首条注入一次 + 目录清单改索引 → 省 **15–24M token（4–6%）**。

### D. 进度、限流与存储

#### R13. 成文阶段超时与失败重试主导插件侧等待（v1 的 R4，数据经复核逐位精确）

| 阶段 | 成功 | 失败 | 累计等待 | token |
|---|---:|---:|---:|---:|
| `synthesis` | 259 | **475** | **37.86 h** | 17,530,567 |
| `assessment` | 439 | 40 | 3.83 h | 12,685,559 |

失败码：`EDITORIAL_MODEL_TIMEOUT` **380 次 / 24.60 h**（均 233.1 s，每次吃满 240 s 预算）、`FAILED` 79 / 1.38 h、`ABORTED` 53 / 1.49 h、`EMPTY` 3。模型成功率：`qwenwork/flash` 750@64.3%、`doubao/acp-deepseek-v4-1-flash` 297@44.1%、`deveco/DeepSeek-V4.1-Flash-1214` 160@49.4%。synthesis `attempt` 1/2/3/4 = 329/258/131/16（**405 次是第 2 次及以后的尝试**）。

**v2 修正**：v1 源码清单 #2 记「attempt≥2 成功 162 次 = 9.51M / 63.7% / 7.1 h」在 1213 快照下应为 **161 次 / 9,356,963 token / 6.90 h / 62.2%**；#3 的「中位 51,390 / max 150,754」应为 **51,295 / 146,312**（150,754 属 1219 行新快照）。草稿侧当前值为 **74 个草稿 / 33 个 `EDITORIAL_OUTPUT_INVALID` / 132 条错误 / 114 条字幕引文**（`QUOTE_NOT_FOUND` 103 + `QUOTE_AMBIGUOUS` 11 + `QUOTE_IMPURE` 2）。

#### R14. 调用模式是「逐条串行 + 每步重新决策」（v1 的 R5，数字已修正）

- `run_code` 内只出现**一个** `bili_notes.*` 工具的签名：`('run',)` **562**、`('library',)` **313**、`('poll',)` **60**（v1 记 600/312/66，其中 600 无法复现——`run` 在代码文本中的总出现次数只有 586）。
- 代码文本出现次数：`run` 586、`library` 476、`settings` 140、`status` 97、`poll` 86（v1 记 657/487/141/98/96）。
- **沙箱内非知库工具调用**（v2 新增）：`tool/ptc-dispatch` 共 3,857 次，其中 `fl_bash` **528**、`read` 143、`cua` 121、`grep` 78、`write` 41、`glob` 18、`mcp__github__search_code` 12 等——每次都让宿主在下一步重读约 169K token 上下文，却不产出笔记价值（知库工作区本应通过插件工具完成操作）。
- 当前生产 `settings.json` 仍是 `editorial.runtime.concurrency = 1`（README 默认 3）、`fallbackEnabled = true`。

#### R15. 并发实测：平均在飞 2.24、22.6% 时间模型空闲（v2 新增）

1219 次调用做区间扫描：累计模型耗时 **41.94 h**，全部发生在 **18.7 h** 跨度内；**平均在飞 2.24、峰值 19**；时间分布 **22.6% 完全空闲**、35.4% 单飞、≥3 在飞仅 23.4%。现有并行度是**多个会话/子代理 worker 堆出来的**（峰值 19 对应 8 worker 那一轮），单会话内 `concurrency=1` 仍串行。

#### R16. 宿主账号级限流与忽略 Retry-After（v2 新增）

`assistant/attempt` 16 次、失败 9 次，其中 **DevEco `UserSessionLimitExceeded`（429/403）7 次**：`1e781c13` seq=3437/3497/3527/3530、`833bb8ea` seq=648、`d0ae850f` seq=508/511、`1ad9f654` seq=432；另有 1 次 406 排队、1 次 QwenWork 502。**429 与并行 worker 高峰完全重合**（13:49:43–46 同时命中两个会话；14:01:07–22 同上）→ **31 个并行 worker 触发账号级会话限流**。**重试忽略 `providerRetryAfterMs: 60000`**：`1e781c13` seq=3527→3530 仅隔 **1.422 s**、`d0ae850f` seq=508→511 仅隔 **1.225 s** 重试，双双再 429；`llm/retry` 策略恒为 5 次、500 ms 起、上限 10 s。

#### R17. 存储层写放大（v2 新增，收益已按复核弱化）

| 位置 | 内容 | 规模 | 问题 |
|---|---|---:|---|
| `收藏夹/fav_*/notes/<id>.json` | 笔记正文 | 388 篇 / 19.44 MB（均 50.1 KB） | — |
| `收藏夹/fav_*/notes/<id>.md` | 派生 Markdown | 388 篇 / 9.69 MB | **不是浪费**：`store.js:782` 派生、`:911` 仅在内容不同时重写 |
| `notes/.versions/<id>/v*.json` | 版本历史 | 387 目录 / 504 文件 / 27.46 MB（均 54.5 KB） | `reason` **全部为 `overwrite`**，无增量；40 篇有 2–8 版，冗余 117 个全量副本 |
| `notes/<id>.transcript.json` | 字幕行 | 387 个 / 6.26 MB | 独立存储，未与正文重复 |
| `知库/kb.json` | 索引 | **4.69 MB**，`searchText` 占 73.7%（3.27 MB，UTF-8 字节；按字符计约 1.2 MB） | `store.js:524-543` 整文件写 + `:532 readKbMarkers()` 再全量解析 + `:541 kbCache=null` |
| `snapshots/<bvid>/p1/<ts>/` | 快照 | 8.54 GB（99.1% 为视频） | 见 R7 |

单篇成文写入约 **4.8 MB**（其中 4.69 MB 是 `kb.json` 全量重写）；本机 parse 33.6 ms、stringify 8.2 ms。**绝对收益有限**（单次提交省约 34 ms，387 篇约 13 s CPU 与 1.8 GB 写入），优先级低于快照与 ASR。

#### R18. 0.14.6 的省 token 改动尚未真正激活（v1 的 R6，经复核完全成立）

安装记录（2026-12-27 14:54，commit 8953451）原文：「正在承载会话的 DSH 进程内存仍是旧插件实例，需要完全退出并重开 DSH 后新后端代码才生效。」对 `session-9aeca265` 以 14:53 为界对比：`status` 51,364 B×4 → 51,356 B×12、`settings:get` 87,439 B×3 → 87,484 B×8、`list_notes` 70,361 B×2 → 70,426 B×3，**全部未变**。

**v2 补充的未验证项**：目前只验证了 3 个 action；`settings:update` 回执（42 次仍平均 60,888 B）与 synthesis 重试/局部修复是否也未生效**尚未验证**。

#### R19. compaction 与 prune：净收益为正，应提高频率（v2 新增）

`compaction/start` **6 次**、`summary` 5 条（合计 69,397 B ≈17.4K token）、`end` 6 次，频率每 **391 步**一次；`compaction/prune` **59 次**，`shadowedTokenCount` 合计 **195,538 token**。压缩前后 cacheRead：`1e781c13` seq=1847→1857 `366,020 → 112,331`、seq=3561→3591 `367,268 → 119,996`；`a806ca40` seq=1929→1943 `373,306 → 123,066`；`0dddd947` seq=870→879 `368,539 → 108,264` —— **每次压缩把每步 cacheRead 降约 250K token**。压缩后系统提示从 192,731 B 缩到 125,536 B。**结论**：compaction 净收益为正，**不应减少而应提高频率**（建议按 cacheRead 阈值触发，如 >200K 即压缩）；prune 是纯确定性去重，可更激进。**口径冲突标注**：另一独立复核报告「49 个会话 `compaction/*` 记录数为 0」，与本报告及直接扫描（start 6 / summary 5 / end 6 / prune 59）不符，**以直接扫描为准**。

---

## 四、优先优化点（保持输出效果不变）

> **护栏**：笔记正文、证据链、时间戳、模板结构、归属收藏夹与联网核对要求保持等价；改造限于确定性编排、缓存、返回契约与并发调度，不改变提示词语义与证据严格度。

### P0｜重启 DSH 激活 0.14.6 + 改正配置（零代码，当天生效）

- **动作**：完全退出并重启 DSH；由用户在设置页把 `concurrency` 1→3、评估关闭 `fallbackEnabled`（备用模型成功率 44.1% 且使单条最坏耗时翻倍；属用户模型策略字段）。
- **收益**：精简回执立即生效；同批并发 3 的**耗时削减 40–55%（需实测）**——v1 写的「墙钟 1/2.5–1/3」与「40–55%」自相矛盾，已删除前者。
- **并发生效的隐藏前提**：`orchestrator.js:4450-4475` editorial 路径不持全局锁（仅 `inFlightEditorial` 同 BVID 去重），但 `:4477-4494` legacy 路径把**整条流水线（抓取 + 模型 + 快照）**包进 `runSerialized` 全局锁（`:1749-1761`）；`:4386 editorialSettingsActive` 为 false 时并发设置**完全失效**。改并发前须确认走 editorial 路径。
- **风险**：重启会中断仍在运行的 `9aeca265`；并发提升可能触发模型限流（见 R16）；关闭备用会让主模型超时直接死信，属「快」与「尽量出稿」的取舍。

### P1｜工具返回契约瘦身 + 消除截断盲区（直接省 token 的收益需保守估计）

- **模块**：`tools.js:153-164 renderJson`（全量 `JSON.stringify` 无截断）；`http.js:1284`（`filter` 只接受对象）；`store.js:855-885`（`listNotes` 无 bvid 过滤）；`tools.js:2233-2254`（0.14.6 仅加 `includeBody`）。
- **动作**：① `list_notes` 实现真正的 bvid/关键词过滤、游标分页与字段投影，**在工具描述中写明 `filter` 类型**（建议同时兼容字符串 bvid）；② `get_note` 增加 `fields` 投影；③ `settings.get` 增加 `sections` 白名单；④ `status` 拆为轻量心跳 + 按需诊断；⑤ `bootstrap` 提供 Agent 最小版；⑥ **默认分页小返回**（如 `limit:20` + `cursor` + `total`），超限时返回**可解析的摘要 + 下一步建议**，**不要硬编码 `maxChars` 或超限报错**（硬编码宿主阈值脆弱，报错会诱发 N+1 重拉）。
- **收益（v2.1 大幅下调，基于上下文实际分布）**：上下文 `tool/result` 中超过 spill 阈值的只占 **7.3%**（0.472 MB），超过 10 KB 的占 **36.7%**（2.359 MB）。因此 P1 直接作用上下文的收益估计为 **约 15–40M cacheRead（4–10%）**，而非此前声称的 100–175M。**真正的大头收益来自「减少 Agent 的 `inspect` 打印量与打印次数」，这本质属于 P2 减少步数的收益，不在此重复计入。**
- **不可替代的价值（保留）**：消除 512 次截断、257 MiB 临时文件与「只看到 19 条笔记」的决策盲区——这是正确性与可靠性收益，独立于 token 收益成立。
- **风险**：字段投影不全会导致 N+1 二次拉取；提示词约束（不要 `slice`）**只能作辅助**（报告已证提示词约束在 `tools.js:139` 上失效），主要靠默认小结构与分页接口让 Agent 没有大对象可打印；需契约测试覆盖显式 `includeBody/includeSettings`。

### P2｜后台作业队列 + 确定性批量推进（消除阻塞、减少 `inspect` 与步数——总 token 的第一杠杆）

- **触发**：`run` 640 次阻塞 49.06 h、`poll` 126 次 20.35 h；`tools.js:2623` 默认 8 分钟预算；`tools.js:139` 的批量指引**已存在但 Agent 仍逐条调用**——说明提示词约束无效，必须由工具契约与后端作业形态强制收敛。
- **动作**：① 插件内建异步作业队列与 `start_batch / get_progress / get_result` 三段式接口（README 已列为未做项）；② 批量计划用确定性代码从收藏夹 `entries` + `notes` + `assessments.json` + `watch-state.json` 算出待处理清单、模板映射、归属、重复项与死信，一次性返回结构化计划；③ `poll` 一次推进整批并返回精简汇总；④ **宿主已有后台作业形态可参考**（实测 `job/registered` 8 / `job/settled` 8）。
- **收益**：① 把单步阻塞压到 TTL 以内（如 <5 分钟）→ 消除 3.82M 未缓存 input（按 10–25 倍单价折算等价 38–95M cacheRead，**这是假设区间而非实测**）；② 步数 2329 → 900 以下时，随步数线性增长的静态基数与累积上下文同步缩水——按「静态 133.5M 随步数缩放、其余 260.9M 随步数与工具字节缩放（字节再降 20–30%）」粗算，宿主总 token 可降到 **约 120–140M（降幅 65–70%）**。**这是包含 P1 效果的合并口径，不应再与 P1 的收益相加**；若不降步数、只瘦返回体，达不到。
- **风险**：单进程内实现（插件明确不支持多进程并发写同一数据根）、崩溃恢复、幂等与取消语义；进度查询本身必须精简，避免变成新的轮询开销；锁范围与恢复策略需在实现前明确。

### P3｜消除重复模型调用：正向幂等缓存 + 稳定指纹 + 死信闸门（须守「输出效果不变」边界）

- **动作**：① `orchestrator.js:2639-2659` 的 `materialHash` 用**完整去重集合哈希**（对弹幕/评论文本集合去重排序取哈希，**不做 Top-N 截断**，避免「新增一条评论不再触发重做」），并保留 `provenance`/`transcriptRows`；② **缓存键保留 `provider/model` 维度**（用户换模型就是想换输出，跨模型复用旧结论违背意图；模型失效问题用显式刷新解决，不靠删键）；③ `:2661-2664` 增加 `included` 短路，但**必须显式穿透**：`forceRetry` / `forceRefresh` / `refresh` / 用户显式 `run` 请求重做时一律不短路，`noteExists` 需排除回收站中的笔记，并把 `:2965` 的重复笔记检查前移；④ `editorial-store.js:21` 容量从 300 提到与视频总量匹配的量级并改 LRU；⑤ **灰度迁移**：新指纹算法与旧指纹双写或分批迁移，避免存量 300 条一次性失效造成重算潮；⑥ 单 bvid 终身最大尝试次数闸门。
- **收益（口径已修正）**：按「每组保留首个成功 run」口径，冗余成功调用 **377 次 / 15,835,699 token / 7.21 h**（占插件侧 52.4%，约占宿主总 token 4%）可被剪除；**注意超时调用的 usage 为 0，省超时几乎不省插件 token**，收益按冗余成功调用口径计算。
- **风险**：116 个 bvid 中包含 R6 的 42 篇**必要重做**，收益需打折；`included` 短路一旦穿透规则不全就会「用户要重做却返回旧笔记」，属高优先级护栏风险；改哈希算法会引发存量缓存短期重算潮（需灰度）。

### P4｜成文链路：确定性校验前移 + prompt 瘦身 + 语义约束门禁

- **动作**：① 按字节预算对长材料做 map-reduce 分块并落 checkpoint（借鉴 BiliNote `request_chunker.py`、`universal_gpt.py`）；② 用已有 `detectTemplateId`（`orchestrator.js:2786`）确定性锁定单模板，仅注入 1 套指南（当前 7 套共 14.3k 字符，`NOTE_BASICS`+`NOTE_DEPTH_RULES` 实际为 822+938=1,760 字符 ×7 = **12,320 字符**，v1 记 13.9k 偏高 13%）；③ 复用 `sources.js:132-156 dedupeNoise`（当前未在 editorial 路径使用）并对社区证据做 top-N 筛选；④ 校验失败优先**局部字段修复**（`editorial-selfheal.js:196` 需补 transcript 通道——草稿 132 条错误中 114 条是字幕引文），重试只发局部 diff 而非重发全证据；⑤ **语义约束变更门禁**：`tier`、提示词等会改变输出语义的设置，Agent 侧一律要求用户确认（R6 的真正拦截点）。
- **收益**：单次 synthesis 省约 7–15K token × 734 次 = **5.1–11M token**（v1 记 4–7M，落在区间下沿以下，已修正）；局部修复可省 9.36M（attempt≥2 成功调用）中的大部分；**插件侧等待与 token 的下降幅度为方向性估计，未做推导**。
- **风险**：模糊对齐须保守且带 warning，绝不虚构引文；局部修复仅限枚举/非空/格式类单字段错误。

### P5｜快照指纹、重复下载与存储层（纯确定性，零模型改动）

- **动作**：① `snapshots.js:510-520` 的 `contentHash` 排除 `capturedAt`/`updatedAt`；② `orchestrator.js:3064-3085` 的复用键改为「该 bvid 是否已有可用 capture（内容指纹 + TTL）」；③ `snapshots.js:1985-1986` 的重复原片清理可自动触发（当前仅 `http.js:2567` 手动）；④ 视频备份改按需（默认只抓字幕+热评+弹幕+页面 ≈76 MB 量级）；⑤ 转写链路补落盘缓存与分块 checkpoint（`speech.js:350-446`、`orchestrator.js:1822`）；⑥ `kb.json` 拆为轻量索引 + 独立检索库，`readKbMarkers` 复用同一次解析；版本文件改增量或设保留上限。**Markdown 保持现状**（`store.js:911` 已按内容比对）。
- **收益**：消除 **58 次重复抓取**与 **约 1.0 GB 逐字节相同的重复视频下载**；8.464 GB 视频备份转按需；至少 6 个视频的重复 ASR 省掉；单篇写入 4.8 MB → **<200 KB**（387 篇约省 1.8 GB 写入）。
- **风险**：视频备份是「原片回查/抽帧」基础，必须保留按需入口；`contentHash` 语义变更需旧 manifest 迁移（建议加 `hashVersion`）；复用旧 capture 会让「视频更新后重新取证」失效，须用内容指纹 + TTL；换 capture 需重抽帧（`frames.js:118` 绑定 captureDir）。

### P6｜宿主侧与工作区侧（部分需宿主/用户配合）

- **动作**：① 会话开头锁定 model + reasoningEffort，必须切换时安排在上下文最小处（重付基数 60K 而非 190K）；② 记忆注入改为会话首条一次 + 目录清单索引化；③ 短任务（<10 步）不开 worker，worker 用精简系统提示；④ 沙箱内非知库工具调用（`fl_bash` 528 次等）收敛到插件工具；⑤ 重试延迟取 `max(本地退避, providerRetryAfterMs)`，worker 并发数控制在 DevEco 会话上限内；⑥ compaction 改为按 cacheRead 阈值触发（>200K 即压缩）。
- **收益**：静态上下文裁剪 30% → **41.3M（10.5%）**；worker 精简提示 → **33.7M**；记忆注入 → **15–24M（4–6%）**；短 worker 合并 → ~1.9M；消除 7 次无效限流重试。
- **风险**：worker 系统提示裁剪需宿主支持；模型锁定可能与「模型不可用时切换」冲突（需明确「等待而非换模型」的策略）。

---

## 五、源码精确改动清单（17 项）

| # | 模块与 `文件:行号` | 触发场景 | 实测消耗 | 改造方向 | 预期收益 | 风险 |
|---|---|---|---|---|---|---|
| 1 | `editorial-store.js:21,144,157`；`orchestrator.js:2661-2664,2965-2980,3147` | 同 bvid 跨 run 重跑、改阈值/提示词/模型、失败重试 | 冗余成功调用 **377 次 / 15,835,699 token / 7.21 h（52.4%）**；`assessments.json` 300/300 满、300 个不同指纹；`included` 不短路，重复检查在合成后 | 正向幂等缓存（**`forceRetry`/`forceRefresh`/`refresh`/显式 run 一律穿透**）；重复检查前移；容量提升 + LRU | 省 ~15.8M token 与 7.21 h | 穿透规则不全会让用户要重做却拿到旧笔记（含回收站笔记判定）；不得把模型故障写负缓存 |
| 2 | `orchestrator.js:2115,2336-2388`（2340/2381 整篇重发）；`editorial-selfheal.js:196-254`；`orchestrator.js:873-930,1217-1494`（1328 早退） | JSON 或 claims/evidence/templateData 校验失败 | attempt≥2 成功 **161 次 / 9,356,963 token / 6.90 h（62.2%）**；74 个草稿中 33 个 INVALID，132 条错误里 **114 条为字幕引文**；`repairDraftEvidence` 未覆盖 transcript | 模糊对齐/就近消歧扩展到 transcript；确定性修复 claim 与 templateData 字段；重试只发局部 diff | 省 9.36M 的 60–80% | 模糊对齐须保守带 warning，绝不虚构引文 |
| 3 | `editorial-prompts.js:134-152,286-313`；`orchestrator.js:2538-2600,2806-2821,2856-2857`；`template-prompts.js:25-228`；`sources.js:132-156` | 每次 assessment / synthesis 组包 | 7 份模板指南 14.3k 字符，共享常量重复 7 遍 = 12,320 字符；community/web 档塞 1000 条弹幕 + 50 条热评 + 全量字幕；synthesis 中位 **51,295 token/次**（max 146,312） | 用 `detectTemplateId` 锁定单模板只注入 1 套；公共规则提到系统层；复用 `dedupeNoise` + top-N；assessment 只给字幕+标题+简介+精选样本 | 每次省 7–15K token，合计 **5.1–11M**，降低 240 s 超时率 | auto 模板多样性略降；保留高赞/纠错评论 |
| 4 | `orchestrator.js:4522-4588`（4573 snapshots）；`snapshots.js:1350-1432`；`tools.js:1830-1897`（1838 depsProbe）；`deps.js:216-263`；`watch.js:1766-1800`；`http.js:1182-1200` | 94 次 `status` | 每次读 445 个 manifest（94×445 ≈ 41,830 次文件读），真实单次 247 KB（含被截断部分）；每次 spawn `where yt-dlp/ffmpeg`；`http.js` 已有 10s depsCache 未复用 | status 只回 totals + 最近 N 条；`summarizeSnapshots` 加 mtime/TTL 缓存；复用 depsCache；`watch.getStatus` 只回 selection 摘要 | 单次 247 KB → ~2 KB；消除 70 次截断 | 保留 `watch.selection` 契约 |
| 5 | `tools.js:2267-2285`；`model-profiles.js:629-682,369-426`；`tools.js:2331` | 96 次 `settings.get` | 6.14 MB（真实单次 66 KB）：整份 config + 无缓存全量模型目录 + 全部提示词模板 | 默认只回生效配置与阶段可用性；catalog/templates 拆按需只读 + TTL 缓存 | 96 次省 4–5 MB 与数百次目录调用 | Agent 校验推理等级需指向新 action |
| 6 | `http.js:976-1180`（1150/1159/1160/1162/1163） | 21 次 `library:bootstrap` | 真实单次 **1.60 MB**（记录内 1.13 MB + 被截断 32.51 MB），17/21 被截断 | Agent 侧最小 bootstrap（workspace/gates/selection/计数），面板保留完整版 | 省 ~1 MB 回显与 21×445 次 manifest 读 | 面板行为不变，两条路径分离 |
| 7 | `tools.js:1556-1613`（1568-1574 getNote）；`watch.js:2548-2572,1012-1073,2415` | 大批量 `poll` 返回与状态落盘 | `enrichWatchResult` 对每条 noted 读整篇 note JSON 只为 `templateId`；skips/planned/assessed/failed 无 cursor；每完成一条写一次 `watch-state`（36 KB 全量，单轮最多 11 次） | 从 kb 摘要取 `templateId`；skips 按 reason 聚合计数；状态按批落盘；返回 cursor 分页 | 降低大批量 poll 返回体与磁盘 IO | 排障清单改由独立只读 action 提供 |
| 8 | `tools.js:910-938,1070,1169`；`contracts.js:799` | `templates` 列表统计 | listNotes 后对每条 `getNote` 读整篇 JSON 只为 `templateId` | `toNoteSummary` 补 `templateId` 索引，直接由 kb 统计或加计数缓存 | 消除 O(N) 全笔记文件读 | 摘要结构与契约测试需同步 |
| 9 | `tools.js:119-142`（WORKSPACE_GUIDANCE **5,965 字符**，v1 记 ~3.6k 偏低 40%）、`:2418-2865`（15 工具定义 **25,795 字符**）；**静态主体实为系统提示 198.8 KB**（run_code SDK 文档 147,968 B = 76.8%，85.5% 与知库无关） | 每一步请求都携带静态上下文 | 每步固定基数 **59.0K token**，全量 133,451,075 token = 宿主 33.8% | 按工作区裁剪 SDK 声明（移除 GitHub 50 / openviking 44 / 无关通用声明）；guidance 收敛为指针 | 静态减 30%（~17.7K token/步）→ 2,335 步省 **41.3M（10.5%）** | **不得削减知库工具描述**（直接决定 Agent 行为）；须保留「禁用 CUA/截图/改策略文件」硬规则的单一权威副本 |
| 10 | `snapshots.js:510-520`（**514 行 `capturedAt` 进哈希**）；`orchestrator.js:3064-3085`（legacy `:4133-4160`）；`snapshot-collect.js:940-1233`；`snapshots.js:1985-1986`；`http.js:2567` | 任何两次抓取；任何重做成文 | 40 个多快照 bvid 的 `contentHash` **40/40 全变**；`subtitles.json` 唯一差异是 `capturedAt`；30 个 bvid 重复下载 **1,041.5 MB 相同视频**；445–446 次抓取 / 387–388 bvid = 58 次重复 | `contentHash` 排除时间字段；复用键改为「bvid 已有可用 capture（内容指纹 + TTL）」；视频备份按需；重复原片可自动清理 | 消除 58 次重抓与 ~1.0 GB 重复下载；8.464 GB 视频转按需 | 旧 manifest 需迁移（建议 `hashVersion`）；换 capture 需重抽帧 |
| 11 | `orchestrator.js:2639-2649`（`materialHash` 含 `danmaku.map(text)`/`comments.map(text)`）、`:2650-2659`（叠加 `provider/model`）、`:2661-2664`（仅负向短路） | 弹幕/评论顺序或条数变化、切换模型、已有笔记的 bvid 重跑 | 116 个 bvid 成功后重复发起（1060 次 / 25.91M token / 37.84 h） | `materialHash` 改**完整去重集合哈希**（不截断 Top-N）；**缓存键保留 `provider/model`**；`included` 短路须显式穿透 | 消掉自动轮询场景重复成文主体 | 改算法会令存量 300 条缓存一次性失效引发重算潮，需双写/分批迁移；换模型须显式刷新 |
| 12 | 存储层：`收藏夹/fav_*/notes/<id>.json`（388 篇 / 19.44 MB）、`notes/.versions/<id>/v*.json`（504 个 / 27.46 MB，`reason` 全为 `overwrite`）、`知库/kb.json`（4.69 MB；`store.js:524-543` + `:532` + `:541`） | 每次成功成文与每次保存 | 单篇写入约 4.8 MB（4.69 MB 是 `kb.json` 全量重写）；40 篇有 2–8 版，冗余 117 个全量副本；parse 33.6 ms / stringify 8.2 ms | `kb.json` 拆轻量索引 + 独立检索库；`readKbMarkers` 复用同一次解析；版本改增量或设上限（≤3 版） | 单篇 4.8 MB → <200 KB；释放 ~6.4 MB 冗余副本；每次提交省 ~34 ms | 收益绝对值不大，优先级低于 #10/#13；影响 `kb_search` 与面板 |
| 13 | `speech.js:350-446`（`:394` 重下音频、`:398` 重解码、`:409-422` 串行分块首个失败即丢弃）；`orchestrator.js:2428,1810-1835,1822`；`orchestrator.js:3036,4115` | 任一分块识别失败、synthesis 失败后重试 | 388 个侧车中 14 个 `local_asr`；其中 6 个 bvid 在账本中全部为重复（2/3/4/13/3/28 次，合计 53 次） | 转写结果按 `provider+language+chunkSeconds+音频指纹` 落盘缓存；分块逐块 checkpoint（`.tmp→rename`）；命中缓存仍写侧车 | 至少 6 个视频的重复 ASR 省掉；「最后一块失败」代价 100% → 1/N | checkpoint 键须含 provider/language/chunkSeconds；需验证 53 次中多少次真重跑 |
| 14 | `http.js:1284`（`filter` 只接受对象）；`store.js:855-885`（`listNotes` 无 bvid 过滤）；`tools.js:2681`（描述未说明 filter 类型） | Agent 传字符串 `filter` 查某 bvid 是否已有笔记 | 7 次字符串 filter 与 8 次无参返回**完全同字节（73,793 B）**；13 次 `collectionId` 生效 | 实现 bvid/关键词过滤 + 游标分页 + 字段投影；工具描述写明 `filter` 必须是对象 | 消除 29.2% `run_code` 中的手写 `.filter()` 与全表拉取 | 契约变更需同步 smoke 测试 |
| 15 | 宿主 spill 截断（阈值约 24,847 字符）；Agent 侧 `inspect(JSON.stringify(x).slice(0,N))` | 任何超过阈值的工具返回 | **512 次截断，omitted 235,851,337 B**；落盘 511 文件 / 269.8 MB；**二次读取 0 次**；截断文本为头尾拼接（`run_code` 结果本就是 util.inspect 格式而非 JSON），`list_notes` 只露出 19 条 | 插件默认分页小返回（`limit:20` + `cursor` + `total`），超限返回**可解析摘要+建议**而非报错；工具描述指引作辅助 | 消除决策盲区与 257 MiB 临时写入；直接省 token 有限（超阈值仅占上下文 7.3%） | 硬编码阈值脆弱；超限报错会诱发 N+1；提示词约束单独使用效果有限 |
| 16 | openviking 注入（`user/message` 176 次 / 2,136,180 B；`agent/inbox/spliced` 135 次 / 1,982,234 B） | 每会话多次注入同一份 profile + available-memories 清单 | Σ(注入字节 × 之后步数) = 94,848,223 byte·step ≈ **23.75M token（cacheRead 6.13%）**；单块 9,003 B 出现 42 次 | 会话首条注入一次；`available-memories` 目录清单改索引/摘要、按需 read | 省 **15–24M token（4–6%）** | 需宿主/记忆系统配合 |
| 17 | 子代理与限流：`subagent/catalog` 31 次（worker 1,063 步 / 124.9M token）；`assistant/attempt` 失败 9 次含 DevEco 429 七次；`llm/retry` 忽略 `providerRetryAfterMs: 60000` | 并行 worker 高峰（13:49、14:01 两轮同时命中两个会话） | 31 worker × 1,063 步 × 59.0K = **62,245,000 token（宿主 15.8%）**纯静态重复；20/31 worker 静态占比 ≥84%；重试仅隔 1.2–1.4 s 再 429 | 短任务（<10 步）不开 worker；worker 用精简系统提示；重试延迟取 `max(本地退避, providerRetryAfterMs)`；worker 并发控制在账号上限内 | worker 精简提示省 **33.7M**；短 worker 合并省 ~1.9M；消除 7 次无效限流重试 | 需宿主支持 worker 提示裁剪与重试策略调整 |

---

## 五·附、已被核实「不是问题」的项（避免误报）

- `templates.js`、`collections.js`、`note-lifecycle.js`、`reconcile.js`、`collection-autosync.js` 均为确定性实现，**模板选择、收藏夹归类、重复判定并未交给 LLM**。
- 抽帧不重复：`frames.js:118-131` 按 `f-<毫秒>-w<宽度>.jpg` 落盘复用。
- 无重复笔记：kb.json 388 条对应 388 个不同 bvid。
- `notes/` 387 vs 891 的成因：387 个文件**全是 `.transcript.json` 侧车**；递归 891 = 387 侧车 + `notes/.versions/` 下 504 个版本文件。
- Markdown 不是浪费的双写：`store.js:911 refreshStoredMarkdown` 仅在内容不同时重写。
- 本地 ASR worker 复用：`asr-models.js:159` 300 s idle 超时 + 单例，不会每分块 spawn 进程。
- `skills/`、`local/conventions.md` 为空；`catalog.js` 是静态内存实现。
- 收藏夹自动同步（`autoSyncMinutes=30`）每周期约 0.4 s CPU、38 次文件写，`watch-state.json` 单轮约 360 KB 写入——**绝对值很小**，仅在笔记量增长 10× 后才值得优化。

---

## 六、分阶段路线图与验收

| 阶段 | 动作 | 前置条件 | 验收指标（对照 22:12 快照） |
|---|---|---|---|
| **S0**（当天，零代码） | 重启 DSH 激活 0.14.6；用户在设置页并发 1→3、评估关闭备用 | 不在活跃长任务中重启；确认走 editorial 路径 | `settings:get`/`list_notes`/`status` 平均返回体下降；`settings:update` 回执降至百字节级；同批耗时削减 40–55% |
| **S1**（契约瘦身，与 S2 并行） | P1 全部 + #14 + #15 | 契约测试覆盖 `includeBody/includeSettings/filter` | 上下文内 >10KB 的工具返回（2.36 MB）削减 **≥50%**、总量 6.42 MB → **<4 MB**；截断次数 512 → **<20**；spill 落盘 257 MiB → **~0**；步均 token 单独降幅有限（主要靠 S2 减步数） |
| **S2**（去重与批量） | P3 + P2 + P5（快照指纹、评估缓存键、ASR checkpoint） | 快照指纹与模板版本可作缓存键 | 成功后再 run 的 bvid 116 → **0**；冗余成功调用 377 → **<50**；重复抓取 58 → **0**；重复视频下载 ~1.0 GB → **0**；`run`/`poll` 阻塞 76.08 h → **<15 h**；计费步 2329 → **<900** |
| **S3**（静态与链路） | P4 + P6（SDK 裁剪、worker 提示、记忆注入、compaction 阈值、限流退避） | 宿主支持 worker 提示裁剪 | 静态基数 59.0K → **<42K token/步**；`cacheRead=0` 步 30 → **<5**；宿主总 token 394M → **<150M**（**前提是计费步降到 <900 且步均输出下降**；单靠返回体瘦身达不到） |

**验收实验设计（v2 补，v1 只有一句「选小收藏夹对照跑」）**：
- 样本：2 个收藏夹各 25–40 条视频，随机分为对照组（现版本）与实验组（改造后），**同一模型与同一 tier**，避免模型差异混入。
- 判定「输出效果等价」的可操作标准：① 模板必需字段齐备率 100%；② 引文可回查率（每条 claim 至少 1 条可回映到字幕/评论原文）≥ 对照组；③ 注意事项含联网核对结论的比例与对照组一致（web 档）；④ 收藏夹归属正确率 100%；⑤ 人工盲评 10 篇，判定「无明显质量下降」为通过。
- 统计口径：token/计费步、未缓存 input、截断次数、阻塞时长、每篇墙钟、失败率；两组各跑 2 轮取中位数。

---

## 七、风险评估与护栏

| 风险 | 触发场景 | 缓解措施 |
|---|---|---|
| Agent 因字段投影丢失而二次拉取（N+1） | P1 瘦身后 | 默认投影覆盖高频判定字段（标题、bvid、模板、时间、归属、导语、失败码）；工具描述写明按需参数；smoke 测试验证常见判定不触发二次调用 |
| **Agent 侧 `slice(0,N)` 抵消插件瘦身** | 插件返回瘦了但 Agent 仍截断 | 工具描述显式要求「不要 slice 插件返回，直接用结构化字段」；把关键字段放在返回体前部 |
| 截断盲区导致误判 | 返回超过 24,847 字符被宿主截断 | 插件侧控制在阈值内；超限时返回明确错误码而非半截数据 |
| 缓存复用旧结论 | 字幕/评论更新、模板升级、tier 变化 | 缓存键含「bvid + 快照指纹 + 模板版本 + tier + 策略版本」，任一变化即失效；`forceRetry` 显式绕过 |
| **缓存短路忽略用户的重做意图**（v2.1 新增） | `forceRetry`、显式 `run` 请求重做、换模型后重跑、笔记在回收站 | 显式重做信号一律穿透；缓存键保留 `provider/model`；`noteExists` 排除回收站；禁止跨模型静默复用 |
| 复用旧快照导致「视频更新后重新取证」失效 | `contentHash` 排除时间字段后 | 复用判定用「实质内容指纹 + TTL」，超期强制重抓；提供显式 refresh 入口；换 capture 同步重抽帧 |
| 旧 manifest 与新指纹语义不兼容 | 改哈希输入后磁盘 445 份旧 manifest | 引入 `hashVersion`；旧 manifest 标记 legacy，按「重算的实质内容哈希」比较而非存储值 |
| 视频备份改按需后「原片回查/抽帧」不可用 | 默认不再下载 480p | 保留显式按需入口与提示；面板标注「未备份原片」；抽帧前自动触发下载 |
| 后台作业崩溃/重复写 | 长批运行中宿主退出或插件重载 | 单进程内实现，复用现有短提交锁与 `write-idempotency`；作业状态落盘可恢复；**实现前需明确锁范围与恢复策略**（v1 未给出） |
| 并发提高触发模型限流 | `concurrency` 1→3 | 先 3；保留熔断与 `maxModelCallsPerBatch` 硬预算；重试延迟取 `max(本地退避, providerRetryAfterMs)` |
| 关闭备用降低出稿覆盖率 | 主模型超时直接死信 | 属用户模型策略字段，只给建议不擅自修改 |
| 局部修复破坏跨字段一致性 | 原料清单与步骤对应 | 仅限枚举值/非空/格式类单字段错误；语义一致性错误仍整篇重写 |
| 削减工具描述改变 Agent 行为 | 静态上下文裁剪 | 只裁剪与知库无关的 SDK 声明（GitHub/openviking/通用 harness），**不削减知库工具描述** |
| 0.14.6 尚未长跑验收 | README 明确「尚未在真实 500+ 篇任务上做小时级长跑验收」 | S0 后按上面的验收实验设计做对照跑，记录 token/步、耗时与质量差异再扩大 |

---

## 八、同类项目对标

> 星标数抓取于 **2026-12-27 22:20**（GitHub API），引用时需注意时效。先澄清一个前提：`luxiaosen1995/bili-note` 在 GitHub 返回 404；本机 `dsh-zhiku-private-archive-20261223/repo-original/bili-notes` 与 `dsh-bili-notes-baseline-20261221-022551/bili-notes` 经 `diff -rq` 验证完全一致，且是**数据目录**而非代码仓库。

| 参考项目 | 来源 | 确定性替代的关键做法 | 适配判定 |
|---|---|---|---|
| **JefferyHcool/BiliNote**（8,009★） | https://github.com/JefferyHcool/BiliNote ；`backend/app/services/note.py:132-189,399-426,497-529,571-622`、`backend/app/gpt/universal_gpt.py:98-153,233-339`、`backend/app/gpt/request_chunker.py:11-161`、`backend/app/routers/note.py:189-303`、`backend/app/utils/note_helper.py:34-65` | 缓存→平台字幕→转写三级瀑布；SHA256 `source_signature` + `.gpt.checkpoint.json` 分块断点续跑；UTF-8 字节预算贪心装块；正则替换时间戳为原片深链；`BackgroundTasks` 提交即返回 task_id + 轻量状态轮询；**仅总结阶段用 LLM** | **直接迁移**：synthesis 分块 + checkpoint、字节预算分块、正则后处理 |
| **Rimagination/bili-note**（374★） | https://github.com/Rimagination/bili-note ；`scripts/run_bili_note.py:1-7,656,790`、`scripts/score_bili_note.py:16-23,54-100` | 脚本明写「orchestrates the stable, non-LLM parts：metadata、subtitles、comments、archive、evidence indexes」；已有产物直接 skip；纯正则算字数、按证据 ID 计数并校验关键帧 | **直接迁移**：结构化/证据密度的本地门禁与产物 skip |
| **lucky-Luor/bilibili-douyin-notes**（238★） | https://github.com/lucky-Luor/bilibili-douyin-notes ；`scripts/transcript_chunk.py:3-19,42-60,86-91`、`scripts/apply_glossary.py:3-47`、`SKILL.md:61,64,225,239,247` | 15000 字符分块 + 重叠 + `.tmp→os.replace` 原子写 + **stdout 只出 JSON 摘要（避免大文本进入 agent 上下文）**；正则词表纠错替代 LLM；`existing_note:true` 原位修正；笔记 SHA + 模板未变则复用缓存 | **直接迁移**：工具输出只回摘要（正对应本报告的截断盲区）、幂等、正则术语后处理 |
| **caiqianzhang/bilinote** | https://github.com/caiqianzhang/bilinote ；`src/bilinote/batch.py:26-70,245-303,302-448` | 分 P 列表 24h TTL 磁盘缓存；输出已存在即 skip；有界任务窗口 `jobs*4`、并发 `jobs`、连续失败 `fail_fast`、结构化 `on_event` 精简进度 | **需适配**：有界并发 + 精简结构化进度，不引入外部队列服务 |
| **Vadymk95/youtube-transcript-notes** | https://github.com/Vadymk95/youtube-transcript-notes ；`src/summary/summaryContract.ts:41-127`、`README.md:26-44` | `validateSummary` 静态校验必需标题/列表/占位符残留/推测词位置；manifest 记录字符预算指标 | **直接迁移**：格式类校验从「模型重写」改为静态校验器 |
| 通用：GPTCache / BullMQ | https://github.com/zilliztech/GPTCache 、https://bullmq.io/ | exact-hash 缓存、attempts/backoff、job 去重、限流、死信队列 | **只借鉴模式，不引入服务**（本地单进程插件形态）；语义相似缓存**不可用**（笔记必须逐条证据可溯源） |

**跨项目共识**：确定性代码负责「抓材料、算指纹、分块、去重、校验、落盘、调度、回摘要」，大模型只负责「从已验证材料中写出不可替代的语义内容」。

---

## 九、复现口径

- **解压**：`"C:\Program Files\7-Zip\7z.exe" x -so "<session.v4.jsonl.zstd>"`，按行 `json.loads`（Python 3.13）。
- **宿主 token**：累加 `type=="assistant/message"` 的 `data.usage.totalTokens` / `cacheReadTokens`；`a806ca40` 得 52,735,250，与 CHANGELOG 逐位吻合。
- **上下文工具返回**：累加 `tool/result` 的 `data.message.content[].text` UTF-8 字节 → 6,418,985 B（2309 条）。
- **沙箱内子调用日志**：累加 `tool/ptc-dispatch` 的 `data.content[].text` → 76,015,656 B（**不进上下文**，仅 8.4% 被 Agent 取出）。
- **阻塞时长**：配对 `tool/ptc-dispatch-start.subCallId` 与 `tool/ptc-dispatch.subCallId` 的 `time` 差值。
- **R1 拟合**：无截距最小二乘，`tool/result` 累计字节 × 步数 → k=0.4046；汇总 R²=0.733、逐会话中位 R²=0.880；另一独立回归 `cacheRead ~ 1 + sysBytes + cumBytes + dispBytes`（n=2301）得 cumBytes 系数 0.2573、dispBytes 系数 −5.7e-05（**证明 ptc-dispatch 不进上下文**）。
- **静态基数**：31 个 worker 首步 `cacheRead` 中位 59,011 token。
- **spill**：`%TEMP%\dsh-spill-*\session-<id>\` 下属 zhiku 的 511 文件 / 269,802,785 B；截断标记 `(Omitted N bytes. Full formatted result stored at: ...)` 512 处。
- **插件账本**：`local/model-calls.ndjson` 前 1213 条（快照；复核时 1219 条）。
- **已知不确定项**：① 53 次 ASR 相关调用中有多少次真的重跑了转写（15 分钟 materialCache 可能已挡住同批内重试）；② `settings:update` 回执与 synthesis 重试策略是否也因未重启而未生效；③ 缓存 TTL 的确切值（由间隔分布推断为 300–420 s，未见宿主配置）；④ 账本单价未知，故不给金额结论。
