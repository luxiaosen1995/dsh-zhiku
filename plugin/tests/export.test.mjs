import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  exportFileName,
  markdownToSafeHtml,
  renderNoteHtml,
  renderNoteMarkdown,
} from '../src/note-export.js'

function recipeNote() {
  return {
    schemaVersion: 2,
    id: 'note_export_demo',
    title: '红烧肉家常做法',
    template: 'recipe',
    templateId: 'recipe',
    overview: '用冰糖炒糖色，慢炖四十分钟再收汁。',
    body: '选分层明显的下五花肉，切成大小均匀的块。[1]',
    source: {
      bvid: 'BV1cZWu6ZENJ', aid: 1, cid: 2,
      url: 'https://www.bilibili.com/video/BV1cZWu6ZENJ',
      title: '红烧肉教程', owner: '测试UP', durationSec: 507,
      fetchedAt: '2026-12-19T00:00:00.000Z', provenance: 'ai',
    },
    claims: [
      { id: 'claim_1', text: '要选分层明显的下五花肉。[1]', cite: [1], anchors: ['anchor_1'], unresolved: false },
      { id: 'claim_2', text: '冰糖先炒糖色再下肉。[2]', cite: [2], anchors: ['anchor_2'], unresolved: true },
    ],
    anchors: [],
    templateData: {
      outcome: '选好五花肉，先烫皮再焯水，煸出油脂后炒糖色、慢炖四十分钟，最后大火收汁。',
      ingredients: [
        { category: '主料', name: '五花肉', amount: '两条', prep: '切块', claimId: 'claim_1' },
        { category: '调料', name: '冰糖', amount: '一小把', prep: '炒糖色用', claimId: 'claim_2' },
      ],
      params: [{ label: '火候', value: '慢炖小火四十分钟' }],
      steps: [
        { n: 1, title: '烫皮去腥', text: '猪皮朝下烫到微黄，再刮洗干净。', detail: '别烫糊。', claimId: 'claim_1' },
        { n: 2, title: '炒糖色', text: '小火把冰糖炒到枣红色。', claimId: 'claim_2' },
      ],
      cautions: [{ kind: 'pending', title: '糖量待核', sides: ['原片说一小把', '其他来源说两勺'], claimId: 'claim_2' }],
      practice: { verified: 2, todo: [{ text: '试做一次', done: false }], reviewDate: '2026-12-26' },
      customField: '自定义字段也不能丢',
    },
    pending: [{ text: '冰糖用量待核', reason: 'NO_SECOND_SOURCE' }],
    divergence: [],
    sources: [{ level: 'third_party', title: '参考文', url: 'https://example.com/a' }],
    quality: {},
  }
}

test('full recipe export includes steps, ingredients, params, cautions and practice', () => {
  const markdown = renderNoteMarkdown(recipeNote())
  assert.ok(markdown.includes('# 红烧肉家常做法'))
  assert.ok(markdown.includes('## 一句话要点'))
  assert.ok(markdown.includes('选好五花肉'))
  assert.ok(markdown.includes('## 用料'))
  assert.ok(markdown.includes('| 类别 | 食材 | 分量 | 处理 |'))
  assert.ok(markdown.includes('| 主料 | 五花肉 [1] | 两条 | 切块 |'))
  assert.ok(markdown.includes('| 调料 | 冰糖 [2] | 一小把 | 炒糖色用 |'))
  assert.ok(markdown.includes('## 关键参数'))
  assert.ok(markdown.includes('火候'))
  assert.ok(markdown.includes('## 步骤'))
  assert.ok(markdown.includes('1. **烫皮去腥** — 猪皮朝下烫到微黄，再刮洗干净。 [1]'))
  assert.ok(markdown.includes('   - 提醒：别烫糊。'))
  assert.ok(markdown.includes('2. **炒糖色** — 小火把冰糖炒到枣红色。 [2]'))
  assert.ok(markdown.includes('## 注意事项'))
  assert.ok(markdown.includes('**待核 · 糖量待核**'))
  assert.ok(markdown.includes('## 已核验 · 待实践'))
  assert.ok(markdown.includes('- [ ] 试做一次'))
  assert.ok(markdown.includes('## 结论'))
  assert.ok(markdown.includes('冰糖用量待核'))
  assert.ok(markdown.includes('## 来源'))
  assert.ok(markdown.includes('自定义字段也不能丢'), 'custom templateData keys are kept')
})

