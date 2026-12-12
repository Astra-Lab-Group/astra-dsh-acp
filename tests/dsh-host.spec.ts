/**
 * DSH host tests: the seam between ACP and the Protocol Host.
 *
 * The harness and the Protocol Host are both stubbed here on purpose. What is
 * under test is the translation this package owns — which ACP capabilities are
 * advertised, how a turn settles, which events become updates, and what is
 * refused. The turn machinery itself lives in the Protocol Host's backend and
 * is pinned by that package's own suite (`tests/backend.spec.ts`); duplicating
 * it here would test the Host, not this bridge.
 *
 * The Host stub models the one property the seam depends on: `prompt` stays
 * pending until its terminal state is reported, exactly as the real backend
 * resolves only at quiescence.
 *
 *   npm test
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { DshHost, type ProtocolHostKey, type ProtocolHostLike, type TurnResultLike } from '../src/dsh-host.ts'
import { HostError, type TurnRequest } from '../src/server.ts'

/** The minimum surface of `Context` that `DshHost` touches. */
interface FakeContext {
  readonly sessionPersistence: {
    stat(id: string): Promise<{ header: { origin?: 'subagent'; cwd?: string } } | undefined>
    list(): Promise<readonly { header: { id: string; origin?: 'subagent'; cwd?: string } }[]>
    /** Absent on a runtime whose persistence surface predates delete. */
    delete?(id: string): Promise<void>
  }
}

interface HostCall {
  readonly op: string
  readonly key: ProtocolHostKey
  readonly payload?: unknown
}

interface HostFake extends ProtocolHostLike {
  /** Every control-plane call the bridge made, in order. */
  readonly calls: HostCall[]
  /** Settle the pending prompt of a session with a turn result. */
  settlePrompt(sessionId: string, result: TurnResultLike): void
  /** Reject the pending prompt of a session, as a transport failure would. */
  failPrompt(sessionId: string, error: unknown): void
}

interface Harness {
  readonly ctx: FakeContext
  /** Persisted headers returned by `sessionPersistence`, newest first. */
  readonly stored: { header: { id: string; origin?: 'subagent'; cwd?: string } }[]
  /** Session ids whose persistence artifacts were deleted, in order. */
  readonly deleted: string[]
  /** The injected Protocol Host stub. */
  readonly hostFake: HostFake
}

/** Builds the injected Protocol Host stub: prompts stay pending until settled. */
function createHostFake(): HostFake {
  const calls: HostCall[] = []
  const pending = new Map<string, { resolve(result: TurnResultLike): void; reject(error: unknown): void }>()

  return {
    calls,
    ensureSession: async (key, firstPrompt, createOptions) => {
      calls.push({ op: 'ensureSession', key, payload: { firstPrompt, createOptions } })
      return key.externalId
    },
    prompt: (key, request) =>
      new Promise<TurnResultLike>((resolve, reject) => {
        calls.push({ op: 'prompt', key, payload: { message: request.message } })
        pending.set(key.externalId, { resolve, reject })
      }),
    cancel: async (key) => {
      calls.push({ op: 'cancel', key })
    },
    closeSession: async (key) => {
      calls.push({ op: 'closeSession', key })
    },
    deleteSession: async (key) => {
      calls.push({ op: 'deleteSession', key })
    },
    settlePrompt(sessionId, result) {
      const promise = pending.get(sessionId)
      if (promise === undefined) throw new Error(`no prompt in flight for ${sessionId}`)
      pending.delete(sessionId)
      promise.resolve(result)
    },
    failPrompt(sessionId, error) {
      const promise = pending.get(sessionId)
      if (promise === undefined) throw new Error(`no prompt in flight for ${sessionId}`)
      pending.delete(sessionId)
      promise.reject(error)
    },
  }
}

/** Builds a stub harness plus the Protocol Host stub the bridge is wired to. */
function createHarness(options: { stored?: Harness['stored']; deletable?: boolean } = {}): Harness {
  const stored = options.stored ?? []
  const deleted: string[] = []

  const persistence: FakeContext['sessionPersistence'] = {
    stat: id => Promise.resolve(stored.find(snapshot => snapshot.header.id === id)),
    list: () => Promise.resolve(stored),
  }
  if (options.deletable ?? true) {
    persistence.delete = (id) => {
      deleted.push(id)
      return Promise.resolve()
    }
  }

  return { ctx: { sessionPersistence: persistence }, stored, deleted, hostFake: createHostFake() }
}

