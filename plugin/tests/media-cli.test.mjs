/**
 * runProcess contract: stdout arrives as chunks and must be returned intact;
 * oversized or timed-out jobs are killed and reported with their stable code.
 * Uses this Node binary as the child so the test needs no external tools.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { runProcess } from '../src/media-cli.js'

const runNode = (script, options) => runProcess(process.execPath, ['-e', script], options)

test('runProcess joins many stdout chunks into the exact original bytes', async () => {
  const chunks = []
  for (let i = 0; i < 160; i += 1) {
    const chunk = Buffer.alloc(4096)
    for (let j = 0; j < chunk.length; j += 1) chunk[j] = (i * 31 + j) % 256
    chunks.push(chunk)
  }
  const expected = Buffer.concat(chunks)
  // Each chunk is its own write so the parent receives many separate data events,
  // including NUL and high bytes that a utf8 string join would corrupt.
  const script = [
    'const chunks = []',
    'for (let i = 0; i < 160; i += 1) {',
    '  const b = Buffer.alloc(4096)',
    '  for (let j = 0; j < b.length; j += 1) b[j] = (i * 31 + j) % 256',
    '  chunks.push(b)',
    '}',
    'let i = 0',
    'function next() {',
    '  if (i >= chunks.length) { process.stderr.write("done-stderr"); return }',
    '  if (process.stdout.write(chunks[i++])) setImmediate(next)',
    '  else process.stdout.once("drain", next)',
    '}',
    'next()',
  ].join('\n')
  const result = await runNode(script)
  assert.equal(result.ok, true, JSON.stringify({ code: result.code, message: result.message }))
  assert.equal(result.code, 'OK')
  assert.equal(result.exitCode, 0)
  assert.equal(result.signal, null)
  assert.equal(result.message, '')
  assert.equal(result.stderr, 'done-stderr')
  assert.ok(Buffer.isBuffer(result.stdout))
  assert.equal(result.stdout.length, expected.length)
  assert.equal(Buffer.compare(result.stdout, expected), 0, 'stdout bytes must be identical to what the child wrote')
})

test('runProcess accepts stdout exactly at maxStdoutBytes and handles empty stdout', async () => {
  const atLimit = await runNode('process.stdout.write(Buffer.alloc(4096, 90)); process.stdout.write(Buffer.alloc(4096, 91))', { maxStdoutBytes: 8192 })
  assert.equal(atLimit.ok, true)
  assert.equal(atLimit.code, 'OK')
  assert.equal(atLimit.stdout.length, 8192)
  assert.equal(atLimit.stdout[0], 90)
  assert.equal(atLimit.stdout[8191], 91)

  const empty = await runNode('process.exit(0)')
  assert.equal(empty.ok, true)
  assert.equal(empty.code, 'OK')
  assert.equal(empty.exitCode, 0)
  assert.ok(Buffer.isBuffer(empty.stdout))
  assert.equal(empty.stdout.length, 0)
  assert.equal(empty.stderr, '')
  assert.equal(empty.message, '')
})

test('runProcess kills the child and reports OUTPUT_TOO_LARGE once stdout exceeds the cap', async () => {
  const script = [
    'process.stderr.write("oversize-detail")',
    'setTimeout(() => {',
    '  process.stdout.write(Buffer.alloc(65536, 65))',
    '  setInterval(() => process.stdout.write(Buffer.alloc(65536, 66)), 5)',
    '}, 100)',
  ].join('\n')
  const started = Date.now()
  const result = await runNode(script, { maxStdoutBytes: 100_000, timeoutMs: 5000 })
  const elapsed = Date.now() - started
  assert.equal(result.ok, false)
  assert.equal(result.code, 'OUTPUT_TOO_LARGE')
  assert.equal(result.message, '命令输出超过本地处理上限')
  assert.ok(Buffer.isBuffer(result.stdout))
  assert.equal(result.stdout.length, 0, 'an oversized result never exposes partial stdout')
  assert.ok(elapsed < 4000, `oversized output should settle quickly instead of waiting for the timeout (took ${elapsed}ms)`)
})

test('runProcess kills a hung child on timeout and discards partial stdout', async () => {
  const script = [
    'process.stdout.write("partial-before-timeout")',
    'process.stderr.write("timeout-detail")',
    'setInterval(() => {}, 1000)',
  ].join('\n')
  const started = Date.now()
  const result = await runNode(script, { timeoutMs: 1000, maxStdoutBytes: 1024 * 1024 })
  const elapsed = Date.now() - started
  assert.equal(result.ok, false)
  assert.equal(result.code, 'TIMEOUT')
  assert.equal(result.message, '本地音视频处理超时')
  assert.ok(Buffer.isBuffer(result.stdout))
  assert.equal(result.stdout.length, 0, 'a timed out result never exposes partial stdout')
  assert.ok(elapsed < 5000, `timeout should settle near its configured budget (took ${elapsed}ms)`)
  assert.ok(elapsed >= 900, `timeout must not fire before its floor (took ${elapsed}ms)`)
})

test('runProcess reports a non-zero exit with stderr message and keeps whatever stdout was produced', async () => {
  const script = 'process.stdout.write("partial-out"); process.stderr.write("first line\\nsecond line"); process.exitCode = 3'
  const result = await runNode(script)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'PROCESS_FAILED')
  assert.equal(result.exitCode, 3)
  assert.equal(result.signal, null)
  assert.equal(result.message, 'first line second line')
  assert.equal(result.stderr, 'first line\nsecond line')
  assert.ok(Buffer.isBuffer(result.stdout))
  assert.equal(result.stdout.toString('utf8'), 'partial-out')
})

test('runProcess resolves DEPENDENCY_MISSING for a binary that does not exist', async () => {
  const result = await runProcess(`zhiku-missing-binary-${process.pid}`, [])
  assert.equal(result.ok, false)
  assert.equal(result.code, 'DEPENDENCY_MISSING')
  assert.ok(Buffer.isBuffer(result.stdout))
  assert.equal(result.stdout.length, 0)
  assert.equal(result.stderr, '')
  assert.equal(typeof result.message, 'string')
  assert.ok(result.message.length > 0)
})
