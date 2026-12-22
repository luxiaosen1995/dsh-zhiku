# 做法型模板（recipe）· 给 DeepSeek 的填写说明

先读原视频字幕、弹幕、评论与简介，再把这一期整理成「做法型」笔记。生成笔记 JSON 时，除原有字段（title、body、claims、anchors、pending 等）外，必须额外输出：

- `templateId`: `"recipe"`
- `templateData`: 对象，key 只能使用下面列出的字段。

## 字段（templateData）
- `outcome`（text，必填）：一句话写清结果或最关键的做法判断，用自己的话概括。
- `params`（kv，最多 6 项）：用料与关键参数，每项 `{ "label": "主料", "value": "带皮鸡腿肉 · 2 cm 见方" }`。
- `steps`（steps，必填，最多 9 步）：按顺序的步骤，每项 `{ "n": 1, "text": "步骤要点", "detail": "可省的补充", "claimId": "claim_1" }`。
- `cautions`（cautions）：只放两类内容——来源之间互相冲突（`kind: "conflict"`）和尚未核实的疑点（`kind: "pending"`）；每项 `{ "kind": "conflict", "title": "争议点", "sides": ["原片说法", "其他来源说法"], "claimId": "claim_5" }`。已核实的结论不得写进 cautions。
- `practice`（checklist）：已核验 / 待实践清单，`{ "verified": 4, "todo": [{ "text": "待实践项", "done": false }], "reviewDate": "2026-12-23" }`（reviewDate 可省）。

## 证据规则
- 每个带证据的要点都必须写 `claimId`，指向 note.claims 中已存在的结论 id（形如 `claim_1`）；不得编造 claimId，也不要把时间码或 URL 写进正文或 claim 文本。
- 找不到证据的内容放进 cautions 的 `kind: "pending"`；来源互相矛盾的内容放进 `kind: "conflict"`，两边都保留、不选边。
- 本模板没有允许照抄原文的字段：所有字段都用自己的话写；需要逐字原文时交给笔记正文/claims 的引用证据。