test('legacy generic note keeps its shape and overview is not duplicated', () => {
  const note = {
    title: '旧笔记', body: '正文一句。', source: {},
    claims: [{ text: '要点一', unresolved: false }], pending: [], divergence: [], sources: [],
    overview: '这是导语。',
  }
  const markdown = renderNoteMarkdown(note)
  assert.ok(markdown.startsWith('# 旧笔记'))
  assert.ok(markdown.includes('正文一句。'))
  assert.ok(markdown.includes('这是导语。'))
  assert.ok(markdown.includes('## 结论'))
  assert.ok(markdown.includes('## 待核') === false)
  assert.equal(markdown.split('这是导语。').length - 1, 1)
})

test('HTML export is offline, self-contained and escapes untrusted text', () => {
  const note = recipeNote()
  note.title = '标题<img src=x onerror=alert(1)>'
  note.templateData.outcome = '**不是粗体** <script>alert(1)</script>'
  const html = renderNoteHtml(note)
  assert.ok(html.startsWith('<!doctype html>'))
  assert.ok(html.includes('<meta charset="utf-8">'))
  assert.ok(html.includes('<style>'))
  assert.ok(html.includes('</html>'))
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'))
  assert.equal(/<script[\s>]/i.test(html), false)
  assert.equal(/<img\b/i.test(html), false)
  assert.ok(html.includes('<table>'))
  assert.ok(html.includes('<h2>用料</h2>'))
  assert.equal(html.includes('https://cdn'), false)
  assert.ok(html.includes('<strong>不是粗体</strong>'))
})

test('markdownToSafeHtml renders the export subset safely', () => {
  const html = markdownToSafeHtml('## 标题\n\n- 一 **重点**\n- 二\n\n| A | B |\n|---|---|\n| x | y |\n\n> 引用 `code`')
  assert.ok(html.includes('<h2>标题</h2>'))
  assert.ok(html.includes('<ul>'))
  assert.ok(html.includes('<strong>重点</strong>'))
  assert.ok(html.includes('<table>'))
  assert.ok(html.includes('<blockquote>'))
  assert.ok(html.includes('<code>code</code>'))
  assert.equal(markdownToSafeHtml('<b>raw</b>').includes('<b>'), false)
})

test('exportFileName sanitizes path and reserved characters', () => {
  assert.equal(exportFileName({ title: 'a/b:c*?"<>|d' }), 'a b c d.md')
  assert.equal(exportFileName({ title: '  ..  ' }), 'zhiku-note.md')
  assert.equal(exportFileName({ title: '' }, 'html'), 'zhiku-note.html')
  assert.equal(exportFileName({ title: '红烧肉'.repeat(50) }).length <= 83, true)
})

function structuredExportNote(templateId, templateData) {
  const note = recipeNote()
  note.id = 'note_export_' + templateId
  note.title = '导出的 ' + templateId + ' 笔记'
  note.template = templateId
  note.templateId = templateId
  note.templateData = templateData
  return note
}

test('tutorial export keeps the exact action, expected result and pitfall detail, not just an outline', () => {
  const markdown = renderNoteMarkdown(structuredExportNote('tutorial', {
    outcome: '先本地构建，再把 dist 上传 Pages，最后绑定域名。',
    prerequisites: [{ text: 'Cloudflare 账号', detail: '用来托管 Pages 项目，一个邮箱就能注册。', claimId: 'claim_1' }],
    principles: [{ text: '先跑通再构建，配置错误会提前暴露', detail: '开发服务器只用于预览，构建产物才是要上传的文件。', claimId: 'claim_2' }],
    params: [{ label: '构建命令', value: 'npm run build' }],
    steps: [{ n: 1, title: '本地构建静态文件', text: '在项目目录运行 npm run build，等待生成 dist 目录。', detail: '应当能看到 dist 目录；上传时选它而不是源码根目录。', claimId: 'claim_1' }],
    pitfalls: [{ text: '上传时选 dist 目录，不要选源码根目录', detail: '选错会把源码传上去，网站打不开。', claimId: 'claim_2' }],
    practice: { todo: [{ text: '确认本地已经生成 dist 目录', done: false }] },
    questions: ['审核被拒以后怎么重新提交？'],
  }))
  assert.ok(markdown.includes('## 一句话要点'))
  assert.ok(markdown.includes('## 开始前的准备'))
  assert.ok(markdown.includes('- Cloudflare 账号：用来托管 Pages 项目，一个邮箱就能注册。'))
  assert.ok(markdown.includes('## 原理与关键判断'))
  assert.ok(markdown.includes('先跑通再构建，配置错误会提前暴露：开发服务器只用于预览，构建产物才是要上传的文件。'), 'principle explanation is not dropped')
  assert.ok(markdown.includes('## 关键参数与规格'))
  assert.ok(markdown.includes('## 操作步骤'))
  assert.ok(markdown.includes('在项目目录运行 npm run build，等待生成 dist 目录。'), 'action text is kept')
  assert.ok(markdown.includes('应当能看到 dist 目录；上传时选它而不是源码根目录。'), 'expected result is kept')
  assert.ok(markdown.includes('## 避坑与提醒'))
  assert.ok(markdown.includes('上传时选 dist 目录，不要选源码根目录：选错会把源码传上去，网站打不开。'), 'pitfall warning and detail are kept')
  assert.ok(markdown.includes('## 延伸问题'))
})

