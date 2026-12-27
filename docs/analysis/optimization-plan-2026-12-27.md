# 知库优化实施清单（v2.1，按评审修订）

> 依据：`docs/analysis/token-speed-optimization-2026-12-27.md`（v2.1）。本文件**只做实施计划，不改任何生产代码**。
> 基线口径：2026-12-27 22:12 快照（49 会话 / 2329 计费步 / 394,449,567 token / 账本 1213 条 / 387 篇笔记 / 445 份 manifest）。
>
> **v2.1 修订说明（相对初版清单的实质变化）**：
> 1. **下调 S3（原 P1）收益**：补测上下文 `tool/result` 分布发现超阈值部分只占 **7.3%**，且其内容是 Agent 的 `util.inspect` 输出——S3 直接瘦身收益从「100–175M」下调为 **约 15–40M cacheRead（4–10%）**；总降幅的大头归到减少步数/阻塞，不再重复计入 S3。
> 2. **收紧缓存短路的穿透规则**：`forceRetry`/`forceRefresh`/`refresh`/显式 `run` 一律穿透；缓存键**保留 `provider/model`**；`materialHash` 改**完整去重集合哈希（不截断 Top-N）**。
> 3. **修正 B2 的循环逻辑**：改为「轻量探测重拉字幕/评论 → 比对实质内容哈希 → 一致才复用视频与快照目录」；先做「116 次重复 run 的场景分解」。
> 4. **新增灰度迁移要求**：改哈希算法会令存量 300 条评估记录全部失效引发重算潮，需双写或分批迁移。
> 5. **D1 去掉硬编码阈值与超限报错**：改为默认分页 + 游标 + 可解析摘要；明确提示词约束（D9）只是辅助而非主力。
> 6. **责任边界拆分**：S5 拆为「插件仓库内可交付」与「外部依赖项（宿主/记忆系统，不进插件排期承诺）」。
> 7. **验证与备份环境修正**：不直接装生产 profile，改独立测试 profile；备份只备元数据与 `local/`（快照可重抓，整目录 8.54 GB 备份成本过高）；纳入「总工期与总目标账」。

---

## 0. 实施总则

1. **不动输出内容**：笔记正文、证据链、时间戳、模板结构、归属收藏夹与联网核对要求保持等价；**用户显式要求重做时绝不返回旧笔记**。
2. **验证环境隔离**：本机 profile 正承载生产任务（含仍在运行的会话），**不得直接把测试包装进生产 profile**。建独立测试 profile（或经用户确认后选无活跃任务窗口切换），代码先过 `node plugin/scripts/verify.mjs` + `npm run typecheck`。
3. **备份策略**：动 `notes/.versions/`、`local/`、`collections/` 前整目录备份 `local/` 与元数据；`snapshots/` 体量 8.54 GB 且内容可重抓，**只备份 manifest 索引与元数据**，不整目录复制（异常时删旧 capture 重抓即可）。
4. **每项独立可回滚**：用版本字段（`hashVersion`、`fingerprintVersion`）保留旧算法分支，不做破坏性替换。
5. **度量工具先行**：把 v2.1 报告的复现口径固化成可重复运行的脚本（统计 token/计费步、`tool/result` 字节分布、截断次数、阻塞时长、`cacheRead=0` 次数），作为交付物的一部分，避免每次凭会话肉眼估。
6. **版本号对齐前置**：`package.json` 的 `version` 仍是 `0.14.0`，而 `CHANGELOG.md` 已到 `0.14.6`——开工前先对齐声明位置。

---

## S0｜零代码与验证准备（今天）

| ID | 动作 | 验收标准 | 风险 |
|---|---|---|---|
| A1 | 完全退出并重开 DSH，激活 0.14.6 后端 | `settings:update` 回执 < 1 KB；`list_notes` 默认只回摘要；synthesis 超时不再同路由重发整篇 | 会中断正在运行的 `session-9aeca265`；选无活跃长任务窗口 |
| A2 | 设置页把 `editorial.runtime.concurrency` 1→3 | 同批耗时削减 40–55%（实测）；429 次数不上升 | **前置检查**：`orchestrator.js:4386 editorialSettingsActive` 必须为 true，否则并发设置完全失效 |
| A3 | 会话开头锁定 model + reasoningEffort | 运行中模型切换 6 → 0 | 模型不可用时明确「等待而非换模型」 |
| A4 | 短任务（<10 步）不开 worker；worker 并发压在 DevEco 上限内 | 429 次数 7 → 0 | 批量吞吐可能下降，与 S5 配合 |
| A5 | 关闭 `fallbackEnabled`（**需用户决策**） | 主模型超时直接死信，不换路由 | 出稿覆盖率下降；属用户模型策略字段 |
| A6 | 建立独立测试 profile 并验证可安装插件、可访问测试用数据根副本 | 测试 profile 里 `bili_notes.status` 正常返回，不触碰生产数据根 | 首次建 profile 需配置模型路由（模型策略须用户操作） |
| A7 | 把复现统计口径固化为脚本（输入会话目录与账本，输出指标 JSON） | 脚本对 22:12 快照算出的 394,449,567 / 6.42 MB 等基线数字与报告完全一致 | 无 |

