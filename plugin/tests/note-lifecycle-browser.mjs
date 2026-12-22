#!/usr/bin/env node
/*
 * Real-browser acceptance for the note-lifecycle UI in plugin/client.js.
 *
 *   node plugin/tests/note-lifecycle-browser.mjs
 *   node plugin/tests/note-lifecycle-browser.mjs --only=lifecycle-edit --viewport=390x800
 *   node plugin/tests/note-lifecycle-browser.mjs --shots=some/dir
 *
 * It reuses browser-smoke's page builder and CDP driver: the real client.js
 * bundle runs its hooks/effects/onClick handlers in the fake-React runtime to
 * build each state, then a real Chrome/Edge opens the rendered HTML and the
 * existing pageAudit measures geometry, font floors, contrast and hit areas.
 * Lifecycle classes are passed as optional extras, so the same 12.5px text
 * floor and container-overflow checks apply to the new controls.
 *
 * Keyboard tab-trap / focus-restore are NOT verified here: the browser opens
 * static HTML without React event wiring (the existing keyboardEvidence marks
 * that SKIP and records only the DOM facts). No network, no real data root,
 * no credentials. Artifacts go to the system temp directory by default.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { pageAudit } from './browser-smoke/audit.mjs'
import { evaluate, findBrowser, launchBrowser, openPage, screenshot, sendKey } from './browser-smoke/browser.mjs'
import { keyboardEvidence } from './browser-smoke/keyboard.mjs'
import {
  createPageBuilder,
  LIFECYCLE_PAGES,
  LIFECYCLE_INFO_SELECTORS,
  LIFECYCLE_OVERFLOW_SELECTORS,
  LIFECYCLE_CLIP_SELECTORS
} from './browser-smoke/pages.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..')

function parseArgs(argv) {
  const args = { only: [], viewports: [], shots: true, softRuntime: false, timeoutMs: 20000 }
  for (const raw of argv) {
    if (raw === '--help' || raw === '-h') args.help = true
    else if (raw === '--no-shots') args.shots = false
    else if (raw === '--soft-runtime') args.softRuntime = true
    else if (raw.startsWith('--only=')) args.only = raw.slice(7).split(',').map(function (item) { return item.trim() }).filter(Boolean)
    else if (raw.startsWith('--viewport=')) args.viewports = raw.slice(11).split(',').map(function (item) { return item.trim() }).filter(Boolean)
    else if (raw.startsWith('--timeout=')) args.timeoutMs = Number(raw.slice(10)) || 20000
    else if (raw.startsWith('--shots=')) args.shotsDir = raw.slice(8)
    else if (raw.startsWith('--browser=')) args.browser = raw.slice(10)
    else if (raw === '--list') args.list = true
    else throw new Error('note-lifecycle-browser: unknown argument ' + raw)
  }
  return args
}

function log(line) { process.stdout.write(line + '\n') }

function dedupe(list) {
  const seen = new Set()
  const out = []
  for (const item of list) { if (!seen.has(item)) { seen.add(item); out.push(item) } }
  return out
}

function auditExpression(config) {
  return '(' + pageAudit.toString() + ')(' + JSON.stringify(config) + ')'
}

function channelOf(browserPath) {
  const name = path.basename(browserPath).toLowerCase()
  if (name.indexOf('msedge') >= 0) return 'Edge'
  if (name.indexOf('chrome') >= 0) return 'Chrome'
  return name
}

function versionOf(browserPath) {
  try {
    const dir = path.dirname(browserPath)
    const candidates = fs.readdirSync(dir).filter(function (name) { return /^\d+\.\d+\.\d+\.\d+$/.test(name) })
    return candidates.sort().pop() || ''
  } catch (error) {
    return ''
  }
}

const LIMITATIONS = [
  '真实 Chrome/Edge 打开的是由 client.js 预渲染的静态 HTML；click/hooks/effects 在 Node 的 fake-React runtime 中真实执行，但浏览器端没有挂载 React 事件。',
  '因此真实键盘 Tab 焦点陷阱、Shift+Tab、Esc 关闭与焦点归还未在本脚本中通过：keyboardEvidence 明确报 SKIP，只记录 DOM 的 role/aria-modal/可聚焦数量等证据。',
  '菜单/弹窗的位置由真实 client.js 的定位逻辑计算；Node runtime 的触发按钮没有 CSS 布局，所以生命周期菜单步骤向触发按钮 onClick 传入在当前视口真实渲染页中测得的触发矩形（1440x900 右缘 1403px，390x800 右缘 359px），再由浏览器审计最终菜单位置。若触发按钮的布局或样式改动，需要同步 pages.mjs 的 menuTriggerBox 测量值。',
  '本脚本审计静态渲染后的几何、样式与 ARIA，不证明真实宿主里的指针手感；可聚焦元素数量等键盘证据由浏览器读取，但交互流程未执行。',
  '未测试输入修改后的保存提交、移入回收站/永久清除提交成功后的列表刷新；画面对应的确认弹窗与按钮已审计。'
]

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.list) {
    for (const page of createPageBuilder({ pluginDir: pluginDir, pages: LIFECYCLE_PAGES }).list()) {
      log(page.name + '  [' + page.viewports.join(', ') + ']  ' + page.label + (page.modal ? '  modal=' + page.modal : ''))
    }
    return 0
  }
  if (args.help) {
    log('note-lifecycle-browser: audits the note edit / recycle-bin lifecycle UI of plugin/client.js in a real Chrome/Edge.')
    log('  --only=name[,name]     limit to these lifecycle pages')
    log('  --viewport=WxH[,...]   limit to these viewports')
    log('  --shots=dir            screenshot directory (default: system temp)')
    log('  --no-shots             skip screenshots')
    log('  --soft-runtime         render/effect exceptions warn instead of fail')
    log('  --browser=path         use this Chrome/Edge instead of autodetect')
    log('  --list                 print the lifecycle page catalogue and exit')
    log('  --timeout=ms           per-page load timeout')
    return 0
  }

  const builder = createPageBuilder({ pluginDir: pluginDir, pages: LIFECYCLE_PAGES })
  let pages = builder.list()
  if (args.only.length) pages = pages.filter(function (page) { return args.only.indexOf(page.name) >= 0 })
  if (!pages.length) { log('note-lifecycle-browser: FAIL (no page matched --only=' + args.only.join(',') + ')'); return 1 }

  const browser = findBrowser(args.browser)
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zhiku-lifecycle-browser-'))
  if (!browser.path) {
    log('note-lifecycle-browser: SKIP (no Chrome/Edge)')
    log('  tried: ' + browser.tried.join(', '))
    log('  note: 生命周期界面的布局、对比度、命中区与键盘均未在真实浏览器里验证。')
    const skipped = {
      tool: 'note-lifecycle-browser',
      generatedAt: new Date().toISOString(),
      status: 'skip',
      reason: 'no Chrome/Edge found',
      tried: browser.tried,
      pages: pages.map(function (page) { return page.name }),
      note: 'SKIP 不等于通过：本次没有渲染也没有测量任何页面。'
    }
    const skippedFile = path.join(outDir, 'note-lifecycle-browser-report.json')
    fs.writeFileSync(skippedFile, JSON.stringify(skipped, null, 2))
    log('  report: ' + skippedFile)
    return 0
  }

  const shotDir = args.shotsDir || path.join(outDir, 'shots')
  if (args.shots) fs.mkdirSync(shotDir, { recursive: true })

  const cases = []
  const rendered = new Map()
  for (const page of pages) {
    const viewports = args.viewports.length
      ? page.viewports.filter(function (viewport) { return args.viewports.indexOf(viewport) >= 0 })
      : page.viewports
    for (const viewport of viewports) {
      const started = Date.now()
      let built
      try {
        built = await builder.build(page.name, viewport)
      } catch (error) {
        cases.push({ page: page.name, viewport: viewport, status: 'fail', buildError: String(error && error.message), failures: [{ check: 'harness.build', detail: String(error && error.stack || error) }], buildMs: Date.now() - started })
        continue
      }
      const file = path.join(outDir, page.name + '-' + viewport + '.html')
      fs.writeFileSync(file, built.fileHtml)
      const runtimeFailures = []
      for (const item of dedupe(built.renderErrors.map(function (error) { return error.component + ': ' + error.message }))) {
        runtimeFailures.push({ check: 'runtime.render', detail: item })
      }
      for (const item of dedupe(built.renderWarnings.filter(function (line) { return line.indexOf('effect threw') === 0 }))) {
        runtimeFailures.push({ check: 'runtime.effect', detail: item })
      }
      const entry = {
        page: page.name,
        viewport: viewport,
        theme: page.theme,
        file: file,
        buildMs: Date.now() - started,
        missing: built.missing,
        missingKeys: built.missingKeys,
        stats: built.stats,
        runtimeFailures: args.softRuntime ? [] : runtimeFailures,
        softRuntimeFailures: args.softRuntime ? runtimeFailures : []
      }
      cases.push(entry)
      rendered.set(page.name + '@' + viewport, built)
    }
  }

  log('note-lifecycle-browser: ' + channelOf(browser.path) + ' ' + versionOf(browser.path) + ' · ' + browser.path)
  log('  pages: ' + pages.length + ' · cases: ' + cases.length + ' · artifacts: ' + outDir)
  const version = JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8')).version
  const clientPath = process.env.BN_SMOKE_CLIENT || path.join(pluginDir, 'client.js')
  const clientBytes = fs.readFileSync(clientPath)
  const clientHash = crypto.createHash('sha256').update(clientBytes).digest('hex').slice(0, 12)
  log('  client.js ' + clientBytes.length + ' bytes · sha256 ' + clientHash + ' · plugin ' + version)

  let session = null
  const results = []
  try {
    session = await launchBrowser(browser.path, { width: 1440, height: 900, timeoutMs: args.timeoutMs })
    for (const entry of cases) {
      if (entry.buildError) { results.push(entry); continue }
      const built = rendered.get(entry.page + '@' + entry.viewport)
      const pageSpec = pages.find(function (page) { return page.name === entry.page })
      try {
        await session.cdp.send('Emulation.setEmulatedMedia', {
          media: '',
          features: [{ name: 'prefers-color-scheme', value: entry.theme === 'dark' ? 'dark' : 'light' }]
        })
        await openPage(session, { file: entry.file, width: built.width, height: built.height, waitMs: 120 })
        const audit = await evaluate(session, auditExpression({
          bodySelectors: built.bodySelectors,
          clipSelectors: builder.clipSelectors.concat(LIFECYCLE_CLIP_SELECTORS),
          extraInfoSelectors: LIFECYCLE_INFO_SELECTORS,
          extraOverflowSelectors: LIFECYCLE_OVERFLOW_SELECTORS,
          inlineExempt: ['p', 'li', 'blockquote', 'dd', 'figcaption', '.bn-claim-text', '.bn-body-text', '.bn-read-deck', '.bn-claim']
        }))
        const keyboard = pageSpec && pageSpec.modal
          ? await keyboardEvidence(
            function (expression) { return evaluate(session, expression) },
            { selector: pageSpec.modal },
            function (key, modifiers) { return sendKey(session, key, modifiers) }
          )
          : { status: 'skip', reason: 'not-an-overlay-page', detail: '该页面没有模态弹层，键盘陷阱不适用。' }
        let shot = ''
        if (args.shots) {
          shot = path.join(shotDir, entry.page + '-' + entry.viewport + '.png')
          try { await screenshot(session, shot) } catch (error) { shot = '' }
        }
        let probeFailures = []
        let probeChecks = 0
        let probeDetails = []
        if (built.probe) {
          try {
            const probeResult = await evaluate(session, built.probe)
            const probeList = Array.isArray(probeResult) ? probeResult : [probeResult]
            for (const item of probeList) {
              probeChecks += 1
              probeDetails.push({ ok: !!(item && item.ok === true), detail: item && item.detail ? String(item.detail) : '' })
              if (!item || item.ok !== true) probeFailures.push({ check: 'probe', detail: item && item.detail ? String(item.detail) : 'behaviour probe failed', group: 'probe' })
            }
          } catch (error) {
            probeFailures.push({ check: 'probe.error', detail: String(error && error.message || error), group: 'probe' })
          }
        }
        const failures = (audit.failures || []).slice().concat(probeFailures)
        for (const item of entry.runtimeFailures) failures.push(item)
        const status = failures.length ? 'fail' : (entry.missing.length ? 'skip' : 'pass')
        results.push(Object.assign({}, entry, {
          status: status,
          failures: failures,
          probes: probeChecks,
          probeDetails: probeDetails,
          checks: audit.counts,
          notes: audit.notes.slice(0, 24),
          metrics: audit.metrics,
          keyboard: keyboard,
          screenshot: shot
        }))
      } catch (error) {
        results.push(Object.assign({}, entry, {
          status: 'fail',
          failures: [{ check: 'harness.browser', detail: String(error && error.message || error) }],
          keyboard: { status: 'skip', reason: 'browser-error' }
        }))
      }
    }
  } finally {
    if (session) await session.close()
  }

  const summary = { pass: 0, fail: 0, skip: 0 }
  for (const result of results) summary[result.status] += 1
  const allFailures = []
  for (const result of results) {
    for (const failure of result.failures || []) {
      allFailures.push({ page: result.page, viewport: result.viewport, check: failure.check, detail: failure.detail })
    }
  }

  for (const result of results) {
    if (result.buildError) { log('FAIL  ' + result.page + ' (build) ' + result.buildError); continue }
    const m = result.metrics || {}
    const parts = []
    if (m.textNodes !== undefined) parts.push('text ' + m.textNodes)
    if (m.minFontSize !== null && m.minFontSize !== undefined) parts.push('min ' + m.minFontSize + 'px')
    if (m.minInfoFontSize !== null && m.minInfoFontSize !== undefined) parts.push('info-min ' + m.minInfoFontSize + 'px')
    if (m.minContrast !== null && m.minContrast !== undefined) parts.push('contrast ' + Number(m.minContrast).toFixed(2) + ':1')
    if (m.minHit !== null && m.minHit !== undefined) parts.push('min-hit ' + m.minHit.w + 'x' + m.minHit.h)
    if (m.interactive !== undefined) parts.push('targets ' + m.interactive)
    if (result.probes) parts.push('probes ' + result.probes)
    log((result.status === 'pass' ? 'PASS  ' : result.status === 'skip' ? 'SKIP  ' : 'FAIL  ') + result.page + ' @ ' + result.viewport + '  ' + parts.join(' · '))
    const groups = new Map()
    for (const failure of result.failures || []) {
      const key = failure.check + '|' + (failure.group || '')
      const group = groups.get(key) || { check: failure.check, group: failure.group || '', count: 0, sample: failure.detail }
      group.count += 1
      groups.set(key, group)
    }
    for (const group of groups.values()) {
      log('      - [' + group.check + '] ' + group.sample + (group.count > 1 ? '  (×' + group.count + ', ' + group.group + ')' : ''))
    }
    if (result.missing && result.missing.length) log('      · harness drift (SKIP reason): ' + result.missing.join(' | '))
    if (result.keyboard && result.keyboard.status === 'skip' && result.keyboard.facts) {
      log('      · keyboard: SKIP (' + result.keyboard.reason + '); role=' + result.keyboard.facts.role + ' aria-modal=' + result.keyboard.facts.ariaModal + ' focusable inside=' + result.keyboard.facts.focusableInside + ' outside=' + result.keyboard.facts.focusableOutside + ' first=' + result.keyboard.facts.firstInside)
    }
  }
  const keyboardSkips = results.filter(function (result) { return result.keyboard && result.keyboard.status === 'skip' && result.keyboard.facts })
  if (args.shots) log('screenshots: ' + shotDir)
  log('summary: ' + summary.pass + ' pass, ' + summary.fail + ' fail, ' + summary.skip + ' page skip; keyboard-only SKIP: ' + keyboardSkips.length)
  log('note: keyboard SKIPs are not counted as passes; focus/trap/Esc wiring is not exercised on static HTML.')

  const report = {
    tool: 'note-lifecycle-browser',
    generatedAt: new Date().toISOString(),
    browser: { channel: channelOf(browser.path), path: browser.path, version: versionOf(browser.path) },
    plugin: { dir: pluginDir, version: version, client: clientPath, clientBytes: clientBytes.length, clientSha256: clientHash },
    artifacts: outDir,
    screenshots: args.shots ? shotDir : '',
    summary: summary,
    limitations: LIMITATIONS,
    keyboardSkips: keyboardSkips.length,
    failures: allFailures,
    cases: results.map(function (result) {
      return {
        page: result.page,
        viewport: result.viewport,
        theme: result.theme,
        status: result.status,
        failures: result.failures || [],
        checks: result.checks || {},
        probes: result.probes || 0,
        probeDetails: result.probeDetails || [],
        metrics: result.metrics || {},
        notes: (result.notes || []).map(function (note) { return note.kind + ': ' + note.detail }),
        keyboard: result.keyboard || null,
        screenshot: result.screenshot || '',
        html: result.file || '',
        stats: result.stats || {},
        missingKeys: result.missingKeys || []
      }
    })
  }
  const reportFile = path.join(outDir, 'note-lifecycle-browser-report.json')
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2))
  log('report: ' + reportFile)
  log(summary.fail ? 'note-lifecycle-browser: FAIL (' + summary.fail + ' case' + (summary.fail === 1 ? '' : 's') + ')' : 'note-lifecycle-browser: PASS')
  return summary.fail ? 1 : 0
}

main().then(function (code) { process.exitCode = code }).catch(function (error) {
  const message = String(error && error.message || error)
  process.stderr.write(message.indexOf('note-lifecycle-browser:') === 0 ? message + '\n' : 'note-lifecycle-browser: ERROR ' + (error && error.stack || error) + '\n')
  process.exitCode = 1
})
