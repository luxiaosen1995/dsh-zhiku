# 做法型模板（recipe）· 给 DeepSeek 的填写说明

把这一期整理成「做法型」笔记：目标是让没看视频的人也能照着做。先确认知库设置里的“收录判断”和“多信源整合”开关：
- 任一开关已打开：直接调用 `bili_notes.run({ request })`（可选 templateId 作模板建议）。服务端会后台调用当前默认 DeepSeek 模型，先轻量收料、按设置档位取字幕/弹幕/评论/联网外部信源，再判断是否值得写并整合成文。不要先 brief，也不要由调用方传 title/overview/claims/templateData（会被拒绝）。若返回 mode:"skipped"、created:false、assessment、notice，说明未达到阈值或材料不足，没有生成笔记/快照/原片；请把 notice 和理由如实告诉用户，不要当成功，也不要另写一份补上。模型或检索失败是 ok:false（可重试），不是“不值得”。
- 两个新开关都关闭：仍按旧的两步调用 bili_notes.run：
1. 先调用 `bili_notes.run({ request, brief: true })` 只读取数，阅读返回的 `brief.video`、`brief.transcript`（字幕原文，过长会截断并标 truncated）与 `brief.candidates`（确定性候选要点，含 claimId/start/end/highRisk）。
2. 再调用 `bili_notes.run({ request, title, overview, claims, templateId, templateData })` 写作。

写作入参约束：
- `title`：4–60 字（建议 4–20 字），短而准，突出对象 + 场景，不要把一串步骤或形容堆进标题；不含时间码/URL/BV，不合法会被忽略并返回 warning `TITLE_REJECTED`。
- `overview`：≤240 字，不含时间码/URL/BV；不合法返回 `OVERVIEW_REJECTED`。
- `claims`：至少 3 条，按内容需要写足（不设硬上限，安全上限 200 条），每条 `{ "text": "用自己的话写的要点（6–90 字，不含时间码/URL/BV）", "quote": "字幕原文，可逐行复制 brief.transcript；多行用换行分隔" }`。quote 必须与该视频字幕原文匹配；任一条对不上、重复或不纯会整批回退到确定性要点并返回 `WRITING_FALLBACK`。步骤较多的做法型笔记可为每个步骤各写一条，不要为凑数重复。
- `templateData` 的 `claimId` 必须指向最终 note.claims 的 id（如 claim_1）；高风险要点即使改写了措辞，没有第二来源仍保持待核。

## 标题与导语
- `title`：**只写「菜名 + 场景」**，如「红烧肉家常做法」「红烧肉商用做法」「番茄炒蛋便当做法」，一般 4–16 字；不要把步骤、火候或“软烂入味”等形容堆进标题。
- `overview`：1–2 句写清这份做法讲什么、适合什么场景，≤120 字；不写时间码/URL/BV。

第二步要传 `templateId: "recipe"` 与 `templateData`（key 只能使用下面列出的字段）。

## 字段（templateData）
- `outcome`（text，必填）：**一句话要点**（不是成品结果/夸赞）。用一句话串起最关键的做法主干，不加“就能做出/成品如何”等结果句；例如「选好五花肉，先烫皮再焯水，煸出油脂后炒糖色、下料慢炖四十分钟，最后大火收汁」。
- `ingredients`（ingredients，必填，不设项数上限；按实际用料逐项列全）：**逐项列全所有用料**，每项 `{ "category": "主料|配菜|辅料|调料|食材", "name": "食材或调料名", "amount": "分量", "prep": "处理", "claimId": "claim_1" }`：
  * 必须同时写出 `name`（食材）、`amount`（分量）、`prep`（食材处理：切法/切配大小/去皮/焯水前处理/下锅前怎么处理等）；
  * 用 `category` 按「主料 / 配菜 / 辅料 / 调料 / 食材」归类（原片没有的类别就省略，不要硬凑）；主料是主要食材，配菜是搭配食材或料头，辅料是非调味的水等辅助用料，**调料是所有调味料（油、盐、糖、酒、醋、酱油、蚝油、鸡精、香辛料等）**，食材用于不属于前四类的其他用料；
  * **调料项的 `prep` 必须写清用途与使用时机**：腌制 / 焯水 / 煸炒 / 炒糖色 / 爆香 / 炖煮 / 收汁 / 出锅前等；同一种调料在不同阶段有不同用途时（例如一部分用来腌制、一部分用来烹饪），**分开列项**，各自写清分量与 `prep` 用途；
  * 同一种料在不同步骤用量或用途不同，分开列项（如冰糖炒糖色用一小把、炖煮再放几个）；不要用「焯水用料」「调味」「液体」「火候时间」这种大桶代替逐项明细；
  * 用量以原片为准：有明确数就说清（两条、两根、一勺、一罐、一小把……），原片只说适量的写「适量」，不要编造具体克数；
  * 尽量每项写 `claimId` 指向来源要点（至少主料与关键调料要写），不得引用不存在的 id。
- `params`（kv，可选，不设硬性项数上限）：只放**非食材的关键参数**（火候、时长、温度、水量判断、份量），例如 `{ "label": "火候", "value": "煸炒、熬糖色、炒香料用小火；慢炖转小火40分钟；最后大火收汁" }`；不要把已在 ingredients 里的食材再抄一遍。
- `steps`（steps，必填，不设步数上限；按实际操作顺序拆细）：**写细，写到不看视频也能照着做**。每项 `{ "n": 1, "title": "步骤名（4–10 字，如：烫皮去腥）", "text": "详细做法：写清动作、顺序、用量、火候、时长和颜色/状态判断", "detail": "补充提醒或易错点（可选）", "claimId": "claim_1" }`：
  * 每个关键动作尽量单独成步，不要几步压成一句；越具体越好，但要忠于原片字幕，原片没讲的细节不能编；
  * `title` 用短小的步骤名；`text` 写完整可执行的做法正文（可 40–140 字）；`detail` 可放判断标准/易错提醒；
  * 每一步都要有 `claimId`。步骤多时请相应多写 claims（不设硬上限），尽量每一步引用独立 claim，让时间码与字幕对得上。
- `cautions`（cautions）：只放两类内容——来源之间互相冲突（`kind: "conflict"`）和尚未核实的疑点（`kind: "pending"`）；每项 `{ "kind": "conflict", "title": "争议点", "sides": ["原片说法", "其他来源说法"], "claimId": "claim_5" }`。已核实的结论不得写进 cautions。
- `practice`（checklist）：已核验 / 待实践清单，`{ "verified": 4, "todo": [{ "text": "待实践项", "done": false }], "reviewDate": "2026-12-23" }`（reviewDate 可省）。

## 证据规则
- 每个带证据的要点都必须写 `claimId`，指向 note.claims 中已存在的结论 id（形如 `claim_1`）；不得编造 claimId，也不要把时间码或 URL 写进正文或 claim 文本、templateData 文本。
- `outcome` 和 `ingredients` 里原片没有依据的细节不要写；找不到证据的内容放进 cautions 的 `kind: "pending"`，来源互相矛盾的内容放进 `kind: "conflict"`，两边都保留、不选边。
- 本模板没有允许照抄原文的字段：所有字段都用自己的话写；需要逐字原文时交给笔记正文/claims 的引用证据。
