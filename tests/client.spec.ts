/**
 * Deterministic ACP client tests.
 *
 * An in-process agent app stands in for a real one, so these run anywhere with
 * no agent, port or child process. The live probes cover a real agent; these
 * cover the client's own contract.
 *
 *   npm test
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as acp from '@agentclientprotocol/sdk'
import type { AnyMessage } from '@agentclientprotocol/sdk'
import { AcpClient } from '../src/client.ts'
import type { Transport } from '../src/transport.ts'

/**
 * An in-memory pair of JSON-RPC streams.
 *
 * Each side reads what the other writes. `Stream` carries decoded messages, not
 * bytes — `ndJsonStream` is what frames them — so no encoder is needed here.
 */
function duplex(): { client: acp.Stream; agent: acp.Stream } {
  const clientToAgent = new TransformStream<AnyMessage, AnyMessage>()
  const agentToClient = new TransformStream<AnyMessage, AnyMessage>()
  return {
    client: { readable: agentToClient.readable, writable: clientToAgent.writable },
    agent: { readable: clientToAgent.readable, writable: agentToClient.writable },
  }
}

interface AgentScript {
  /** Text for a given turn, keyed by 1-based turn index within a session. */
  readonly reply?: (turn: number) => string
  /** Emit the message chunk after resolving the prompt instead of before. */
  readonly lateReply?: boolean
  readonly capabilities?: acp.AgentCapabilities
}

/**
 * Wire a client to a scripted agent in one process.
 *
 * The behaviour is a parameter because the interesting cases are the
 * misbehaviours: a reply sent after the result, a capability not advertised.
 */
async function connect(script: AgentScript = {}): Promise<{ client: AcpClient; close: () => Promise<void> }> {
  const { client: clientStream, agent: agentStream } = duplex()
  const turns = new Map<string, number>()
  let context: acp.AgentContext | undefined

  const app = acp.agent({ name: 'scripted-agent' })
    .onRequest(acp.methods.agent.initialize, () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: script.capabilities ?? { sessionCapabilities: { load: {}, resume: {}, close: {} } },
    }))
    .onRequest(acp.methods.agent.session.new, () => {
      const sessionId = `sess-${turns.size + 1}`
      turns.set(sessionId, 0)
      return { sessionId }
    })
    .onRequest(acp.methods.agent.session.load, (ctx) => {
      if (!turns.has(ctx.params.sessionId)) throw new Error('no such session')
      return {}
    })
    .onRequest(acp.methods.agent.session.resume, () => ({}))
    .onRequest(acp.methods.agent.session.close, () => ({}))
    .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
      const turn = (turns.get(ctx.params.sessionId) ?? 0) + 1
      turns.set(ctx.params.sessionId, turn)
      const text = script.reply?.(turn) ?? `reply-${turn}`
      const emit = (): Promise<void> => context!.notify(acp.methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      })
      if (script.lateReply !== true) {
        await emit()
        return { stopReason: 'end_turn' as const }
      }
      // The deployed executor resolves the prompt and sends the chunk in the
      // same tick, result first. Measure that ordering, not an arbitrary delay:
      // a client that only drains "later" would pass a 5 ms test and still lose
      // the real reply.
      void emit()
      return { stopReason: 'end_turn' as const }
    })

  // The agent context is only available once the connection is established, so
  // it is captured here and used by the prompt handler above.
  app.connectWith(agentStream, async (ctx) => {
    context = ctx
    await new Promise<void>(() => { /* held open until the client closes */ })
  }).catch(() => { /* closed */ })

  const transport: Transport = { stream: clientStream, description: 'in-memory', close: async () => {} }
  const client = await AcpClient.openWithTransport(transport, { timeoutMs: 5000 })
  return { client, close: () => client.close() }
}

test('a prompt returns the agent text and its stop reason', async () => {
  const { client, close } = await connect({ reply: () => 'hello' })
  try {
    const session = await client.newSession()
    const result = await client.prompt(session.sessionId, 'say hi')
    assert.equal(result.stopReason, 'end_turn')
    assert.equal(result.text, 'hello')
    assert.deepEqual(result.toolCalls, [])
  } finally {
    await close()
  }
})

test('text emitted after the result still reaches the caller', async () => {
  // The deployed agent orders its final chunk after the prompt response. A
  // client that stops at the stop message reports an empty reply for every turn
  // but the first, so this ordering is a required case, not a curiosity.
  const { client, close } = await connect({ lateReply: true, reply: () => 'late text' })
  try {
    const session = await client.newSession()
    assert.equal((await client.prompt(session.sessionId, 'go')).text, 'late text')
  } finally {
    await close()
  }
})

test('each turn keeps its own text', async () => {
  const { client, close } = await connect({ reply: n => `turn-${n}` })
  try {
    const session = await client.newSession()
    assert.equal((await client.prompt(session.sessionId, 'a')).text, 'turn-1')
    assert.equal((await client.prompt(session.sessionId, 'b')).text, 'turn-2')
    assert.equal((await client.prompt(session.sessionId, 'c')).text, 'turn-3')
  } finally {
    await close()
  }
})

test('promptStream delivers updates as they arrive', async () => {
  const { client, close } = await connect({ reply: () => 'streamed' })
  try {
    const session = await client.newSession()
    const seen: string[] = []
    const result = await client.promptStream(session.sessionId, 'go', (u) => {
      if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') seen.push(u.content.text)
    })
    assert.deepEqual(seen, ['streamed'])
    assert.equal(result.text, 'streamed')
  } finally {
    await close()
  }
})

test('an unadvertised capability is refused before the agent is asked', async () => {
  const { client, close } = await connect({ capabilities: { sessionCapabilities: { resume: {} } } })
  try {
    await assert.rejects(client.loadSession('sess-1'), /capability "load"/)
    await assert.rejects(client.closeSession('sess-1'), /capability "close"/)
  } finally {
    await close()
  }
})

test('prompting an unknown session fails with a usable message', async () => {
  const { client, close } = await connect({})
  try {
    await assert.rejects(client.prompt('never-opened', 'hi'), /unknown ACP session never-opened/)
  } finally {
    await close()
  }
})
