/*
 * Minimal CDP driver: find a local Chrome or Edge, launch it headless on a
 * throwaway profile, open one page, and evaluate in it. No dependencies: Node's
 * built-in fetch and WebSocket are enough.
 */
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const WINDOWS_CANDIDATES = [
  ['ProgramFiles', 'Google\\Chrome\\Application\\chrome.exe'],
  ['ProgramFiles(x86)', 'Google\\Chrome\\Application\\chrome.exe'],
  ['LOCALAPPDATA', 'Google\\Chrome\\Application\\chrome.exe'],
  ['ProgramFiles', 'Microsoft\\Edge\\Application\\msedge.exe'],
  ['ProgramFiles(x86)', 'Microsoft\\Edge\\Application\\msedge.exe'],
  ['LOCALAPPDATA', 'Microsoft\\Edge\\Application\\msedge.exe']
]

function fromEnv(base, relative) {
  const root = process.env[base]
  return root ? path.join(root, relative) : ''
}

/** Where a local Chromium lives, or '' when this machine has none. */
export function findBrowser(explicit) {
  const tried = []
  const candidates = []
  const configured = explicit || process.env.CHROME_PATH || process.env.EDGE_PATH
  // An explicit path is authoritative: if it is wrong the run must say SKIP
  // instead of silently testing a different browser than the caller named.
  if (configured) {
    try {
      if (fs.existsSync(configured) && fs.statSync(configured).isFile()) return { path: configured, tried: [configured] }
    } catch (error) { /* fall through to the SKIP result */ }
    return { path: '', tried: [configured] }
  }
  for (const entry of WINDOWS_CANDIDATES) candidates.push(fromEnv(entry[0], entry[1]))
  if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
    candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
  }
  candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge')
  for (const candidate of candidates) {
    if (!candidate) continue
    tried.push(candidate)
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return { path: candidate, tried: tried }
    } catch (error) { /* an unreadable candidate is skipped */ }
  }
  for (const name of ['chrome', 'msedge', 'google-chrome', 'chromium']) {
    try {
      const found = execFileSync('where.exe', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/).map(function (line) { return line.trim() }).filter(Boolean)
      if (found.length) return { path: found[0], tried: tried }
    } catch (error) { /* not on PATH */ }
  }
  return { path: '', tried: tried }
}

function delay(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms) })
}

async function waitForDevtoolsPort(userDataDir, timeoutMs) {
  const file = path.join(userDataDir, 'DevToolsActivePort')
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const text = fs.readFileSync(file, 'utf8').trim()
      const lines = text.split(/\r?\n/)
      if (lines[0]) return Number(lines[0])
    } catch (error) { /* the browser writes the file when the endpoint is up */ }
    await delay(100)
  }
  return 0
}

class Cdp {
  constructor(socket) {
    this.socket = socket
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Map()
    socket.addEventListener('message', (event) => {
      let message
      try { message = JSON.parse(String(event.data)) } catch (error) { return }
      if (message.id && this.pending.has(message.id)) {
        const entry = this.pending.get(message.id)
        this.pending.delete(message.id)
        if (message.error) entry.reject(new Error(entry.method + ': ' + (message.error.message || 'CDP error')))
        else entry.resolve(message.result)
        return
      }
      if (message.method) {
        const set = this.listeners.get(message.method)
        if (set) for (const handler of set) handler(message.params)
      }
    })
  }

  send(method, params) {
    const id = this.nextId
    this.nextId += 1
    const socket = this.socket
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve, reject: reject, method: method })
      try {
        socket.send(JSON.stringify({ id: id, method: method, params: params || {} }))
      } catch (error) {
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  once(method, timeoutMs) {
    return new Promise((resolve, reject) => {
      const set = this.listeners.get(method) || new Set()
      this.listeners.set(method, set)
      const timer = setTimeout(function () {
        set.delete(handler)
        resolve(null)
      }, timeoutMs || 10000)
      function handler(params) {
        clearTimeout(timer)
        set.delete(handler)
        resolve(params)
      }
      set.add(handler)
    })
  }

  close() {
    try { this.socket.close() } catch (error) { /* already closed */ }
  }
}

