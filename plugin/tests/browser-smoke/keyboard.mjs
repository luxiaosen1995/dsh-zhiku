/*
 * Keyboard evidence for the overlays.
 *
 * The pages this harness renders are static HTML: the bundle's React handlers
 * never mount, so the Tab trap and the single Esc stack cannot run here. Sending
 * keys into that DOM would "pass" by doing nothing, which is worse than no test.
 * This module therefore records what the DOM can prove and reports an explicit
 * SKIP for the parts that need the live host.
 */
export const KEYBOARD_HINT = [
  '在真实宿主里跑 Tab/Shift+Tab/Esc 才能断言焦点陷阱与焦点归还。',
  '需要的导出：trapTabKey / focusFirstIn（escapeLayerTarget 已在 __test.helpers），或一个可挂载的 __test.mount(container)。',
  '拿到可执行挂载后，本模块会在挂载页上重跑 Tab/Esc 并断言 document.activeElement，而不是只记录。'
]

export async function keyboardEvidence(evaluate, spec, sendKey) {
  if (!spec || !spec.selector) {
    return { status: 'skip', reason: 'not-an-overlay-page', detail: '该页面没有模态弹层，键盘陷阱不适用。' }
  }
  const expression = '(' + (function (config) {
    const modal = document.querySelector(config.selector)
    if (!modal) return { found: false }
    const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]'
    const inside = Array.from(modal.querySelectorAll(FOCUSABLE)).filter(function (el) {
      const style = getComputedStyle(el)
      return el.getClientRects().length > 0 && style.display !== 'none' && style.visibility !== 'hidden'
    })
    const outside = Array.from(document.querySelectorAll(FOCUSABLE)).filter(function (el) {
      if (modal.contains(el)) return false
      const style = getComputedStyle(el)
      return el.getClientRects().length > 0 && style.display !== 'none' && style.visibility !== 'hidden'
    })
    function label(el) {
      return (el.getAttribute('aria-label') || el.getAttribute('title') || (el.textContent || '').trim().slice(0, 24) || el.tagName).slice(0, 40)
    }
    return {
      found: true,
      role: modal.getAttribute('role'),
      ariaModal: modal.getAttribute('aria-modal'),
      ariaLabel: modal.getAttribute('aria-label'),
      focusableInside: inside.length,
      focusableOutside: outside.length,
      firstInside: inside.length ? label(inside[0]) : '',
      hasAutofocus: Boolean(modal.querySelector('[autofocus]')),
      activeElement: document.activeElement ? document.activeElement.tagName : ''
    }
  }).toString() + ')(' + JSON.stringify({ selector: spec.selector }) + ')'
  let facts
  try {
    facts = await evaluate(expression)
  } catch (error) {
    return { status: 'skip', reason: 'probe-failed', detail: String(error && error.message) }
  }
  if (!facts || !facts.found) {
    return { status: 'skip', reason: 'modal-not-rendered', detail: '静态页里没有找到 ' + spec.selector }
  }
  // Keys are still dispatched, and what they do is the point: on a page with
  // no mounted effects, Tab leaves the dialog and Esc closes nothing. That is
  // evidence of the missing half, not a pass.
  const probe = {}
  if (typeof sendKey === 'function') {
    try {
      await sendKey('Tab')
      probe.afterTab = await evaluate('(function(){var el=document.activeElement;if(!el||el===document.body)return "BODY";var label=el.getAttribute("aria-label")||el.getAttribute("title")||(el.textContent||"").trim().slice(0, 20)||el.tagName;return el.tagName.toLowerCase() + " " + label})()')
      probe.tabStayedInside = await evaluate('(function(){var modal=document.querySelector(' + JSON.stringify(spec.selector) + ');return Boolean(modal && modal.contains(document.activeElement))})()')
      await sendKey('Tab', 8)
      probe.afterShiftTab = await evaluate('(function(){var el=document.activeElement;if(!el||el===document.body)return "BODY";var modal=document.querySelector(' + JSON.stringify(spec.selector) + ');return (modal && modal.contains(el) ? "inside " : "outside ") + el.tagName.toLowerCase()})()')
      await sendKey('Escape')
      probe.afterEscape = await evaluate('(function(){return document.querySelector(' + JSON.stringify(spec.selector) + ') ? "dialog still mounted" : "dialog gone"})()')
    } catch (error) {
      probe.error = String(error && error.message)
    }
  }
  return {
    status: 'skip',
    reason: 'static-render-has-no-effects',
    detail: '弹层 DOM 已渲染且带 role/aria-modal，但页面是静态 HTML，Tab 陷阱与 Esc 归还代码未挂载。',
    facts: facts,
    probe: probe,
    needs: KEYBOARD_HINT
  }
}