/*
 * A tiny React-compatible runtime for the real plugin bundle.
 *
 * The bundle is a single ESM file that expects "react" from the host. This
 * module supplies the six hooks client.js uses plus an HTML renderer, so a page
 * can be produced in Node without a browser and without adding a dependency.
 *
 * It is deliberately small but not a string renderer: state setters re-render,
 * effects run after the pass (so a component's own load path fills the view),
 * and refs receive stand-in nodes that answer geometry queries. Anything a
 * component would do through the DOM inside an effect gets a deterministic
 * answer instead of a crash.
 *
 * Fresh state per page keeps pages independent; hook slots are keyed by the
 * render path so a component keeps its state across passes.
 */
import fs from 'node:fs'
import vm from 'node:vm'

const FRAGMENT = Symbol('Fragment')
const SELF_CLOSING = new Set(['input', 'img', 'br', 'hr', 'meta', 'link', 'source', 'area', 'col', 'embed', 'track', 'wbr'])
const UNITLESS = new Set(['zIndex', 'opacity', 'flex', 'flexGrow', 'flexShrink', 'fontWeight', 'lineHeight', 'order', 'gridColumn', 'gridRow', 'gridColumnStart', 'gridColumnEnd', 'gridRowStart', 'gridRowEnd', 'aspectRatio', 'zoom'])
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }

