/**
 * Behavior tests for the dsh-bili-notes source pipeline.
 *
 * Run from the workspace root:
 *   node --test plugin/tests/pipeline.test.mjs
 *
 * Everything is offline: the Bilibili client is driven through an injected
 * fetch mock, and every filesystem test uses a temporary workspace that is
 * removed afterwards.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  ANCHOR_HASH_ALGORITHM,
  NOTE_TEMPLATES,
  PENDING_PROJECTIONS,
  SOURCE_HASH_ALGORITHM,
  SOURCE_LEVELS,
  alignCitation,
  anchorContentHash,
  checkBodyPurity,
  projectPending,
  rankSources,
  sealNoteIntegrity,
  sha256,
  validateAnchor,
  validateNote,
} from '../src/contracts.js'
import { createStore } from '../src/store.js'
import { DEFAULT_DATA_DIR_NAME } from '../src/paths.js'
import { createSpeechHub } from '../src/speech-hub.js'
import { LOCAL_SPEECH_PRESETS } from '../src/speech-catalog.js'
import {
  canonicalVideoUrl,
  createBiliClient,
  fetchComments,
  fetchDanmaku,
  fetchSubtitles,
  fetchVideoMeta,
  parseBiliInput,
  parseDanmakuXml,
  parseReplyPayload,
  searchBili,
  subtitleProvenance,
} from '../src/bili.js'
import {
  dedupeNoise,
  downloadVideo,
  fetchPage,
  ocrFrames,
  replayFrame,
  resolveInput,
  searchWeb,
  snapshot,
  transcribe,
} from '../src/sources.js'
import {
  TEMPLATE_PROFILES,
  alignCitationMarkers,
  alignCitations,
  applySourceLevelWording,
  buildAnchors,
  buildClaimsFromSubtitles,
  buildDivergenceCards,
  buildFallbackTemplateData,
  claimRiskSignals,
  composeNote,
  detectTemplate,
  detectTemplateId,
  isHighRiskClaim,
  legacyTemplateForId,
  markUnresolved,
  mergeSubtitleRows,
  templateIdForLegacyTemplate,
} from '../src/compose.js'
import {
  DEMO_BODY_PREFIX,
  DEMO_WARNING,
  PIPELINE_OPERATIONS,
  SECOND_SOURCE_MAX_CLAIMS,
  createOperations,
  createOrchestrator as createOrchestratorRaw,
  extractObjects,
  parseIntent,
  runDemo as runDemoRaw,
  verifySecondSource,
} from '../src/orchestrator.js'

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const PRIMARY_BVID = 'BV1Gx411c7hQ'
const SECONDARY_BVID = 'BV1Sp4y1L7A2'
const PRIMARY_AID = 778899001
const PRIMARY_CID = 1122334455

const fixedNow = () => new Date('2026-12-10T04:00:00.000Z')

// Legacy tests in this file predate the 0.12 defaults (assessment/synthesis on).
// Opt out explicitly here so their old two-step / demo / fallback assertions keep
// their original meaning; editorial behavior is covered in editorial.test.mjs.
const LEGACY_EDITORIAL = { assessment: { enabled: false }, synthesis: { enabled: false, tier: 'basic' } }
function legacyOptions(options = {}) {
  return { ...options, config: { editorial: LEGACY_EDITORIAL, ...(options.config ?? {}) } }
}
function createOrchestrator(options = {}) {
  return createOrchestratorRaw(legacyOptions(options))
}
function runDemo(options = {}) {
  return runDemoRaw(legacyOptions(options))
}


const LIVE_SUBTITLE_ROWS = [
  { from: 12.5, to: 14.0, content: '鸡腿肉带皮切成两厘米见方。' },
  { from: 14.1, to: 16.0, content: '腌二十分钟让盐先进入肉里。' },
  { from: 21.0, to: 23.0, content: '辣椒先用温水泡软再下锅。' },
  { from: 35.0, to: 37.5, content: '第一次炸定型，第二次高温复炸。' },
]

const LIVE_DANMAKU_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<i>',
  '<d p="12.5,1,25,16777215,1700000000,0,1847361,1">带皮更香</d>',
  '<d p="12.6,1,25,16777215,1700000001,0,1847362,2">带皮更香</d>',
  '<d p="21.2,1,25,16777215,1700000002,0,1847363,3">泡软真的不容易糊</d>',
  '</i>',
].join('')

const LIVE_REPLIES = [
  {
    content: { message: '按这个大小切，受热比较均匀。' },
    member: { uname: '小明', mid: 12345 },
    like: 37,
    floor: 1,
  },
  {
    content: { message: '@小明 我试过不泡，辣椒一下锅就黑了。' },
    member: { uname: '阿花', mid: 6789 },
    like: 12,
    floor: 2,
  },
]

function makeVideoPayload(bvid = PRIMARY_BVID, overrides = {}) {
  const aid = overrides.aid ?? PRIMARY_AID
  const cid = overrides.cid ?? PRIMARY_CID
  return {
    code: 0,
    data: {
      bvid,
      aid,
      cid,
      title: overrides.title ?? '川味灶台：辣子鸡的油温与辣椒',
      owner: { name: overrides.owner ?? '川味灶台', mid: 99 },
      duration: overrides.duration ?? 522,
      desc: '演示用字幕与评论。',
      pic: '//i0.hdslb.com/bfs/archive/cover.jpg',
      pages: [{ cid, page: 1, part: 'P1', duration: overrides.duration ?? 522 }],
    },
  }
}

function mockFetch(routes, calls = []) {
  return async (url, init = {}) => {
    const target = String(url)
    calls.push({ url: target, init })
    for (const [pattern, handler] of routes) {
      if (!pattern.test(target)) continue
      const result = typeof handler === 'function' ? handler(target, init) : handler
      if (result && typeof result.then === 'function') return result
      if (result instanceof Response) return result
      const status = Number(result?.status ?? 200)
      const body = result?.body ?? result?.text ?? ''
      const contentType = result?.contentType === 'text' ? 'text/plain' : 'application/json'
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status,
        headers: { 'content-type': contentType },
      })
    }
    return new Response(`no mock route for ${target}`, { status: 500 })
  }
}

function makeLiveRoutes(options = {}) {
  const {
    subtitleRows = LIVE_SUBTITLE_ROWS,
    replyStatus = 200,
    navStatus = 200,
    playerEmpty = false,
    subtitleUrl = '//i0.hdslb.com/bfs/subtitle/mock-1.json',
    subtitleLan = 'zh-CN',
    subtitleLanDoc = '中文（人工字幕）',
  } = options
  return [
    [
      /comment\.bilibili\.com\/\d+\.xml/,
      { status: 200, body: LIVE_DANMAKU_XML, contentType: 'text' },
    ],
    [/subtitle\/mock-1\.json/, { status: 200, body: { body: subtitleRows } }],
    [
      /\/x\/web-interface\/nav/,
      navStatus === 200
        ? {
            status: 200,
            body: {
              code: -101,
              data: {
                wbi_img: {
                  img_url:
                    'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
                  sub_url:
                    'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
                },
              },
            },
          }
        : { status: navStatus, body: '' },
    ],
    [
      /\/x\/player\/(?:wbi\/)?v2/,
      {
        status: 200,
        body: {
          code: 0,
          data: {
            subtitle: {
              subtitles: playerEmpty
                ? []
                : [
                    {
                      lan: subtitleLan,
                      lan_doc: subtitleLanDoc,
                      subtitle_url: subtitleUrl,
                    },
                  ],
            },
          },
        },
      },
    ],
    [
      /\/x\/v2\/reply/,
      replyStatus === 200
        ? { status: 200, body: { code: 0, data: { replies: LIVE_REPLIES, page: { count: 2 } } } }
        : { status: replyStatus, body: '' },
    ],
    [
      /\/x\/web-interface\/view/,
      (url) => {
        const bvid = new URL(url).searchParams.get('bvid') ?? PRIMARY_BVID
        if (bvid === SECONDARY_BVID) {
          return {
            status: 200,
            body: makeVideoPayload(bvid, {
              aid: 99887766,
              cid: 556677889,
              title: '厨师长教你重庆辣子鸡的家常做法',
              owner: '厨师长',
            }),
          }
        }
        return { status: 200, body: makeVideoPayload(bvid) }
      },
    ],
    [
      /\/x\/web-interface\/search\/type/,
      {
        status: 200,
        body: {
          code: 0,
          data: {
            result: [
              {
                bvid: PRIMARY_BVID,
                title: '<em class="keyword">辣子鸡</em>保姆级教程',
                author: '川味灶台',
                duration: '05:30',
                pic: '//i0.hdslb.com/cover.jpg',
                play: 1000,
                pubdate: 1700000000,
              },
            ],
          },
        },
      },
    ],
  ]
}

function tempWorkspace(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-notes-pipeline-'))
  t.after(() => {
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return directory
}

function makeStore(workspacePath) {
  return createStore({ workspacePath, now: fixedNow })
}

function makeAnchor(overrides = {}) {
  const quote = '鸡腿肉带皮切成两厘米见方。'
  const anchor = {
    id: 'anchor_1',
    start: 12.5,
    end: 14,
    quote,
    sourceLevel: 'original',
    kind: 'subtitle',
    evidence: { subtitle: quote, danmaku: ['带皮更香'], comments: [] },
    sourceUrl: 'https://www.bilibili.com/video/' + PRIMARY_BVID + '?t=13',
    hash: '',
    ...overrides,
  }
  anchor.hash = anchorContentHash(anchor)
  anchor.hashAlgorithm = ANCHOR_HASH_ALGORITHM
  return anchor
}

function makeComposeInput(template) {
  return {
    noteId: 'note_test_000001',
    title: '辣子鸡：证据笔记',
    template,
    source: {
      bvid: PRIMARY_BVID,
      aid: PRIMARY_AID,
      cid: PRIMARY_CID,
      url: `https://www.bilibili.com/video/${PRIMARY_BVID}`,
      title: '川味灶台：辣子鸡的油温与辣椒',
      owner: '川味灶台',
      durationSec: 522,
      fetchedAt: '2026-12-10T03:59:00.000Z',
    },
    claims: [
      {
        id: 'claim_1',
        text: '鸡腿肉带皮切成两厘米见方。[1]',
        cite: [1],
        anchors: ['anchor_1'],
        unresolved: false,
        pendingReason: null,
      },
      {
        id: 'claim_2',
        text: '评论区提到的加糖说法还没有第二来源。',
        cite: [],
        anchors: [],
        unresolved: true,
        pendingReason: 'NO_SECOND_SOURCE',
      },
    ],
    anchors: [makeAnchor()],
    divergence: buildDivergenceCards({
      items: [
        {
          question: '鸡肉要不要先焯水？',
          sides: [
            { label: 'A', text: '不焯，靠浸泡和腌制。', sourceLevel: 'original', evidence: '原片' },
            { label: 'B', text: '冷水下锅焯三十秒。', sourceLevel: 'third_party', evidence: '外部长文' },
          ],
        },
      ],
    }),
    sources: [
      {
        id: 'source_1',
        level: 'original',
        title: '川味灶台：辣子鸡的油温与辣椒',
        url: `https://www.bilibili.com/video/${PRIMARY_BVID}`,
        fetchedAt: '2026-12-10T03:59:00.000Z',
        hash: sha256('original'),
      },
      {
        id: 'source_2',
        level: 'third_party',
        title: '辣子鸡的两种做法',
        url: 'https://example.com/lajizi',
        fetchedAt: '2026-12-10T03:59:00.000Z',
        hash: sha256('third_party'),
      },
    ],
    createdAt: '2026-12-10T03:59:00.000Z',
    updatedAt: '2026-12-10T04:00:00.000Z',
  }
}

// ---------------------------------------------------------------------------
// Input parsing and intent
// ---------------------------------------------------------------------------

test('parseBiliInput classifies BV, av, part, short link, URL and keyword', () => {
  assert.equal(parseBiliInput('BV1Gx411c7hQ').kind, 'bvid')
  const url = parseBiliInput('https://www.bilibili.com/video/BV1Gx411c7hQ?p=3&t=12')
  assert.equal(url.kind, 'url')
  assert.equal(url.bvid, PRIMARY_BVID)
  assert.equal(url.part, 3)
  assert.equal(parseBiliInput('av170001').kind, 'av')
  assert.equal(parseBiliInput('av170001').aid, 170001)
  assert.equal(parseBiliInput('https://b23.tv/abc123').kind, 'short')
  assert.equal(parseBiliInput('辣子鸡教程').kind, 'keyword')
  assert.equal(parseBiliInput('   ').kind, 'empty')
  assert.equal(canonicalVideoUrl(PRIMARY_BVID), `https://www.bilibili.com/video/${PRIMARY_BVID}`)
  assert.equal(
    canonicalVideoUrl(PRIMARY_BVID, { part: 2 }),
    `https://www.bilibili.com/video/${PRIMARY_BVID}?p=2`,
  )
})

test('intent extraction keeps the object and honours the action', () => {
  assert.deepEqual(extractObjects('关于辣子鸡的教程'), ['辣子鸡'])
  const intent = parseIntent('把 BV1Gx411c7hQ 做成证据笔记')
  assert.equal(intent.actions.includes('note'), true)
  assert.equal(intent.quality, 'evidence')
  assert.equal(intent.objects.includes(PRIMARY_BVID), true)
  assert.deepEqual(parseIntent('帮我搜索红烧肉的做法').objects.includes('红烧肉'), true)
})

test('intent extraction keeps proper nouns and searches a clean keyword', async () => {
  const table = [
    ['关于辣子鸡的教程', '辣子鸡'],
    ['帮我搜索红烧肉的做法', '红烧肉'],
    ['搜索一下人工智能教程', '人工智能'],
    ['搜索和平精英教程', '和平精英'],
    ['搜索关于饱和脂肪的视频', '饱和脂肪'],
    ['如何做红烧肉', '红烧肉'],
    ['TCP/IP 教程', 'TCP/IP'],
  ]
  for (const [request, expected] of table) {
    assert.deepEqual(extractObjects(request), [expected], request)
  }
  assert.deepEqual(extractObjects('把 BV1Gx411c7hQ 做成证据笔记'), [PRIMARY_BVID])

  const seen = []
  const client = {
    now: fixedNow,
    async getJson(url, { query } = {}) {
      seen.push({ url: String(url), query })
      return {
        ok: true,
        status: 200,
        endpoint: '/x/web-interface/search/type',
        data: {
          code: 0,
          data: {
            result: [
              {
                bvid: PRIMARY_BVID,
                title: '和平精英教学',
                author: '玩家',
                duration: '01:00',
              },
            ],
          },
        },
      }
    },
  }
  const request = '搜索和平精英教程 做成笔记'
  const keyword = extractObjects(request)[0]
  assert.equal(keyword, '和平精英')
  const resolved = await resolveInput({ request, keyword }, { client })
  assert.equal(resolved.ok, true, JSON.stringify(resolved))
  assert.equal(resolved.bvid, PRIMARY_BVID)
  assert.equal(seen[0].query.keyword, '和平精英')
})

// ---------------------------------------------------------------------------
// Bilibili client
// ---------------------------------------------------------------------------

test('fetch_video_meta parses the view payload and sends anonymous headers', async () => {
  const calls = []
  const client = createBiliClient({
    fetchImpl: mockFetch(makeLiveRoutes(), calls),
    now: fixedNow,
  })
  const result = await fetchVideoMeta(client, { bvid: PRIMARY_BVID })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.video.bvid, PRIMARY_BVID)
  assert.equal(result.video.aid, PRIMARY_AID)
  assert.equal(result.video.cid, PRIMARY_CID)
  assert.equal(result.video.owner, '川味灶台')
  assert.equal(result.video.durationSec, 522)
  assert.equal(result.video.url, `https://www.bilibili.com/video/${PRIMARY_BVID}`)

  const headers = calls[0].init.headers
  assert.match(headers['User-Agent'], /Mozilla/)
  assert.equal(headers.Referer, 'https://www.bilibili.com/')
  assert.equal('Cookie' in headers, false)
  assert.equal('Authorization' in headers, false)
  assert.equal(JSON.stringify(calls).includes('SESSDATA'), false)
})

test('bili operations accept an options bag without a prebuilt client', async () => {
  const calls = []
  const result = await fetchVideoMeta(
    { bvid: PRIMARY_BVID },
    { fetchImpl: mockFetch(makeLiveRoutes(), calls) },
  )
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.video.bvid, PRIMARY_BVID)
  assert.equal(calls.length, 1)
})

test('a 412 read is structured and never retried', async () => {
  const calls = []
  const client = createBiliClient({
    fetchImpl: mockFetch([[/.*/, { status: 412, body: '' }]], calls),
    now: fixedNow,
  })
  const result = await fetchVideoMeta(client, { bvid: PRIMARY_BVID })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'BILI_RATE_LIMITED')
  assert.equal(result.rateLimited, true)
  assert.equal(result.retried, undefined)
  assert.equal(calls.length, 1)
})

