/** Tests for the free-lane in-memory quota breaker (P1). */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { chatFrames } from './lib/fake-kernel.mjs'

await test('in-memory quota breaker blocks subsequent turns locally, caps at 30m, clears on success, and spares non-free lanes', async t => {
  const originalBase = process.env.OUR_FREE_MODEL_BASE
  const originalKilo = process.env.OUR_FREE_MODEL_KILO_BASE
  let failWith429 = true
  const seen = []
  const upstream = http.createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      seen.push({ path: req.url, method: req.method })
      if (failWith429) {
        res.writeHead(429, {
          'content-type': 'application/json',
          'retry-after': '70411',
        })
        res.end(JSON.stringify({ error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.end(chatFrames())
    })
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${upstream.address().port}`
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-breaker-'))
  process.env.OUR_FREE_MODEL_BASE = base
  process.env.OUR_FREE_MODEL_KILO_BASE = base

  // Dynamic import after setting OUR_FREE_MODEL_BASE so UPSTREAM_BASE binds to our loopback server.
  const { createRuntimeStores, createModelRuntime } = await import('../src/core.js')
  const { FreeModelAdapter, ROUTE_MAIN } = await import('../src/adapter.js')

  const stores = createRuntimeStores({ dataDir: scratch })
  const runtime = createModelRuntime({
    settings: stores.settings,
    stats: stores.stats,
    availability: stores.availability,
    catalogStore: stores.catalogStore,
  })
  t.after(async () => {
    runtime.dispose()
    stores.dispose()
    upstream.closeAllConnections()
    await new Promise(resolve => upstream.close(resolve))
    fs.rmSync(scratch, { recursive: true, force: true })
    if (originalBase === undefined) delete process.env.OUR_FREE_MODEL_BASE
    else process.env.OUR_FREE_MODEL_BASE = originalBase
    if (originalKilo === undefined) delete process.env.OUR_FREE_MODEL_KILO_BASE
    else process.env.OUR_FREE_MODEL_KILO_BASE = originalKilo
  })

  const collect = async stream => {
    const chunks = []
    for await (const chunk of stream) chunks.push(chunk)
    return chunks
  }

  // First turn reaches upstream and receives 429 with huge Retry-After
  const firstChunks = await collect(runtime.adapter.stream({
    provider: ROUTE_MAIN,
    model: 'mimo-v2.6-flash-free',
    messages: [{ role: 'user', content: 'hi' }],
    sessionId: 'breaker-s1',
  }))
  const firstFinish = firstChunks.at(-1)
  assert.equal(firstFinish?.type, 'finish')
  assert.equal(firstFinish?.reason?.kind, 'error')
  assert.equal(firstFinish?.reason?.failure?.code, 'RATE_LIMIT')
  assert.equal(seen.length, 1)

  // Second turn is blocked locally without sending any HTTP request
  const secondChunks = await collect(runtime.adapter.stream({
    provider: ROUTE_MAIN,
    model: 'mimo-v2.6-flash-free',
    messages: [{ role: 'user', content: 'hi again' }],
    sessionId: 'breaker-s2',
  }))
  const secondFinish = secondChunks.at(-1)
  assert.equal(secondFinish?.type, 'finish')
  assert.equal(secondFinish?.reason?.kind, 'error')
  assert.equal(secondFinish?.reason?.failure?.code, 'RATE_LIMIT')
  assert.match(secondFinish?.reason?.failure?.message ?? '', /holding this lane shut locally/)
  assert.equal(seen.length, 1, 'second turn must not hit upstream during cooldown')

  // Verify the cooldown window was capped at <= 30 minutes (not 70411s = ~19.5h)
  const liftsMatch = (secondFinish?.reason?.failure?.message ?? '').match(/lifts at ([^;]+)/)
  assert.ok(liftsMatch, 'error message must state lift time')
  const liftsAt = Date.parse(liftsMatch[1])
  const maxAllowed = Date.now() + 30 * 60 * 1000 + 5000
  assert.ok(liftsAt <= maxAllowed, `cooldown must be capped at 30 minutes (got ${liftsMatch[1]})`)

  // Verify unit-level clearing on success and Kilo lane exemption via FreeModelAdapter
  let gateOpen = false
  let notedOk
  const adapter = new FreeModelAdapter({
    state: () => runtime.state(),
    recordUsage: () => {},
    recordTurn: () => {},
    freeLaneGate: () => (gateOpen ? { ok: true } : { ok: false, retryAt: Date.now() + 60_000, message: 'spent' }),
    onFreeLaneOutcome: ({ ok }) => { notedOk = ok },
  })
  // Free lane blocked when gate is closed
  const blocked = await collect(adapter.stream({
    provider: ROUTE_MAIN,
    model: 'mimo-v2.6-flash-free',
    messages: [{ role: 'user', content: 'blocked' }],
  }))
  assert.match(blocked.at(-1)?.reason?.failure?.message ?? '', /holding this lane shut locally/)
  assert.equal(seen.length, 1)

  // Kilo lane ignores the free-lane gate and still hits upstream
  failWith429 = false
  const kiloEntry = { id: 'kilo/test-free', name: 'Kilo', channel: 'kilo', wire: 'chat', maxOutput: 4096, contextWindow: 128000 }
  const kiloRes = await collect(adapter.stream({
    provider: ROUTE_MAIN,
    model: 'kilo/test-free',
    messages: [{ role: 'user', content: 'kilo' }],
  }, kiloEntry))
  assert.equal(kiloRes.at(-1)?.reason?.kind, 'stop')
  assert.equal(seen.length, 2)

  // Open gate + free lane success calls onFreeLaneOutcome({ ok: true })
  gateOpen = true
  const freeOk = await collect(adapter.stream({
    provider: ROUTE_MAIN,
    model: 'mimo-v2.6-flash-free',
    messages: [{ role: 'user', content: 'ok' }],
  }))
  assert.equal(freeOk.at(-1)?.reason?.kind, 'stop')
  assert.equal(notedOk, true)
  assert.equal(seen.length, 3)
})