**S0 不做的事**：不重启即改插件代码（宿主内存仍是旧实例）；不在生产 profile 上边跑边测。

---

## S1｜快照指纹与重复抓取（1–2 天）

### B0（前置，纯分析，0.5 天）116 次重复 run 的场景分解

- **为什么必须做**：现有代码已有「笔记自带 snapshot 引用则复用」（`orchestrator.js:3064`）的逻辑，但 40 个 bvid 仍重抓。**推测**主因是首次成文失败时笔记未生成、snapshot 引用未写入，重跑复用不到——必须用会话与账本验证比例，才能知道 B2 真正覆盖多少场景。
- **做法**：把 116 个多 `runId` 的 bvid 按「上一次 run 是否成功落盘笔记」分类：首次失败重跑 / 成功后重做（含 R6 的 42 篇必要重做）。
- **产出**：分类计数表，直接决定 B2 与 C2 的预计覆盖比例与收益，并据此修订本节预估。

### B1 `contentHash` 剥离时间字段（`snapshots.js:510-520`）

- **现状**：第 514 行把 `capturedAt` 放进 `hashObject`；40 个多快照 bvid 的 `contentHash` 40/40 全变。
- **关键坑**：光移除 `contentHash` 里的 `capturedAt` 不够——落盘的 `subtitles.json`/`meta.json`/`hot-comments.json` 自身含时间字段，`files` 的 sha256 仍会变（实测两份 `subtitles.json` 唯一差异就是 `capturedAt`）。
- **改法**：
  - **A（推荐）**：落盘时把时间字段从内容文件剥离到 manifest 顶层，`files` 哈希自然稳定；`contentHash` 移除 `capturedAt`/`updatedAt`，新增 `hashVersion: 2`。
  - **B（保守）**：落盘文件不动，计算 `files` 哈希时对每个文件解析 JSON、删除时间字段后重算「规范化内容哈希」。
- **迁移**：旧 445 份 manifest 无 `hashVersion` 按 v1 处理；复用比较用**重算的规范化哈希**，不信任存储值；旧哈希与新哈希双读过渡，避免一次性全量重抓。
- **验收**：同 bvid 连续两次抓取 `contentHash` 相同；旧 manifest 正常读取；`verify.mjs` 全绿。
- **回滚**：保留 `hashVersion: 1` 分支。**工作量**：0.5–1 天。

### B2 快照复用改为「轻量探测比对 → 复用视频与目录」（消除循环逻辑）

- **原清单的问题**：「抓取前按内容哈希复用」是循环——内容哈希要抓下来才知道。
- **正确流程**：
  1. **轻量探测**：先拉字幕列表/文本与评论接口（不下载视频、不抓全量页面快照）；
  2. **比对**：算这些轻量内容的实质哈希，与该 bvid/part 已有最新可用 capture 的对应哈希比对；
  3. **一致**：直接复用已有 capture 目录与视频备份，把引用写入本次运行上下文（**即使上次失败、笔记未生成也适用**，回应 B0 找出的主场景）；
  4. **不一致**（或超过 TTL / 用户 `refresh`）：走完整 `collectForNote` 重抓。
- **改动位置**：`orchestrator.js:3064-3085`（legacy `:4133-4160`）把复用判断从「笔记自身引用」改为「bvid/part 可用 capture + 轻量内容比对」；`snapshot-collect.js` 增加轻量探测入口。
- **验收**：重复视频下载 1.04 GB → ~0；重复抓取按 B0 场景分解的预测值下降；`refresh:true` 能强制重抓。
- **风险**：轻量探测仍有网络请求（省的是视频下载与大文件处理，不是零网络）；TTL 到期强制刷新，避免视频更新后长期用旧证据；换 capture 需重抽帧（`frames.js:118`）。
- **工作量**：1–1.5 天（较原版 +0.5 天，因增加轻量探测入口）。