test('a 5xx read retries at most once, then reports BILI_UNAVAILABLE', async () => {
  let attempts = 0
  const client = createBiliClient({
    now: fixedNow,
    retryDelayMs: 0,
    sleep: async () => {},
    fetchImpl: async () => {
      attempts += 1
      return new Response('', { status: 500 })
    },
  })
  const result = await fetchVideoMeta(client, { bvid: PRIMARY_BVID })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'BILI_UNAVAILABLE')
  assert.equal(attempts, 2)
})

test('danmaku parsing drops sender ids, deduplicates and caps', async () => {
  const calls = []
  const client = createBiliClient({
    fetchImpl: mockFetch(makeLiveRoutes(), calls),
    now: fixedNow,
  })
  const result = await fetchDanmaku(client, { cid: PRIMARY_CID })
  assert.equal(result.ok, true)
  assert.equal(result.count, 2)
  assert.equal(result.rawCount, 3)
  assert.deepEqual(
    result.rows.map((row) => row.text),
    ['带皮更香', '泡软真的不容易糊'],
  )
  const serialised = JSON.stringify(result)
  assert.equal(serialised.includes('1847361'), false)
  assert.equal(serialised.includes('1847362'), false)
  assert.equal(serialised.includes('uid'), false)

  const pure = parseDanmakuXml(
    '<i><d p="1,1,25,1,1,0,777,1">一</d><d p="2,1,25,1,1,0,888,2">一</d><d p="3,1,25,1,1,0,999,3">二</d></i>',
    { limit: 1 },
  )
  assert.equal(pure.rows.length, 1)
  assert.equal(pure.uniqueCount, 2)
  assert.equal(pure.truncated, true)
  assert.equal(JSON.stringify(pure).includes('777'), false)
})

test('comment parsing redacts authors and mentions', async () => {
  const calls = []
  const client = createBiliClient({
    fetchImpl: mockFetch(makeLiveRoutes(), calls),
    now: fixedNow,
  })
  const result = await fetchComments(client, { aid: PRIMARY_AID })
  assert.equal(result.ok, true)
  assert.equal(result.comments.length, 2)
  const text = JSON.stringify(result)
  for (const needle of ['小明', '阿花', '12345', '6789']) {
    assert.equal(text.includes(needle), false, needle)
  }
  assert.equal(result.comments[1].text.includes('@用户'), true)

  const parsed = parseReplyPayload({
    replies: [{ content: { message: '用户123 说可以' }, member: { uname: '用户123' }, like: 2 }],
  })
  assert.equal(parsed.comments[0].text.includes('用户123'), false)
})

test('a 412 reply stays structured, is not retried and keeps no sender', async () => {
  const calls = []
  const client = createBiliClient({
    fetchImpl: mockFetch(makeLiveRoutes({ replyStatus: 412 }), calls),
    now: fixedNow,
  })
  const result = await fetchComments(client, { aid: PRIMARY_AID })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'BILI_RATE_LIMITED')
  assert.equal(result.status, 412)
  assert.equal(calls.length, 1)
})

test('fetch_subtitles falls back to player/v2 when wbi signing is blocked', async () => {
  const calls = []
  const client = createBiliClient({
    fetchImpl: mockFetch(makeLiveRoutes({ navStatus: 412 }), calls),
    now: fixedNow,
  })
  const result = await fetchSubtitles(client, { bvid: PRIMARY_BVID, cid: PRIMARY_CID })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.subtitles.length, LIVE_SUBTITLE_ROWS.length)
  assert.deepEqual(
    result.subtitles.map((row) => row.start),
    LIVE_SUBTITLE_ROWS.map((row) => row.from),
  )
  const endpoints = result.attempts_detail.map((row) => row.endpoint)
  assert.equal(endpoints.includes('player/v2'), true)
})

test('injected cookie authenticates only Bilibili API calls and never leaks to the subtitle CDN or result', async () => {
  const calls = []
  const secret = 'SESSDATA=test-secret-cookie; bili_jct=test-csrf'
  const client = createBiliClient({
    fetchImpl: mockFetch(makeLiveRoutes(), calls),
    now: fixedNow,
    cookie: secret,
  })
  const result = await fetchSubtitles(client, { bvid: PRIMARY_BVID, cid: PRIMARY_CID })
  assert.equal(result.ok, true, JSON.stringify(result))
  const apiCalls = calls.filter((call) => new URL(call.url).hostname === 'api.bilibili.com')
  assert.ok(apiCalls.length >= 2, 'player and signing API calls were made')
  assert.ok(apiCalls.every((call) => call.init.headers.Cookie === secret), 'cookie sent to API')
  const cdnCalls = calls.filter((call) => new URL(call.url).hostname !== 'api.bilibili.com')
  assert.ok(cdnCalls.length >= 1, 'subtitle CDN was fetched')
  assert.ok(cdnCalls.every((call) => !call.init.headers.Cookie), 'cookie never sent to CDN')
  assert.equal(JSON.stringify(result).includes('test-secret-cookie'), false)
})

test('subtitle provenance distinguishes human, AI, translated and unknown tracks', async () => {
  assert.equal(subtitleProvenance({ lan: 'zh-CN', lan_doc: '中文（人工字幕）' }), 'human')
  assert.equal(subtitleProvenance({ lan: 'ai-zh', lan_doc: '中文（自动生成）' }), 'ai')
  assert.equal(
    subtitleProvenance({
      lan: 'zh-CN',
      subtitle_url: '//aisubtitle.hdslb.com/bfs/ai_subtitle/x.json',
    }),
    'ai',
  )
  assert.equal(subtitleProvenance({ lan: 'zh-CN', lan_doc: '自动翻译' }), 'auto_translate')
  assert.equal(subtitleProvenance({ lan: 'zh-CN', lan_doc: '中文' }), 'unknown')

  const calls = []
  const aiClient = createBiliClient({
    fetchImpl: mockFetch(
      makeLiveRoutes({
        subtitleUrl: '//aisubtitle.hdslb.com/bfs/ai_subtitle/mock-1.json',
        subtitleLan: 'ai-zh',
        subtitleLanDoc: '中文（自动生成）',
      }),
      calls,
    ),
    now: fixedNow,
  })
  const ai = await fetchSubtitles(aiClient, { bvid: PRIMARY_BVID, cid: PRIMARY_CID })
  assert.equal(ai.ok, true, JSON.stringify(ai))
  assert.equal(ai.provenance, 'ai')

  const humanCalls = []
  const humanClient = createBiliClient({
    fetchImpl: mockFetch(makeLiveRoutes(), humanCalls),
    now: fixedNow,
  })
  const human = await fetchSubtitles(humanClient, { bvid: PRIMARY_BVID, cid: PRIMARY_CID })
  assert.equal(human.ok, true)
  assert.equal(human.provenance, 'human')
})

test('search_bili parses results and preserves the keyword', async () => {
  const calls = []
  const client = createBiliClient({
    fetchImpl: mockFetch(makeLiveRoutes(), calls),
    now: fixedNow,
  })
  const result = await searchBili(client, { keyword: '辣子鸡' })
  assert.equal(result.ok, true)
  assert.equal(result.videos.length, 1)
  assert.equal(result.videos[0].bvid, PRIMARY_BVID)
  assert.equal(result.videos[0].title, '辣子鸡保姆级教程')
  assert.equal(result.videos[0].durationSec, 330)
})

test('resolve_input uses Bilibili search for a keyword and never invents a video', async () => {
  const calls = []
  const client = createBiliClient({
    fetchImpl: mockFetch(makeLiveRoutes(), calls),
    now: fixedNow,
  })
  const resolved = await resolveInput(
    { request: '关于辣子鸡的教程', keyword: '辣子鸡' },
    { client, now: fixedNow },
  )
  assert.equal(resolved.ok, true, JSON.stringify(resolved))
  assert.equal(resolved.mode, 'keyword')
  assert.equal(resolved.bvid, PRIMARY_BVID)
  assert.equal(resolved.provenance.provider, 'bilibili')
  assert.equal(resolved.candidates.length, 1)
})

test('resolve_input falls back to ctx.web.search when Bilibili search is blocked', async () => {
  const calls = []
  const client = createBiliClient({
    fetchImpl: mockFetch([[/.*/, { status: 412, body: '' }]], calls),
    now: fixedNow,
  })
  const web = {
    search: async () => [
      {
        title: '辣子鸡做法',
        url: `https://www.bilibili.com/video/${PRIMARY_BVID}`,
        snippet: '外部搜索命中',
      },
    ],
  }
  const resolved = await resolveInput(
    { request: '关于辣子鸡的教程', keyword: '辣子鸡' },
    { client, ctx: { web }, now: fixedNow },
  )
  assert.equal(resolved.ok, true, JSON.stringify(resolved))
  assert.equal(resolved.bvid, PRIMARY_BVID)
  assert.equal(resolved.provenance.provider, 'ctx.web.search')
  assert.equal(calls.length, 1)
})

test('resolve_input expands a b23.tv short link to its video', async () => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    return {
      status: 200,
      ok: true,
      url: `https://www.bilibili.com/video/${PRIMARY_BVID}`,
      text: async () => '',
    }
  }
  const client = createBiliClient({ fetchImpl, now: fixedNow })
  const resolved = await resolveInput({ request: 'https://b23.tv/abc123' }, { client, now: fixedNow })
  assert.equal(resolved.ok, true, JSON.stringify(resolved))
  assert.equal(resolved.mode, 'short')
  assert.equal(resolved.bvid, PRIMARY_BVID)
  assert.equal(calls.length, 1)

  const av = await resolveInput({ request: 'av170001' }, { client, now: fixedNow })
  assert.equal(av.ok, true)
  assert.equal(av.mode, 'av')
  assert.equal(av.aid, 170001)
})

// ---------------------------------------------------------------------------
// Cleanup and optional dependencies
// ---------------------------------------------------------------------------

test('dedupe_noise strips sender ids, redacts names, dedupes and caps', () => {
  const input = {
    danmaku: [
      { uid: 1, text: '复炸才是脆的关键' },
      { uid: 2, text: '复炸才是脆的关键' },
      { mid: 3, text: '油温比秒数重要' },
    ],
    comments: [
      { uname: '小明', uid: 9, text: '我也这么做@小明' },
      '我也这么做@小明',
    ],
  }
  const result = dedupeNoise(input, { maxDanmaku: 5, maxComments: 5 })
  assert.deepEqual(result.danmaku, ['复炸才是脆的关键', '油温比秒数重要'])
  assert.equal(result.comments.length, 1)
  const serialised = JSON.stringify(result)
  for (const needle of ['小明', 'uid', 'mid']) {
    assert.equal(serialised.includes(needle), false, needle)
  }
  assert.equal(result.stats.danmakuDuplicates, 1)
  assert.equal(result.stats.commentsDuplicates, 1)

  const capped = dedupeNoise(input, { maxDanmaku: 1, maxComments: 1 })
  assert.equal(capped.danmaku.length, 1)
  assert.equal(capped.stats.truncated, true)
})

