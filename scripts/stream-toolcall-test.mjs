/** Tests for stream refusal surfacing, content_filter blocking, and monotonic brokenToolCall. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readStream } from '../src/stream.js'
import { classifyFailure, shouldAdvance } from '../src/route/classify.js'

await test('stream refusal, content filtering, and monotonic brokenToolCall', async t => {
  await t.test('Chat delta.refusal streams text and prevents EMPTY_RESPONSE', async () => {
    const payloads = [
      JSON.stringify({ choices: [{ delta: { refusal: 'Cannot answer that.' } }] }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
    ]
    async function* frames() { yield* payloads }
    const chunks = []
    for await (const chunk of readStream(frames(), 'chat', new Map())) chunks.push(chunk)
    assert.ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'Cannot answer that.'))
    assert.ok(chunks.some(chunk => chunk.type === 'block-end' && chunk.block?.type === 'text' && chunk.block?.text === 'Cannot answer that.'))
  })

  await t.test('Responses response.refusal.delta surfaces text without duplicating .done', async () => {
    const payloads = [
      JSON.stringify({ type: 'response.refusal.delta', output_index: 0, delta: 'Policy ' }),
      JSON.stringify({ type: 'response.refusal.delta', output_index: 0, delta: 'refusal' }),
      JSON.stringify({ type: 'response.refusal.done', output_index: 0, refusal: 'Policy refusal' }),
      JSON.stringify({ type: 'response.completed', response: { status: 'completed' } }),
    ]
    async function* frames() { yield* payloads }
    const chunks = []
    for await (const chunk of readStream(frames(), 'responses', new Map())) chunks.push(chunk)
    const end = chunks.find(chunk => chunk.type === 'block-end' && chunk.block?.type === 'text')
    assert.equal(end?.block?.text, 'Policy refusal')
  })

  await t.test('Responses content_filter produces content_filter finish token (mapped to stop, not max-tokens) and does not retry', async () => {
    const { finishReason } = await import('../src/stream.js')
    const payloads = [
      JSON.stringify({ type: 'response.output_text.delta', output_index: 0, delta: 'partial' }),
      JSON.stringify({ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'content_filter' } } }),
    ]
    async function* frames() { yield* payloads }
    let observed
    for await (const _ of readStream(frames(), 'responses', new Map(), undefined, { onState: state => { observed = state } })) {}
    assert.equal(observed?.finish, 'content_filter')
    assert.deepEqual(finishReason(observed?.finish), { kind: 'stop' })
    const verdict = classifyFailure({ code: 'CONTENT_BLOCKED', message: 'blocked' })
    assert.equal(verdict.retryable, false)
    assert.equal(shouldAdvance(verdict), false)
  })

  await t.test('brokenToolCall stays true across parallel tool calls when a later call has malformed-but-closed JSON', async () => {
    const payloads = [
      // First call: cut off mid-string -> structurally incomplete JSON -> brokenToolCall = true
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{"path":"unclosed' } }] } }] }),
      // Second call: complete brackets, invalid JSON syntax -> argumentsCutMidway is false, must NOT clear the flag!
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 1, id: 'c2', function: { name: 'read', arguments: '{invalid}' } }] } }] }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
    ]
    async function* frames() { yield* payloads }
    let observed
    const chunks = []
    for await (const chunk of readStream(frames(), 'chat', new Map(), undefined, { onState: state => { observed = state } })) chunks.push(chunk)
    assert.equal(observed?.brokenToolCall, true)
  })
})