### B3 视频备份改按需（**需用户决策**）

- **依据**：快照 8.54 GB 中 8.464 GB（99.1%）是视频备份（270 个文件），模型需要的证据合计约 76 MB。
- **改法**：默认只抓字幕 + 热评 + 弹幕 + 页面；`videoBackup` 仅在用户显式需要原片回查/抽帧时下载；保留设置项语义，新增 `videoBackupMode: on-demand|always`（默认维持 `always` 以守「输出效果不变」，由用户自行切换）。
- **收益**：磁盘与下载时间大幅下降（按需开启后）。**工作量**：0.5 天。

### B4 重复原片可自动清理

- **位置**：`snapshots.js:1985-1986`、`http.js:2567`（当前唯一手动入口）。
- **改法**：历史 capture 中与最新 capture 内容哈希相同的重复副本可回收；提供低频自动清理（不阻塞 poll）。
- **验收**：释放约 1 GB；不误删在用 capture。**工作量**：0.5 天。

---

## S2｜评估/成文缓存（1–2 天，须守「输出效果不变」）

### C1 `materialHash` 稳定化（不删模型维度、不做 Top-N 截断）+ 灰度迁移

- **位置**：`orchestrator.js:2639-2649`、`:2650-2659`。

```js
// 完整去重集合哈希：新增评论/弹幕仍改变哈希 → 不会漏掉该重做的情况
const materialHash = sha256(JSON.stringify({
  bvid, part, title, description: video.description ?? '', provenance, transcriptRows,
  danmaku: [...new Set(danmaku.map((r) => r.text))].sort(),
  comments: [...new Set(comments.map((r) => r.text))].sort(),
  external: [],
}))
// editorialFingerprint 保留 provider / model：换模型就是想换输出，不跨模型复用旧结论
```

- **灰度迁移（新增）**：`editorial-store.js` 记录增加 `fingerprintVersion`；查询时先按新指纹查，未命中再按旧指纹查命中后**重写为新指纹记录**（读时迁移），避免改算法当天 300 条存量记录同时 miss 触发重算潮。
- **验收**：弹幕顺序变化不改变指纹；**换模型后不复用旧笔记**；升级首日的 `model-calls` 数不出现尖峰。

### C2 `included` 短路（**显式重做一律穿透**）

- **位置**：`orchestrator.js:2661-2664`、`:2965-2980`。

```js
const wantsRerun = Boolean(forceRetry || forceRefresh || refresh || explicitRunRerun)
const cached = findAssessment(store.paths, { bvid: video.bvid, part, fingerprint })
if (cached && (cached.status === 'not_worthy' || cached.status === 'insufficient')) {
  return skipResult(cached, { cached: true })
}
if (!wantsRerun && cached?.status === 'included' && cached.noteId && liveNoteExists(cached.noteId)) {
  return existingNoteResult(cached)   // 自动轮询/普通查询：复用既有笔记
}
```

- **`liveNoteExists` 必须排除回收站中的笔记**（`note-lifecycle` 有回收站状态，回收站里的笔记不能算有效笔记）。
- **验收**：`forceRetry:true` 或显式重跑请求 **100% 进入重新生成流程**；自动轮询对已收录视频的重复 run 被短路。
- **风险**：R6 的 42 篇必要重做不能被误拦（它们伴随 tier/提示词/模型变化，缓存键已含 tier 与策略版本，模型已保留在键内，配合穿透规则可覆盖）。**需为穿透规则写专项契约测试**。

### C3 缓存容量与淘汰

- `editorial-store.js:21` `MAX_RECORDS` 300 → 5,000（或按 bvid 总量动态）；改 LRU；`findAssessment` 建 `bvid:part` 索引避免线性扫描。

### C4 单 bvid 终身尝试闸门

- 单 bvid 累计尝试超过阈值（如 12 次）进终身死信，除非显式 `forceRetry` / 用户授权。**验收**：单 bvid 最大调用次数 29 → ≤12。

**S2 合计收益**：冗余成功调用 377 次 / 15,835,699 token / 7.21 h 中的**自动轮询与重复轮次部分**可剪除（**不含用户换模型/改规则/显式重做的部分**，因此实际收益低于 15.84M 全量口径，建议按 **8–14M token** 预估）；超时调用的 usage 为 0，省超时几乎不省插件 token。

---

## S3｜工具返回契约（2–3 天；与 S1/S2 并行推进）