test('optional tooling reports DEPENDENCY_MISSING with the dependency name', async () => {
  const ops = createOperations({ fetchImpl: async () => new Response('', { status: 412 }) })
  for (const name of PIPELINE_OPERATIONS) {
    assert.equal(typeof ops[name], 'function', `${name} should be bound`)
  }
  assert.equal((await ops.transcribe({ audioPath: 'a.wav' })).dependency, 'asr')
  assert.equal((await ops.ocr_frames({ frames: ['a.png'] })).dependency, 'ocr')
  assert.equal((await ops.download_video({ bvid: PRIMARY_BVID })).dependency, 'yt-dlp')
  assert.equal((await ops.replay_frame({ second: 1 })).dependency, 'ffmpeg')
  assert.equal((await ops.search_web({ query: '辣子鸡' })).dependency, 'web.search')
  assert.equal((await ops.snapshot({ bvid: PRIMARY_BVID, files: [] })).dependency, 'store')
  const page = await ops.fetch_page({ url: 'https://example.com/article' })
  assert.equal(page.code, 'PAGE_RATE_LIMITED')
  assert.equal(page.status, 412)
  assert.equal((await downloadVideo({ bvid: PRIMARY_BVID }, { ctx: {} })).dependency, 'yt-dlp')
})

test('injected ASR and OCR services succeed without pretending to be absent', async (t) => {
  const ops = createOperations({
    ctx: {
      asr: {
        name: 'mock-asr',
        transcribe: async () => ({ segments: [{ start: 1, end: 2, text: '干辣椒先煮十分钟' }] }),
      },
      ocr: {
        name: 'mock-ocr',
        recognize: async () => '辣子鸡',
      },
    },
  })
  const asr = await ops.transcribe({ audioPath: 'a.wav' })
  assert.equal(asr.ok, true)
  assert.equal(asr.segments[0].text, '干辣椒先煮十分钟')
  assert.equal(asr.provenance, 'ai')

  const directory = tempWorkspace(t)
  const frame = path.join(directory, 'frame.png')
  fs.writeFileSync(frame, Buffer.from('fake-frame'))
  const ocr = await ops.ocr_frames({ frames: [frame] })
  assert.equal(ocr.ok, true)
  assert.equal(ocr.text, '辣子鸡')
  assert.equal(ocr.provenance, 'ai')
})

test('download_video and replay_frame succeed with injected services inside the workspace', async (t) => {
  const directory = tempWorkspace(t)
  const store = makeStore(directory)
  const sourceVideo = path.join(directory, 'source.mp4')
  fs.writeFileSync(sourceVideo, Buffer.from('fake-video'))

  const downloaded = await downloadVideo(
    { bvid: PRIMARY_BVID, url: `https://www.bilibili.com/video/${PRIMARY_BVID}` },
    {
      store,
      config: { allowDownloads: true },
      ctx: {
        ytdlp: async ({ outDir }) => {
          fs.mkdirSync(outDir, { recursive: true })
          const file = path.join(outDir, 'video.mp4')
          fs.writeFileSync(file, Buffer.from('downloaded'))
          return { path: file }
        },
      },
    },
  )
  assert.equal(downloaded.ok, true, JSON.stringify(downloaded))
  assert.equal(downloaded.bytes > 0, true)

  const frame = await replayFrame(
    { bvid: PRIMARY_BVID, second: 12, videoPath: sourceVideo },
    {
      store,
      ctx: {
        ffmpeg: async ({ outPath }) => {
          fs.writeFileSync(outPath, Buffer.from('frame'))
          return outPath
        },
      },
    },
  )
  assert.equal(frame.ok, true, JSON.stringify(frame))
  assert.equal(fs.existsSync(frame.framePath), true)

  const disabled = await downloadVideo(
    { bvid: PRIMARY_BVID },
    { store, config: { allowDownloads: false }, ctx: { ytdlp: async () => ({}) } },
  )
  assert.equal(disabled.code, 'DOWNLOADS_DISABLED')
})

test('snapshot writes a checksummed manifest for local files only', (t) => {
  const directory = tempWorkspace(t)
  const store = makeStore(directory)
  const source = path.join(directory, 'thumb.png')
  fs.writeFileSync(source, Buffer.from('fake-thumbnail'))
  const result = snapshot({ bvid: PRIMARY_BVID, files: [source], title: '封面' }, { store, now: fixedNow })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.manifest.files.length, 1)
  assert.equal(result.manifest.files[0].sha256, sha256(Buffer.from('fake-thumbnail')))
  assert.equal(fs.existsSync(result.manifestPath), true)
  assert.equal(fs.existsSync(path.join(result.dir, 'snapshot-01.png')), true)
  const manifestText = fs.readFileSync(result.manifestPath, 'utf8')
  assert.equal(manifestText.includes(directory), false)
})

test('fetch_page reduces HTML to text and blocks rate-limited pages', async () => {
  const page = await fetchPage(
    { url: 'https://example.com/lajizi' },
    {
      now: fixedNow,
      ctx: {
        web: {
          fetch: async () =>
            '<html><head><title>辣子鸡长文</title></head><body><script>x()</script><p>先焯水再炸。</p></body></html>',
        },
      },
    },
  )
  assert.equal(page.ok, true)
  assert.equal(page.page.title, '辣子鸡长文')
  assert.equal(page.page.text.includes('先焯水再炸。'), true)
  assert.equal(page.page.text.includes('x()'), false)
  assert.equal(page.page.level, 'third_party')

  const blocked = await fetchPage(
    { url: 'https://example.com/lajizi' },
    { fetchImpl: async () => new Response('', { status: 412 }) },
  )
  assert.equal(blocked.code, 'PAGE_RATE_LIMITED')
})

test('fetch_page refuses private hosts and enforces byte and timeout limits', async () => {
  const privateV4 = await fetchPage({ url: 'http://127.0.0.1:8080/x' }, {})
  assert.equal(privateV4.ok, false)
  assert.equal(privateV4.code, 'URL_NOT_ALLOWED')

  const privateV6 = await fetchPage({ url: 'http://[::1]/x' }, {})
  assert.equal(privateV6.code, 'URL_NOT_ALLOWED')

  const local = await fetchPage({ url: 'http://localhost/x' }, {})
  assert.equal(local.code, 'URL_NOT_ALLOWED')

  let redirectCalls = 0
  const redirected = await fetchPage(
    { url: 'https://example.com/redirect' },
    {
      fetchImpl: async () => {
        redirectCalls += 1
        return new Response('', {
          status: 302,
          headers: { location: 'http://127.0.0.1/secret' },
        })
      },
    },
  )
  assert.equal(redirected.code, 'URL_NOT_ALLOWED')
  assert.equal(redirectCalls, 1)

  const tooLarge = await fetchPage(
    { url: 'https://example.com/big' },
    {
      fetchImpl: async () =>
        new Response('<html>ok</html>', {
          status: 200,
          headers: { 'content-length': '9999999' },
        }),
    },
  )
  assert.equal(tooLarge.ok, false)
  assert.equal(tooLarge.code, 'PAGE_TOO_LARGE')

  const timedOut = await fetchPage(
    { url: 'https://example.com/slow', timeoutMs: 100 },
    { ctx: { web: { fetchPage: () => new Promise(() => {}) } } },
  )
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.code, 'PAGE_TIMEOUT')
})

test('search_web requires a host provider and normalises results', async () => {
  const missing = await searchWeb({ query: '辣子鸡' }, { ctx: {} })
  assert.equal(missing.code, 'DEPENDENCY_MISSING')
  assert.equal(missing.dependency, 'web.search')
  const found = await searchWeb(
    { query: '辣子鸡' },
    { ctx: { web: { search: async () => [{ title: '做法', url: 'https://example.com/x', snippet: '长文' }] } } },
  )
  assert.equal(found.ok, true)
  assert.equal(found.results[0].level, 'third_party')
})

// ---------------------------------------------------------------------------
// Alignment, anchors and composition
// ---------------------------------------------------------------------------

test('align_citation resolves exact rows and never guesses a timestamp', () => {
  const subtitles = LIVE_SUBTITLE_ROWS.map((row) => ({
    start: row.from,
    end: row.to,
    text: row.content,
  }))
  const exact = alignCitation({ quote: LIVE_SUBTITLE_ROWS[0].content, subtitles })
  assert.equal(exact.ok, true)
  assert.equal(exact.match, 'exact')
  assert.equal(exact.start, LIVE_SUBTITLE_ROWS[0].from)

  const miss = alignCitation({ quote: '完全无关的一句话', subtitles })
  assert.equal(miss.ok, false)
  assert.equal(miss.start, null)

  const batch = alignCitations({
    items: [
      { id: 'a', quote: LIVE_SUBTITLE_ROWS[0].content },
      { id: 'b', quote: '完全无关的一句话' },
    ],
    subtitles,
  })
  assert.equal(batch.resolved.length, 1)
  assert.equal(batch.unresolved.length, 1)
  assert.equal(batch.unresolved[0].start, null)
  assert.equal(batch.unresolved[0].reason, 'AMBIGUOUS_QUOTE')

  const built = buildAnchors({
    items: [
      {
        id: 'a',
        quote: LIVE_SUBTITLE_ROWS[0].content,
        subtitle: LIVE_SUBTITLE_ROWS[0].content,
        start: LIVE_SUBTITLE_ROWS[0].from,
        end: LIVE_SUBTITLE_ROWS[0].to,
      },
    ],
    bvid: PRIMARY_BVID,
    danmaku: ['带皮更香'],
  })
  assert.equal(built.anchors.length, 1)
  const validation = validateAnchor(built.anchors[0])
  assert.equal(validation.ok, true, JSON.stringify(validation.errors))
  assert.equal(built.anchors[0].start, LIVE_SUBTITLE_ROWS[0].from)
  assert.equal(built.anchors[0].sourceUrl.includes('?t='), true)
  assert.equal(built.byClaim.a, 'anchor_1')
})

test('build_anchors keeps only exact or near same-second context', () => {
  const quote = '鸡腿肉带皮切成两厘米见方。'
  const built = buildAnchors({
    items: [{ id: 'a', quote, subtitle: quote, start: 1, end: 2 }],
    bvid: PRIMARY_BVID,
    danmaku: ['鸡腿肉带皮切成两厘米见方', '带皮更香'],
    comments: ['完全无关的一句话'],
  })
  assert.equal(built.anchors.length, 1)
  assert.deepEqual(built.anchors[0].evidence.danmaku, ['鸡腿肉带皮切成两厘米见方'])
  assert.deepEqual(built.anchors[0].evidence.comments, [])
})

test('align_citation resolves {{cite:n}} and [n] markers without guessing', () => {
  const subtitles = LIVE_SUBTITLE_ROWS.map((row) => ({
    start: row.from,
    end: row.to,
    text: row.content,
  }))
  const citations = {
    1: LIVE_SUBTITLE_ROWS[0].content,
    2: '完全无关的一句话',
    3: { quote: LIVE_SUBTITLE_ROWS[1].content },
  }
  const result = alignCitationMarkers({
    text: '先看{{cite:1}}，再看[2]，最后[3]。',
    citations,
    subtitles,
  })
  assert.deepEqual(result.markers, [1, 2, 3])
  assert.equal(result.resolved.length, 2)
  assert.equal(result.resolved[0].marker, 1)
  assert.equal(result.resolved[0].start, LIVE_SUBTITLE_ROWS[0].from)
  assert.equal(result.resolved[1].marker, 3)
  assert.equal(result.resolved[1].start, LIVE_SUBTITLE_ROWS[1].from)
  assert.equal(result.unresolved.length, 1)
  assert.equal(result.unresolved[0].marker, 2)
  assert.equal(result.unresolved[0].start, null)
  assert.deepEqual(result.unusedCitations, [])

  const missing = alignCitationMarkers({ text: '[4]', citations, subtitles })
  assert.equal(missing.ok, false)
  assert.equal(missing.unresolved[0].reason, 'SOURCE_MISSING')
  assert.equal(missing.unresolved[0].start, null)

  const generic = alignCitationMarkers({
    text: '[1]',
    citations: { 1: '好的' },
    subtitles: [{ start: 1, end: 2, text: '好的' }],
  })
  assert.equal(generic.ok, false)
  assert.equal(generic.unresolved[0].reason, 'LOW_CONFIDENCE')
  assert.equal(generic.unresolved[0].start, null)

  const ops = createOperations({ fetchImpl: async () => new Response('', { status: 412 }) })
  const dispatched = ops.align_citation({
    text: '先看[1]。',
    citations: { 1: LIVE_SUBTITLE_ROWS[0].content },
    subtitles,
  })
  assert.equal(dispatched.resolved[0].marker, 1)
  assert.equal(dispatched.resolved[0].start, LIVE_SUBTITLE_ROWS[0].from)
})

test('build_claims_from_subtitles drops impure rows and dedupes', () => {
  const claims = buildClaimsFromSubtitles({
    subtitles: [
      { start: 0, end: 2, text: '02:13 看 https://example.com/BV1Gx411c7hQ' },
      { start: 3, end: 5, text: '辣椒先用温水泡软再下锅。' },
      { start: 6, end: 8, text: '辣椒先用温水泡软再下锅。' },
      { start: 9, end: 10, text: '短句' },
    ],
    maxClaims: 5,
  })
  assert.equal(claims.length, 1)
  assert.equal(claims[0].start, 3)
  assert.equal(claims[0].text, '辣椒先用温水泡软再下锅。')
  assert.equal(checkBodyPurity(claims[0].text).ok, true)
})

