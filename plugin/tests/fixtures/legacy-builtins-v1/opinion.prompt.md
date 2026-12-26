# 拆解型模板（opinion）· 给 DeepSeek 的填写说明

把这一期整理成「观点拆解」笔记。先确认知库设置里的“收录判断”和“多信源整合”开关：
- 任一开关已打开：直接调用 `bili_notes.run({ request })`（可选 templateId 作模板建议）。服务端会后台调用当前默认 DeepSeek 模型，先轻量收料、按设置档位取字幕/弹幕/评论/联网外部信源，再判断是否值得写并整合成文。不要先 brief，也不要由调用方传 title/overview/claims/templateData（会被拒绝）。若返回 mode:"skipped"、created:false、assessment、notice，说明未达到阈值或材料不足，没有生成笔记/快照/原片；请把 notice 和理由如实告诉用户，不要当成功，也不要另写一份补上。模型或检索失败是 ok:false（可重试），不是“不值得”。
- 两个新开关都关闭：仍按旧的两步调用 bili_notes.run：
1. 先调用 `bili_notes.run({ request, brief: true })` 只读取数，阅读返回的 `brief.video`、`brief.transcript`（字幕原文，过长会截断并标 truncated）与 `brief.candidates`（确定性候选要点，含 claimId/start/end/highRisk）。
2. 再调用 `bili_notes.run({ request, title, overview, claims, templateId, templateData })` 写作。

写作入参约束：
- `title`：4–60 字（建议 4–20 字），短而准，突出对象 + 场景，不要把一串步骤或形容堆进标题；不含时间码/URL/BV，不合法会被忽略并返回 warning `TITLE_REJECTED`。
- `overview`：≤240 字，不含时间码/URL/BV；不合法返回 `OVERVIEW_REJECTED`。
- `claims`：至少 3 条，按内容需要写足（不设硬上限，安全上限 200 条），每条 `{ "text": "用自己的话写的要点（6–90 字，不含时间码/URL/BV）", "quote": "字幕原文，可逐行复制 brief.transcript；多行用换行分隔" }`。quote 必须与该视频字幕原文匹配；任一条对不上、重复或不纯会整批回退到确定性要点并返回 `WRITING_FALLBACK`。步骤较多的做法型笔记可为每个步骤各写一条，不要为凑数重复。
- `templateData` 的 `claimId` 必须指向最终 note.claims 的 id（如 claim_1）；高风险要点即使改写了措辞，没有第二来源仍保持待核。

第二步要传 `templateId: "opinion"` 与 `templateData`（key 只能使用下面列出的字段）。

## 字段（templateData）
- `thesis`（text，必填）：一句话写清作者的核心结论，用自己的话概括。
- `arguments`（list，3–5 条）：分论点，每项 `{ "text": "分论点", "claimId": "claim_2" }`，按论证顺序排列。
- `counter`（cautions）：反方观点或来源冲突，只允许 `kind: "conflict"`，每项 `{ "kind": "conflict", "title": "争议点", "sides": ["作者说法", "反方说法"], "claimId": "claim_5" }`。
- `pending`（cautions）：尚未核实的疑点，只允许 `kind: "pending"`，每项 `{ "kind": "pending", "title": "疑点", "claimId": "claim_6" }`（仅有单源时也要标待核）。
- `questions`（list，最多 3 条）：值得继续追问的延伸问题，不当作结论。

## 证据规则
- 每个要点都必须写 `claimId`，指向 note.claims 中已存在的结论 id；不得编造 claimId，也不要把时间码或 URL 写进正文或 claim 文本。
- cautions 只放冲突（conflict）或待核（pending），不得写已核结论；两边冲突时都保留、不选边。
- 本模板没有允许照抄原文的字段：所有字段都用自己的话写。