| ID | 改动位置 | 改法要点 | 验收 |
|---|---|---|---|
| D1 | `tools.js:153-164 renderJson` | **不硬编码 `maxChars`、不超限报错**：改为默认结构化小返回 + `limit`/`cursor`/`total` 分页；超大时返回**可解析的摘要对象**（含 `truncated:true`、总数、分页提示字段） | 返回始终是可解析结构，不再出现半截拼接文本 |
| D2 | `http.js:1284`、`store.js:855-885`、`tools.js:2681` | `list_notes` 支持 `filter` 为对象**或字符串 bvid**（兼容现有 Agent 行为），实现 bvid/关键词过滤 + 游标分页 + 摘要投影；描述写明类型 | 传字符串 bvid 能返回对应单条（当前 7 次返回与无参完全相同） |
| D3 | `library.get_note` | 增加 `fields` 投影（`meta|outline|claims|body`） | 重复读取（156 次）可用轻量投影 |
| D4 | `tools.js:2267-2285`、`model-profiles.js:629-682,369-426` | `settings.get` 增加 `sections`；模型目录与模板提示词拆为按需只读 + TTL 缓存 | 96 次调用省 4–5 MB；不再每次重算模型目录 |
| D5 | `orchestrator.js:4522-4588`、`snapshots.js:1350-1432`、`tools.js:1838`、`watch.js:1766-1800` | `status` 拆轻量心跳 + 按需诊断；`summarizeSnapshots` 加 mtime/TTL 缓存；复用 `http.js:1182-1200` 的 10 s depsCache；`watch.getStatus` 只回 selection 摘要 | 保留 `watch.selection` 契约；消除 70 次截断与 41,830 次 manifest 读 |
| D6 | `http.js:976-1180 buildBootstrap` | Agent 侧最小 bootstrap，面板保留完整版 | 省 ~1 MB 与 21×445 次 manifest 读 |
| D7 | `tools.js:1556-1613`、`watch.js:2548-2572,1012-1073,2415` | `enrichWatchResult` 从 kb 摘要取 `templateId`；`poll` 返回 cursor 分页 + skips 按 reason 聚合；`watch-state` 按批落盘 | 大批量 poll 返回与磁盘 IO 下降 |
| D8 | `tools.js:910-938,1070,1169`、`contracts.js:799` | `toNoteSummary` 补 `templateId` 索引 | 消除 O(N) 全笔记文件读 |
| D9 | 工具描述（`tools.js:119-142`、各 description） | **定位为辅助手段**：提示 Agent 用精简字段/聚合后一次输出、不要整片 `inspect` 大对象；**主力靠 D1–D2 的默认小结构让 Agent 没有大对象可打印** | 工具描述改动不作为单独的收益验收依据 |

**S3 收益（v2.1 修正口径）**：
- **直接 token 收益**：上下文 `tool/result` 总量 6.42 MB → **<4 MB**（其中 >10KB 的 2.36 MB 削减 ≥50%），按 R1 记账口径约省 **15–40M cacheRead（4–10%）**。**不再承诺 100–175M**。
- **主要收益是正确性与减少重复劳动**：截断 512 次 → <20；spill 落盘 257 MiB → ~0；消除「只看到 19 条笔记」的决策盲区。
- **明确不算在 S3 上的收益**：上下文大头（76 MB 中 Agent 主动 `inspect` 出的内容、多步累积）要靠 **减少 `inspect` 次数与步数**（属 S5-F1）解决，不在 S3 重复计入；紧凑序列化实测只省 4.9%，不作为独立收益项。

---

## S4｜成文链路与 ASR（3–5 天）