test('merge_subtitle_rows merges adjacent short lines without altering words', () => {
  const rows = [
    { start: 0, end: 1.5, text: '先把辣椒放进温水里' },
    { start: 1.6, end: 3.0, text: '泡到能一捏就烂的程度' },
    { start: 3.1, end: 4.2, text: '再捞出来沥干水分' },
    { start: 6.0, end: 7.0, text: '接着把鸡肉切成小块' },
  ]
  const blocks = mergeSubtitleRows(rows)
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].start, 0)
  assert.equal(blocks[0].end, 4.2)
  assert.equal(blocks[0].text, blocks[0].quote)
  assert.equal(blocks[0].text.replace(/，/g, ''), rows.slice(0, 3).map((row) => row.text).join(''))
  assert.equal(blocks[1].start, 6)
  assert.equal(blocks[1].text, '接着把鸡肉切成小块')

  // Sentence-final punctuation, large gaps, length and row caps stop merging.
  const sentence = mergeSubtitleRows([
    { start: 0, end: 1, text: '第一句已经完了。' },
    { start: 1.1, end: 2, text: '第二句不该并进来' },
  ])
  assert.equal(sentence.length, 2)
  const gap = mergeSubtitleRows(
    [
      { start: 0, end: 1, text: '第一段没说完' },
      { start: 2, end: 3, text: '第二段隔太久了' },
    ],
    { maxGap: 0.5 },
  )
  assert.equal(gap.length, 2)
  for (const ending of ['。', '！', '？', '!', '?', '；', ';', '…']) {
    const stopped = mergeSubtitleRows([
      { start: 0, end: 1, text: `前一句${ending}` },
      { start: 1.1, end: 2, text: '后一句不该合并' },
    ])
    assert.equal(stopped.length, 2, ending)
  }
  const long = mergeSubtitleRows(
    [
      { start: 0, end: 1, text: '一二三四五六七八九十' },
      { start: 1.1, end: 2, text: '甲乙丙丁戊己庚辛壬癸' },
    ],
    { maxChars: 12 },
  )
  assert.equal(long.length, 2)
  const capped = mergeSubtitleRows(
    [
      { start: 0, end: 1, text: '一' },
      { start: 1.1, end: 2, text: '二' },
      { start: 2.1, end: 3, text: '三' },
      { start: 3.1, end: 4, text: '四' },
    ],
    { maxRows: 3 },
  )
  assert.equal(capped.length, 2)
  assert.equal(capped[0].text, '一，二，三')
  assert.equal(capped[1].text, '四')

  // from/to/content shape is accepted too.
  const alt = mergeSubtitleRows([
    { from: 5, to: 6, content: '用温水泡软辣椒' },
    { from: 6.1, to: 7, content: '再下锅炒香' },
  ])
  assert.equal(alt.length, 1)
  assert.equal(alt[0].start, 5)
  assert.equal(alt[0].end, 7)
})

test('build_claims_from_subtitles reads merged blocks and keeps original wording', () => {
  const rows = [
    { start: 0, end: 1, text: '先把干辣椒煮软' },
    { start: 1.1, end: 2, text: '再舂成糍粑辣椒' },
    { start: 10, end: 11, text: '油温六成热时下锅' },
    { start: 11.1, end: 12, text: '辣椒一下去就香' },
    { start: 20, end: 21, text: '最后撒上白芝麻' },
    { start: 21.1, end: 22, text: '翻匀就可以出锅' },
  ]
  const claims = buildClaimsFromSubtitles({
    subtitles: rows,
    maxClaims: 5,
    provenance: 'ai',
    sourceLevel: 'community',
  })
  assert.equal(claims.length, 3)
  for (const claim of claims) {
    assert.equal(claim.text.startsWith('AI 转写'), false)
    assert.equal(claim.sourceLevel, 'community')
    assert.equal(claim.provenance, 'ai')
  }
  assert.equal(claims[0].start, 0)
  assert.equal(claims[0].end, 2)
  assert.equal(claims[0].subtitleText.replace(/，/g, ''), '先把干辣椒煮软再舂成糍粑辣椒')
  assert.equal(claims[0].text, claims[0].subtitleText)

  const single = buildClaimsFromSubtitles({ subtitles: rows, maxClaims: 6, merge: false })
  assert.equal(single.length, 6)
  assert.equal(single[0].text, '先把干辣椒煮软')
})

test('fallback template data never invents thesis/verdict/summary or conclusion rows', () => {
  const claims = [
    { id: 'claim_1', text: '鸡肉切成小块备用。', unresolved: false },
    { id: 'claim_2', text: '油温六成热时下锅。', unresolved: false },
    { id: 'claim_3', text: '有人建议加糖提鲜。', unresolved: true },
  ]
  for (const id of ['generic', 'opinion', 'review', 'cornell', 'timeline']) {
    assert.equal(buildFallbackTemplateData({ id }, { title: '辣子鸡', claims }), null, id)
  }
  const recipe = buildFallbackTemplateData({ id: 'recipe' }, { title: '辣子鸡', claims })
  assert.equal('outcome' in recipe, false)
  assert.equal(recipe.steps.length, 2)
  assert.equal(recipe.steps[0].text, '鸡肉切成小块备用。')
  assert.deepEqual(recipe.cautions, [
    { kind: 'pending', title: '有人建议加糖提鲜。', claimId: 'claim_3' },
  ])
  const withOverview = buildFallbackTemplateData(
    { id: 'recipe' },
    { title: '辣子鸡', claims, overview: '这一期讲辣子鸡的火候控制。' },
  )
  assert.equal(withOverview.outcome, '这一期讲辣子鸡的火候控制。')
})

test('tutorial profile uses generic method wording, not cooking boilerplate', () => {
  const profile = TEMPLATE_PROFILES.tutorial
  assert.equal(/食材|火候|下锅|选料|调味|灶台/.test(`${profile.lead}${profile.closing}`), false)
  const composed = composeNote(makeComposeInput('tutorial'))
  assert.equal(composed.ok, true, JSON.stringify(composed.errors))
  assert.equal(composed.note.body.startsWith(profile.lead), true)
  assert.equal(composed.note.body.includes('按原片步骤'), false)
})

test('rank_sources orders levels and source-level wording follows the contract', () => {
  const ranked = rankSources([
    { id: 'community', level: 'community' },
    { id: 'original', level: 'original' },
    { id: 'third', level: 'third_party' },
    { id: 'official', level: 'official' },
  ])
  assert.deepEqual(
    ranked.map((row) => row.level),
    ['original', 'official', 'third_party', 'community'],
  )
  assert.equal(applySourceLevelWording('原片做法', 'original'), '原片做法')
  assert.equal(applySourceLevelWording('外部长文', 'third_party').startsWith('外部资料'), true)
  assert.equal(applySourceLevelWording('官方口径', 'official').startsWith('官方说明'), true)
  assert.equal(applySourceLevelWording('社区说法', 'community').includes('待核实'), true)
  assert.equal(
    applySourceLevelWording('机器听写', 'community', { provenance: 'ai' }).startsWith(
      'AI 转写，待核对',
    ),
    true,
  )
  assert.equal(
    applySourceLevelWording('机器听写', 'community', { provenance: 'unknown' }).startsWith(
      '来源方式未知',
    ),
    true,
  )
  assert.equal(
    applySourceLevelWording('社区说法', 'community', { corroborated: true }),
    '社区说法',
  )
  const thirdPartyClaims = buildClaimsFromSubtitles({
    subtitles: [{ start: 1, end: 2, text: '外部长文里的做法是先焯水。' }],
    sourceLevel: 'third_party',
  })
  assert.equal(thirdPartyClaims[0].text, '外部长文里的做法是先焯水。')
  assert.equal(thirdPartyClaims[0].text.startsWith('外部资料'), false)
  assert.equal(thirdPartyClaims[0].sourceLevel, 'third_party')
})

test('build_divergence_cards keeps cards neutral and drops weak rows', () => {
  const cards = buildDivergenceCards({
    items: [
      {
        question: '鸡肉要不要先焯水？',
        winner: 'A',
        sides: [
          { label: 'A', text: '不焯。', sourceLevel: 'original', evidence: '原片' },
          { label: 'B', text: '焯三十秒。', sourceLevel: 'third_party', evidence: '长文' },
        ],
      },
      { question: '单边', sides: [{ text: '只有一边', sourceLevel: 'original' }] },
      { question: '坏来源', sides: [{ text: 'A', sourceLevel: 'blog' }, { text: 'B', sourceLevel: 'original' }] },
    ],
  })
  assert.equal(cards.length, 1)
  assert.equal(cards[0].neutral, true)
  assert.equal('winner' in cards[0], false)
  assert.equal(cards[0].sides.length, 2)
})

test('mark_unresolved creates a four-place pending entry, clears cite and keeps the first-source anchor', () => {
  const marked = markUnresolved({
    claims: [
      {
        id: 'claim_1',
        text: '一条还没有第二来源的说法。[1]',
        cite: [1],
        anchors: ['anchor_1', 42],
        unresolved: false,
        pendingReason: null,
      },
    ],
    reasons: { claim_1: 'NO_SECOND_SOURCE' },
  })
  assert.equal(marked.claims[0].unresolved, true)
  assert.equal(marked.claims[0].pendingReason, 'NO_SECOND_SOURCE')
  assert.deepEqual(marked.claims[0].cite, [])
  assert.deepEqual(marked.claims[0].anchors, ['anchor_1'])
  assert.equal(marked.claims[0].text, '一条还没有第二来源的说法。')
  assert.deepEqual(marked.pending[0].projections, {
    body: true,
    index: true,
    card: true,
    export: true,
  })
})

test('compose_note keeps string anchors on unresolved claims and validates them', () => {
  const input = makeComposeInput('generic')
  input.claims = [
    {
      id: 'claim_1',
      text: '待核的说法[1]。',
      cite: [1],
      anchors: ['anchor_1', 7, null],
      unresolved: true,
      pendingReason: 'NO_SECOND_SOURCE',
    },
  ]
  const composed = composeNote(input)
  assert.equal(composed.ok, true, JSON.stringify(composed.errors))
  const claim = composed.note.claims[0]
  assert.equal(claim.unresolved, true)
  assert.deepEqual(claim.cite, [])
  assert.deepEqual(claim.anchors, ['anchor_1'])
  assert.equal(claim.text, '待核的说法。')
  assert.equal(validateNote(composed.note).ok, true)
  const anchor = composed.note.anchors.find((row) => row.id === claim.anchors[0])
  assert.ok(anchor)
  assert.equal(anchor.start, input.anchors[0].start)
})

test('claim risk signals select the claims that need a second source', () => {
  assert.deepEqual(claimRiskSignals('腌二十分钟让盐先进入肉里。'), ['NUMBER'])
  assert.equal(isHighRiskClaim('鸡肉不是主要原料。'), true)
  assert.equal(isHighRiskClaim('辣椒先用温水泡软再下锅。'), false)
  assert.equal(isHighRiskClaim('因为油温过高，所以表皮会焦。'), true)
})

test('verify_second_source treats a weak related page as low confidence', async () => {
  const { web } = fakeWebPages([
    { url: 'https://example.com/pepper', title: '辣椒处理', text: '辣椒先泡软一下。' },
  ])
  const result = await verifySecondSource(
    {
      title: '辣子鸡',
      claims: [
        {
          claimId: 'claim_1',
          quote: '辣椒先用温水泡软再下锅。',
          provenance: 'human',
        },
      ],
    },
    { ctx: { web }, config: { secondSourceTimeoutMs: 500 }, now: fixedNow },
  )
  assert.equal(result.ok, true)
  assert.equal(result.status, 'checked')
  assert.equal(result.claims.length, 1)
  assert.equal(result.claims[0].status, 'low_confidence')
  assert.equal(result.claims[0].reason, 'LOW_CONFIDENCE')
  assert.equal(result.counts.missing, 1)
})

test('compose_note produces a valid note for each of the five templates', () => {
  const bodies = new Set()
  for (const template of NOTE_TEMPLATES) {
    const composed = composeNote(makeComposeInput(template))
    assert.equal(composed.ok, true, `${template}: ${JSON.stringify(composed.errors)}`)
    const note = composed.note
    assert.equal(note.template, template)
    assert.equal(validateNote(note).ok, true)
    assert.equal(note.body.startsWith(TEMPLATE_PROFILES[template].lead), true)
    assert.equal(note.pending.length, 1)
    assert.equal(projectPending(note).allFour, true)
    assert.equal(note.divergence[0].neutral, true)
    assert.equal(note.anchors[0].hashAlgorithm, ANCHOR_HASH_ALGORITHM)
    assert.equal(note.anchors[0].hash, anchorContentHash(note.anchors[0]))
    assert.equal(note.sources.every((row) => row.hashAlgorithm === SOURCE_HASH_ALGORITHM), true)
    assert.equal(note.quality.integritySealed, true)
    bodies.add(note.body)
  }
  assert.equal(bodies.size, NOTE_TEMPLATES.length)
  assert.equal(detectTemplate({ title: '辣子鸡的教程' }), 'cooking')
  assert.equal(detectTemplate({ title: '手机开箱评测' }), 'review')
  assert.equal(detectTemplate({ title: '为什么辣椒会辣' }), 'knowledge')
  assert.equal(detectTemplate({ title: '如何拍出好看的照片' }), 'tutorial')
  assert.equal(detectTemplate({ title: '一次普通的分享' }), 'generic')
})

