/*
 * In-page audit. It runs inside the real browser (through CDP) and reads real
 * layout and computed styles: no CSS text matching. The informational-text
 * selector allowlist is the only class-name input, and it is judged on the
 * element's computed font-size, never on stylesheet text.
 *
 * It answers five questions for every page and viewport:
 *   - does anything overflow horizontally, and is key text clipped;
 *   - is visible text at least 11px and readable (contrast against the real
 *     composed background);
 *   - is informational text (semantic classes / table cells) at least 12.5px;
 *   - is every interactive target at least 24x24 and does an icon-only one have
 *     an accessible name;
 *   - (reported, not judged) what would a Tab press reach.
 *
 * Decorative and disabled text is reported with the reason instead of silently
 * passing, so the allowlist stays auditable.
 */

export function pageAudit(config) {
  const cfg = config || {}
  const vw = window.innerWidth
  const vh = window.innerHeight
  const failures = []
  const notes = []
  const counts = {}
  const metrics = { viewport: { w: vw, h: vh }, minFontSize: null, minInfoFontSize: null, minContrast: null, minHit: null, textNodes: 0, interactive: 0 }

  const BODY_SELECTORS = cfg.bodySelectors || []
  const CLIP_SELECTORS = cfg.clipSelectors || []
  // Allowlisted as decoration, with the reason: skeletons (aria-hidden anyway),
  // rules and grips (no text), preset thumbnails (a sketch, the label carries the
  // name), brand mark (a letter drawn as a mark), KB twist/glyph (aria-hidden),
  // and the breadcrumb slash, which is punctuation between two links.
  const DECOR_CLASSES = cfg.decorClasses || ['bn-skel', 'bn-rule', 'bn-grip', 'bn-preset-thumb', 'bn-brand-mark', 'bn-kb-twist', 'bn-kb-glyph', 'bn-wide-rule', 'bn-crumb-sep']
  // D-03 · informational text floor (12.5px). Only semantic class names and
  // table cells are judged; decorative badges/keycaps are left to decorReason
  // so the 11px allowance for ornaments cannot be mistaken for a regression.
  const INFO_SELECTORS = cfg.infoSelectors || [
    'td', 'th',
    '.bn-j-table', '.bn-j-summary', '.bn-j-batch', '.bn-j-empty', '.bn-j-msg', '.bn-j-tag',
    '.bn-prune-row', '.bn-prune-msg', '.bn-prune-sum', '.bn-prune-empty', '.bn-pg-modal-note', '.bn-pg-modal-src',
    '.bn-tpl-prompt-label', '.bn-tpl-prompt-edit', '.bn-tpl-idrow', '.bn-tpl-idinput', '.bn-tpl-save-state', '.bn-tpl-apply-err',
    '.bn-kb-src-off', '.bn-kb-archrow', '.bn-kb-archbtn', '.bn-kb-th', '.bn-kb-idx', '.bn-kb-kind', '.bn-kb-steps', '.bn-kb-empty',
    '.bn-set-switch-busy', '.bn-set-live-note', '.bn-set-lead', '.bn-set-pending-note', '.bn-set-txt', '.bn-set-static',
    '.bn-vd-snapchip', '.bn-vd-snapwindow', '.bn-vd-snap-note', '.bn-vd-row-sm', '.bn-vd-none', '.bn-vd-video-state',
    '.bn-s-id', '.bn-s-fine', '.bn-s-acc-t', '.bn-s-tree-item', '.bn-s-import-hint', '.bn-top-import-hint', '.bn-s-chev-g',
    '.bn-top-meta', '.bn-top-saved', '.bn-top-bind', '.bn-top-stats', '.bn-top-crumb', '.bn-foot',
    '.bn-rd-meta', '.bn-rd-k', '.bn-rd-st', '.bn-rd-cnt', '.bn-rd-tool-note', '.bn-rd-sec-h', '.bn-rd-out', '.bn-rd-proof-note',
    '.bn-web-meta', '.bn-web-sub', '.bn-web-crumb', '.bn-web-err', '.bn-web-bh', '.bn-web-none', '.bn-web-video-state',
    '.bn-ev-tm', '.bn-ev-hint', '.bn-ev-verdict', '.bn-ev-emptyrow',
    '.bn-lib-chip', '.bn-lib-date', '.bn-lib-tag', '.bn-lib-folder-note', '.bn-lib-t', '.bn-lib-empty',
    '.bn-tpl-kind', '.bn-tpl-use', '.bn-tpl-n', '.bn-tpl-foot', '.bn-tpl-ghost-desc',
    '.bn-pg-kicker', '.bn-pg-path', '.bn-pg-btn', '.bn-pane-title', '.bn-pane-kicker'
  ]
  const INFO_MIN_FONT = 12.5
  // Callers can add page-specific informational classes (for example the note
  // lifecycle menu, recycle-bin rows and edit dialog). Defaults stay as before.
  const EXTRA_INFO_SELECTORS = cfg.extraInfoSelectors || []
  const INLINE_EXEMPT = cfg.inlineExempt || ['p', 'li', 'blockquote', 'dd', 'figcaption']
  const DRAG_PATTERN = /split|gutter|grip|divider|resize|scrim|rail-spacer/
  const SKIP_TAGS = { SVG: 1, PATH: 1, CIRCLE: 1, RECT: 1, LINE: 1, POLYLINE: 1, POLYGON: 1, G: 1, SCRIPT: 1, STYLE: 1, TEMPLATE: 1, NOSCRIPT: 1, HEAD: 1, META: 1, LINK: 1, TITLE: 1 }

  function bump(key) {
    counts[key] = (counts[key] || 0) + 1
  }

  function fail(check, detail, extra) {
    const entry = { check: check, detail: detail }
    if (extra) Object.assign(entry, extra)
    failures.push(entry)
    bump(check + '.failed')
  }

  function groupOf(el) {
    const className = typeof el.className === 'string' ? el.className.split(/\s+/).filter(Boolean)[0] : ''
    return className || el.tagName.toLowerCase()
  }

  // ---- colour ------------------------------------------------------------
  function parseColor(value) {
    const text = String(value || '').trim()
    if (!text) return null
    if (text === 'transparent') return { r: 0, g: 0, b: 0, a: 0 }
    let match = text.match(/^rgba?\(([^)]+)\)$/)
    if (match) {
      const parts = match[1].split(/[,\s\/]+/).filter(function (part) { return part !== '' }).map(Number)
      if (parts.length < 3 || parts.some(function (n) { return !Number.isFinite(n) })) return null
      return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 }
    }
    match = text.match(/^color\(srgb\s+([^\s\)]+)\s+([^\s\)]+)\s+([^\s\)\/]+)(?:\s*\/\s*([^\s\)]+))?\)$/)
    if (match) {
      const r = Number(match[1])
      const g = Number(match[2])
      const b = Number(match[3])
      const a = match[4] === undefined ? 1 : Number(match[4])
      if (![r, g, b].every(function (n) { return Number.isFinite(n) })) return null
      return { r: r * 255, g: g * 255, b: b * 255, a: Number.isFinite(a) ? a : 1 }
    }
    return null
  }

  function over(top, bottom) {
    const alpha = Math.max(0, Math.min(1, top.a === undefined ? 1 : top.a))
    return {
      r: top.r * alpha + bottom.r * (1 - alpha),
      g: top.g * alpha + bottom.g * (1 - alpha),
      b: top.b * alpha + bottom.b * (1 - alpha),
      a: 1
    }
  }

  function luminance(color) {
    const channel = function (value) {
      const c = Math.max(0, Math.min(255, value)) / 255
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
    }
    return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b)
  }

  function contrastRatio(a, b) {
    const la = luminance(a)
    const lb = luminance(b)
    const light = Math.max(la, lb)
    const dark = Math.min(la, lb)
    return (light + 0.05) / (dark + 0.05)
  }

  function opacityOf(el) {
    let value = 1
    let node = el
    while (node && node.nodeType === 1) {
      const style = getComputedStyle(node)
      const own = Number(style.opacity)
      if (Number.isFinite(own)) value *= own
      node = node.parentElement
    }
    return value
  }

  function backgroundOf(el) {
    const chain = []
    let node = el
    while (node && node.nodeType === 1) {
      chain.push(node)
      node = node.parentElement
    }
    let bg = { r: 255, g: 255, b: 255, a: 1 }
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const style = getComputedStyle(chain[i])
      if (style.backgroundImage && style.backgroundImage !== 'none') return null
      const color = parseColor(style.backgroundColor)
      if (color && color.a > 0) bg = over(color, bg)
    }
    return bg
  }

  function describe(el) {
    const className = typeof el.className === 'string' ? el.className.split(/\s+/).filter(Boolean).slice(0, 3).join('.') : ''
    const tag = el.tagName.toLowerCase()
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40)
    return tag + (className ? '.' + className : '') + (text ? ' "' + text + '"' : '')
  }

  function rectOf(el) {
    const rect = el.getBoundingClientRect()
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height }
  }

  function isVisible(el, style) {
    if (el.getClientRects().length === 0) return false
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false
    const rect = rectOf(el)
    return rect.width > 0 && rect.height > 0
  }

  function matchesSelector(el, list) {
    for (const selector of list) {
      try { if (el.matches(selector)) return true } catch (error) { /* a bad selector must not break the run */ }
    }
    return false
  }

  function closestSelector(el, list) {
    for (const selector of list) {
      try {
        const found = el.closest(selector)
        if (found) return true
      } catch (error) { /* ignore */ }
    }
    return false
  }

  function disabledAncestor(el) {
    try { return Boolean(el.closest('[disabled], [aria-disabled="true"]')) } catch (error) { return false }
  }

  function decorReason(el) {
    if (el.getAttribute('aria-hidden') === 'true') return 'aria-hidden decoration'
    if (el.getAttribute('aria-hidden') === '') return 'aria-hidden decoration'
    if (el.hasAttribute('disabled')) return 'disabled control'
    if (disabledAncestor(el)) return 'inside a disabled control'
    const className = typeof el.className === 'string' ? el.className : ''
    for (const needle of DECOR_CLASSES) if (className.indexOf(needle) >= 0) return 'decorative class ' + needle
    if (el.tagName === 'KBD') return 'keycap hint'
    return ''
  }

  function ownText(el) {
    let text = ''
    for (const child of el.childNodes) {
      if (child.nodeType === 3) text += child.textContent
    }
    return text.replace(/\s+/g, ' ').trim()
  }

  // ---- 1. horizontal overflow -------------------------------------------
  const docEl = document.documentElement
  metrics.document = { scrollWidth: docEl.scrollWidth, clientWidth: docEl.clientWidth }
  if (docEl.scrollWidth > docEl.clientWidth + 1) {
    fail('overflow.document', 'the document is ' + (docEl.scrollWidth - docEl.clientWidth) + 'px wider than the viewport', { scrollWidth: docEl.scrollWidth, clientWidth: docEl.clientWidth })
  }
  const OVERFLOW_TARGETS = ['.bn-root', '.bn-workspace', '.bn-app', '.bn-main', '.bn-top', '.bn-pages', '.bn-page', '.bn-rd-scroll', '.bn-rd-paper', '.bn-side', '.bn-side-drawer', '.bn-web-body', '.bn-pg-modal', '.bn-tpl-grid', '.bn-lib-list', '.bn-kb-two', '.bn-set-wrap', '.bn-library-shell', '.bn-sheet', '.bn-lib-drawer', '.bn-kb', '.bn-settings', '.bn-read-scroll', '.bn-read-content', '.bn-context', '.bn-claims', '.bn-split']
  for (const selector of OVERFLOW_TARGETS) {
    for (const el of document.querySelectorAll(selector)) {
      const style = getComputedStyle(el)
      if (!isVisible(el, style)) continue
      bump('overflow.checked')
      if (el.scrollWidth > el.clientWidth + 1) {
        fail('overflow.container', describe(el) + ' scrolls horizontally by ' + (el.scrollWidth - el.clientWidth) + 'px', { selector: selector, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, group: selector })
      }
      const rect = rectOf(el)
      if (rect.right > vw + 1 || rect.left < -1) {
        fail('overflow.container', describe(el) + ' extends outside the viewport (' + Math.round(rect.left) + '..' + Math.round(rect.right) + ' of ' + vw + ')', { selector: selector, group: selector })
      }
    }
  }
  const EXTRA_OVERFLOW_TARGETS = cfg.extraOverflowSelectors || []
  for (const selector of EXTRA_OVERFLOW_TARGETS) {
    for (const el of document.querySelectorAll(selector)) {
      const style = getComputedStyle(el)
      if (!isVisible(el, style)) continue
      bump('overflow.checked')
      if (el.scrollWidth > el.clientWidth + 1) {
        fail('overflow.container', describe(el) + ' scrolls horizontally by ' + (el.scrollWidth - el.clientWidth) + 'px', { selector: selector, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, group: selector })
      }
      const rect = rectOf(el)
      if (rect.right > vw + 1 || rect.left < -1) {
        fail('overflow.container', describe(el) + ' extends outside the viewport (' + Math.round(rect.left) + '..' + Math.round(rect.right) + ' of ' + vw + ')', { selector: selector, group: selector })
      }
    }
  }

  // ---- 2. key text is not clipped ---------------------------------------
  const ANCHOR_SELECTORS = CLIP_SELECTORS
  for (const selector of ANCHOR_SELECTORS) {
    for (const el of document.querySelectorAll(selector)) {
      const style = getComputedStyle(el)
      if (!isVisible(el, style)) continue
      bump('clip.checked')
      const rect = rectOf(el)
      if (rect.right > vw + 1 || rect.left < -1) {
        fail('clip.viewport', describe(el) + ' is outside the viewport', { selector: selector })
      }
      if (el.scrollWidth > el.clientWidth + 1) {
        fail('clip.self', describe(el) + ' clips its own text (' + el.scrollWidth + ' > ' + el.clientWidth + ')', { selector: selector, group: selector })
      }
      let ancestor = el.parentElement
      while (ancestor && ancestor !== document.body) {
        const as = getComputedStyle(ancestor)
        if (as.overflowX !== 'visible') {
          const ar = rectOf(ancestor)
          if (ar.width > 0 && (rect.right > ar.right + 1 || rect.left < ar.left - 1)) {
            fail('clip.ancestor', describe(el) + ' is clipped by ' + describe(ancestor), { selector: selector, group: selector })
          }
          break
        }
        ancestor = ancestor.parentElement
      }
    }
  }

  // every nowrap / hidden-overflow text container must fit
  for (const el of document.querySelectorAll('body *')) {
    if (SKIP_TAGS[el.tagName]) continue
    const text = ownText(el)
    if (!text) continue
    const style = getComputedStyle(el)
    if (!isVisible(el, style)) continue
    if (el.scrollWidth > el.clientWidth + 1) {
      const reason = decorReason(el)
      if (reason) { notes.push({ kind: 'clip', detail: describe(el) + ' overflows but is ' + reason }); continue }
      const clips = style.overflowX === 'hidden' || style.overflowX === 'clip'
      const ellipsis = style.textOverflow === 'ellipsis'
      const hasTitle = Boolean(el.getAttribute('title'))
      if (ellipsis) {
        notes.push({ kind: 'clip', detail: describe(el) + ' truncates with an ellipsis (' + (el.scrollWidth - el.clientWidth) + 'px hidden' + (hasTitle ? ', full text in title' : ', no title to read the rest') + ')' })
        continue
      }
      if (!clips && !ellipsis) {
        // nowrap inside a visible box paints outside its own box; it can still
        // collide with the next cell, so record it without calling it clipped.
        notes.push({ kind: 'overflow', detail: describe(el) + ' paints past its box by ' + (el.scrollWidth - el.clientWidth) + 'px' })
        continue
      }
      fail('clip.generic', describe(el) + ' hides text: ' + el.scrollWidth + 'px content in ' + el.clientWidth + 'px', { group: groupOf(el) })
    }
  }

  // ---- 3. font size and contrast -----------------------------------------
  let bodyTexts = 0
  for (const el of document.querySelectorAll('body *')) {
    if (SKIP_TAGS[el.tagName]) continue
    const text = ownText(el)
    if (!text) continue
    const style = getComputedStyle(el)
    if (!isVisible(el, style)) continue
    metrics.textNodes += 1
    const fontSize = parseFloat(style.fontSize)
    const reason = decorReason(el)
    if (!reason) {
      if (metrics.minFontSize === null || fontSize < metrics.minFontSize) metrics.minFontSize = fontSize
      if (Number.isFinite(fontSize) && fontSize < 11) {
        fail('font.too-small', describe(el) + ' is ' + fontSize + 'px', { group: groupOf(el) })
      }
      // Informational copy (metadata, table cells, captions, form labels)
      // must clear the 12.5px floor; the global 11px floor above remains for
      // the few decorative badges that are not in this semantic allowlist.
      if (closestSelector(el, INFO_SELECTORS) || closestSelector(el, EXTRA_INFO_SELECTORS)) {
        bump('font.info.checked')
        if (metrics.minInfoFontSize === null || fontSize < metrics.minInfoFontSize) metrics.minInfoFontSize = fontSize
        if (Number.isFinite(fontSize) && fontSize + 0.01 < INFO_MIN_FONT) {
          fail('font.info-too-small', describe(el) + ' is ' + fontSize + 'px, informational text needs ' + INFO_MIN_FONT + 'px', { group: groupOf(el), fontSize: fontSize })
        }
      }
    }
    if (reason) { notes.push({ kind: 'contrast', detail: describe(el) + ' skipped: ' + reason }) ; continue }
    const isBody = closestSelector(el, BODY_SELECTORS)
    if (isBody) bodyTexts += 1
    const bg = backgroundOf(el)
    if (!bg) { notes.push({ kind: 'contrast', detail: describe(el) + ' skipped: background image or gradient' }) ; continue }
    const fgColor = parseColor(style.color)
    if (!fgColor) {
      notes.push({ kind: 'contrast', detail: describe(el) + ' skipped: unparsable colour ' + style.color })
      continue
    }
    const opacity = opacityOf(el)
    const fg = over({ r: fgColor.r, g: fgColor.g, b: fgColor.b, a: (fgColor.a === undefined ? 1 : fgColor.a) * opacity }, bg)
    const ratio = contrastRatio(fg, bg)
    if (metrics.minContrast === null || ratio < metrics.minContrast) metrics.minContrast = ratio
    const required = isBody ? 7 : 4.5
    bump('contrast.checked')
    if (ratio + 0.01 < required) {
      fail('contrast.low', describe(el) + ' is ' + ratio.toFixed(2) + ':1, needs ' + required + ':1', { ratio: Number(ratio.toFixed(2)), required: required, color: style.color, group: groupOf(el) })
    }
  }
  metrics.bodyTexts = bodyTexts
  if (BODY_SELECTORS.length && bodyTexts === 0) {
    notes.push({ kind: 'contrast', detail: 'the note body was not identifiable on this page, so the 7:1 body rule was not applied' })
  }

  // ---- 4. hit boxes and accessible names ---------------------------------
  const INTERACTIVE = 'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"], [role="switch"], [role="link"], [role="listitem"], [tabindex="0"]'
  function labelOf(el) {
    try {
      if (el.labels && el.labels.length) return el.labels[0]
      return el.closest('label')
    } catch (error) {
      return null
    }
  }

  function accessibleName(el) {
    const aria = el.getAttribute('aria-label')
    if (aria && aria.trim()) return aria.trim()
    const labelled = el.getAttribute('aria-labelledby')
    if (labelled) {
      const parts = labelled.split(/\s+/).map(function (id) { const node = document.getElementById(id); return node ? node.textContent : '' }).join(' ').trim()
      if (parts) return parts
    }
    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
    if (text) return text
    const label = labelOf(el)
    if (label) {
      const labelText = (label.innerText || label.textContent || '').replace(/\s+/g, ' ').trim()
      if (labelText) return labelText
    }
    const title = el.getAttribute('title')
    if (title && title.trim()) return title.trim()
    const img = el.querySelector('img[alt]')
    if (img && img.getAttribute('alt') && img.getAttribute('alt').trim()) return img.getAttribute('alt').trim()
    const svgTitle = el.querySelector('svg title')
    if (svgTitle && svgTitle.textContent.trim()) return svgTitle.textContent.trim()
    return ''
  }
  for (const el of document.querySelectorAll(INTERACTIVE)) {
    const style = getComputedStyle(el)
    if (!isVisible(el, style)) continue
    metrics.interactive += 1
    bump('hit.checked')
    // A checkbox drawn small inside a label is hit through the label.
    // A text input with a separate <label for> is its own target; measuring
    // the label's line box instead would report ~20px for a 43px-tall input.
    const boxOwner = (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio') && labelOf(el)) ? labelOf(el) : el
    const rect = rectOf(boxOwner)
    const className = typeof el.className === 'string' ? el.className : ''
    if (rect.width < 24 || rect.height < 24) {
      if (DRAG_PATTERN.test(className)) { notes.push({ kind: 'hit', detail: describe(el) + ' is a drag target (' + Math.round(rect.width) + 'x' + Math.round(rect.height) + ')' }); }
      else if (closestSelector(el, INLINE_EXEMPT) && style.display.indexOf('inline') === 0) {
        // WCAG 2.5.8 exempts targets inside a sentence; a citation chip in the
        // claim text belongs to that category.
        notes.push({ kind: 'hit', detail: describe(el) + ' is an inline target in prose (' + Math.round(rect.width) + 'x' + Math.round(rect.height) + ')' })
      }
      else {
        fail('hit.small', describe(el) + ' is ' + Math.round(rect.width) + 'x' + Math.round(rect.height) + ', needs 24x24', { width: Math.round(rect.width), height: Math.round(rect.height), group: groupOf(el) })
      }
    }
    if (metrics.minHit === null) metrics.minHit = { w: Math.round(rect.width), h: Math.round(rect.height), label: describe(boxOwner) }
    else {
      if (rect.width < metrics.minHit.w) { metrics.minHit.w = Math.round(rect.width); metrics.minHit.label = describe(boxOwner) }
      if (rect.height < metrics.minHit.h) { metrics.minHit.h = Math.round(rect.height); metrics.minHit.label = describe(boxOwner) }
    }
    const name = accessibleName(el)
    if (!name) {
      fail('name.missing', describe(el) + ' has no accessible name')
    }
  }

  // ---- 5. tab order observation (not a trap assertion) -------------------
  const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]'
  const focusable = []
  for (const el of document.querySelectorAll(FOCUSABLE)) {
    const style = getComputedStyle(el)
    if (!isVisible(el, style)) continue
    focusable.push(el)
  }
  metrics.focusable = focusable.length

  return {
    ok: failures.length === 0,
    failures: failures,
    notes: notes,
    counts: counts,
    metrics: metrics
  }
}