function createDshHost(harness: Harness, options: { provider?: string; model?: string } = {}): DshHost {
  return new DshHost(harness.ctx as never, { protocolHost: harness.hostFake, ...options })
}

/** Open a session on the host; the Host stub maps the id to itself. */
async function openSession(host: DshHost, sessionId = 's1', cwd = '/tmp/work'): Promise<void> {
  await host.createSession(sessionId, { cwd } as never)
}

/** Report a turn's start, as the harness does before its first step. */
function startTurn(host: DshHost, turn: number, sessionId = 's1'): void {
  host.onSessionEvent({ id: sessionId } as never, { type: 'turn/start', data: { turn } } as never)
}

/** A turn request with the defaults a plain text prompt needs. */
function turnRequest(
  overrides: {
    prompt?: readonly { type: string; [key: string]: unknown }[]
    signal?: AbortSignal
    sessionId?: string
  } = {},
) {
  const updates: unknown[] = []
  const request = {
    sessionId: overrides.sessionId ?? 's1',
    prompt: (overrides.prompt ?? [{ type: 'text', text: 'hello' }]) as never,
    signal: overrides.signal ?? new AbortController().signal,
    update: (update: unknown) => {
      updates.push(update)
    },
  } as unknown as TurnRequest
  return { request, updates }
}

const acpKey = (externalId: string): ProtocolHostKey => ({ protocol: 'acp', externalId })

test('capabilities advertise only what the harness actually offers', () => {
  const host = createDshHost(createHarness())

  assert.equal(host.capabilities.loadSession, false, 'harness persistence has no replay')
  assert.equal(host.capabilities.resumeSession, true)
  assert.equal(host.capabilities.listSessions, true)
  assert.equal(host.capabilities.forkSession, false, 'harness persistence has no fork')
  assert.equal(host.capabilities.deleteSession, true, 'the harness persistence surface can delete')
  assert.deepEqual(host.capabilities.prompt, { image: false, audio: false, embeddedContext: false })
})

test('delete is not advertised on a runtime whose persistence cannot delete', () => {
  // Distributions compose the harness themselves: an older composition has no
  // persistence delete, and the capability must follow the surface, not the
  // version this package was built against.
  const host = createDshHost(createHarness({ deletable: false }))

  assert.equal(host.capabilities.deleteSession, false)
  assert.equal(host.capabilities.resumeSession, true, 'the rest of the surface is unchanged')
})

test('creation routes through the Host with the caller-chosen id', async () => {
  const harness = createHarness()
  const host = createDshHost(harness)

  const session = await host.createSession('s1', { cwd: '/tmp/work' } as never)

  assert.equal(session.cwd, '/tmp/work')
  assert.deepEqual(harness.hostFake.calls, [
    { op: 'ensureSession', key: acpKey('s1'), payload: { firstPrompt: undefined, createOptions: { sessionId: 's1', cwd: '/tmp/work' } } },
  ])
})

test('a relative working directory is refused rather than normalised', async () => {
  const harness = createHarness()
  const host = createDshHost(harness)

  await assert.rejects(
    () => host.createSession('s1', { cwd: 'relative/path' } as never),
    (error: unknown) => error instanceof HostError && error.code === -32602,
  )
  assert.deepEqual(harness.hostFake.calls, [], 'nothing reaches the Host for a refused request')
})

test('a configured provider and model reach the Host creation payload', async () => {
  const harness = createHarness()
  const host = createDshHost(harness, { provider: 'aigate', model: 'coding' })

  await host.createSession('s1', { cwd: '/tmp/work' } as never)

  assert.deepEqual(harness.hostFake.calls[0]?.payload, {
    firstPrompt: undefined,
    createOptions: { sessionId: 's1', cwd: '/tmp/work', agentOptions: { provider: 'aigate', model: 'coding' } },
  })
})