test('opinion and experience exports keep background/argument/lesson detail', () => {
  const opinion = renderNoteMarkdown(structuredExportNote('opinion', {
    thesis: '静态博客可以零成本托管，但前提是内容够多。',
    background: '很多人想用最低成本做一个能变现的个人站点。',
    arguments: [{ text: '静态博客可以零成本托管', detail: '因为 Pages 直接托管构建后的文件，不需要自己的服务器。', claimId: 'claim_1' }],
    boundaries: [{ text: '结论依赖内容量和审核规则', detail: '文章太少可能审核不过。', claimId: 'claim_2' }],
    questions: ['流量主要从哪里来？'],
  }))
  assert.ok(opinion.includes('很多人想用最低成本做一个能变现的个人站点。'), 'background is exported')
  assert.ok(opinion.includes('静态博客可以零成本托管：因为 Pages 直接托管构建后的文件，不需要自己的服务器。'), 'argument keeps its reasoning detail')
  assert.ok(opinion.includes('结论依赖内容量和审核规则：文章太少可能审核不过。'), 'boundary keeps its explanation')
  assert.ok(opinion.includes('流量主要从哪里来？'))
  const experience = renderNoteMarkdown(structuredExportNote('experience', {
    outcome: '先改菜单结构，再做人效和营销。',
    background: '大哥投 70 万开烤肉店，开业后每月亏损六千。',
    approach: [{ text: '重做菜单结构', detail: '把低毛利菜品从主推位置撤下，换成高毛利的套餐。', claimId: 'claim_1' }],
    decisions: [{ text: '先削减菜单而不是先裁员', detail: '因为当时缺的是转化率而不是人手。', claimId: 'claim_1' }],
    results: [{ text: '三个月后月利润约 10 万元（据作者称）', detail: '来自连麦自述，未经独立核实。', claimId: 'claim_2' }],
    pitfalls: [{ text: '只做营销不改毛利结构，订单越多亏得越快', detail: '打折后营业额上去了，但利润没改善。', claimId: 'claim_1' }],
    lessons: [{ text: '先看毛利结构，再谈营销', detail: '适用于堂食小店，不适用于已有高毛利产品的情况。', claimId: 'claim_1' }],
  }))
  assert.ok(experience.includes('## 一句话要点'))
  assert.ok(experience.includes('大哥投 70 万开烤肉店，开业后每月亏损六千。'), 'background is exported')
  assert.ok(experience.includes('重做菜单结构：把低毛利菜品从主推位置撤下，换成高毛利的套餐。'), 'approach detail is kept')
  assert.ok(experience.includes('先削减菜单而不是先裁员：因为当时缺的是转化率而不是人手。'), 'decision rationale is kept')
  assert.ok(experience.includes('只做营销不改毛利结构，订单越多亏得越快：打折后营业额上去了，但利润没改善。'), 'pitfall detail is kept')
  assert.ok(experience.includes('先看毛利结构，再谈营销：适用于堂食小店，不适用于已有高毛利产品的情况。'), 'lesson boundary is kept')
})

