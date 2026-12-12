/**
 * ACP server tests: a real ACP client drives our server.
 *
 * Both halves are ours — the client is the SDK's own client surface, the server
 * is `src/server.ts` — so a passing suite means the two agree on the protocol
 * rather than each agreeing with its own mock. Nothing here needs a port, a
 * subprocess, or an agent: `connectWith` wires a client app straight to an
 * agent app in one process.
 *
 *   npm test
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as acp from '@agentclientprotocol/sdk'
import { createServer, type Host } from '../src/server.ts'
import { createReferenceHost } from './reference-host.ts'

/**
 * Builds a client app whose permission requests are answered automatically.
 *
 * A real editor asks a person; the tests answer "allow" so the turn proceeds.
 */
function clientApp(): acp.ClientApp {
  return acp
    .client()
    .onRequest(acp.CLIENT_METHODS.session_request_permission, () => ({
      outcome: { outcome: 'selected', optionId: 'allow' },
    }))
}

/** Runs `body` against a wired client and server, and always tears the pair down. */
async function withPair<T>(
  body: (context: acp.ClientContext, server: ReturnType<typeof createServer>, host: Host) => Promise<T>,
  host: Host = createReferenceHost(),
): Promise<T> {
  const server = createServer({ host })
  const app = clientApp()
  return app.connectWith(server.app, async context => body(context, server, host))
}

test('initialize advertises exactly the capabilities the host implements', async () => {
  const host = createReferenceHost()
  await withPair(async (context) => {
    const response = await context.request(acp.AGENT_METHODS.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
    })

    assert.equal(response.protocolVersion, acp.PROTOCOL_VERSION)
    assert.equal(response.agentCapabilities?.loadSession, true)
    assert.equal(response.agentCapabilities?.promptCapabilities?.image, false)
    assert.equal(response.agentCapabilities?.sessionCapabilities?.resume !== undefined, true)
    assert.equal(response.agentCapabilities?.sessionCapabilities?.list !== undefined, true)
    assert.equal(response.agentCapabilities?.sessionCapabilities?.fork !== undefined, true)
    assert.equal(response.agentCapabilities?.sessionCapabilities?.delete !== undefined, true)
    assert.equal(response.agentInfo?.name, 'reference-host')
  }, host)
})

test('a capability is not advertised when the host omits its method', async () => {
  const host = createReferenceHost()
  // A host that claims list but provides no method must not have it advertised.
  delete (host as { listSessions?: unknown }).listSessions

  await withPair(async (context) => {
    const response = await context.request(acp.AGENT_METHODS.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
    })

    assert.equal(response.agentCapabilities?.sessionCapabilities?.list, undefined)
  }, host)
})

test('session/new returns an id and registers the session', async () => {
  await withPair(async (context, server) => {
    const response = await context.request(acp.AGENT_METHODS.session_new, {
      cwd: '/tmp/work',
      mcpServers: [],
    })

    assert.ok(response.sessionId.length > 0)
    assert.equal(server.sessions.size, 1)
    assert.equal(server.sessions.get(response.sessionId)?.session.cwd, '/tmp/work')
  })
})

test('a prompt streams one agent_message_chunk and stops at end_turn', async () => {
  const host = createReferenceHost()
  const updates: unknown[] = []

  const app = acp
    .client()
    .onRequest(acp.CLIENT_METHODS.session_request_permission, () => ({
      outcome: { outcome: 'selected', optionId: 'allow' },
    }))
    .onNotification(acp.CLIENT_METHODS.session_update, (ctx) => {
      updates.push(ctx.params)
    })

  const server = createServer({ host })
  await app.connectWith(server.app, async (context) => {
    const { sessionId } = await context.request(acp.AGENT_METHODS.session_new, {
      cwd: '/tmp/work',
      mcpServers: [],
    })
    const response = await context.request(acp.AGENT_METHODS.session_prompt, {
      sessionId,
      prompt: [{ type: 'text', text: 'ping' }],
    })

    assert.equal(response.stopReason, 'end_turn')
    assert.deepEqual(host.transcripts.get(sessionId), [{ prompt: 'ping', response: 'ping' }])
    assert.equal(updates.length, 1)
    const first = updates[0] as { update: { sessionUpdate: string } }
    assert.equal(first.update.sessionUpdate, 'agent_message_chunk')
  })
})