test('video-type routing sends how-to videos to the tutorial template and explainers to opinion', () => {
  assert.equal(detectTemplateId({ title: '【零成本副业】用Cloudflare搭建博客网站，集成AdSense变现 | 新手小白教程' }), 'tutorial')
  assert.equal(detectTemplateId({ title: '七分钟会修波轮洗衣机' }), 'tutorial')
  assert.equal(detectTemplateId({ title: 'Git + GitHub 10分钟完全入门' }), 'tutorial')
  assert.equal(detectTemplateId({ title: '酸汤肥牛保姆级教程' }), 'recipe', 'food how-to videos stay on the frozen recipe template')
  assert.equal(detectTemplateId({ title: '手机开箱评测' }), 'review')
  assert.equal(detectTemplateId({ title: '2026 年初顶级编程工具深度对比' }), 'review')
  assert.equal(detectTemplateId({ title: '为什么 AI 会有缓存命中？' }), 'opinion')
  assert.equal(detectTemplateId({ title: 'Google AI Agent 白皮书拆解' }), 'opinion')
  assert.equal(detectTemplateId({ title: '大哥投70万开烤肉店月亏6000，三招月赚10万' }), 'experience')
  assert.equal(detectTemplateId({ title: '收入公开！我在出租房做副业赚了2万多' }), 'experience')
  assert.equal(detectTemplateId({ title: '一次普通的分享' }), null, 'unmatched videos keep the cornell fallback')
  assert.equal(detectTemplateId({ title: '随便聊聊', request: '按教程整理' }), 'tutorial', 'the user request can steer the template')
  // Legacy enum bridge: tutorial now maps to the new tutorial template, and
  // explainer/knowledge defaults move from cornell to the breakdown template.
  assert.equal(templateIdForLegacyTemplate('tutorial'), 'tutorial')
  assert.equal(templateIdForLegacyTemplate('knowledge'), 'opinion')
  assert.equal(templateIdForLegacyTemplate('cooking'), 'recipe')
  assert.equal(legacyTemplateForId('tutorial'), 'tutorial')
  assert.equal(legacyTemplateForId('opinion'), 'knowledge')
  assert.equal(legacyTemplateForId('cornell'), 'knowledge')
  assert.equal(legacyTemplateForId('experience'), 'generic')
})
test('compose_note honours an injected clock instead of reading the system time', () => {
  const composed = composeNote({
    ...makeComposeInput('cooking'),
    createdAt: undefined,
    updatedAt: undefined,
    now: () => new Date('2026-12-10T05:00:00.000Z'),
  })
  assert.equal(composed.ok, true)
  assert.equal(composed.note.createdAt, '2026-12-10T05:00:00.000Z')
  assert.equal(composed.note.updatedAt, '2026-12-10T05:00:00.000Z')
})

test('compose_note turns a claim without evidence into a pending entry, never a fake anchor', () => {
  const input = makeComposeInput('generic')
  input.claims = [
    {
      id: 'claim_1',
      text: '没有出处的说法。',
      cite: [],
      anchors: [],
      unresolved: false,
      pendingReason: null,
    },
  ]
  const composed = composeNote(input)
  assert.equal(composed.ok, true)
  assert.equal(composed.note.claims[0].unresolved, true)
  assert.equal(composed.note.claims[0].pendingReason, 'SOURCE_MISSING')
  assert.equal(projectPending(composed.note).allFour, true)
})

// ---------------------------------------------------------------------------
// Offline demo run
// ---------------------------------------------------------------------------

test('offline demo run writes a valid note with 3 anchors, 2 pending, neutral divergence', async (t) => {
  const directory = tempWorkspace(t)
  const result = await runDemo({ workspacePath: directory, now: fixedNow })

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.mode, 'demo')
  assert.equal(result.demo, true)
  assert.equal(result.warning, DEMO_WARNING)
  assert.equal(result.note.demo, true)
  assert.equal(result.note.demoWarning, DEMO_WARNING)
  assert.equal(result.note.anchors.length, 3)
  assert.equal(result.note.pending.length, 2)
  assert.equal(result.note.claims.length, 5)
  assert.equal(result.note.body.startsWith(DEMO_BODY_PREFIX), true)

  const validation = validateNote(result.note)
  assert.equal(validation.ok, true, JSON.stringify(validation.errors))
  assert.equal(validation.derived.bodyPure, true)
  assert.equal(validation.derived.pendingFourPlaces, true)
  assert.equal(validation.derived.sourceLevelsApplied, true)
  assert.equal(validation.derived.integritySealed, true)
  assert.equal(result.note.anchors[0].hashAlgorithm, ANCHOR_HASH_ALGORITHM)
  assert.equal(result.note.anchors[0].hash, anchorContentHash(result.note.anchors[0]))

  const projection = projectPending(result.note)
  assert.equal(projection.allFour, true)
  assert.deepEqual(projection.unresolvedClaimIds.sort(), ['claim_4', 'claim_5'])
  for (const key of PENDING_PROJECTIONS) assert.deepEqual(projection.byProjection[key].sort(), ['claim_4', 'claim_5'])

  assert.equal(result.note.divergence.length, 1)
  assert.equal(result.note.divergence[0].neutral, true)
  assert.equal(result.note.divergence[0].sides.length, 2)
  assert.equal('winner' in result.note.divergence[0], false)

  assert.deepEqual(
    [...new Set(result.note.sources.map((row) => row.level))].sort(),
    ['community', 'original', 'third_party'],
  )
  assert.equal(result.card.pendingCount, 2)
  assert.notEqual(result.card.demoWarning, null)

  assert.equal(fs.existsSync(result.notePath), true)
  const markdownPath = path.join(path.dirname(result.notePath), `${result.noteId}.md`)
  assert.equal(fs.existsSync(markdownPath), true)
  assert.equal(fs.existsSync(result.graph.journalPath), true)
  assert.match(result.graph.taskId, /^task_[a-z0-9]+$/)

  const kb = JSON.parse(
    fs.readFileSync(path.join(directory, DEFAULT_DATA_DIR_NAME, 'kb.json'), 'utf8'),
  )
  assert.equal(kb.notes.length, 1)
  assert.equal(kb.notes[0].id, result.noteId)
  assert.equal(kb.notes[0].pendingCount, 2)
  assert.equal(kb.notes[0].demo, true)

  const readStore = createStore({ workspacePath: directory, now: fixedNow })
  assert.deepEqual(readStore.listSources().sort(), ['anchor_1', 'anchor_2', 'anchor_3'])
  const sourceSnapshot = readStore.readSource('anchor_1')
  assert.equal(sourceSnapshot.quote, result.note.anchors[0].quote)
  assert.equal(sourceSnapshot.noteId, result.noteId)
  assert.equal(sourceSnapshot.subtitles[0].text, result.note.anchors[0].quote)

  const journalText = fs.readFileSync(result.graph.journalPath, 'utf8')
  for (const needle of ['SESSDATA', 'bili_jct', 'Authorization', 'Bearer ']) {
    assert.equal(journalText.includes(needle), false, needle)
  }
  const noteText = fs.readFileSync(result.notePath, 'utf8')
  for (const needle of ['SESSDATA', 'bili_jct', 'Authorization', 'Bearer ']) {
    assert.equal(noteText.includes(needle), false, needle)
  }
})

test('demo mode is deterministic for a fixed clock', async (t) => {
  const directory = tempWorkspace(t)
  const first = await runDemo({ workspacePath: directory, now: fixedNow })
  const second = await runDemo({ workspacePath: directory, now: fixedNow })
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(first.noteId, second.noteId)
  assert.equal(first.note.quality.hash, second.note.quality.hash)
})

// ---------------------------------------------------------------------------
// Live path with a mocked transport
// ---------------------------------------------------------------------------

function liveSetup(t, options = {}) {
  const directory = tempWorkspace(t)
  const calls = []
  const store = makeStore(directory)
  const orchestrator = createOrchestrator({
    store,
    now: fixedNow,
    fetchImpl: mockFetch(options.routes ?? makeLiveRoutes(options), calls),
    config: { minLiveAnchors: 3, ...options.config },
  })
  return { directory, calls, store, orchestrator }
}

function fakeWebPages(pages, { noResults = false, failUrls = [], hangUrls = [] } = {}) {
  const searches = []
  const web = {
    async search(query) {
      searches.push(query)
      if (noResults) return []
      return pages.map((page, index) => ({
        title: page.title ?? 'page-' + index,
        url: page.url,
        snippet: 'snippet',
      }))
    },
    async fetchPage(url) {
      if (hangUrls.includes(url)) return new Promise(() => {})
      if (failUrls.includes(url)) throw new Error('boom')
      const page = pages.find((row) => row.url === url)
      if (!page) throw new Error('missing page')
      return {
        url: page.url,
        title: page.title ?? page.url,
        status: 200,
        text: page.text,
      }
    },
  }
  return { web, searches }
}

test('live run composes a note from subtitles and community evidence', async (t) => {
  const { store, orchestrator, calls } = liveSetup(t)
  const result = await orchestrator.run({ request: `${PRIMARY_BVID} 做成证据笔记` })

  assert.equal(
    result.ok,
    true,
    JSON.stringify({ code: result.code, errors: result.errors, attempts: result.attempts }),
  )
  assert.equal(result.mode, 'live')
  assert.equal(result.demo, false)
  assert.equal(result.note.demo, false)
  assert.equal(result.warning, undefined)

  const validation = validateNote(result.note)
  assert.equal(validation.ok, true, JSON.stringify(validation.errors))
  assert.equal(validation.derived.pendingFourPlaces, true)
  assert.equal(validation.derived.bodyPure, true)
  assert.equal(result.note.anchors.length, 4)
  // No external web provider is configured, so every high-risk claim must stay
  // pending instead of being presented as checked evidence.
  assert.equal(result.note.pending.length, 3)
  assert.deepEqual(
    result.note.pending.map((row) => row.reason),
    ['NO_SECOND_SOURCE', 'NO_SECOND_SOURCE', 'NO_SECOND_SOURCE'],
  )
  // Pending claims keep their first-source anchor so the UI can jump back to
  // the original video time without treating them as verified.
  for (const pendingRow of result.note.pending) {
    const claim = result.note.claims.find((row) => row.id === pendingRow.claimId)
    assert.equal(claim.unresolved, true)
    assert.deepEqual(claim.cite, [])
    assert.equal(claim.anchors.length, 1)
    const anchor = result.note.anchors.find((row) => row.id === claim.anchors[0])
    assert.ok(anchor, 'pending claim anchor must resolve in note.anchors')
    const row = LIVE_SUBTITLE_ROWS.find((entry) => entry.content === anchor.quote)
    assert.ok(row)
    assert.equal(anchor.start, row.from)
    assert.equal(anchor.end, row.to)
    assert.ok(anchor.sourceUrl.endsWith(`?t=${Math.round(row.from)}`))
  }
  assert.equal(result.secondSource.status, 'unavailable')
  assert.equal(result.secondSource.checked, 0)
  assert.equal(result.warnings.includes('SECOND_SOURCE_NOT_CONFIGURED'), true)
  assert.equal(validation.derived.integritySealed, true)

  for (const anchor of result.note.anchors) {
    const row = LIVE_SUBTITLE_ROWS.find((entry) => entry.content === anchor.quote)
    assert.ok(row, `anchor quote must be verbatim: ${anchor.quote}`)
    assert.equal(anchor.start, row.from)
    assert.equal(anchor.end, row.to)
    assert.equal(anchor.sourceLevel, 'original')
  }

  assert.deepEqual(
    [...new Set(result.note.sources.map((row) => row.level))].sort(),
    ['community', 'original'],
  )
  assert.equal(result.note.body.includes(PRIMARY_BVID), false)
  assert.equal(result.note.body.includes('http'), false)
  assert.equal(result.card.resolvedCount, 1)
  assert.equal(store.listNotes().length, 1)
  assert.equal(calls.some((call) => /comment\.bilibili\.com/.test(call.url)), true)
  assert.deepEqual(
    store.listSources().sort(),
    result.note.anchors.map((anchor) => anchor.id).sort(),
  )
  const firstSnapshot = store.readSource(result.note.anchors[0].id)
  assert.equal(firstSnapshot.noteId, result.noteId)
  assert.equal(firstSnapshot.quote, result.note.anchors[0].quote)

  const journal = JSON.parse(fs.readFileSync(store.paths.tasksFile, 'utf8'))
  assert.equal(journal.schemaVersion, 1)
  assert.equal(journal.request, `${PRIMARY_BVID} 做成证据笔记`)
  assert.deepEqual(journal.intent.objects.includes(PRIMARY_BVID), true)
  assert.ok(journal.nodes.some((node) => node.id === 'write' && node.status === 'done'))
  assert.ok(journal.nodes.some((node) => node.id === 'second_source' && node.status === 'done'))
  const secondSourceNode = journal.nodes.find((node) => node.id === 'second_source')
  assert.match(secondSourceNode.inputHash, /^sha256:[0-9a-f]{64}$/)
  assert.match(secondSourceNode.outputHash, /^sha256:[0-9a-f]{64}$/)
})

test('a 412 from replies becomes a pending claim and is not retried', async (t) => {
  const { orchestrator, calls } = liveSetup(t, { replyStatus: 412 })
  const result = await orchestrator.run({ request: `${PRIMARY_BVID} 做成证据笔记` })

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.mode, 'live')
  assert.equal(result.note.demo, false)
  assert.equal(result.note.pending.length, 4)
  assert.equal(
    result.note.pending.filter((row) => row.reason === 'NO_SECOND_SOURCE').length,
    3,
  )
  assert.equal(result.note.pending.some((row) => row.reason === 'RATE_LIMITED'), true)
  assert.equal(result.note.body.includes('评论区未能取得'), true)
  assert.equal(projectPending(result.note).allFour, true)
  const commentsClaim = result.note.claims.find((row) => row.pendingReason === 'RATE_LIMITED')
  assert.ok(commentsClaim)
  assert.deepEqual(commentsClaim.anchors, [], 'synthetic pending claims keep no anchor')

  const replyCalls = calls.filter((call) => /\/x\/v2\/reply/.test(call.url))
  assert.equal(replyCalls.length, 1)
  const commentsNode = result.graph.nodes.find((node) => node.id === 'comments')
  assert.equal(commentsNode.status, 'failed')
  assert.equal(commentsNode.error, 'BILI_RATE_LIMITED')
})

