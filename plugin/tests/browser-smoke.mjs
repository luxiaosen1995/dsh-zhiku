#!/usr/bin/env node
/*
 * Real-browser smoke for plugin/client.js.
 *
 *   node plugin/tests/browser-smoke.mjs            # all pages, all viewports
 *   node plugin/tests/browser-smoke.mjs --only=reading,palette
 *   node plugin/tests/browser-smoke.mjs --viewport=900x800 --no-shots
 *
 * What it does:
 *   1. loads the real bundle in the fake-React runtime (hooks, effects, refs);
 *   2. renders the workbench, knowledge base, settings sheet, command palette,
 *      project manager, narrow library drawer, and the empty/error states with
 *      fixture data and no network;
 *   3. opens each page in a local Chrome/Edge over CDP at the host viewports;
 *   4. audits real geometry and computed styles: horizontal overflow, clipped
 *      text, the 11px floor, contrast on the composed background, 24x24 hit
 *      targets, accessible names, and the modal's keyboard affordances.
 *
 * No npm dependency, no build step, no network, no credentials, no real data.
 * When no local Chromium exists it prints exactly one SKIP line and exits 0.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { pageAudit } from './browser-smoke/audit.mjs'
import { evaluate, findBrowser, launchBrowser, openPage, screenshot, sendKey, waitForAnimations } from './browser-smoke/browser.mjs'
import { keyboardEvidence } from './browser-smoke/keyboard.mjs'
import { createPageBuilder } from './browser-smoke/pages.mjs'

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
    else throw new Error('browser-smoke: unknown argument ' + raw)
  }
  return args
}

function log(line) {
  process.stdout.write(line + '\n')
}

function dedupe(list) {
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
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

function caseLabel(pageName, viewport) {
  return pageName + ' @ ' + viewport
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.list) {
    for (const page of createPageBuilder({ pluginDir: pluginDir }).list()) {
      log(page.name + '  [' + page.viewports.join(', ') + ']  ' + page.label + (page.modal ? '  modal=' + page.modal : ''))
    }
    return 0
  }
  if (args.help) {
    log('browser-smoke: renders plugin/client.js pages and audits them in a real Chrome/Edge over CDP.')
    log('  --only=name[,name]     limit to these pages')
    log('  --viewport=WxH[,...]   limit to these viewports')
    log('  --shots=dir            screenshot directory (default: system temp)')
    log('  --no-shots             skip screenshots')
    log('  --soft-runtime         render/effect exceptions warn instead of fail')
    log('  --browser=path         use this Chrome/Edge instead of autodetect')
    log('  --list                 print the page catalogue and exit')
    log('  --timeout=ms           per-page load timeout')
    return 0
  }

  const builder = createPageBuilder({ pluginDir: pluginDir })
  let pages = builder.list()
  if (args.only.length) pages = pages.filter(function (page) { return args.only.indexOf(page.name) >= 0 })
  if (!pages.length) {
    log('browser-smoke: FAIL (no page matched --only=' + args.only.join(',') + ')')
    return 1
  }

  const browser = findBrowser(args.browser)
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bili-notes-browser-smoke-'))
  if (!browser.path) {
    // Nothing can be verified without a browser, so say exactly that and stop
    // before rendering: a page nobody can measure is not evidence.
    log('browser-smoke: SKIP (no Chrome/Edge)')
    log('  tried: ' + browser.tried.join(', '))
    log('  note: 布局、对比度、命中区与键盘均未在真实浏览器里验证。')
    const skipped = {
      tool: 'browser-smoke',
      generatedAt: new Date().toISOString(),
      status: 'skip',
      reason: 'no Chrome/Edge found',
      tried: browser.tried,
      pages: pages.map(function (page) { return page.name }),
      note: 'SKIP 不等于通过：本次没有渲染也没有测量任何页面。'
    }
    const skippedFile = path.join(outDir, 'browser-smoke-report.json')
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
      if (built.hostFailure) runtimeFailures.push({ check: 'host.panels', detail: built.hostFailure })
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

  log('browser-smoke: ' + channelOf(browser.path) + ' ' + versionOf(browser.path) + ' · ' + browser.path)
  log('  pages: ' + pages.length + ' · cases: ' + cases.length + ' · artifacts: ' + outDir)

  const version = JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8')).version
  const clientPath = process.env.BN_SMOKE_CLIENT || path.join(pluginDir, 'client.js')
  const clientBytes = fs.readFileSync(clientPath)
  const clientHash = crypto.createHash('sha256').update(clientBytes).digest('hex').slice(0, 12)
  log('  client.js ' + clientBytes.length + ' bytes · sha256 ' + clientHash + ' · plugin ' + version + (process.env.BN_SMOKE_CLIENT ? ' (BN_SMOKE_CLIENT)' : ''))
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
        await waitForAnimations(session)
        const audit = await evaluate(session, auditExpression({
          bodySelectors: built.bodySelectors,
          clipSelectors: builder.clipSelectors,
          // Citation chips and other targets that live inside a sentence are
          // exempt from the 24px rule (WCAG 2.5.8 inline exception).
          inlineExempt: ['p', 'li', 'blockquote', 'dd', 'figcaption', '.bn-claim-text', '.bn-body-text', '.bn-read-deck', '.bn-claim']
        }))
        const keyboard = pageSpec && pageSpec.modal
          ? await keyboardEvidence(
            function (expression) { return evaluate(session, expression) },
            { selector: pageSpec.modal },
            function (key, modifiers) { return sendKey(session, key, modifiers) }
          )
          : { status: 'skip', reason: 'not-an-overlay-page', detail: '该页面没有模态弹层。' }
        let shot = ''
        if (args.shots) {
          shot = path.join(shotDir, entry.page + '-' + entry.viewport + '.png')
          try { await screenshot(session, shot) } catch (error) { shot = '' }
        }
        let probeFailures = []
        let probeChecks = 0
        if (built.probe) {
          try {
            const probeResult = await evaluate(session, built.probe)
            const probeList = Array.isArray(probeResult) ? probeResult : [probeResult]
            for (const item of probeList) {
              probeChecks += 1
              if (!item || item.ok !== true) {
                probeFailures.push({ check: 'probe', detail: item && item.detail ? String(item.detail) : 'behaviour probe failed', group: 'probe' })
              }
            }
          } catch (error) {
            probeFailures.push({ check: 'probe.error', detail: String(error && error.message || error), group: 'probe' })
          }
        }
        const failures = (audit.failures || []).slice().concat(probeFailures)
        for (const item of entry.runtimeFailures) failures.push(item)
        // A landmark the harness expects but the bundle no longer renders means
        // the harness drifted (a renamed class or a moved surface), so it is a
        // SKIP with the reason, never a silent pass and never a false failure.
        const status = failures.length ? 'fail' : (entry.missing.length ? 'skip' : 'pass')
        results.push(Object.assign({}, entry, {
          status: status,
          failures: failures,
          probes: probeChecks,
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

  // ---- summary ---------------------------------------------------------
  const summary = { pass: 0, fail: 0, skip: 0 }
  for (const result of results) summary[result.status] += 1
  const allFailures = []
  for (const result of results) {
    for (const failure of result.failures || []) {
      allFailures.push({ page: result.page, viewport: result.viewport, check: failure.check, detail: failure.detail })
    }
  }
  const allMissingKeys = dedupe(results.flatMap(function (result) { return result.missingKeys || [] }))
  const allSoft = dedupe(results.flatMap(function (result) { return result.softRuntimeFailures || [] }))

  for (const result of results) {
    if (result.buildError) {
      log('FAIL  ' + result.page + ' (build) ' + result.buildError)
      continue
    }
    const metrics = result.metrics || {}
    const parts = []
    if (metrics.textNodes !== undefined) parts.push('text ' + metrics.textNodes)
    if (metrics.minFontSize !== null && metrics.minFontSize !== undefined) parts.push('min ' + metrics.minFontSize + 'px')
    if (metrics.minContrast !== null && metrics.minContrast !== undefined) parts.push('contrast ' + Number(metrics.minContrast).toFixed(2) + ':1')
    if (metrics.interactive !== undefined) parts.push('targets ' + metrics.interactive)
    if (result.probes) parts.push('probes ' + result.probes)
    log((result.status === 'pass' ? 'PASS  ' : result.status === 'skip' ? 'SKIP  ' : 'FAIL  ') + caseLabel(result.page, result.viewport) + '  ' + parts.join(' · '))
    // One line per (check, class) group: thirteen identical 20px markers is one
    // defect, not thirteen. The JSON keeps every instance for triage.
    const groups = new Map()
    for (const failure of result.failures || []) {
      const groupKey = failure.check + '|' + (failure.group || '')
      const group = groups.get(groupKey) || { check: failure.check, group: failure.group || '', count: 0, sample: failure.detail }
      group.count += 1
      groups.set(groupKey, group)
    }
    for (const group of groups.values()) {
      log('      - [' + group.check + '] ' + group.sample + (group.count > 1 ? '  (×' + group.count + ', ' + group.group + ')' : ''))
    }
    if (result.missing && result.missing.length) log('      · harness drift (SKIP reason): ' + result.missing.join(' | '))
    if (result.keyboard && result.keyboard.status === 'skip' && result.keyboard.facts) {
      const probe = result.keyboard.probe || {}
      log('      · keyboard: SKIP (' + result.keyboard.reason + '); dialog role=' + result.keyboard.facts.role + ' aria-modal=' + result.keyboard.facts.ariaModal + ' focusable inside=' + result.keyboard.facts.focusableInside + ' outside=' + result.keyboard.facts.focusableOutside)
      if (probe.afterTab !== undefined) log('        Tab -> ' + probe.afterTab + ' (inside dialog: ' + probe.tabStayedInside + '), Shift+Tab -> ' + probe.afterShiftTab + ', Esc -> ' + probe.afterEscape)
    }
  }
  if (allSoft.length) {
    log('runtime warnings (downgraded with --soft-runtime):')
    for (const item of allSoft) log('  ! ' + item.detail)
  }
  if (allMissingKeys.length) {
    log('missing i18n keys rendered as raw keys: ' + allMissingKeys.join(', '))
  }
  const keyboardSkips = results.filter(function (result) { return result.keyboard && result.keyboard.status === 'skip' && result.keyboard.facts })
  if (keyboardSkips.length) {
    log('keyboard: ' + keyboardSkips.length + ' overlay page(s) reported SKIP; see needs in the report.')
  }
  if (args.shots) log('screenshots: ' + shotDir)
  log('summary: ' + summary.pass + ' pass, ' + summary.fail + ' fail, ' + summary.skip + ' page skip; keyboard-only SKIP: ' + keyboardSkips.length)
  if (keyboardSkips.length) log('note: keyboard SKIPs are not counted as passes; run the interaction suite in a real host before claiming keyboard acceptance.')

  const report = {
    tool: 'browser-smoke',
    generatedAt: new Date().toISOString(),
    browser: { channel: channelOf(browser.path), path: browser.path, version: versionOf(browser.path) },
    plugin: { dir: pluginDir, version: version, client: clientPath, clientBytes: clientBytes.length, clientSha256: clientHash },
    artifacts: outDir,
    screenshots: args.shots ? shotDir : '',
    summary: summary,
    missingI18nKeys: allMissingKeys,
    softRuntimeFailures: allSoft,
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
        metrics: result.metrics || {},
        notes: (result.notes || []).map(function (note) { return note.kind + ': ' + note.detail }),
        keyboard: result.keyboard || null,
        screenshot: result.screenshot || '',
        stats: result.stats || {},
        missingKeys: result.missingKeys || []
      }
    })
  }
  const reportFile = path.join(outDir, 'browser-smoke-report.json')
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2))
  log('report: ' + reportFile)
  log(summary.fail ? 'browser-smoke: FAIL (' + summary.fail + ' case' + (summary.fail === 1 ? '' : 's') + ')' : 'browser-smoke: PASS')
  return summary.fail ? 1 : 0
}

main().then(function (code) {
  process.exitCode = code
}).catch(function (error) {
  const message = String(error && error.message || error)
  process.stderr.write(message.indexOf('browser-smoke:') === 0 ? message + '\n' : 'browser-smoke: ERROR ' + (error && error.stack || error) + '\n')
  process.exitCode = 1
})