test('an unset provider omits agentOptions rather than sending empty fields', async () => {
  const harness = createHarness()
  const host = createDshHost(harness)

  await host.createSession('s1', { cwd: '/tmp/work' } as never)

  // The harness refuses a turn for an agent with no provider, so an empty
  // object is not a harmless default — it must be absent for the harness's
  // own selection to apply.
  assert.deepEqual(harness.hostFake.calls[0]?.payload, {
    firstPrompt: undefined,
    createOptions: { sessionId: 's1', cwd: '/tmp/work' },
  })
})

test('a configured model selection also reaches a resumed session', async () => {
  const harness = createHarness({ stored: [{ header: { id: 's1', cwd: '/tmp/work' } }] })
  const host = createDshHost(harness, { provider: 'aigate', model: 'coding' })

  await host.resumeSession('s1', { cwd: '/tmp/work' } as never)

  // The mapping is recorded by ensureSession; the Host backend re-attaches to
  // the persisted session itself.
  assert.deepEqual(harness.hostFake.calls, [
    {
      op: 'ensureSession',
      key: acpKey('s1'),
      payload: { firstPrompt: undefined, createOptions: { sessionId: 's1', cwd: '/tmp/work', agentOptions: { provider: 'aigate', model: 'coding' } } },
    },
  ])
})

test('resume refuses a subagent session and an unknown session', async () => {
  const harness = createHarness({
    stored: [{ header: { id: 'sub', origin: 'subagent', cwd: '/tmp/work' } }, { header: { id: 'gone' } }],
  })
  const host = createDshHost(harness)

  await assert.rejects(
    () => host.resumeSession('sub', { cwd: '/tmp/work' } as never),
    (error: unknown) => error instanceof HostError && error.code === -32602,
  )
  await assert.rejects(
    () => host.resumeSession('missing', { cwd: '/tmp/work' } as never),
    (error: unknown) => error instanceof HostError && error.code === -32602,
  )
  assert.deepEqual(harness.hostFake.calls, [], 'refused resumes never reach the Host')
})

test('a turn that completes reports end_turn', async () => {
  const harness = createHarness()
  const host = createDshHost(harness)
  await openSession(host)

  const { request } = turnRequest()
  const prompt = host.prompt(request)
  startTurn(host, 1)
  harness.hostFake.settlePrompt('s1', { state: 'completed' })

  assert.equal(await prompt, 'end_turn')
})

test('a token-limited turn reports max_tokens', async () => {
  const harness = createHarness()
  const host = createDshHost(harness)
  await openSession(host)

  const { request } = turnRequest()
  const prompt = host.prompt(request)
  startTurn(host, 1)
  harness.hostFake.settlePrompt('s1', { state: 'max_tokens' })

  assert.equal(await prompt, 'max_tokens')
})

test('updates are drained before the prompt resolves', async () => {
  const harness = createHarness()
  const host = createDshHost(harness)
  await openSession(host)

  const { request, updates } = turnRequest()
  const prompt = host.prompt(request)
  startTurn(host, 1)

  // The harness reports the assistant's text while the turn is running; the
  // client must not see `end_turn` before it has seen that text.
  host.onSessionEvent(
    { id: 's1' } as never,
    {
      type: 'assistant/message',
      data: { turn: 1, message: { id: 'm1', content: [{ type: 'text', text: 'the answer' }] } },
    } as never,
  )
  harness.hostFake.settlePrompt('s1', { state: 'completed' })

  const stopReason = await prompt

  assert.equal(stopReason, 'end_turn')
  assert.deepEqual(updates, [
    { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'the answer' } },
  ])
})

test('reasoning becomes a thought chunk and empty text is dropped', async () => {
  const harness = createHarness()
  const host = createDshHost(harness)
  await openSession(host)

  const { request, updates } = turnRequest()
  const prompt = host.prompt(request)
  startTurn(host, 1)

  host.onSessionEvent(
    { id: 's1' } as never,
    {
      type: 'assistant/message',
      data: {
        turn: 1,
        message: { id: 'm1', content: [{ type: 'reasoning', text: 'thinking' }, { type: 'text', text: '' }] },
      },
    } as never,
  )
  harness.hostFake.settlePrompt('s1', { state: 'completed' })

  await prompt

  assert.deepEqual(updates, [
    { sessionUpdate: 'agent_thought_chunk', messageId: 'm1', content: { type: 'text', text: 'thinking' } },
  ])
})