test('live second-source verification adds neutral divergence and pending conflicts', async (t) => {
  const { store, orchestrator } = liveSetup(t, { config: { secondSourceTimeoutMs: 500 } })
  const { web, searches } = fakeWebPages([
    {
      url: 'https://example.com/lajizi-note',
      title: '辣子鸡做法对照',
      text: '鸡腿肉带皮切成两厘米见方。腌三十分钟让盐先进入肉里。',
    },
    {
      url: 'https://www.cdc.gov/lajizi',
      title: '官方烹饪提示',
      text: '鸡肉中心温度要达到七十四度。',
    },
  ])
  const result = await orchestrator.run({
    request: PRIMARY_BVID + ' 做成证据笔记',
    ctx: { web },
  })
  assert.equal(result.ok, true, JSON.stringify({ code: result.code, errors: result.errors }))
  assert.equal(result.secondSource.status, 'checked')
  assert.equal(result.secondSource.checked, SECOND_SOURCE_MAX_CLAIMS)
  assert.equal(result.secondSource.supported, 1)
  assert.equal(result.secondSource.contradicted, 1)
  assert.equal(result.secondSource.missing, 1)
  assert.equal(searches.length, SECOND_SOURCE_MAX_CLAIMS)
  assert.equal(result.note.divergence.length, 1)
  assert.equal(result.note.divergence[0].neutral, true)
  assert.equal(result.note.divergence[0].sides.length >= 2, true)
  assert.equal('winner' in result.note.divergence[0], false)
  const pendingReasons = result.note.pending.map((row) => row.reason).sort()
  assert.deepEqual(pendingReasons, ['CONFLICT_UNRESOLVED', 'NO_SECOND_SOURCE'])
  assert.equal(projectPending(result.note).allFour, true)
  assert.equal(result.note.sources.some((row) => row.level === 'third_party'), true)
  assert.equal(result.note.sources.some((row) => row.level === 'official'), true)
  assert.equal(validateNote(result.note).ok, true)
  assert.equal(result.card.pendingCount, 2)
  assert.equal(result.quality.secondSource, 'checked')
  assert.equal(result.note.body.includes('腌三十分钟'), false)
  assert.equal(store.listNotes().length, 1)
})

test('second-source search with no results keeps high-risk claims pending', async (t) => {
  const { orchestrator } = liveSetup(t, { config: { secondSourceTimeoutMs: 500 } })
  const { web } = fakeWebPages([], { noResults: true })
  const result = await orchestrator.run({
    request: PRIMARY_BVID + ' 做成证据笔记',
    ctx: { web },
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.secondSource.status, 'checked')
  assert.equal(result.note.divergence.length, 0)
  assert.equal(result.note.pending.length, 3)
  assert.equal(
    result.note.pending.every((row) => row.reason === 'NO_SECOND_SOURCE'),
    true,
  )
  assert.equal(result.warnings.includes('SECOND_SOURCE_NOT_CONFIGURED'), false)
})

test('notes without high-risk claims do not require a second source', async (t) => {
  const plainRows = [
    { from: 1, to: 2, content: '辣椒先用温水泡软再下锅。' },
    { from: 3, to: 4, content: '鸡肉切成小块备用。' },
    { from: 5, to: 6, content: '锅里倒油烧热。' },
  ]
  const { orchestrator } = liveSetup(t, { subtitleRows: plainRows })
  const result = await orchestrator.run({ request: PRIMARY_BVID + ' 做成证据笔记' })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.secondSource.status, 'not_required')
  assert.equal(result.note.pending.length, 0)
  assert.equal(result.warnings.includes('SECOND_SOURCE_NOT_CONFIGURED'), false)
})

test('a second-source timeout is reported without blocking the note', async (t) => {
  const { orchestrator } = liveSetup(t, { config: { secondSourceTimeoutMs: 30 } })
  const { web } = fakeWebPages(
    [
      {
        url: 'https://example.com/slow',
        title: '慢页面',
        text: '鸡腿肉带皮切成两厘米见方。',
      },
    ],
    { hangUrls: ['https://example.com/slow'] },
  )
  const result = await orchestrator.run({
    request: PRIMARY_BVID + ' 做成证据笔记',
    ctx: { web },
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.secondSource.status, 'partial')
  assert.equal(result.quality.secondSource, 'partial')
  assert.equal(
    result.warnings.includes('SECOND_SOURCE_FETCH_FAILED:SECOND_SOURCE_TIMEOUT'),
    true,
  )
  assert.equal(result.note.pending.length, 3)
  assert.equal(
    result.graph.nodes.find((node) => node.id === 'second_source').status,
    'done',
  )
  assert.equal(validateNote(result.note).ok, true)
})

test('one failed external page is a warning, not a crash', async (t) => {
  const { store, orchestrator } = liveSetup(t, { config: { secondSourceTimeoutMs: 500 } })
  const { web } = fakeWebPages(
    [{ url: 'https://example.com/broken', title: '坏页面', text: '无关内容。' }],
    { failUrls: ['https://example.com/broken'] },
  )
  const result = await orchestrator.run({
    request: PRIMARY_BVID + ' 做成证据笔记',
    ctx: { web },
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.secondSource.status, 'partial')
  assert.equal(result.quality.secondSource, 'partial')
  assert.equal(result.warnings.includes('SECOND_SOURCE_FETCH_FAILED:PAGE_FAILED'), true)
  assert.equal(result.note.pending.length, 3)
  assert.equal(result.note.divergence.length, 0)
  assert.equal(result.mode, 'live')
  assert.equal(result.note.demo, false)
  assert.equal(store.listNotes({ demo: true }).length, 0)
})

test('adding a web provider re-runs second_source and recomposes the same note', async (t) => {
  const { store, orchestrator } = liveSetup(t, { config: { secondSourceTimeoutMs: 500 } })
  const request = PRIMARY_BVID + ' 做成证据笔记'
  const first = await orchestrator.run({ request })
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.secondSource.status, 'unavailable')
  assert.equal(first.note.pending.length, 3)

  const { web } = fakeWebPages([
    {
      url: 'https://example.com/lajizi-note',
      title: '辣子鸡做法对照',
      text: '鸡腿肉带皮切成两厘米见方。腌三十分钟让盐先进入肉里。',
    },
  ])
  const second = await orchestrator.run({ request, ctx: { web } })
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(second.noteId, first.noteId)
  assert.equal(second.graph.executed.includes('second_source'), true)
  assert.equal(second.graph.executed.includes('compose'), true)
  assert.equal(second.secondSource.status, 'checked')
  assert.equal(second.note.pending.length, 2)
  assert.equal(store.listNotes().length, 1)
  assert.equal(store.getNote(first.noteId).pending.length, 2)
})

test('AI subtitles are downgraded to community and carry transcript wording', async (t) => {
  const { orchestrator } = liveSetup(t, {
    subtitleUrl: '//aisubtitle.hdslb.com/bfs/ai_subtitle/mock-1.json',
    subtitleLan: 'ai-zh',
    subtitleLanDoc: '中文（自动生成）',
  })
  const result = await orchestrator.run({ request: PRIMARY_BVID + ' 做成证据笔记' })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.note.source.provenance, 'ai')
  for (const anchor of result.note.anchors) {
    assert.equal(anchor.sourceLevel, 'community')
    assert.equal(anchor.provenance, 'ai')
  }
  assert.equal(result.note.claims[0].text.startsWith('AI 转写，待核对：'), false)
  assert.equal(
    result.note.claims.some((claim) => claim.text.includes('AI 转写，待核对：')),
    false,
  )
  const transcript = result.note.sources.find((row) => row.provenance === 'ai')
  assert.ok(transcript)
  assert.equal(transcript.level, 'community')
  assert.equal(transcript.title.includes('AI 转写，待核对'), true)
  assert.equal(result.note.body.includes('AI 转写，待核对：'), false)
  const aiValidation = validateNote(result.note)
  assert.equal(aiValidation.ok, true)
  assert.equal(aiValidation.derived.bodyPure, true)
  const markdownPath = path.join(path.dirname(result.notePath), `${result.noteId}.md`)
  assert.equal(fs.existsSync(markdownPath), true)
  const markdown = fs.readFileSync(markdownPath, 'utf8')
  assert.equal(markdown.includes('AI 转写，待核对'), true)
  assert.equal(markdown.indexOf('AI 转写，待核对') < 600, true)
  assert.equal(validateNote(result.note).ok, true)
  assert.equal(result.note.quality.sourceLevelsApplied, true)
})

test('empty subtitles fall back to the fixture with demo:true and the exact warning', async (t) => {
  const { orchestrator, store } = liveSetup(t, {
    playerEmpty: true,
    config: { demoFallback: true },
  })
  const result = await orchestrator.run({ request: `${PRIMARY_BVID} 做成证据笔记` })

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.mode, 'demo')
  assert.equal(result.demo, true)
  assert.equal(result.warning, DEMO_WARNING)
  assert.equal(result.note.demo, true)
  assert.equal(result.note.anchors.length, 3)
  assert.equal(result.note.body.startsWith(DEMO_BODY_PREFIX), true)
  assert.equal(result.liveAttempt.nodes.subtitles.code, 'NO_SUBTITLE')
  assert.equal(result.liveAttempt.nodes.comments.ok, true)
  assert.equal(result.graph.executed.includes('demo_fixture'), true)
  assert.equal(store.listNotes().length, 1)
  assert.equal(store.listNotes({ demo: true }).length, 1)
})

test('fixture fallback is opt-in: the default config returns a structured error', async (t) => {
  const { orchestrator, store } = liveSetup(t, { playerEmpty: true })
  const result = await orchestrator.run({ request: `${PRIMARY_BVID} 做成证据笔记` })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'LIVE_EVIDENCE_UNAVAILABLE')
  assert.equal(result.reason.code, 'NO_SUBTITLE')
  assert.equal(store.listNotes().length, 0)
})

test('demoFallback:false turns insufficient live evidence into a structured error', async (t) => {
  const { orchestrator, store } = liveSetup(t, {
    playerEmpty: true,
    config: { demoFallback: false },
  })
  const result = await orchestrator.run({ request: `${PRIMARY_BVID} 做成证据笔记` })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'LIVE_EVIDENCE_UNAVAILABLE')
  assert.equal(result.reason.stage, 'subtitles')
  assert.equal(result.graph.nodes.some((node) => node.id === 'demo_fixture'), false)
  assert.equal(store.listNotes().length, 0)
})

test('real live run aggregates fragmented subtitles into >=3 claims without prefixes', async (t) => {
  const fragmentedRows = [
    { from: 1, to: 2, content: '鸡腿肉带皮切成小块' },
    { from: 2.1, to: 3, content: '大小尽量切得均匀' },
    { from: 3.1, to: 4, content: '这样受热会更一致' },
    { from: 10, to: 11, content: '油温升到六成热左右' },
    { from: 11.1, to: 12, content: '再把鸡块慢慢下锅' },
    { from: 12.1, to: 13, content: '等外壳定型再翻动' },
    { from: 20, to: 21, content: '第一次炸好先捞出来' },
    { from: 21.1, to: 22, content: '等油温升高再复炸' },
    { from: 22.1, to: 23, content: '表皮吃起来会更酥脆' },
  ]
  const { orchestrator, store } = liveSetup(t, { subtitleRows: fragmentedRows })
  const result = await orchestrator.run({ request: `${PRIMARY_BVID} 做成证据笔记` })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.note.claims.length >= 3, true)
  for (const claim of result.note.claims) {
    assert.equal(/^(?:AI 转写|社区说法|外部资料|官方说明)/.test(claim.text), false)
  }
  assert.equal(result.note.anchors.length >= 3, true)
  assert.equal(result.note.anchors[0].start, 1)
  assert.equal(result.note.anchors[0].end, 4)
  assert.equal(
    result.note.anchors[0].quote.replace(/，/g, ''),
    fragmentedRows.slice(0, 3).map((row) => row.content).join(''),
  )
  assert.equal(result.note.anchors[0].evidence.subtitle, result.note.anchors[0].quote)
  for (const pendingRow of result.note.pending) {
    const claim = result.note.claims.find((row) => row.id === pendingRow.claimId)
    assert.ok(claim)
    if (!claim.text.includes('未能取得') && !claim.text.includes('没有可用评论')) {
      assert.equal(claim.anchors.length >= 1, true)
      assert.ok(result.note.anchors.some((anchor) => anchor.id === claim.anchors[0]))
    }
  }
  assert.equal(validateNote(result.note).ok, true, JSON.stringify(validateNote(result.note).errors))
  assert.equal(result.note.titleSource, 'source')
  assert.equal(result.note.title, '川味灶台：辣子鸡的油温与辣椒')
  assert.equal(store.listNotes().length, 1)
})

// ---------------------------------------------------------------------------
// A-lite: brief -> model writing
// ---------------------------------------------------------------------------