test('review export keeps pros, cons and their detail; cornell/timeline exports keep their long sections', () => {
  const review = renderNoteMarkdown(structuredExportNote('review', {
    verdict: '只做轻办公可以买，长时间打游戏建议跳过。',
    setup: [{ label: '测试时长', value: '连续使用两周' }],
    results: [{ dimension: '续航', value: '约 8 小时', note: '屏幕亮度 150 尼特、文档办公场景', claimId: 'claim_1' }],
    proscons: { pros: ['续航长：实测 8 小时，出差一天不用带充电器'], cons: ['高负载下风扇噪音明显：编译项目时接近 48 分贝'] },
    scores: [{ label: '续航', score: 8, max: 10, claimId: 'claim_1' }],
    alternatives: [{ text: '上一代产品', detail: '便宜一千元，但续航少两小时；适合只插电使用的人。', claimId: 'claim_2' }],
    disclosure: '原片未披露',
  }))
  assert.ok(review.includes('**优点 / 正方**'), 'pros group has its own heading')
  assert.ok(review.includes('- 续航长：实测 8 小时，出差一天不用带充电器'), 'pros with {pros,cons} keys are exported')
  assert.ok(review.includes('**缺点 / 反方**'))
  assert.ok(review.includes('- 高负载下风扇噪音明显：编译项目时接近 48 分贝'), 'cons with {pros,cons} keys are exported')
  assert.ok(review.includes('| 续航 | 约 8 小时 | 屏幕亮度 150 尼特、文档办公场景 [1] |'), 'result note is kept in the table')
  assert.ok(review.includes('上一代产品：便宜一千元，但续航少两小时；适合只插电使用的人。'))
  assert.ok(review.includes('原片未披露'))
  const cornell = renderNoteMarkdown(structuredExportNote('cornell', {
    cues: [{ text: '为什么第二次油炸能更脆？', detail: '对应「复炸的目的」这一段', claimId: 'claim_1' }],
    notes: [{ text: '复炸的目的', detail: '第二次油炸把外壳里的水分赶出去，颜色只是判断信号。', claimId: 'claim_1' }],
    summary: '这期讲的是复炸脱水的原理。',
    excerpts: [{ text: '第二次下锅不是上色，是脱水。', detail: '全篇最核心的一句。', claimId: 'claim_1' }],
    terms: [{ label: '复炸', value: '再次下高温油炸，让外壳水分蒸发。' }],
    doubts: ['食材含水量不同，油温差多少？'],
    action: { todo: [{ text: '按气泡变化判断复炸时机', done: false }], reviewDate: '2026-12-30' },
  }))
  assert.ok(cornell.includes('- 为什么第二次油炸能更脆？ 对应「复炸的目的」这一段'), 'cue detail kept; a question mark is not followed by a second colon')
  assert.ok(cornell.includes('- 复炸的目的：第二次油炸把外壳里的水分赶出去，颜色只是判断信号。'), 'note detail kept')
  assert.ok(cornell.includes('> 第二次下锅不是上色，是脱水。 — 全篇最核心的一句。'), 'excerpt keeps its note')
  assert.ok(cornell.includes('- **复炸**：再次下高温油炸，让外壳水分蒸发。'), 'terms are exported')
  assert.ok(cornell.includes('食材含水量不同，油温差多少？'), 'doubts are exported')
  assert.ok(cornell.includes('复习日：2026-12-30'))
  const timeline = renderNoteMarkdown(structuredExportNote('timeline', {
    guest: [{ label: '嘉宾', value: '张三 · 十年后端工程师' }],
    summary: '这期从个人经历聊到 Agent 工具对后端工作的影响。',
    moments: [{ text: '开场：为什么从手写脚本转向 Agent', detail: '张三说自己最烦重复的发布流程。', claimId: 'claim_1' }],
    quotes: [{ text: '不是让 AI 替你思考，而是让它替你做你已经想明白的事。', detail: '聊到工作边界时说的。', claimId: 'claim_2' }],
    takeaways: [{ text: '先把流程拆到可验证的小步', detail: '依据是发布脚本案例；适合重复性高的工程任务。', claimId: 'claim_1' }],
    links: [{ text: '任务编排工具', detail: '张三提到的开源项目' }],
  }))
  assert.ok(timeline.includes('- 开场：为什么从手写脚本转向 Agent：张三说自己最烦重复的发布流程。'))
  assert.ok(timeline.includes('> 不是让 AI 替你思考，而是让它替你做你已经想明白的事。 — 聊到工作边界时说的。'))
  assert.ok(timeline.includes('- 先把流程拆到可验证的小步：依据是发布脚本案例；适合重复性高的工程任务。'), 'takeaway detail kept')
  assert.ok(timeline.includes('- 任务编排工具：张三提到的开源项目'), 'timeline link keeps its description')
})

