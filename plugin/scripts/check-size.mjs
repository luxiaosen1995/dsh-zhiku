#!/usr/bin/env node
/**
 * Guard the single-file client bundle against the 1.5 MiB hard budget.
 * The limit was raised from 1.24 MiB for the per-feature model/prompt editors,
 * two-step write grant flow and expanded account settings; existing behaviour
 * was not removed to make room.
 *
 *   node plugin/scripts/check-size.mjs
 *
 * No dependencies, no build step, no cwd assumption. Prints the current byte
 * count, the budget and the remaining headroom, and exits 1 when the bundle
 * reaches the budget so verify.mjs and CI fail loudly instead of drifting.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const LIMIT_MIB = 1.5
const LIMIT_BYTES = Math.floor(LIMIT_MIB * 1024 * 1024) // 1,572,864 B
const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..')
const clientFile = path.join(pluginDir, 'client.js')

let size
try {
  size = fs.statSync(clientFile).size
} catch (error) {
  console.error(`check-size: 读不到 ${clientFile}: ${error.message}`)
  process.exit(1)
}

const mib = (size / 1024 / 1024).toFixed(3)
const remaining = LIMIT_BYTES - size
const percent = ((size / LIMIT_BYTES) * 100).toFixed(1)
const line = `check-size: plugin/client.js ${size} B (${mib} MiB) / 预算 ${LIMIT_BYTES} B (${LIMIT_MIB} MiB) · 余量 ${remaining} B · 已用 ${percent}%`

if (remaining < 0) {
  console.error(`FAIL ${line}`)
  console.error(`check-size: 超出 ${-remaining} B；新增 UI 优先复用现有类，别复制整段 CSS，或先收敛字典/CSS 体积。`)
  process.exit(1)
}
console.log(`PASS ${line}`)