test('a prompt on an unknown session is rejected without creating one', async () => {
  await withPair(async (context, server) => {
    await assert.rejects(
      context.request(acp.AGENT_METHODS.session_prompt, {
        sessionId: 'no-such-session',
        prompt: [{ type: 'text', text: 'ping' }],
      }),
    )
    assert.equal(server.sessions.size, 0)
  })
})

test('cancel aborts the running turn and reports the cancelled stop reason', async () => {
  const host = createReferenceHost({ holdWhen: text => text === 'slow' })
  await withPair(async (context) => {
    const { sessionId } = await context.request(acp.AGENT_METHODS.session_new, {
      cwd: '/tmp/work',
      mcpServers: [],
    })

    // The reference host parks the turn until it is resolved, so the cancel
    // notification is guaranteed to arrive while the turn is still in flight.
    const promptPromise = context.request(acp.AGENT_METHODS.session_prompt, {
      sessionId,
      prompt: [{ type: 'text', text: 'slow' }],
    })
    await context.notify(acp.AGENT_METHODS.session_cancel, { sessionId })

    const response = await promptPromise
    assert.equal(response.stopReason, 'cancelled')
  }, host)
})

test('session/list enumerates stored sessions', async () => {
  await withPair(async (context) => {
    const created = await context.request(acp.AGENT_METHODS.session_new, {
      cwd: '/tmp/work',
      mcpServers: [],
    })
    const listed = await context.request(acp.AGENT_METHODS.session_list, {})

    assert.equal(listed.sessions.length, 1)
    assert.equal(listed.sessions[0]?.sessionId, created.sessionId)
  })
})

test('session/fork copies the transcript under a new id', async () => {
  const host = createReferenceHost()
  await withPair(async (context) => {
    const { sessionId } = await context.request(acp.AGENT_METHODS.session_new, {
      cwd: '/tmp/work',
      mcpServers: [],
    })
    await context.request(acp.AGENT_METHODS.session_prompt, {
      sessionId,
      prompt: [{ type: 'text', text: 'remember me' }],
    })

    const forked = await context.request(acp.AGENT_METHODS.session_fork, { sessionId, cwd: '/tmp/work' })

    assert.notEqual(forked.sessionId, sessionId)
    assert.deepEqual(host.transcripts.get(forked.sessionId), [{ prompt: 'remember me', response: 'remember me' }])
  }, host)
})

test('session/delete removes the stored session', async () => {
  const host = createReferenceHost()
  await withPair(async (context, server) => {
    const { sessionId } = await context.request(acp.AGENT_METHODS.session_new, {
      cwd: '/tmp/work',
      mcpServers: [],
    })
    await context.request(acp.AGENT_METHODS.session_delete, { sessionId })

    assert.equal(host.transcripts.has(sessionId), false)
    // The server also drops its live entry, so a later prompt is rejected.
    assert.equal(server.sessions.has(sessionId), false)
  }, host)
})

test('session/load replays a stored session', async () => {
  const host = createReferenceHost()
  await withPair(async (context) => {
    const { sessionId } = await context.request(acp.AGENT_METHODS.session_new, {
      cwd: '/tmp/work',
      mcpServers: [],
    })
    await context.request(acp.AGENT_METHODS.session_prompt, {
      sessionId,
      prompt: [{ type: 'text', text: 'first' }],
    })
    await context.request(acp.AGENT_METHODS.session_close, { sessionId })

    await context.request(acp.AGENT_METHODS.session_load, {
      sessionId,
      cwd: '/tmp/work',
      mcpServers: [],
    })

    // Step 1: a loaded session is usable again under the same id.
    const response = await context.request(acp.AGENT_METHODS.session_prompt, {
      sessionId,
      prompt: [{ type: 'text', text: 'second' }],
    })

    assert.equal(response.stopReason, 'end_turn')
    // The transcript continues rather than restarting.
    assert.deepEqual(host.transcripts.get(sessionId), [
      { prompt: 'first', response: 'first' },
      { prompt: 'second', response: 'second' },
    ])
  }, host)
})

test('a method the host does not implement is refused, not silently accepted', async () => {
  const host = createReferenceHost()
  delete (host as { loadSession?: unknown }).loadSession

  await withPair(async (context) => {
    await assert.rejects(
      context.request(acp.AGENT_METHODS.session_load, {
        sessionId: 'anything',
        cwd: '/tmp/work',
        mcpServers: [],
      }),
    )
  }, host)
})
