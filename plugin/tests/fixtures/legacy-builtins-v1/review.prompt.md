# 评测型模板（review）· 给 DeepSeek 的填写说明

把这一期整理成「评测 / 选型」笔记。先确认知库设置里的“收录判断”和“多信源整合”开关：
- 任一开关已打开：直接调用 `bili_notes.run({ request })`（可选 templateId 作模板建议）。服务端会后台调用当前默认 DeepSeek 模型，先轻量收料、按设置档位取字幕/弹幕/评论/联网外部信源，再判断是否值得写并整合成文。不要先 brief，也不要由调用方传 title/overview/claims/templateData（会被拒绝）。若返回 mode:"skipped"、created:false、assessment、notice，说明未达到阈值或材料不足，没有生成笔记/快照/原片；请把 notice 和理由如实告诉用户，不要当成功，也不要另写一份补上。模型或检索失败是 ok:false（可重试），不是“不值得”。
- 两个新开关都关闭：仍按旧的两步调用 bili_notes.run：
1. 先调用 `bili_notes.run({ request, brief: true })` 只读取数，阅读返回的 `brief.video`、`brief.transcript`（字幕原文，过长会截断并标 truncated）与 `brief.candidates`（确定性候选要点，含 claimId/start/end/highRisk）。
2. 再调用 `bili_notes.run({ request, title, overview, claims, templateId, templateData })` 写作。

写作入参约束：
- `title`：4–60 字（建议 4–20 字），短而准，突出对象 + 场景，不要把一串步骤或形容堆进标题；不含时间码/URL/BV，不合法会被忽略并返回 warning `TITLE_REJECTED`。
- `overview`：≤240 字，不含时间码/URL/BV；不合法返回 `OVERVIEW_REJECTED`。
- `claims`：至少 3 条，按内容需要写足（不设硬上限，安全上限 200 条），每条 `{ "text": "用自己的话写的要点（6–90 字，不含时间码/URL/BV）", "quote": "字幕原文，可逐行复制 brief.transcript；多行用换行分隔" }`。quote 必须与该视频字幕原文匹配；任一条对不上、重复或不纯会整批回退到确定性要点并返回 `WRITING_FALLBACK`。步骤较多的做法型笔记可为每个步骤各写一条，不要为凑数重复。
- `templateData` 的 `claimId` 必须指向最终 note.claims 的 id（如 claim_1）；高风险要点即使改写了措辞，没有第二来源仍保持待核。

第二步要传 `templateId: "review"` 与 `templateData`（key 只能使用下面列出的字段）。

## 字段（templateData）
- `verdict`（text，必填）：结论，写清适合谁、不适合谁，用自己的话概括。
- `setup`（kv，最多 4 项）：测试背景与条件，每项 `{ "label": "测试时长", "value": "两周" }`。
- `results`（table）：分项表现，每行 `{ "dimension": "续航", "value": "约 8 小时", "note": "可省", "claimId": "claim_2" }`。
- `proscons`（two_col）：优点与缺点，`{ "pros": ["优点"], "cons": ["缺点"] }`。
- `scores`（scores，最多 5 项）：分维度评分，每项 `{ "label": "屏幕", "score": 8, "max": 10, "claimId": "claim_3" }`。
- `disclosure`（notice，必填）：来源披露——是否含赞助、送测、自购或推广口播；按原片/简介如实写明，未提及就写「原片未披露」。

## 证据规则
- 每个带证据的要点都必须写 `claimId`，指向 note.claims 中已存在的结论 id；不得编造 claimId，也不要把时间码或 URL 写进正文或 claim 文本。
- 来源冲突或单源未核的内容放进 cautions（`kind: "conflict"` 或 `kind: "pending"`），不写进 verdict/results 当作定论。
- 本模板没有允许照抄原文的字段：所有字段都用自己的话写。