| ID | 改动位置 | 改法要点 | 验收 | 风险/边界 |
|---|---|---|---|---|
| E1 | `editorial-prompts.js:134-152,286-313`、`orchestrator.js:2538-2600,2806-2857`、`template-prompts.js:25-228`、`sources.js:132-156` | 用 `detectTemplateId` 锁定单模板只注入 1 套指南（7 套共 14.3k 字符，共享常量 12,320 字符）；公共规则上提系统层；复用 `dedupeNoise` + 社区证据 top-N | 单次 synthesis 省 7–15K token（合计 5.1–11M） | **需先过验收实验的「输出效果等价」判定**（auto 模板多样性可能下降）；不达标则只做「共享常量去重 + dedupeNoise」子集 |
| E2 | 新增分块与 checkpoint | 长材料按字节预算 map-reduce 分块（借鉴 BiliNote `request_chunker.py`），逐块原子落盘 | 240 s 超时率下降；单次中位 51,295 token 下降 | 合并阶段去重需确定性处理 |
| E3 | `orchestrator.js:2115,2336-2388`、`editorial-selfheal.js:196-254`、`orchestrator.js:873-930,1217-1494` | 模糊对齐扩展到 transcript（草稿 132 条错误中 114 条是字幕引文）；`mapEditorialDraft` 不因一条错整批失败；重试只发局部 diff | attempt≥2 成功调用（161 次 / 9.36M）中省 60–80% | 模糊对齐保守 + 设相似度下限 + warning，绝不虚构引文；仅限格式/单字段错 |
| E4 | `speech.js:350-446`、`orchestrator.js:2428,1810-1835,1822` | 转写按 `provider+language+chunkSeconds+音频指纹` 落盘缓存；分块逐块 checkpoint；命中仍写侧车 | 至少 6 个视频的重复 ASR 省掉；「最后一块失败」代价 100% → 1/N | 先验证 53 次调用中真重跑的次数，再确认收益 |
| E5 | 语义约束变更门禁（与 `model-policy.js` 同属权限控制） | `tier`、提示词等语义设置变更要求用户确认（R6 真正拦截点）；建议归入设置工具权限层而非成文链路内部 | Agent 改写语义设置次数 0 | 归口建议：与 S3 的设置工具改动一起实施 |

---

## S5｜队列与外部依赖（拆开责任边界）

### S5-A 插件仓库内可交付（1–2 周）

| ID | 改动 | 依赖 | 验收 |
|---|---|---|---|
| F1 | 插件内建异步作业队列 + `start_batch/get_progress/get_result` + 确定性批量计划（从 `entries`+`notes`+`assessments.json`+`watch-state.json` 算待处理清单、模板映射、归属、重复与死信）；`poll` 一次推进整批返回精简汇总；复用宿主已有后台作业形态（实测 `job/registered` 8 / `job/settled` 8） | S1 + S2 + S3 | **单步阻塞压到缓存 TTL 以内**（消除 3.82M 未缓存 input）；`run`/`poll` 阻塞 76.08 h → <15 h；计费步 2329 → <900；**`inspect` 次数显著下降（这是上下文 6.42 MB 真正的大头）** |
| F2 | 插件侧重试延迟取 `max(本地退避, providerRetryAfterMs)` | — | 插件侧不再出现忽略上游退避的重试 |

### S5-B 外部依赖项（宿主 / 记忆系统，**不进插件排期承诺**）

> 以下改动不在本仓库代码范围内，需要宿主或记忆系统（openviking）团队/用户配合。**本清单只对它们提需求与量化依据，不对交付时间负责。**

| ID | 需求对象 | 依据与预期 | 备注 |
|---|---|---|---|
| F3 | 宿主：按工作区裁剪 run_code SDK 声明 | 与知库无关的 126,521 B（85.5%）每步重读；裁剪 30% 可省 **41.3M（10.5%）** | **不得削减知库工具描述**（直接决定 Agent 行为） |
| F4 | 宿主：worker 精简系统提示 | 31 worker / 1,063 步的固定基数 62.2M token；省 **33.7M** | 短任务不开 worker（用户操作层面立即可做） |
| F5 | 记忆系统：openviking 注入改为会话首条一次 + 目录清单索引化 | 当前留存约 **23.75M token**（cacheRead 6.13%） | 预期省 15–24M |
| F6 | 宿主：compaction 按 cacheRead 阈值触发（如 >200K）；重试策略遵循 `providerRetryAfterMs`（`llm/retry`） | 每次压缩省约 250K/步 cacheRead；消除 1.2–1.4 s 后即重试再 429 | 宿主 `llm/retry` 当前为 500 ms 起、上限 10 s |

---

## 明确不做（避免在噪音上花时间）

| 项 | 不做的理由 |
|---|---|
| 紧凑序列化作为主要省 token 手段 | 实测去缩进与换行只省 **4.9%**（6.419 → 6.106 MB） |
| 收藏夹自动同步优化 | 每周期约 0.4 s CPU + 38 次文件写；48 周期/天 ≈ 19 s/天 |
| `watch-state.json` 写放大 | 单轮约 360 KB，相对 8 分钟预算可忽略 |
| Markdown 导出改造 | `store.js:911 refreshStoredMarkdown` 已按内容比对重写 |
| 从缓存键中移除 `provider/model` | 违反「换模型就是换输出」的用户意图，触碰输出效果不变底线 |
| `materialHash` 只保留 Top-N 截断 | 会让「新增评论/弹幕」漏掉重做，改变重做语义 |
| 一次性替换哈希算法不做迁移 | 存量 300 条评估记录同时失效引发重算潮，短期更费 token |
| 超限返回错误码 | 诱发 Agent 反复换工具拉取（N+1 放大），加剧上下文负担 |
| 语义相似缓存 / 引入 Redis、BullMQ、GPTCache 服务 | 破坏证据可溯源 / 违反本地单进程部署约束 |