export async function launchBrowser(browserPath, options) {
  const opts = options || {}
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bn-smoke-profile-'))
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--metrics-recording-only',
    '--mute-audio',
    '--hide-scrollbars',
    '--remote-debugging-port=0',
    '--user-data-dir=' + userDataDir,
    '--window-size=' + (opts.width || 1440) + ',' + (opts.height || 900),
    'about:blank'
  ]
  const child = spawn(browserPath, args, { stdio: 'ignore', windowsHide: true })
  const port = await waitForDevtoolsPort(userDataDir, opts.timeoutMs || 20000)
  if (!port) {
    try { child.kill() } catch (error) { /* ignore */ }
    throw new Error('browser-smoke: the browser did not expose a DevTools port')
  }
  let target = null
  const deadline = Date.now() + 10000
  while (Date.now() < deadline && !target) {
    try {
      const list = await fetch('http://127.0.0.1:' + port + '/json/list').then(function (res) { return res.json() })
      target = list.find(function (item) { return item.type === 'page' && item.webSocketDebuggerUrl })
    } catch (error) { /* endpoint starting */ }
    if (!target) await delay(100)
  }
  if (!target) throw new Error('browser-smoke: no debuggable page target')
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(function () { reject(new Error('browser-smoke: WebSocket open timed out')) }, 10000)
    socket.addEventListener('open', function () { clearTimeout(timer); resolve() })
    socket.addEventListener('error', function (event) { clearTimeout(timer); reject(new Error('browser-smoke: WebSocket error')) })
  })
  const cdp = new Cdp(socket)
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  return {
    cdp: cdp,
    port: port,
    userDataDir: userDataDir,
    close: async function () {
      cdp.close()
      try { child.kill() } catch (error) { /* already gone */ }
      if (process.platform === 'win32' && child.pid) {
        try { execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch (error) { /* already gone */ }
      }
      // Chrome releases its profile lazily after exit; retry the removal instead
      // of leaving a 40 MB profile per run in %TEMP%.
      for (let attempt = 0; attempt < 8; attempt += 1) {
        await delay(150)
        try {
          fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
          return
        } catch (error) {
          if (attempt === 7) process.stderr.write('browser-smoke: could not remove the temporary browser profile: ' + userDataDir + '\n')
        }
      }
    }
  }
}

export async function openPage(session, options) {
  const cdp = session.cdp
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: options.width,
    height: options.height,
    deviceScaleFactor: 1,
    mobile: false
  })
  const url = pathToFileURL(options.file).href
  const loaded = cdp.once('Page.loadEventFired', 15000)
  await cdp.send('Page.navigate', { url: url })
  await loaded
  await delay(options.waitMs === undefined ? 250 : options.waitMs)
}

export async function evaluate(session, expression) {
  const result = await session.cdp.send('Runtime.evaluate', {
    expression: expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true
  })
  if (result.exceptionDetails) {
    const detail = result.exceptionDetails.exception && result.exceptionDetails.exception.description
    throw new Error('browser-smoke: page evaluation failed: ' + (detail || result.exceptionDetails.text))
  }
  return result.result ? result.result.value : undefined
}

/** Wait for finite CSS animations/transitions to finish and paint their final frame.
 *  Opening a page only waits a fixed time; a slow runner can still catch a
 *  short pop-in while its ancestor opacity is below 1, producing a transient
 *  contrast reading that is not the settled interface. Infinite animations
 *  are ignored, and a stuck finite animation is bounded by timeoutMs. */
export async function waitForAnimations(session, timeoutMs = 2000) {
  return evaluate(session, `(async function () {
  var running = document.getAnimations().filter(function (animation) {
    try { return Number.isFinite(animation.effect.getComputedTiming().endTime) } catch (error) { return false }
  })
  if (!running.length) return 0
  await Promise.race([
    Promise.all(running.map(function (animation) { return animation.finished.catch(function () {}) })),
    new Promise(function (resolve) { setTimeout(resolve, ${timeoutMs}) })
  ])
  await new Promise(function (resolve) { requestAnimationFrame(function () { requestAnimationFrame(resolve) }) })
  return running.length
})()`)
}

export async function screenshot(session, file) {
  const shot = await session.cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false })
  fs.writeFileSync(file, Buffer.from(shot.data, 'base64'))
  return file
}

/** Dispatch one real key press through CDP. The keyboard probe uses it to show
 *  what the static page does with Tab and Escape; a live mount can reuse it for
 *  assertions. */
export async function sendKey(session, key, modifiers) {
  const codes = { Escape: 27, Tab: 9, ' ': 32, Enter: 13, ArrowUp: 38, ArrowDown: 40 }
  const code = codes[key] === undefined ? 0 : codes[key]
  const mods = typeof modifiers === 'number' ? modifiers : 0
  const base = { key: key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, modifiers: mods }
  await session.cdp.send('Input.dispatchKeyEvent', Object.assign({ type: 'rawKeyDown' }, base))
  if (key === 'Tab' || key === ' ') {
    await session.cdp.send('Input.dispatchKeyEvent', Object.assign({ type: 'char', text: key === 'Tab' ? '\t' : ' ', unmodifiedText: key === 'Tab' ? '\t' : ' ' }, base))
  }
  await session.cdp.send('Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, base))
}