test('steps export puts the primary source and original links after the prose, not inside the sentence', () => {
  const note = recipeNote()
  note.title = '水煮蛋与多来源对照'
  note.claims = [
    { id: 'claim_1', text: '水开后下蛋，火候以原片演示为准。', cite: [1], anchors: ['anchor_1'], references: ['ref_1'], unresolved: false },
    { id: 'claim_2', text: '原片演示约七分钟，评论与网页给出不同时间。', cite: [2], anchors: ['anchor_2'], references: ['ref_2', 'ref_1'], unresolved: false },
  ]
  note.anchors = [
    { id: 'anchor_1', kind: 'subtitle', start: 42, sourceLevel: 'original', provenance: 'human', sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?t=42' },
    { id: 'anchor_2', kind: 'subtitle', start: 133, sourceLevel: 'original', provenance: 'human', sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?t=133' },
  ]
  note.references = [
    { id: 'ref_1', kind: 'comment', title: '', sourceLevel: 'community', provenance: 'unknown', quote: '水开后煮八分钟更好剥壳。', sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD#reply-9' },
    { id: 'ref_2', kind: 'external', title: '鸡蛋全熟时间指南', sourceLevel: 'third_party', provenance: 'ai', quote: '全熟水煮蛋通常需要十至十二分钟。', sourceUrl: 'https://example.org/egg-guide' },
  ]
  note.templateData.steps = [
    { n: 1, title: '水开下蛋', text: '先把水烧开，再下洗净的鸡蛋。', detail: '这是整道做法的起点。', claimId: 'claim_1' },
    { n: 2, title: '控制时间', text: '水开后转中小火煮约七分钟。', detail: '评论区与网页的时间只作旁证。', claimId: 'claim_2' },
  ]
  const markdown = renderNoteMarkdown(note)
  assert.ok(markdown.includes('1. **水开下蛋** — 先把水烧开，再下洗净的鸡蛋。 [1]（主来源：原片 0:42 https://www.bilibili.com/video/BV1xx411c7mD?t=42；另：评论 https://www.bilibili.com/video/BV1xx411c7mD#reply-9）'), 'first step appends primary original link and other community evidence after the prose: ' + JSON.stringify(markdown.split('\n').filter((line) => /^[12]\. \*\*/.test(line))))
  const step2 = markdown.split('\n').find((line) => line.startsWith('2. **控制时间**'))
  assert.ok(step2, 'second step is exported')
  assert.ok(step2.includes('[2]（主来源：原片 2:13 https://www.bilibili.com/video/BV1xx411c7mD?t=133；另：鸡蛋全熟时间指南 https://example.org/egg-guide；另：评论 https://www.bilibili.com/video/BV1xx411c7mD#reply-9）'), 'original subtitle outranks the named third-party page and comment even when listed after them')
  assert.ok(!step2.includes('主来源：评论') && !step2.includes('主来源：第三方'), 'community or external material never takes the primary slot over the original video')
  assert.ok(markdown.includes('| 主料 | 五花肉 [1] | 两条 | 切块 |'), 'ingredient tables keep compact citation markers and are not stuffed with long URLs')
  assert.ok(markdown.includes('| 调料 | 冰糖 [2] | 一小把 | 炒糖色用 |'), 'the ingredient table itself stays compact')
  assert.ok(markdown.includes('   - 提醒：这是整道做法的起点。'), 'the explanatory reminder stays a separate indented line')
  const html = renderNoteHtml(note)
  assert.ok(html.includes('<a href="https://www.bilibili.com/video/BV1xx411c7mD?t=42" target="_blank" rel="noopener noreferrer">https://www.bilibili.com/video/BV1xx411c7mD?t=42</a>'), 'exported HTML turns the original video link into a safe clickable anchor')
  assert.ok(html.includes('<a href="https://example.org/egg-guide" target="_blank" rel="noopener noreferrer">https://example.org/egg-guide</a>'), 'external page links remain clickable in the offline export')
  assert.ok(html.includes('主来源：原片 0:42'), 'HTML carries the same primary attribution label')
})

test('auto-linked URLs and surrounding note text cannot inject attributes or markup in the HTML export', () => {
  const note = recipeNote()
  note.templateData.steps[0].detail = '<img src=x onerror=alert(1)> 参考 https://example.org/a" onmouseover="alert(2) 以及 https://example.org/a?x=1&y=2'
  note.templateData.steps[0].claimId = 'claim_1'
  note.anchors = [{ id: 'anchor_1', kind: 'subtitle', start: 1, sourceLevel: 'original', provenance: 'human', sourceUrl: 'https://example.org/video?a=1&b=2' }]
  const html = renderNoteHtml(note)
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'markup in note prose is shown as text')
  assert.equal(html.includes('<img src=x'), false)
  assert.equal(html.includes(' onmouseover="alert(2)'), false, 'a quote inside an auto-linked URL cannot break out into a new attribute')
  assert.ok(html.includes('<a href="https://example.org/a?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">https://example.org/a?x=1&amp;y=2</a>'), 'ampersands in query strings are entity-escaped and the full query remains clickable')
})