---

## 并行排期与总账（v2.1 新增）

**轨道划分**（消除初版「图里串行、文字说并行」的矛盾）：

```
轨道 0（当天）：S0 全部（A1–A7，含独立测试 profile 与度量脚本）
轨道 A（插件侧，不改 Agent 可见结构）：B0 → B1 → B2 → B4 ； C1 → C2 → C3 → C4
轨道 B（返回契约，与轨道 A 并行）：D1 → D2 →（D3/D4/D5/D6 并行）→ D7/D8
轨道 C（依赖 A+B 汇合）：E1–E4（S4） ； F1 队列（S5-A，依赖 A+B 汇合）
轨道 D（外部依赖，并行等反馈）：F2 之外的宿主/记忆需求（F3–F6），只提需求不承诺排期
```

| 维度 | 估算 | 说明 |
|---|---|---|
| 插件仓库内工作量 | 约 **30–42 人日**（S1 约 5–7、S2 约 4–5、S3 约 8–11、S4 约 8–12、S5-A 约 5–7） | 单人串行约 6–8 周；按轨道 A/B 并行、C 随后，理想压到 **3.5–5 周**（含测试与对照实验） |
| 外部依赖工作量 | 不计入上述 | F3–F6 需宿主/记忆系统排期 |
| **目标总账（插件侧可交付部分）** | ① 插件侧模型 token：1213 次 / 30.2M 中冗余成功调用部分削减 **8–14M**，冗余等待削减 **7.21 h**；② 快照重复下载 **~1.04 GB → ~0**，重复抓取大幅下降；③ S3 上下文直接瘦身 **15–40M cacheRead** | 这三项**不依赖减少步数即可成立**，是最可靠的下限 |
| **乐观总目标（需 S5-A 队列把计费步压到 <900）** | 宿主总 token 394M → **约 120–140M**（静态与累积上下文随步数同步下降） | **前提**：计费步 <900、单步阻塞低于缓存 TTL；做不到步数下降就达不到这个数字，不能把责任算在 S3 身上 |

## 验收实验设计（每个轨道独立验收）

- **样本**：2 个收藏夹各 25–40 条视频，随机分为对照组与实验组，**同一模型与同一 tier**；跑在独立测试 profile（A6）。
- **「输出效果等价」判定**：① 模板必需字段齐备率 100%；② 每条 claim 至少 1 条可回映到字幕/评论原文；③ web 档注意事项含联网核对结论的比例与对照组一致；④ 收藏夹归属正确率 100%；⑤ **显式重做请求后产出的笔记确实被重新生成**（验证穿透规则，v2.1 新增）；⑥ 人工盲评 10 篇判定无明显质量下降。
- **度量口径（v2.1 强调）**：P1/S3 类改造的收益**只看上下文实际的 `tool/result` 字节与 token**，绝不拿插件返回体大小来充当收益；同时记录 `inspect` 调用次数。
- **统计**：token/计费步、未缓存 input、截断次数、阻塞时长、每篇墙钟、失败率；两组各跑 2 轮取中位数。

## 版本号建议与发布流程

| 阶段 | 建议版本 | 理由 |
|---|---|---|
| S1 + S2 | `0.14.7`（patch） | 指纹与缓存修复（保留 `provider/model`、穿透规则后对外行为兼容） |
| S3 | `0.15.0`（minor） | `list_notes` filter 生效、返回体结构变化属用户可见变更 |
| S4 | `0.15.1`（patch） | 成文链路内部优化（若 E1 过门禁后才发布） |
| S5-A | `0.16.0`（minor） | 新增后台作业队列与批量计划接口 |

发布流程：改代码 → `verify.mjs` 全绿 + `typecheck` → 打 tgz → **装独立测试 profile（A6）** → 小收藏夹对照跑 → 用户确认后装入生产 profile（在维护窗口重启） → 备份 `local/` 与元数据 → 升版本号 + 写 CHANGELOG（时间精确到分）→ 提交。**前置**：先把 `package.json` 的 `version` 从 `0.14.0` 对齐到 `0.14.6`。