function escapeHtml(value) {
  return String(value).replace(/[&<>"]/g, function (c) { return ESCAPES[c] })
}

function attrName(name) {
  if (name === 'className') return 'class'
  if (name === 'htmlFor') return 'for'
  if (name === 'tabIndex') return 'tabindex'
  if (name === 'readOnly') return 'readonly'
  if (name === 'spellCheck') return 'spellcheck'
  if (name === 'maxLength') return 'maxlength'
  if (name === 'colSpan') return 'colspan'
  if (name === 'rowSpan') return 'rowspan'
  if (name === 'style') return 'style'
  if (name === 'dangerouslySetInnerHTML') return null
  if (/^on[A-Z]/.test(name)) return null
  if (name === 'key' || name === 'ref' || name === 'children') return null
  return name.replace(/[A-Z]/g, function (m) { return '-' + m.toLowerCase() })
}

function styleText(style) {
  if (!style || typeof style !== 'object') return ''
  const parts = []
  for (const key of Object.keys(style)) {
    const value = style[key]
    if (value === undefined || value === null || value === '') continue
    const name = key.replace(/[A-Z]/g, function (m) { return '-' + m.toLowerCase() })
    parts.push(name + ':' + (typeof value === 'number' && !UNITLESS.has(key) ? value + 'px' : value))
  }
  return parts.join(';')
}

/** A stand-in DOM node. Every measurement answers the page width, which is all
 *  the workbench needs to pick its narrow or wide arrangement. */
export function stubNode(tag, props, width, height) {
  const rect = { x: 0, y: 0, top: 0, left: 0, right: width, bottom: height, width: width, height: height }
  return {
    tagName: String(tag || 'div').toUpperCase(),
    className: props && typeof props.className === 'string' ? props.className : '',
    dataset: Object.assign({}, (props && props.dataset) || {}),
    clientWidth: width,
    clientHeight: height,
    scrollWidth: width,
    scrollHeight: height,
    offsetWidth: width,
    offsetHeight: height,
    style: {},
    children: [],
    getBoundingClientRect: function () { return rect },
    querySelector: function () { return null },
    querySelectorAll: function () { return [] },
    closest: function () { return null },
    contains: function () { return false },
    focus: function () {},
    blur: function () {},
    click: function () {},
    setPointerCapture: function () {},
    releasePointerCapture: function () {},
    hasPointerCapture: function () { return false },
    scrollIntoView: function () {},
    scrollTo: function () {},
    getAttribute: function () { return null },
    setAttribute: function () {},
    removeAttribute: function () {},
    addEventListener: function () {},
    removeEventListener: function () {},
    appendChild: function (child) { return child },
    removeChild: function (child) { return child },
    contains: function () { return false },
    cloneNode: function () { return stubNode(tag, props, width, height) }
  }
}

export function createRuntime(options) {
  const opts = options || {}
  const width = Number(opts.width) || 1440
  const height = Number(opts.height) || 900
  const storage = opts.storage || new Map()
  const errors = []
  const warnings = []
  const clickables = []
  const passElements = []
  const slots = new Map()
  const effectQueue = []
  let dirty = false
  let passCount = 0
  let currentInstance = null

  const windowListeners = new Map()
  const documentListeners = new Map()

  function recordListener(store, type, handler) {
    const set = store.get(type) || new Set()
    set.add(handler)
    store.set(type, set)
  }
  function dropListener(store, type, handler) {
    const set = store.get(type)
    if (set) set.delete(handler)
  }

  const docStub = {
    activeElement: null,
    body: stubNode('body', {}, width, height),
    documentElement: stubNode('html', {}, width, height),
    addEventListener: function (type, handler) { recordListener(documentListeners, type, handler) },
    removeEventListener: function (type, handler) { dropListener(documentListeners, type, handler) },
    querySelector: function () { return null },
    querySelectorAll: function () { return [] },
    getElementById: function () { return null },
    createElement: function (tag) { return stubNode(tag, {}, width, height) },
    createTextNode: function (text) { return { textContent: String(text) } }
  }

  const winStub = {
    innerWidth: width,
    innerHeight: height,
    devicePixelRatio: 1,
    __DSH_TRANSPORT__: opts.transport,
    location: opts.location || { protocol: 'http:', origin: 'http://127.0.0.1:17100' },
    localStorage: {
      getItem: function (key) { return storage.has(key) ? storage.get(key) : null },
      setItem: function (key, value) { storage.set(key, String(value)) },
      removeItem: function (key) { storage.delete(key) }
    },
    addEventListener: function (type, handler) { recordListener(windowListeners, type, handler) },
    removeEventListener: function (type, handler) { dropListener(windowListeners, type, handler) },
    dispatchEvent: function (event) {
      const type = event && event.type
      const set = windowListeners.get(type)
      if (set) {
        for (const handler of Array.from(set)) {
          try { handler(event) } catch (error) { errors.push({ component: 'window:' + type, path: 'window', message: String(error && error.message || error) }) }
        }
      }
      return true
    },
    requestAnimationFrame: function (cb) { return setTimeout(function () { cb(Date.now()) }, 0) },
    cancelAnimationFrame: function (id) { clearTimeout(id) },
    matchMedia: function () { return { matches: false, addEventListener: function () {}, removeEventListener: function () {} } },
    getComputedStyle: function (node) { return { getPropertyValue: function () { return '' } } }
  }

  // ResizeObserver fires once on observe() with the page width, which is how the
  // workbench learns its container width without a real layout engine.
  class ResizeObserverStub {
    constructor(callback) { this.callback = callback; this.targets = [] }
    observe(node) {
      this.targets.push(node)
      const self = this
      Promise.resolve().then(function () {
        if (self.targets.length) self.callback(self.targets.map(function (target) { return { target: target, contentRect: { width: width, height: height } } }))
      })
    }
    unobserve() {}
    disconnect() { this.targets = [] }
  }

  const sandbox = {
    console: opts.console || { log: function () {}, warn: function () {}, error: function () {} },
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    setInterval: function (fn, ms) {
      const timer = setInterval(fn, ms)
      if (timer && typeof timer.unref === 'function') timer.unref()
      return timer
    },
    clearInterval: function (timer) { clearInterval(timer) },
    queueMicrotask: queueMicrotask,
    AbortController: AbortController,
    URL: URL,
    Blob: Blob,
    atob: atob,
    CustomEvent: CustomEvent,
    __DSH_TRANSPORT__: opts.transport,
    window: winStub,
    document: docStub,
    localStorage: winStub.localStorage,
    navigator: { platform: 'Win32', userAgent: 'node' },
    ResizeObserver: ResizeObserverStub,
    requestAnimationFrame: winStub.requestAnimationFrame,
    cancelAnimationFrame: winStub.cancelAnimationFrame,
    matchMedia: winStub.matchMedia,
    getComputedStyle: winStub.getComputedStyle,
    fetch: async function () { throw new Error('browser-smoke: fetch is not available during render') }
  }
  const loader = {
    load: function (spec) { sandbox.__bundle = spec }
  }
  sandbox.__ModuleLoader__ = loader
  winStub.__ModuleLoader__ = loader
  vm.createContext(sandbox)

  function markDirty() { dirty = true }

  function useSlot(kind, initialise) {
    if (!currentInstance) throw new Error('hook called outside a component')
    const index = currentInstance.cursor
    currentInstance.cursor += 1
    let slot = currentInstance.slots[index]
    if (!slot) {
      slot = { kind: kind }
      currentInstance.slots[index] = slot
      if (initialise) initialise(slot)
    } else if (slot.kind !== kind) {
      warnings.push(currentInstance.key + ' hook ' + index + ': ' + slot.kind + ' became ' + kind)
    }
    return slot
  }

  function depsChanged(prev, next) {
    if (!prev || !next) return true
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) if (!Object.is(prev[i], next[i])) return true
    return false
  }

  const React = {
    Fragment: FRAGMENT,
    createElement: function (type, props) {
      const children = []
      for (let i = 2; i < arguments.length; i += 1) children.push(arguments[i])
      return { type: type, props: props || {}, children: children.flat(Infinity) }
    },
    useState: function (initial) {
      const slot = useSlot('state', function (s) { s.value = typeof initial === 'function' ? initial() : initial })
      const setState = function (next) {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (Object.is(value, slot.value)) return
        slot.value = value
        markDirty()
      }
      return [slot.value, setState]
    },
    useReducer: function (reducer, initial) {
      const slot = useSlot('state', function (s) { s.value = typeof initial === 'function' ? initial() : initial })
      const dispatch = function (action) {
        const value = reducer(slot.value, action)
        if (Object.is(value, slot.value)) return
        slot.value = value
        markDirty()
      }
      return [slot.value, dispatch]
    },
    useEffect: function (fn, deps) {
      const slot = useSlot('effect', function (s) { s.deps = undefined; s.cleanup = undefined })
      slot.fn = fn
      slot.isLayout = false
      if (depsChanged(slot.deps, deps)) {
        slot.deps = deps && deps.slice ? deps.slice() : deps
        effectQueue.push(slot)
      }
    },
    useLayoutEffect: function (fn, deps) {
      const slot = useSlot('effect', function (s) { s.deps = undefined; s.cleanup = undefined })
      slot.fn = fn
      slot.isLayout = true
      if (depsChanged(slot.deps, deps)) {
        slot.deps = deps && deps.slice ? deps.slice() : deps
        effectQueue.push(slot)
      }
    },
    useRef: function (initial) {
      const slot = useSlot('ref', function (s) { s.value = { current: initial } })
      return slot.value
    },
    useMemo: function (factory, deps) {
      const slot = useSlot('memo', function (s) { s.deps = undefined })
      if (depsChanged(slot.deps, deps)) {
        slot.deps = deps && deps.slice ? deps.slice() : deps
        slot.value = factory()
      }
      return slot.value
    },
    useCallback: function (fn, deps) {
      const slot = useSlot('memo', function (s) { s.deps = undefined })
      if (depsChanged(slot.deps, deps)) {
        slot.deps = deps && deps.slice ? deps.slice() : deps
        slot.value = fn
      }
      return slot.value
    }
  }

  // ---------------------------------------------------------------------
  // one render pass
  // ---------------------------------------------------------------------
  function renderNode(node, path, out) {
    if (node === null || node === undefined || node === false || node === true) return ''
    if (typeof node === 'string' || typeof node === 'number') return escapeHtml(node)
    if (typeof node === 'function') return renderNode({ type: node, props: {}, children: [] }, path, out)
    if (Array.isArray(node)) {
      let text = ''
      for (let i = 0; i < node.length; i += 1) text += renderNode(node[i], path + '/' + i, out)
      return text
    }
    if (!node || typeof node !== 'object') return ''
    if (node.type === FRAGMENT) {
      let text = ''
      for (let i = 0; i < node.children.length; i += 1) text += renderNode(node.children[i], path + '/f' + i, out)
      return text
    }
    const props = node.props || {}
    const key = props.key !== undefined && props.key !== null ? String(props.key) : null

    if (typeof node.type === 'function') {
      const name = node.type.name || 'Anonymous'
      const childPath = path + '/' + name + (key !== null ? '[' + key + ']' : '')
      const instance = {
        key: childPath,
        slots: slots.get(childPath) || [],
        cursor: 0
      }
      slots.set(childPath, instance.slots)
      const previous = currentInstance
      currentInstance = instance
      let rendered
      try {
        rendered = node.type(Object.assign(Object.create(null), props, { children: node.children }))
      } catch (error) {
        errors.push({ component: name, path: childPath, message: error && error.message ? error.message : String(error) })
        rendered = { type: 'div', props: { 'data-smoke-error': name, className: 'bn-smoke-error' }, children: ['render error: ' + name] }
      }
      currentInstance = previous
      return renderNode(rendered, childPath, out)
    }

    if (typeof node.type !== 'string') return ''
    if (node.type === 'style') return ''

    const attrs = []
    for (const name of Object.keys(props)) {
      const value = props[name]
      if (value === undefined || value === null || value === false) continue
      // Like React on the real client: a textarea's value is its child text,
      // not a value attribute (Chromium ignores value= on <textarea>).
      if (node.type === 'textarea' && name === 'value') continue
      const attr = attrName(name)
      if (!attr) continue
      if (attr === 'style') {
        const text = styleText(value)
        if (text) attrs.push('style="' + escapeHtml(text) + '"')
        continue
      }
      if (value === true) { attrs.push(attr); continue }
      attrs.push(attr + '="' + escapeHtml(value) + '"')
    }
    const open = '<' + node.type + (attrs.length ? ' ' + attrs.join(' ') : '')
    const element = { tag: node.type, props: props, path: path, children: node.children }
    passElements.push(element)
    if (typeof props.onClick === 'function') clickables.push(element)
    if (props.ref) {
      const node2 = stubNode(node.type, props, width, height)
      if (typeof props.ref === 'function') props.ref(node2)
      else if (typeof props.ref === 'object') props.ref.current = node2
    }
    if (SELF_CLOSING.has(node.type)) return open + '>'
    let inner = ''
    if (node.type === 'textarea' && props.value !== undefined && props.value !== null) {
      inner = escapeHtml(String(props.value))
    } else {
      for (let i = 0; i < node.children.length; i += 1) inner += renderNode(node.children[i], path + '/' + node.type + i, out)
    }
    return open + '>' + inner + '</' + node.type + '>'
  }

  function runEffects() {
    const queue = effectQueue.splice(0, effectQueue.length)
    queue.sort(function (a, b) { return (a.isLayout === b.isLayout ? 0 : (a.isLayout ? -1 : 1)) })
    for (const slot of queue) {
      if (typeof slot.cleanup === 'function') {
        try { slot.cleanup() } catch (error) { warnings.push('effect cleanup threw: ' + (error && error.message)) }
        slot.cleanup = undefined
      }
      try {
        const result = slot.fn()
        if (typeof result === 'function') slot.cleanup = result
      } catch (error) {
        warnings.push('effect threw: ' + (error && error.message ? error.message : String(error)))
      }
    }
  }

  function renderPass(root) {
    passCount += 1
    clickables.length = 0
    passElements.length = 0
    effectQueue.length = 0
    const html = renderNode(root, 'root', [])
    return html
  }

  function tick() {
    return new Promise(function (resolve) { setTimeout(resolve, 0) })
  }

  async function settle(root, options2) {
    const maxPasses = (options2 && options2.maxPasses) || 24
    let html = ''
    for (let i = 0; i < maxPasses; i += 1) {
      if (i > 0 && !dirty && effectQueue.length === 0) break
      dirty = false
      html = renderPass(root)
      runEffects()
      await tick()
      if (!dirty && effectQueue.length === 0) break
    }
    // Drain late promises that only set state (a second fetch chain).
    for (let i = 0; i < 4 && dirty; i += 1) {
      dirty = false
      html = renderPass(root)
      runEffects()
      await tick()
    }
    return html
  }

  function findClickable(predicate) {
    for (const element of clickables) {
      if (predicate(element)) return element
    }
    return null
  }

  /** Fire an event on the sandbox window (pointermove / pointerup / keydown),
   *  so drag and keyboard handlers that listen on window can be exercised in
   *  the node runtime before the page HTML is rendered for the browser. */
  function fireWindow(type, event) {
    const set = windowListeners.get(type)
    let fired = 0
    if (set) {
      for (const handler of Array.from(set)) {
        fired += 1
        try { handler(event || {}) } catch (error) { errors.push({ component: 'window:' + type, path: 'window', message: String(error && error.message || error) }) }
      }
    }
    return fired
  }

  /** Render the latest DOM with the event handlers attached (no state change),
   *  so a step can read props (e.g. aria-valuenow) of a control found now. */
  function snapshot(root) {
    dirty = false
    return renderPass(root)
  }

  /** Properties of the first element matching `predicate` in the last pass. */
  function elementProps(predicate) {
    for (const element of passElements) {
      if (predicate(element)) return element.props
    }
    return null
  }

  /** All rendered host elements from the latest pass, including their text
   *  children, so an interaction test can select controls by their visible
   *  label just as a user would. */
  function elements() {
    return passElements.slice()
  }

  /** Call a non-click handler (onPointerDown / onKeyDown …) of the first
   *  matching element from the last pass, with the event merged over a stub. */
  function callHandler(predicate, handlerName, event) {
    for (const element of passElements) {
      if (!predicate(element)) continue
      const handler = element.props[handlerName]
      if (typeof handler !== 'function') continue
      const stub = stubNode(element.tag, element.props, width, height)
      const payload = Object.assign({ button: 0, clientX: 0, clientY: 0, key: '', preventDefault: function () {}, stopPropagation: function () {}, currentTarget: stub, target: stub }, event || {})
      try {
        handler(payload)
      } catch (error) {
        errors.push({ component: element.tag, path: element.path, message: String(error && error.message || error) })
      }
      return true
    }
    return false
  }

  function click(predicate) {
    const element = findClickable(predicate)
    if (!element) return false
    const event = {
      preventDefault: function () {},
      stopPropagation: function () {},
      currentTarget: stubNode(element.tag, element.props, width, height),
      target: stubNode(element.tag, element.props, width, height),
      key: '',
      clientX: 0,
      clientY: 0
    }
    try {
      element.props.onClick(event)
    } catch (error) {
      errors.push({ component: element.tag, path: element.path, message: 'click handler threw: ' + (error && error.message) })
    }
    return true
  }

  async function load(sourcePath, factoryRequire) {
    const source = fs.readFileSync(sourcePath, 'utf8')
    vm.runInContext(source, sandbox, { filename: sourcePath })
    const spec = sandbox.__bundle
    if (!spec || typeof spec.factory !== 'function') throw new Error('browser-smoke: client.js did not register a Module Loader factory')
    const module2 = spec.factory(factoryRequire || function (name) {
      if (name !== 'react') throw new Error('browser-smoke: unexpected require(' + name + ')')
      return React
    })
    return module2
  }

  return {
    React: React,
    width: width,
    height: height,
    storage: storage,
    sandbox: sandbox,
    load: load,
    settle: settle,
    click: click,
    findClickable: findClickable,
    fireWindow: fireWindow,
    snapshot: snapshot,
    elementProps: elementProps,
    elements: elements,
    callHandler: callHandler,
    errors: errors,
    warnings: warnings,
    stats: function () { return { passes: passCount, instances: slots.size } }
  }
}