test('brief reads transcript and candidates without writing note, snapshot or journal', async (t) => {
  const { orchestrator, store, calls } = liveSetup(t)
  const result = await orchestrator.run({
    request: `${PRIMARY_BVID} 做成证据笔记`,
    brief: true,
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.mode, 'brief')
  assert.equal(result.brief.video.bvid, PRIMARY_BVID)
  assert.equal(result.brief.video.aid, PRIMARY_AID)
  assert.equal(result.brief.video.cid, PRIMARY_CID)
  assert.equal(result.brief.video.title, '川味灶台：辣子鸡的油温与辣椒')
  assert.equal(result.brief.video.owner, '川味灶台')
  assert.equal(result.brief.video.durationSec, 522)
  assert.equal(result.brief.truncated, false)
  assert.deepEqual(
    result.brief.transcript,
    LIVE_SUBTITLE_ROWS.map((row) => ({ start: row.from, end: row.to, text: row.content })),
  )
  assert.equal(result.brief.candidates.length, 4)
  assert.deepEqual(
    {
      claimId: result.brief.candidates[0].claimId,
      text: result.brief.candidates[0].text,
      start: result.brief.candidates[0].start,
      end: result.brief.candidates[0].end,
      highRisk: result.brief.candidates[0].highRisk,
    },
    {
      claimId: 'claim_1',
      text: '鸡腿肉带皮切成两厘米见方。',
      start: 12.5,
      end: 14,
      highRisk: true,
    },
  )
  assert.equal(store.listNotes().length, 0)
  assert.equal(store.listSources().length, 0)
  assert.equal(fs.existsSync(store.paths.tasksFile), false)
  const snapshotFiles = fs.existsSync(store.paths.snapshotsDir)
    ? fs.readdirSync(store.paths.snapshotsDir)
    : []
  assert.deepEqual(snapshotFiles, [])
  assert.equal(calls.some((call) => /comment\.bilibili\.com|\/x\/v2\/reply/.test(call.url)), false)
})

test('brief returns transcript and provenance for AI subtitles too', async (t) => {
  const { orchestrator, store } = liveSetup(t, {
    subtitleUrl: '//aisubtitle.hdslb.com/bfs/ai_subtitle/mock-1.json',
    subtitleLan: 'ai-zh',
    subtitleLanDoc: '中文（自动生成）',
  })
  const result = await orchestrator.run({
    request: `${PRIMARY_BVID} 做成证据笔记`,
    brief: true,
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.mode, 'brief')
  assert.equal(result.brief.provenance, 'ai')
  assert.equal(result.brief.sourceLevel, 'community')
  assert.equal(result.brief.transcript.length, 4)
  assert.equal(result.brief.candidates.length, 4)
  assert.equal(store.listNotes().length, 0)
})

test('model-authored title, overview and claims are persisted with anchors and high-risk pending kept', async (t) => {
  const { orchestrator, store } = liveSetup(t)
  const title = '辣子鸡选材与预处理要点'
  const overview = '这一期讲辣子鸡的选材和预处理两个关键环节。'
  const claims = [
    { text: '辣椒提前泡软会让口感更均匀', quote: '辣椒先用温水泡软再下锅。' },
    { text: '鸡腿肉切块大小会影响受热均匀', quote: '鸡腿肉带皮切成两厘米见方。' },
    { text: '腌制能让咸味更早进入鸡肉里', quote: '腌二十分钟让盐先进入肉里。' },
  ]
  const result = await orchestrator.run({
    request: `${PRIMARY_BVID} 做成证据笔记`,
    title,
    overview,
    claims,
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.note.title, title)
  assert.equal(result.note.titleSource, 'model')
  assert.equal(result.titleSource, 'model')
  assert.equal(result.note.source.title, '川味灶台：辣子鸡的油温与辣椒')
  assert.equal(result.note.overview, overview)
  assert.equal(result.note.body.startsWith(`${overview}\n\n`), true)
  assert.equal(result.note.claims.length, 3)
  const first = result.note.claims[0]
  assert.equal(first.text, '辣椒提前泡软会让口感更均匀[1]')
  assert.equal(first.unresolved, false)
  assert.deepEqual(first.cite, [1])
  const anchor = result.note.anchors.find((row) => row.id === first.anchors[0])
  assert.ok(anchor)
  assert.equal(anchor.quote, '辣椒先用温水泡软再下锅。')
  assert.equal(anchor.evidence.subtitle, '辣椒先用温水泡软再下锅。')
  assert.equal(anchor.start, 21)
  assert.equal(anchor.end, 23)
  const pendingClaims = result.note.claims.filter((claim) => claim.unresolved)
  assert.equal(pendingClaims.length, 2)
  for (const claim of pendingClaims) {
    assert.equal(claim.pendingReason, 'NO_SECOND_SOURCE')
    assert.deepEqual(claim.cite, [])
    assert.equal(claim.anchors.length, 1)
    const pendingAnchor = result.note.anchors.find((row) => row.id === claim.anchors[0])
    assert.ok(pendingAnchor)
  }
  assert.equal(result.warnings.includes('WRITING_FALLBACK'), false)
  assert.equal(result.warnings.includes('TITLE_REJECTED'), false)
  assert.equal(result.warnings.includes('OVERVIEW_REJECTED'), false)
  const validation = validateNote(result.note)
  assert.equal(validation.ok, true, JSON.stringify(validation.errors))
  assert.equal(validation.derived.bodyPure, true)
  assert.equal(result.note.quality.pendingFourPlaces, true)
  const persisted = store.getNote(result.noteId)
  assert.equal(persisted.title, title)
  assert.equal(persisted.overview, overview)
  assert.equal(persisted.titleSource, 'model')
  assert.equal(validateNote(persisted).ok, true)
})

test('invalid model claims fall back as a whole and never apply the model title or overview', async (t) => {
  const { orchestrator, store } = liveSetup(t)
  const cases = [
    [
      {
        title: '模型标题不应当落盘',
        overview: '模型导语也不应落盘。',
        claims: [
          { text: '辣椒提前泡软会让口感更均匀', quote: '辣椒先用温水泡软再下锅。' },
          { text: '鸡腿肉切块大小会影响受热均匀', quote: '完全对不上的字幕原文。' },
          { text: '腌制能让咸味更早进入鸡肉里', quote: '腌二十分钟让盐先进入肉里。' },
        ],
      },
      'quote mismatch',
    ],
    [
      {
        claims: [
          { text: '辣椒提前泡软会让口感更均匀', quote: '辣椒先用温水泡软再下锅。' },
          { text: '辣椒提前泡软会让口感更均匀', quote: '辣椒先用温水泡软再下锅。' },
          { text: '腌制能让咸味更早进入鸡肉里', quote: '腌二十分钟让盐先进入肉里。' },
        ],
      },
      'duplicate claim',
    ],
    [
      {
        claims: [
          { text: '参见 12:30 的做法更省事', quote: '辣椒先用温水泡软再下锅。' },
          { text: '鸡腿肉切块大小会影响受热均匀', quote: '鸡腿肉带皮切成两厘米见方。' },
          { text: '腌制能让咸味更早进入鸡肉里', quote: '腌二十分钟让盐先进入肉里。' },
        ],
      },
      'impure text',
    ],
    [
      {
        claims: [
          { text: '辣椒提前泡软会让口感更均匀', quote: '辣椒先用温水泡软再下锅。' },
          { text: '鸡腿肉切块大小会影响受热均匀', quote: '鸡腿肉带皮切成两厘米见方。' },
        ],
      },
      'too few claims',
    ],
  ]
  for (const [input, label] of cases) {
    const result = await orchestrator.run({ request: `${PRIMARY_BVID} 做成证据笔记`, ...input })
    assert.equal(result.ok, true, `${label}: ${JSON.stringify(result)}`)
    assert.equal(result.warnings.includes('WRITING_FALLBACK'), true, label)
    assert.equal(result.note.title, '川味灶台：辣子鸡的油温与辣椒', label)
    assert.equal(result.note.titleSource, 'source', label)
    assert.equal(result.note.overview, undefined, label)
    assert.equal(
      result.note.claims.some((claim) => claim.text.includes('辣椒提前泡软会让口感更均匀')),
      false,
      label,
    )
    assert.equal(validateNote(result.note).ok, true, label)
  }
  assert.equal(store.listNotes().length, 1)
})

test('model claims accept a multi-row newline quote and anchor it to the matched row window', async (t) => {
  const { orchestrator } = liveSetup(t)
  const multiQuote = `${LIVE_SUBTITLE_ROWS[2].content}\n${LIVE_SUBTITLE_ROWS[3].content}`
  const claims = [
    { text: '鸡腿肉带皮切块更适合这道菜', quote: LIVE_SUBTITLE_ROWS[0].content },
    { text: '提前腌制能让咸味进入肉里', quote: LIVE_SUBTITLE_ROWS[1].content },
    { text: '辣椒泡软后再复炸口感更酥脆', quote: multiQuote },
  ]
  const result = await orchestrator.run({
    request: `${PRIMARY_BVID} 做成证据笔记`,
    claims,
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.warnings.includes('WRITING_FALLBACK'), false)
  assert.equal(result.note.claims.length, 3)
  const third = result.note.claims[2]
  const anchor = result.note.anchors.find((row) => row.id === third.anchors[0])
  assert.ok(anchor)
  assert.equal(anchor.start, 21)
  assert.equal(anchor.end, 37.5)
  const normalizedQuote = `${LIVE_SUBTITLE_ROWS[2].content} ${LIVE_SUBTITLE_ROWS[3].content}`
  assert.equal(anchor.quote, normalizedQuote)
  assert.equal(anchor.evidence.subtitle, normalizedQuote)
  assert.equal(anchor.quote.includes(LIVE_SUBTITLE_ROWS[2].content), true)
  assert.equal(anchor.quote.includes(LIVE_SUBTITLE_ROWS[3].content), true)
  assert.equal(validateNote(result.note).ok, true, JSON.stringify(validateNote(result.note).errors))
})

test('invalid model title or overview is rejected with warnings without blocking the note', async (t) => {
  const { orchestrator } = liveSetup(t)
  const badTitles = ['辣'.repeat(121), '看看 https://example.com 的辣子鸡做法', '   ']
  for (const badTitle of badTitles) {
    const result = await orchestrator.run({
      request: `${PRIMARY_BVID} 做成证据笔记`,
      title: badTitle,
    })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.note.title, '川味灶台：辣子鸡的油温与辣椒')
    assert.equal(result.note.titleSource, 'source')
    assert.equal(result.warnings.includes('TITLE_REJECTED'), true)
    assert.equal(validateNote(result.note).ok, true)
  }
  for (const badOverview of [
    '这期内容看 https://example.com 就明白',
    '   ',
  ]) {
    const result = await orchestrator.run({
      request: `${PRIMARY_BVID} 做成证据笔记`,
      overview: badOverview,
    })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.warnings.includes('OVERVIEW_REJECTED'), true)
    assert.equal(result.note.overview, undefined)
    assert.equal(result.note.titleSource, 'source')
    assert.equal(validateNote(result.note).ok, true)
  }
  const spaced = await orchestrator.run({
    request: `${PRIMARY_BVID} 做成证据笔记`,
    title: '  辣子鸡的  选材与预处理  ',
    overview: '  这一期讲辣子鸡的选材与预处理。  ',
  })
  assert.equal(spaced.ok, true, JSON.stringify(spaced))
  assert.equal(spaced.note.title, '辣子鸡的 选材与预处理')
  assert.equal(spaced.note.titleSource, 'model')
  assert.equal(spaced.note.overview, '这一期讲辣子鸡的选材与预处理。')
  assert.equal(spaced.note.body.startsWith('这一期讲辣子鸡的选材与预处理。\n\n'), true)
  assert.equal(validateNote(spaced.note).ok, true)
  const longerTitle = '辣'.repeat(61)
  const longerOverview = '辣'.repeat(400)
  const roomy = await orchestrator.run({
    request: PRIMARY_BVID + ' 长标题与长导语不再被小上限拒绝',
    title: longerTitle,
    overview: longerOverview,
  })
  assert.equal(roomy.ok, true, JSON.stringify(roomy))
  assert.equal(roomy.note.title, longerTitle, 'a 61-character title is no longer rejected')
  assert.equal(roomy.note.overview, longerOverview, 'a 400-character overview is no longer rejected')
  assert.equal(validateNote(roomy.note).ok, true)
})

// ---------------------------------------------------------------------------
// TaskGraph reuse and branch invalidation
// ---------------------------------------------------------------------------

test('re-running the same request reuses every done node without network calls', async (t) => {
  const { store, calls, orchestrator } = liveSetup(t)
  const request = `${PRIMARY_BVID} 做成证据笔记`
  const first = await orchestrator.run({ request })
  assert.equal(first.ok, true, JSON.stringify(first))
  const callsAfterFirst = calls.length
  assert.ok(callsAfterFirst >= 5)
  const notesAfterFirst = store.listNotes().length

  const second = await orchestrator.run({ request })
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(calls.length, callsAfterFirst, 'no new network calls on reuse')
  assert.equal(second.noteId, first.noteId)
  assert.equal(store.listNotes().length, notesAfterFirst)
  assert.deepEqual(second.graph.executed, [])
  for (const id of ['resolve', 'meta', 'subtitles', 'danmaku', 'comments', 'compose', 'write']) {
    assert.equal(second.graph.reused.includes(id), true, `${id} should be reused`)
  }

  const journal = JSON.parse(fs.readFileSync(store.paths.tasksFile, 'utf8'))
  assert.equal(journal.nodes.every((node) => node.status === 'done'), true)
  assert.equal(second.graph.taskId, journal.taskId)
})

test('a rephrased request reuses the unchanged evidence branch', async (t) => {
  const directory = tempWorkspace(t)
  const calls = []
  const fetchImpl = mockFetch(makeLiveRoutes(), calls)
  const store = makeStore(directory)
  const first = await createOrchestrator({
    store,
    now: () => new Date('2026-12-10T04:00:00.000Z'),
    fetchImpl,
  }).run({
    request: `${PRIMARY_BVID} 做成证据笔记`,
  })
  assert.equal(first.ok, true, JSON.stringify(first))
  const callsAfterFirst = calls.length

  const second = await createOrchestrator({
    store,
    now: () => new Date('2026-12-10T05:00:00.000Z'),
    fetchImpl,
  }).run({
    request: `把 ${PRIMARY_BVID} 整理成证据笔记`,
  })
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(second.graph.executed.includes('resolve'), true)
  for (const id of ['meta', 'subtitles', 'danmaku', 'comments']) {
    assert.equal(second.graph.reused.includes(id), true, `${id} should be reused`)
  }
  assert.equal(second.graph.executed.includes('compose'), true)
  assert.equal(calls.length - callsAfterFirst, 0)
})

test('changing one input invalidates only its branch, and a new object writes a new note', async (t) => {
  const directory = tempWorkspace(t)
  const calls = []
  const fetchImpl = mockFetch(makeLiveRoutes(), calls)
  const store = makeStore(directory)
  const request = `${PRIMARY_BVID} 做成证据笔记`

  const first = await createOrchestrator({
    store,
    now: fixedNow,
    fetchImpl,
    config: { maxDanmaku: 1 },
  }).run({ request })
  assert.equal(first.ok, true, JSON.stringify(first))
  const callsBeforeBranch = calls.length

  const second = await createOrchestrator({
    store,
    now: fixedNow,
    fetchImpl,
    config: { maxDanmaku: 50 },
  }).run({ request })
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(second.noteId, first.noteId)
  assert.equal(second.graph.executed.includes('danmaku'), true)
  assert.equal(second.graph.executed.includes('compose'), true)
  for (const id of ['resolve', 'meta', 'subtitles', 'comments']) {
    assert.equal(second.graph.reused.includes(id), true, `${id} should not be invalidated`)
  }
  const newCalls = calls.slice(callsBeforeBranch)
  assert.equal(newCalls.length, 1, 'only the danmaku request should run')
  assert.equal(/comment\.bilibili\.com/.test(newCalls[0].url), true)

  const third = await createOrchestrator({
    store,
    now: fixedNow,
    fetchImpl,
    config: { maxDanmaku: 50 },
  }).run({ request: `${SECONDARY_BVID} 做成证据笔记` })
  assert.equal(third.ok, true, JSON.stringify(third))
  assert.notEqual(third.noteId, first.noteId)
  assert.equal(third.graph.executed.includes('resolve'), true)
  assert.equal(third.graph.executed.includes('meta'), true)
  assert.equal(third.note.source.bvid, SECONDARY_BVID)
  assert.equal(store.listNotes().length, 2)
  assert.equal(store.getNote(first.noteId).source.bvid, PRIMARY_BVID)
  assert.equal(
    store.listSources().length,
    first.note.anchors.length + third.note.anchors.length,
  )
  assert.equal(store.readSource(first.note.anchors[0].id).noteId, first.noteId)
  assert.equal(store.readSource(third.note.anchors[0].id).noteId, third.noteId)
})

test('a failed evidence node is retried on the next run', async (t) => {
  const directory = tempWorkspace(t)
  const store = makeStore(directory)
  const badCalls = []
  const bad = createOrchestrator({
    store,
    now: fixedNow,
    fetchImpl: mockFetch([[/.*/, { status: 500, body: '' }]], badCalls),
  })
  const first = await bad.run({ request: PRIMARY_BVID + ' 做成证据笔记' })
  assert.equal(first.ok, false)
  const journal = JSON.parse(fs.readFileSync(store.paths.tasksFile, 'utf8'))
  assert.equal(
    journal.nodes.some((node) => node.status === 'failed'),
    true,
  )

  const goodCalls = []
  const good = createOrchestrator({
    store,
    now: fixedNow,
    fetchImpl: mockFetch(makeLiveRoutes(), goodCalls),
  })
  const second = await good.run({ request: PRIMARY_BVID + ' 做成证据笔记' })
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(second.graph.executed.includes('meta'), true)
  assert.equal(goodCalls.length > 0, true)
  assert.equal(store.listNotes().length, 1)
})

// ---------------------------------------------------------------------------
// Knowledge-base reads through the orchestrator
// ---------------------------------------------------------------------------

test('kb_search and get_note read through the same store', async (t) => {
  const directory = tempWorkspace(t)
  const store = makeStore(directory)
  const orchestrator = createOrchestrator({ store, now: fixedNow, config: { mode: 'demo' } })
  const run = await orchestrator.run({ request: '关于辣子鸡的教程' })
  assert.equal(run.ok, true)

  const hits = orchestrator.kbSearch('辣子鸡')
  assert.equal(hits.ok, true)
  assert.equal(hits.hits.length, 1)
  assert.equal(hits.hits[0].id, run.noteId)
  assert.equal(hits.hits[0].snippet.length > 0, true)

  const got = orchestrator.getNote(run.noteId)
  assert.equal(got.ok, true)
  assert.equal(got.note.id, run.noteId)
  assert.equal(validateNote(got.note).ok, true)

  const missing = orchestrator.getNote('note_missing_0001')
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'NOTE_NOT_FOUND')

  const status = orchestrator.status()
  assert.equal(status.ok, true)
  assert.equal(status.mode, 'demo')
  assert.equal(status.lastTask.taskId, run.graph.taskId)
})

test('a credential-shaped request is refused before journaling or network', async (t) => {
  const { orchestrator, store, calls } = liveSetup(t)
  const result = await orchestrator.run({ request: 'SESSDATA=abc123 做成笔记' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'CREDENTIAL_IN_PAYLOAD')
  assert.equal(calls.length, 0)
  assert.equal(fs.existsSync(store.paths.tasksFile), false)
})

test('a blank request is refused before touching the network', async (t) => {
  const directory = tempWorkspace(t)
  const calls = []
  const store = makeStore(directory)
  const orchestrator = createOrchestrator({
    store,
    now: fixedNow,
    fetchImpl: mockFetch(makeLiveRoutes(), calls),
  })
  const result = await orchestrator.run({ request: '   ' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'REQUEST_REQUIRED')
  assert.equal(calls.length, 0)
})

// ---------------------------------------------------------------------------
// E6: configurable transcript order + host speech fallback
// ---------------------------------------------------------------------------

function fakeLocalSpeech() {
  const calls = { prepare: [], resolve: [], transcribe: [] }
  const provider = {
    id: 'sensevoice-local', name: 'SenseVoice Small', location: 'host-local',
    languages: ['auto', 'zh'], preparation: { phase: 'standby' }, downloadSources: ['https://huggingface.co'],
  }
  return {
    calls,
    service: {
      snapshot: () => ({ providers: [provider], selection: { mode: 'auto', providerId: 'auto', language: 'auto' } }),
      prepare: (id, options) => calls.prepare.push([id, options]),
      cancelPreparation: async () => {},
      resolve: (request) => { calls.resolve.push(request); return { ...request } },
      transcribe: async (spec) => {
        calls.transcribe.push(spec)
        return { text: '第一句测试口播内容。第二句测试口播内容。第三句测试口播内容。', audioSeconds: 8, inferenceSeconds: 1 }
      },
    },
  }
}

function speechDeps(seconds = 8) {
  return {
    downloadAudio: async () => ({ ok: true, path: 'fake-audio.m4a' }),
    decodePcm: async () => ({ ok: true, pcm: Buffer.alloc(32000 * seconds, 0x11) }),
    chunkTimeoutMs: 5000,
  }
}

test('E6 brief: local speech first uses the configured host provider and returns ai provenance', async (t) => {
  const { orchestrator, store, calls } = liveSetup(t, {
    playerEmpty: true,
    config: { minLiveAnchors: 3, transcript: { order: ['local', 'bilibili'], localProviderId: 'sensevoice-local', language: 'zh' } },
  })
  const speech = fakeLocalSpeech()
  const result = await orchestrator.run({
    request: `${PRIMARY_BVID} 做成证据笔记`, brief: true,
    ctx: { speechToText: speech.service, speechDeps: speechDeps() },
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.mode, 'brief')
  assert.equal(result.brief.transcriptSource, 'local_asr')
  assert.equal(result.brief.provenance, 'ai')
  assert.equal(result.brief.sourceLevel, 'community')
  assert.equal(result.brief.transcript.length >= 3, true)
  assert.equal(result.brief.asrProvider.id, 'sensevoice-local')
  assert.equal(speech.calls.resolve[0].providerId, 'sensevoice-local')
  assert.equal(speech.calls.resolve[0].language, 'zh')
  assert.equal(speech.calls.transcribe.length, 1)
  assert.deepEqual(result.brief.transcriptAttempts.map((row) => row.source), ['local'])
  // The caller asked for local first; Bilibili subtitles are not fetched first.
  assert.equal(calls.some((call) => /player\/wbi\/v2/.test(call.url)), false)
  assert.equal(store.listNotes().length, 0)
})

test('E6 brief: bilibili first falls through to local speech when there is no subtitle; subtitle-only keeps NO_SUBTITLE', async (t) => {
  const fallback = liveSetup(t, {
    playerEmpty: true,
    config: { minLiveAnchors: 3, transcript: { order: ['bilibili', 'local'] } },
  })
  const speech = fakeLocalSpeech()
  const result = await fallback.orchestrator.run({
    request: `${PRIMARY_BVID} 做成证据笔记`, brief: true,
    ctx: { speechToText: speech.service, speechDeps: speechDeps() },
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.brief.transcriptSource, 'local_asr')
  assert.deepEqual(result.brief.transcriptAttempts.map((row) => [row.source, row.ok]), [['bilibili', false], ['local', true]])
  assert.equal(speech.calls.transcribe.length, 1)

  const onlySubs = liveSetup(t, {
    playerEmpty: true,
    config: { minLiveAnchors: 3, transcript: { order: ['bilibili'] } },
  })
  const none = await onlySubs.orchestrator.run({ request: `${PRIMARY_BVID} 做成证据笔记`, brief: true })
  assert.equal(none.ok, false)
  assert.equal(none.code, 'NO_SUBTITLE')
})

test('E6 brief: local speech configured but host service missing records a structured attempt, not a fake transcript', async (t) => {
  const { orchestrator } = liveSetup(t, {
    playerEmpty: true,
    config: { minLiveAnchors: 3, transcript: { order: ['local', 'bilibili'] } },
  })
  const result = await orchestrator.run({ request: `${PRIMARY_BVID} 做成证据笔记`, brief: true })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'NO_SUBTITLE')
  assert.equal(result.transcriptAttempts.some((row) => row.source === 'local' && row.ok === false && row.code === 'SPEECH_UNAVAILABLE'), true)
})

test('E6 full run: local speech transcript becomes note claims + anchors and keeps the transcript sidecar', async (t) => {
  const { orchestrator, store } = liveSetup(t, {
    playerEmpty: true,
    config: { minLiveAnchors: 3, transcript: { order: ['local'], localProviderId: 'sensevoice-local' } },
  })
  const speech = fakeLocalSpeech()
  const result = await orchestrator.run({
    request: `${PRIMARY_BVID} 做成证据笔记`,
    ctx: { speechToText: speech.service, speechDeps: speechDeps() },
  })
  assert.equal(result.ok, true, JSON.stringify({ code: result.code, reason: result.reason, warnings: result.warnings }))
  assert.equal(result.mode, 'live')
  assert.equal(result.note.source.provenance, 'ai')
  assert.equal(result.transcriptSource, 'local_asr')
  assert.equal(result.transcriptSidecarSaved, true)
  assert.equal(result.note.claims.length >= 3, true)
  assert.equal(result.note.anchors.length >= 3, true)
  for (const anchor of result.note.anchors) {
    assert.equal(anchor.provenance, 'ai')
    assert.equal(anchor.sourceLevel, 'community')
    assert.equal(Number.isFinite(anchor.start) && Number.isFinite(anchor.end), true)
    assert.equal(anchor.end <= 8, true)
  }
  const sidecar = store.readTranscript(result.note.id)
  assert.equal(sidecar.provenance, 'ai')
  assert.equal(sidecar.transcriptSource, 'local_asr')
  assert.equal(sidecar.rows.length >= 3, true)
  assert.equal(sidecar.rows[0].text.includes('第一句测试口播内容'), true)
  assert.equal(fs.existsSync(store.paths.tasksFile), true)
})

function fakePluginLocalHub() {
  const calls = []
  const localEngine = {
    listProviders() {
      return LOCAL_SPEECH_PRESETS.map((preset) => ({
        id: preset.id, name: preset.name, location: 'host-local', languages: [...preset.languages],
        chunkSeconds: preset.chunkSeconds, sizeBytes: preset.sizeBytes, displaySize: preset.displaySize,
        family: preset.family, protocol: preset.protocol, requiresApiKey: false, note: preset.note,
        preparation: { phase: 'standby' },
      }))
    },
    async transcribe({ providerId, audio, language }) {
      calls.push({ providerId, bytes: audio.length, language })
      return { text: '第一句插件本地听写测试。第二句插件本地听写测试。第三句插件本地听写测试。', inferenceSeconds: 0.3 }
    },
  }
  const credentials = {
    describe: async () => ({ configured: false, source: null, writable: true }),
    resolve: async () => null,
    set: async () => {},
    unset: async () => {},
  }
  const hub = createSpeechHub({ hostService: () => undefined, localEngine, credentials })
  return { hub, calls }
}

test('E6 hub: orchestrator resolves a plugin local provider id and splits by its 30 s chunkSeconds', async (t) => {
  const { orchestrator } = liveSetup(t, {
    playerEmpty: true,
    config: { minLiveAnchors: 3, transcript: { order: ['local'], localProviderId: 'zhiku-whisper-tiny', language: 'zh' } },
  })
  const speech = fakePluginLocalHub()
  await speech.hub.refreshCredentials()
  const result = await orchestrator.run({
    request: `${PRIMARY_BVID} 做成证据笔记`, brief: true,
    ctx: { speechToText: speech.hub, speechDeps: speechDeps(65) },
  })
  assert.equal(result.ok, true, JSON.stringify({ code: result.code, errors: result.errors, attempts: result.attempts }))
  assert.equal(result.brief.transcriptSource, 'local_asr')
  assert.equal(result.brief.asrProvider.id, 'zhiku-whisper-tiny')
  assert.equal(result.brief.asrProvider.name, LOCAL_SPEECH_PRESETS[0].name)
  assert.equal(speech.calls.length, 3, '65 s PCM at 30 s chunks becomes three recognizer calls')
  assert.ok(speech.calls.every((call) => call.providerId === 'zhiku-whisper-tiny' && call.language === 'zh'))
  assert.deepEqual(result.brief.transcriptAttempts, [{ source: 'local', ok: true, providerId: 'zhiku-whisper-tiny', rows: result.brief.transcript.length }])
})

test('E6 hub: an unconfigured plugin cloud provider falls through to plugin local and records both attempts', async (t) => {
  const { orchestrator } = liveSetup(t, {
    playerEmpty: true,
    config: {
      minLiveAnchors: 3,
      transcript: {
        order: ['cloud', 'local'], cloudProviderId: 'zhiku-groq-whisper-turbo',
        localProviderId: 'zhiku-whisper-tiny', language: 'auto',
      },
    },
  })
  const speech = fakePluginLocalHub()
  await speech.hub.refreshCredentials()
  const result = await orchestrator.run({
    request: `${PRIMARY_BVID} 做成证据笔记`, brief: true,
    ctx: { speechToText: speech.hub, speechDeps: speechDeps(65) },
  })
  assert.equal(result.ok, true, JSON.stringify({ code: result.code, errors: result.errors, attempts: result.attempts }))
  assert.equal(result.brief.transcriptSource, 'local_asr')
  assert.equal(result.brief.asrProvider.id, 'zhiku-whisper-tiny')
  assert.deepEqual(
    result.brief.transcriptAttempts.map((row) => [row.source, row.ok, row.providerId, row.code ?? null, row.phase ?? null]),
    [
      ['cloud', false, 'zhiku-groq-whisper-turbo', 'ASR_PROVIDER_UNAVAILABLE', 'unavailable'],
      ['local', true, 'zhiku-whisper-tiny', null, null],
    ],
  )
  assert.ok(speech.calls.length >= 3)
  assert.ok(speech.calls.every((call) => call.providerId === 'zhiku-whisper-tiny'))
})
