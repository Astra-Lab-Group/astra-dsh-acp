/**
 * Reverse calls: the server asking the editor for something.
 *
 * This is the half of ACP that is easy to leave out and impossible to fake. A
 * host that only implements the forward direction looks complete until it needs
 * a permission prompt, and then it either runs the dangerous thing unasked or
 * stalls. These tests drive the reverse calls through a real client, so what is
 * proven is the wire, not our own bookkeeping.
 *
 *   npm test
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as acp from '@agentclientprotocol/sdk'
import { createServer, type Host, type TurnRequest } from '../src/server.ts'
import { PermissionRefused, EditorUnavailable, toDecision } from '../src/editor.ts'

/** Records what the editor was asked, so the test can assert the request shape. */
interface Calls {
  readonly permissions: { title: string; options: readonly string[] }[]
  readonly reads: string[]
  readonly writes: { path: string; content: string }[]
  readonly terminals: string[]
}

/**
 * Builds an editor that records calls and answers with the given policy.
 *
 * A person would click; this answers, and records what it was asked so the test
 * can prove the host did not silently skip the prompt.
 */
function recordingEditor(
  calls: Calls,
  decide: () => acp.RequestPermissionResponse['outcome'] = () => ({
    outcome: 'selected',
    optionId: 'allow_once',
  }),
): acp.ClientApp {
  return acp
    .client({ name: 'recording-editor' })
    .onRequest(acp.CLIENT_METHODS.session_request_permission, (ctx) => {
      const params = ctx.params as acp.RequestPermissionRequest
      calls.permissions.push({
        title: params.toolCall?.title ?? '',
        options: (params.options ?? []).map(option => option.optionId),
      })
      return { outcome: decide() }
    })
    .onRequest(acp.CLIENT_METHODS.fs_read_text_file, (ctx) => {
      calls.reads.push((ctx.params as { path: string }).path)
      return { content: 'from the editor, with unsaved edits' }
    })
    .onRequest(acp.CLIENT_METHODS.fs_write_text_file, () => ({}))
    .onRequest(acp.CLIENT_METHODS.terminal_create, () => ({ terminalId: 'term-1' }))
}

/** A host that performs its reverse calls inside the turn, then reports. */
function probeHost(probe: (request: TurnRequest) => Promise<string>): Host {
  return {
    capabilities: {
      loadSession: false,
      prompt: { image: false, audio: false, embeddedContext: false },
    },
    info: { name: 'probe-host', version: '0.0.0' },
    async createSession(_sessionId, request) {
      return { cwd: request.cwd }
    },
    async prompt(request) {
      const text = await probe(request)
      request.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
      return 'end_turn'
    },
    cancel() {},
  }
}

/** Runs a turn against an editor whose capabilities and answers are scripted. */
async function turn<T>(
  host: Host,
  capabilities: acp.ClientCapabilities,
  editor: (calls: Calls) => acp.ClientApp,
  body: (calls: Calls, text: string) => Promise<T> | T,
): Promise<T> {
  const calls: Calls = { permissions: [], reads: [], writes: [], terminals: [] }
  // The reply arrives as `session/update` notifications, ahead of the stop
  // response, so they are collected rather than read off the prompt result.
  const chunks: string[] = []
  const app = editor(calls).onNotification(acp.CLIENT_METHODS.session_update, (ctx) => {
    const notification = ctx.params as acp.SessionNotification
    const update = notification.update
    if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
      chunks.push(update.content.text)
    }
  })

  const server = createServer({ host })
  return app.connectWith(server.app, async (context) => {
    await context.request(acp.AGENT_METHODS.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: capabilities,
    })
    const { sessionId } = await context.request(acp.AGENT_METHODS.session_new, {
      cwd: '/tmp/work',
      mcpServers: [],
    })
    await context.request(acp.AGENT_METHODS.session_prompt, {
      sessionId,
      prompt: [{ type: 'text', text: 'go' }],
    })
    return body(calls, chunks.join(''))
  })
}