test('a tool call and its result become a call and a call update', async () => {
  const harness = createHarness()
  const host = createDshHost(harness)
  await openSession(host)

  const { request, updates } = turnRequest()
  const prompt = host.prompt(request)
  startTurn(host, 1)

  host.onSessionEvent(
    { id: 's1' } as never,
    { type: 'tool/call', data: { turn: 1, callId: 'c1', name: 'read', arguments: '{"path":"/a"}' } } as never,
  )
  host.onSessionEvent(
    { id: 's1' } as never,
    {
      type: 'tool/result',
      data: { turn: 1, message: { id: 'm2', toolCallId: 'c1', content: [{ type: 'text', text: 'contents' }] } },
    } as never,
  )
  harness.hostFake.settlePrompt('s1', { state: 'completed' })

  await prompt

  assert.deepEqual(updates, [
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'c1',
      title: 'read',
      kind: 'other',
      status: 'in_progress',
      rawInput: { path: '/a' },
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'contents' } }],
    },
  ])
})

test('a failed tool result is reported as failed, not completed', async () => {
  const harness = createHarness()
  const host = createDshHost(harness)
  await openSession(host)

  const { request, updates } = turnRequest()
  const prompt = host.prompt(request)
  startTurn(host, 1)
  host.onSessionEvent(
    { id: 's1' } as never,
    {
      type: 'tool/result',
      data: {
        turn: 1,
        message: { id: 'm2', toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'nope' }] },
      },
    } as never,
  )
  harness.hostFake.settlePrompt('s1', { state: 'completed' })

  await prompt

  assert.deepEqual(updates, [
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c1',
      status: 'failed',
      content: [{ type: 'content', content: { type: 'text', text: 'nope' } }],
    },
  ])
})

test('a cancelled turn reports cancelled, not end_turn', async () => {
  const harness = createHarness()
  const host = createDshHost(harness)
  await openSession(host)

  const { request } = turnRequest()
  const prompt = host.prompt(request)
  startTurn(host, 1)
  harness.hostFake.settlePrompt('s1', { state: 'cancelled' })

  assert.equal(await prompt, 'cancelled')
})

test('a failing turn is reported as an error, not a normal stop', async () => {
  const harness = createHarness()
  const host = createDshHost(harness)
  await openSession(host)

  const { request } = turnRequest()
  const prompt = host.prompt(request)
  startTurn(host, 1)
  harness.hostFake.settlePrompt('s1', { state: 'failed', errorMessage: 'provider exploded' })

  await assert.rejects(
    () => prompt,
    (error: unknown) => error instanceof HostError && /provider exploded/.test(error.message),
  )
})

test('a cancelled client turn settles as cancelled', async () => {
  const harness = createHarness()
  const host = createDshHost(harness)
  await openSession(host)

  const controller = new AbortController()
  const { request } = turnRequest({ signal: controller.signal })
  const prompt = host.prompt(request)
  startTurn(host, 1)
  controller.abort()
  // Even if the turn completed in the meantime, the client's cancellation
  // decides what the client is told.
  harness.hostFake.settlePrompt('s1', { state: 'completed' })

  assert.equal(await prompt, 'cancelled')
  assert.deepEqual(
    harness.hostFake.calls.filter(call => call.op === 'cancel').map(call => call.key),
    [acpKey('s1')],
    'the cancellation reached the Host',
  )
})

test('an image prompt is refused because the capability is not advertised', async () => {
  const harness = createHarness()
  const host = createDshHost(harness)
  await openSession(host)

  const { request } = turnRequest({ prompt: [{ type: 'image', mimeType: 'image/png', data: 'AAAA' }] })

  await assert.rejects(
    () => host.prompt(request),
    (error: unknown) => error instanceof HostError && error.code === -32602,
  )
  assert.deepEqual(
    harness.hostFake.calls.filter(call => call.op === 'prompt'),
    [],
    'nothing reaches the Host for a refused prompt',
  )
})

test('multi-block text prompts flatten into one message in wire order', async () => {
  const harness = createHarness()
  const host = createDshHost(harness)
  await openSession(host)

  const { request } = turnRequest({ prompt: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }] })
  const prompt = host.prompt(request)
  harness.hostFake.settlePrompt('s1', { state: 'completed' })
  await prompt

  const call = harness.hostFake.calls.find(entry => entry.op === 'prompt')
  assert.deepEqual(call?.payload, { message: 'first\n\nsecond' })
})

