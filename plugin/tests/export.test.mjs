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