test('the host can ask the editor for permission and gets the decision back', async () => {
  const host = probeHost(async (request) => {
    const decision = await request.editor.requestPermission({
      sessionId: request.sessionId,
      toolCall: { toolCallId: 'call-1', title: 'write /etc/hosts' } as never,
      options: [],
    })
    return `decision:${decision.kind}:${'optionId' in decision ? decision.optionId : 'none'}`
  })

  await turn(host, {}, calls => recordingEditor(calls), (calls, text) => {
    assert.equal(text, 'decision:allow:allow_once')
    assert.equal(calls.permissions.length, 1)
    assert.equal(calls.permissions[0]?.title, 'write /etc/hosts')
    // The host offered no options, so the standard three are used rather than
    // an empty list, which no editor can render.
    assert.deepEqual(calls.permissions[0]?.options, ['allow_once', 'allow_always', 'reject_once'])
  })
})

test('a dismissed permission request is cancelled, not denied', async () => {
  const host = probeHost(async (request) => {
    const decision = await request.editor.requestPermission({
      sessionId: request.sessionId,
      toolCall: { toolCallId: 'call-1', title: 'rm -rf' } as never,
      options: [],
    })
    return decision.kind
  })

  await turn(
    host,
    {},
    calls => recordingEditor(calls, () => ({ outcome: 'cancelled' })),
    (_calls, text) => {
      // A dismiss is not a refusal. Conflating them teaches a host to stop
      // asking when the user merely looked away.
      assert.equal(text, 'cancelled')
    },
  )
})

test('requirePermission throws when the user denies', async () => {
  const host = probeHost(async (request) => {
    try {
      await request.editor.requirePermission({
        sessionId: request.sessionId,
        toolCall: { toolCallId: 'call-1', title: 'write' } as never,
        options: [],
      })
      return 'no-refusal'
    } catch (error) {
      assert.ok(error instanceof PermissionRefused)
      return `refused:${error.decision.kind}`
    }
  })

  await turn(
    host,
    {},
    calls => recordingEditor(calls, () => ({ outcome: 'cancelled' })),
    (_calls, text) => {
      assert.equal(text, 'refused:cancelled')
    },
  )
})

test('the host reads a file through the editor, seeing unsaved edits', async () => {
  const host = probeHost(async (request) => {
    const content = await request.editor.readTextFile({ sessionId: request.sessionId, path: '/tmp/buffer.ts' })
    return content
  })

  await turn(
    host,
    { fs: { readTextFile: true, writeTextFile: true } },
    calls => recordingEditor(calls),
    (calls, text) => {
      assert.equal(text, 'from the editor, with unsaved edits')
      assert.deepEqual(calls.reads, ['/tmp/buffer.ts'])
    },
  )
})

test('a host refuses a reverse call the editor never advertised', async () => {
  const host = probeHost(async (request) => {
    try {
      await request.editor.readTextFile({ sessionId: request.sessionId, path: '/tmp/buffer.ts' })
      return 'unexpected-success'
    } catch (error) {
      // Unsupported means unsupported: calling anyway costs a round trip and
      // surfaces a confusing error in the middle of a turn.
      assert.ok(error instanceof EditorUnavailable)
      assert.equal(error.method, acp.CLIENT_METHODS.fs_read_text_file)
      return 'refused-locally'
    }
  })

  await turn(host, {}, calls => recordingEditor(calls), (calls, text) => {
    assert.equal(text, 'refused-locally')
    assert.equal(calls.reads.length, 0, 'the editor must not receive a call it cannot serve')
  })
})

test('terminal access is gated on the advertised capability', async () => {
  const host = probeHost(async (request) => {
    const can = request.editor.canUseTerminal
    if (!can) return 'no-terminal'
    const terminalId = await request.editor.createTerminal({
      sessionId: request.sessionId,
      command: 'echo',
      args: ['hi'],
    })
    return `terminal:${terminalId}`
  })

  await turn(host, { terminal: true }, calls => recordingEditor(calls), (calls, text) => {
    assert.equal(text, 'terminal:term-1')
    assert.equal(calls.terminals.length, 0)
  })
})

test('a wire outcome is translated without losing the cancel case', () => {
  assert.deepEqual(toDecision({ outcome: { outcome: 'selected', optionId: 'allow_always' } }), {
    kind: 'allow',
    optionId: 'allow_always',
  })
  assert.deepEqual(toDecision({ outcome: { outcome: 'cancelled' } }), { kind: 'cancelled' })
})