test('a second prompt while one is in flight is refused', async () => {
  const harness = createHarness()
  const host = createDshHost(harness)
  await openSession(host)

  const { request } = turnRequest()
  const prompt = host.prompt(request)
  startTurn(host, 1)

  await assert.rejects(
    () => host.prompt(turnRequest().request),
    (error: unknown) => error instanceof HostError && error.code === -32600,
  )

  harness.hostFake.settlePrompt('s1', { state: 'completed' })
  assert.equal(await prompt, 'end_turn')
})

test('a prompt for a session the wire never opened is refused', async () => {
  const host = createDshHost(createHarness())

  await assert.rejects(
    () => host.prompt(turnRequest().request),
    (error: unknown) => error instanceof HostError && error.code === -32602,
  )
})

test('list skips subagents, sessions already served, and other directories', async () => {
  const harness = createHarness({
    stored: [
      { header: { id: 'open', cwd: '/tmp/work' } },
      { header: { id: 'sub', origin: 'subagent', cwd: '/tmp/work' } },
      { header: { id: 'elsewhere', cwd: '/tmp/other' } },
      { header: { id: 'kept', cwd: '/tmp/work' } },
    ],
  })
  const host = createDshHost(harness)
  await openSession(host, 'open')

  const all = await host.listSessions({} as never)
  const filtered = await host.listSessions({ cwd: '/tmp/work' } as never)

  assert.deepEqual(
    all.map(session => session.sessionId),
    ['elsewhere', 'kept'],
  )
  assert.deepEqual(
    filtered.map(session => session.sessionId),
    ['kept'],
  )
})

test('closing a session routes through the Host and is idempotent', async () => {
  const harness = createHarness()
  const host = createDshHost(harness)
  await openSession(host)

  await host.closeSession('s1')
  await host.closeSession('s1')

  const closeCalls = harness.hostFake.calls.filter(call => call.op === 'closeSession')
  assert.deepEqual(closeCalls.map(call => call.key), [acpKey('s1')], 'the second close is a no-op here')
  const remaining = await host.listSessions({} as never)
  assert.equal(remaining.length, 0, 'the released session is no longer held open')
})

test('deleting a session goes through the Host and removes the persistence artifacts', async () => {
  const harness = createHarness()
  const host = createDshHost(harness)
  await openSession(host)

  await host.deleteSession({ sessionId: 's1' } as never)

  assert.deepEqual(
    harness.hostFake.calls.filter(call => call.op === 'deleteSession').map(call => call.key),
    [acpKey('s1')],
    'the mapped delete runs through the Host',
  )
  assert.deepEqual(harness.deleted, ['s1'], 'the persistence artifacts were removed')
  assert.equal((await host.listSessions({} as never)).length, 0, 'the session is no longer held open')
})

test('deleting is idempotent and does not need the session to be open', async () => {
  const harness = createHarness()
  const host = createDshHost(harness)

  await host.deleteSession({ sessionId: 'gone' } as never)
  await host.deleteSession({ sessionId: 'gone' } as never)

  assert.deepEqual(harness.deleted, ['gone', 'gone'], 'the harness delete is the idempotency point')
})

test('deleting refuses when the runtime persistence surface has no delete', async () => {
  const host = createDshHost(createHarness({ deletable: false }))

  await assert.rejects(
    () => host.deleteSession({ sessionId: 's1' } as never),
    (error: unknown) => error instanceof HostError,
  )
})

test('an event from a different turn is not projected onto this prompt', async () => {
  const harness = createHarness()
  const host = createDshHost(harness)
  await openSession(host)

  const { request, updates } = turnRequest()
  const prompt = host.prompt(request)
  startTurn(host, 1)

  host.onSessionEvent(
    { id: 's1' } as never,
    {
      type: 'assistant/message',
      data: { turn: 2, message: { id: 'm2', content: [{ type: 'text', text: 'not mine' }] } },
    } as never,
  )
  harness.hostFake.settlePrompt('s1', { state: 'completed' })

  await prompt

  assert.deepEqual(updates, [], 'the foreign turn produced no updates')
})
