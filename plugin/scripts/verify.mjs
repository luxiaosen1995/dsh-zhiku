#!/usr/bin/env node
/**
 * One entry point for the delivery gate:
 *
 *   node plugin/scripts/verify.mjs
 *
 * Runs the six commands in order and stops at the first non-zero exit:
 *   1. node --check plugin/client.js
 *   2. node --test "tests/*.test.mjs"  (cwd=plugin)
 *   3. node plugin/tests/client-smoke.mjs
 *   4. node plugin/tests/interaction-smoke.mjs
 *   5. node plugin/tests/browser-smoke.mjs
 *   6. node plugin/scripts/check-size.mjs
 *
 * No npm install, no build step, no third-party dependency. browser-smoke
 * prints SKIP and exits 0 when no local Chrome/Edge is available, so CI stays
 * honest without pretending a browser ran.
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..')
const repoRoot = path.resolve(pluginDir, '..')

const steps = [
  {
    label: 'node --check plugin/client.js',
    args: ['--check', path.join(pluginDir, 'client.js')],
    cwd: repoRoot
  },
  {
    label: 'node --test "tests/*.test.mjs" (cwd=plugin)',
    args: ['--test', 'tests/*.test.mjs'],
    cwd: pluginDir
  },
  {
    label: 'node plugin/tests/client-smoke.mjs',
    args: [path.join(pluginDir, 'tests', 'client-smoke.mjs')],
    cwd: repoRoot
  },
  {
    label: 'node plugin/tests/interaction-smoke.mjs',
    args: [path.join(pluginDir, 'tests', 'interaction-smoke.mjs')],
    cwd: repoRoot
  },
  {
    label: 'node plugin/tests/browser-smoke.mjs',
    args: [path.join(pluginDir, 'tests', 'browser-smoke.mjs')],
    cwd: repoRoot
  },
  {
    label: 'node plugin/scripts/check-size.mjs',
    args: [path.join(here, 'check-size.mjs')],
    cwd: repoRoot
  }
]

let failed = 0
for (const [index, step] of steps.entries()) {
  const tag = `[${index + 1}/${steps.length}]`
  console.log(`\n${tag} ${step.label}`)
  const result = spawnSync(process.execPath, step.args, { cwd: step.cwd, stdio: 'inherit' })
  if (result.error) {
    console.error(`FAIL ${tag} ${step.label}: ${result.error.message}`)
    failed = index + 1
    break
  }
  const code = result.status === null ? 1 : result.status
  if (code !== 0) {
    console.error(`FAIL ${tag} ${step.label}: exit ${code}${result.signal ? ` (signal ${result.signal})` : ''}`)
    failed = index + 1
    break
  }
  console.log(`PASS ${tag} ${step.label}`)
}

if (failed) {
  console.error(`\nverify: 第 ${failed}/${steps.length} 步失败，后续检查未运行。`)
  process.exit(1)
}
console.log(`\nverify: ${steps.length}/${steps.length} 全绿。`)
