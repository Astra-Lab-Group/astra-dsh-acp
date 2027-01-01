/**
 * The DSH half of `astra-dsh-acp`: the ACP `Host` seam over the Protocol Host.
 *
 * The session mapping and the turn machinery belong to the Protocol Host (see
 * the adapter design in this package's docs/design): creation, prompting and cancellation route
 * through the injected `ProtocolHostLike`, and this file owns nothing but the
 * translation between ACP's vocabulary ("session", "prompt", "stop reason")
 * and the Host's control plane — plus the projection of the harness's native
 * event plane onto ACP updates, which is the data plane the Host deliberately
 * does not carry. Keeping the two apart is what lets the same server run
 * against the in-memory reference host in tests and against a live harness in
 * production.
 *
 * @module
 */

import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@astra-lab-group/astra-dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {
  ContentBlock,
  DeleteSessionRequest,
  ListSessionsRequest,
  NewSessionRequest,
  ResumeSessionRequest,
  SessionUpdate,
  StopReason,
} from '@agentclientprotocol/sdk'
import {
  HostError,
  type Host,
  type HostCapabilities,
  type HostSession,
  type StoredSession,
  type TurnRequest,
} from './server.js'

/**
 * The Protocol Host's control plane, declared structurally.
 *
 * Zero build-time dependency is a hard rule of this package: the harness
 * process injects the service at runtime, and this slice describes only the
 * operations the bridge drives (see `astra-dsh-protocol-host` for the
 * contract).
 */
export interface ProtocolHostKey {
  readonly protocol: string
  readonly externalId: string
}

/** The terminal outcome of one turn, as the Protocol Host reports it. */
export interface TurnResultLike {
  readonly state: string
  readonly replyText?: string
  /** Human-readable failure detail, present when `state` is `failed`. */
  readonly errorMessage?: string
}

export interface ProtocolHostLike {
  /** Return the mapped session id, creating one when absent. */
  ensureSession(
    key: ProtocolHostKey,
    firstPrompt?: string,
    createOptions?: Record<string, unknown>,
  ): Promise<string>
  /** Send one prompt and resolve at the turn's terminal state. */
  prompt(key: ProtocolHostKey, request: { readonly message: string }): Promise<TurnResultLike>
  /** Stop the turn running in the mapped session, if any. */
  cancel(key: ProtocolHostKey): Promise<void>
  /** Release the mapped session; the stored conversation survives. */
  closeSession(key: ProtocolHostKey): Promise<void>
  /** Remove the stored session's artifacts and drop the mapping. */
  deleteSession(key: ProtocolHostKey): Promise<void>
}

/** The `protocol` value under which this bridge records its sessions. */
const PROTOCOL = 'acp'

/** One prompt's streaming state, from admission to settlement. */
interface InflightPrompt {
  /** Ordered delivery of every update this turn produced. */
  readonly update: (update: SessionUpdate) => void
  /** Agent turn number, learned from the first `turn/start` after admission. */
  turn: number | undefined
  /** Ordered delivery of every update this turn produced. */
  outputTail: Promise<void>
  /** Set when the client cancelled, so settlement reports `cancelled`. */
  cancelled: boolean
}

/**
 * Map the Protocol Host's turn state to ACP's terminal reason vocabulary.
 *
 * The mapping is deliberately conservative: a state this bridge does not
 * recognise reports `end_turn` rather than inventing a more specific outcome
 * the client would act on. `failed` never reaches here — the caller turns it
 * into an error before the client sees a stop reason.
 *
 * @param result - the turn outcome the Host resolved with.
 * @returns the closest legal ACP stop reason.
 */
function turnStateToStopReason(result: TurnResultLike): StopReason {
  switch (result.state) {
    case 'completed':
      return 'end_turn'
    case 'max_tokens':
      return 'max_tokens'
    case 'cancelled':
      return 'cancelled'
    default:
      return 'end_turn'
  }
}

/**
 * Flatten an ACP prompt into the single text message the Host carries.
 *
 * The bridge advertises no image, audio or embedded-context capability, so a
 * client sending one is a protocol violation rather than a gap. Multiple text
 * pieces are joined with a blank line, which is how an editor meaningfully
 * separates them.
 *
 * @param blocks - the prompt's content blocks, in wire order.
 * @returns the message handed to the Host.
 */
function promptText(blocks: readonly ContentBlock[]): string {
  const pieces = blocks.map((block) => {
    switch (block.type) {
      case 'text':
        return block.text
      case 'resource_link':
        return `\n[resource_link name=${JSON.stringify(block.name)} uri=${JSON.stringify(block.uri)}]\n`
      default:
        // Images, audio and embedded resources are not advertised by this
        // host, so a client sending one is a protocol violation.
        throw new HostError(`unsupported prompt content: ${(block as { type: string }).type}`, -32602)
    }
  })
  return pieces.join('\n\n')
}

/** Project one committed assistant message into ordered ACP updates. */
function assistantUpdates(event: SessionEvent<'assistant/message'>): SessionUpdate[] {
  const updates: SessionUpdate[] = []
  for (const block of event.data.message.content) {
    if (block.type === 'reasoning') {
      if (block.text.length > 0) {
        updates.push({
          sessionUpdate: 'agent_thought_chunk',
          messageId: String(event.data.message.id),
          content: { type: 'text', text: block.text },
        })
      }
      continue
    }
    if (block.type === 'text' && block.text.length > 0) {
      updates.push({
        sessionUpdate: 'agent_message_chunk',
        messageId: String(event.data.message.id),
        content: { type: 'text', text: block.text },
      })
    }
  }
  return updates
}

function parseToolArguments(value: string): unknown {
  try {
    return JSON.parse(value) as unknown
  } catch {
    return value
  }
}

/** How a DSH host is built. */
export interface DshHostOptions {
  /** Name and version reported to the client. */
  readonly info?: { name: string; version: string }
  /** The injected Protocol Host service; the control plane routes through it. */
  readonly protocolHost: ProtocolHostLike
  /**
   * Provider adapter for sessions this host creates.
   *
   * The harness refuses to serve a turn for an agent that has neither a
   * provider nor a recorded model selection, so a profile must name one here.
   */
  readonly provider?: string
  /** Model id interpreted by {@link DshHostOptions.provider}. */
  readonly model?: string
}

export class DshHost implements Host {
  readonly capabilities: HostCapabilities

  readonly info: { name: string; version: string }

  private readonly host: ProtocolHostLike

  /**
   * Session ids this bridge has opened or resumed in this process.
   *
   * It is not a second session mapping — the (protocol, externalId) mapping
   * lives solely in the Protocol Host. This set only tracks which sessions
   * *this editor connection* serves, for `session/list` exclusion and for
   * refusing prompts the wire never opened.
   */
  private readonly known = new Set<string>()

  /** Per-session streaming state; at most one prompt runs per session. */
  private readonly inflight = new Map<string, InflightPrompt>()

  /**
   * Provider/model selection applied to every session this host creates, or
   * `undefined` when the profile named neither.
   *
   * It must stay `undefined` rather than `{}`: an empty selection object
   * overrides the harness's own choice and leaves the agent with no provider,
   * which fails on its first turn.
   */
  private readonly agentOptions: { provider?: string; model?: string } | undefined

  constructor(private readonly ctx: Context, options: DshHostOptions) {
    // Probe the runtime surface structurally: the persistence delete lands
    // with the distribution's harness, and older compositions keep the
    // capability off rather than promising what they cannot honour.
    const persistence = (this.ctx as { sessionPersistence?: { delete?: unknown } }).sessionPersistence
    const canDelete = typeof persistence?.delete === 'function'
    this.capabilities = {
      loadSession: false,
      resumeSession: true,
      listSessions: true,
      forkSession: false,
      deleteSession: canDelete,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    this.info = options.info ?? { name: '@astra-lab-group/astra-dsh-acp', version: '0.1.0' }
    const selection = {
      ...options.provider !== undefined ? { provider: options.provider } : {},
      ...options.model !== undefined ? { model: options.model } : {},
    }
    this.agentOptions = Object.keys(selection).length > 0 ? selection : undefined
    this.host = options.protocolHost
  }

  /** Open a fresh harness session rooted at `request.cwd`. */
  async createSession(sessionId: string, request: NewSessionRequest): Promise<HostSession> {
    const cwd = request.cwd
    if (!isAbsolute(cwd)) {
      throw new HostError(`cwd must be an absolute path: ${cwd}`, -32602)
    }
    await this.ensure({ sessionId, payload: { cwd } })
    return { cwd }
  }

  /** Re-attach to a persisted harness session without replaying it. */
  async resumeSession(sessionId: string, request: ResumeSessionRequest): Promise<HostSession> {
    if (this.known.has(sessionId)) {
      throw new HostError(`session is already active: ${sessionId}`, -32602)
    }
    const persisted = await this.ctx.sessionPersistence.stat((sessionId as never))
    if (persisted === undefined) {
      throw new HostError(`session is not resumable: ${sessionId}`, -32602)
    }
    if (persisted.header.origin === 'subagent') {
      throw new HostError(`session is not resumable: ${sessionId}`, -32602)
    }
    // The mapping lives in the Host: ensureSession records it, and the Host's
    // backend re-attaches to the persisted session (its create falls back to
    // a resume when the id is already taken on disk).
    const payload: Record<string, unknown> = {}
    if (typeof request.cwd === 'string' && isAbsolute(request.cwd)) payload.cwd = request.cwd
    await this.ensure({ sessionId, payload })
    return { cwd: request.cwd }
  }

  /** Stored sessions, newest first, excluding sessions this bridge already serves. */
  async listSessions(request: ListSessionsRequest): Promise<readonly StoredSession[]> {
    const listed = await this.ctx.sessionPersistence.list()
    const stored: StoredSession[] = []
    for (const snapshot of listed) {
      const header = snapshot.header
      if (this.known.has(String(header.id))) continue
      if (header.origin === 'subagent') continue
      if (header.cwd === undefined || !isAbsolute(header.cwd)) continue
      if (request.cwd !== undefined && request.cwd !== null && request.cwd !== header.cwd) continue
      stored.push({ sessionId: header.id, cwd: header.cwd })
    }
    return stored
  }

  /**
   * Run one turn to completion.
   *
   * The Host resolves at the turn's terminal state; the updates this turn
   * produced ride the native event plane and are drained before the stop
   * reason is returned. Draining last is what guarantees the client has seen
   * every `agent_message_chunk` by the time `session/prompt` resolves.
   */
  async prompt(request: TurnRequest): Promise<StopReason> {
    const sessionId = String(request.sessionId)
    if (!this.known.has(sessionId)) {
      throw new HostError(`unknown session: ${sessionId}`, -32602)
    }
    if (this.inflight.has(sessionId)) {
      throw new HostError(`a prompt is already in flight for this session: ${sessionId}`, -32600)
    }

    const message = promptText(request.prompt)
    const inflight: InflightPrompt = {
      update: request.update,
      turn: undefined,
      outputTail: Promise.resolve(),
      cancelled: false,
    }
    this.inflight.set(sessionId, inflight)

    const key = hostKey(sessionId)
    const onAbort = (): void => {
      inflight.cancelled = true
      void this.host.cancel(key).catch(() => { /* already terminal */ })
    }
    request.signal.addEventListener('abort', onAbort, { once: true })
    try {
      const result = await this.host.prompt(key, { message })
      await inflight.outputTail
      if (inflight.cancelled || request.signal.aborted) return 'cancelled'
      if (result.state === 'failed') {
        throw new HostError(`turn failed: ${result.errorMessage ?? 'unknown failure'}`, -32603)
      }
      return turnStateToStopReason(result)
    } finally {
      request.signal.removeEventListener('abort', onAbort)
      this.inflight.delete(sessionId)
    }
  }

  /** Stop the turn running in `sessionId`, if any. */
  cancel(sessionId: string): void {
    const running = this.inflight.get(sessionId)
    if (running !== undefined) running.cancelled = true
    void this.host.cancel(hostKey(sessionId)).catch(() => { /* already terminal */ })
  }

  /** Release the session through the Host. The stored conversation survives. */
  async closeSession(sessionId: string): Promise<void> {
    if (!this.known.has(sessionId)) return
    // Teardown (descendant drain, log flush, agent dispose) is the Host
    // backend's; the bridge releases only its own view.
    await this.host.closeSession(hostKey(sessionId))
    this.known.delete(sessionId)
  }

  /**
   * Delete a stored session's persistence artifacts. A mapped session goes
   * through the Host (teardown first, then the artifacts, then the mapping
   * drop); an id the Host never mapped — one created by another control
   * surface — goes straight to the persistence delete, which is where
   * idempotency lives. Only advertised when the runtime surface supports it.
   */
  async deleteSession(request: DeleteSessionRequest): Promise<void> {
    const persistence = (this.ctx as { sessionPersistence?: { delete?: (id: never) => Promise<void> } })
      .sessionPersistence
    if (typeof persistence?.delete !== 'function') {
      throw new HostError('session/delete is unavailable: the runtime persistence surface has no delete')
    }
    await this.host.deleteSession(hostKey(String(request.sessionId)))
    await persistence.delete(request.sessionId as never)
  }

  /**
   * Process one durable event and enqueue its ACP projection.
   *
   * Updates are chained onto `outputTail` rather than sent directly:
   * conversion ordering is the client's contract, and a slow conversion must
   * not let a later update overtake it. A delivery failure is contained here
   * rather than thrown at the harness, because the turn has already committed
   * its history by the time the update is projected.
   *
   * @param session - the event-owning session.
   * @param event - the committed durable event.
   */
  onSessionEvent(session: Session, event: SessionEvent): void {
    const sessionId = String(session.id)
    const inflight = this.inflight.get(sessionId)
    if (inflight === undefined) return

    if (event.type === 'turn/start') {
      // The Protocol Host owns the turn, so the bridge only learns its number
      // here: the first start after admission belongs to this prompt.
      if (inflight.turn === undefined) inflight.turn = event.data.turn
      return
    }
    // Only this prompt's own turn may produce updates for this prompt.
    if (event.type !== 'assistant/message' && event.type !== 'tool/call' && event.type !== 'tool/result') return
    if (inflight.turn !== undefined && inflight.turn !== event.data.turn) return

    const previous = inflight.outputTail
    if (event.type === 'assistant/message') {
      const updates = assistantUpdates(event)
      inflight.outputTail = previous
        .then(() => {
          for (const update of updates) inflight.update(update)
        })
        .catch(() => undefined)
    } else if (event.type === 'tool/call') {
      const update: SessionUpdate = {
        sessionUpdate: 'tool_call',
        toolCallId: event.data.callId,
        title: event.data.name,
        kind: 'other',
        status: 'in_progress',
        rawInput: parseToolArguments(event.data.arguments),
      }
      inflight.outputTail = previous
        .then(() => inflight.update(update))
        .catch(() => undefined)
    } else if (event.type === 'tool/result') {
      const message = event.data.message
      const isError = message.isError === true
      const content = message.content
        .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
        .map(block => ({ type: 'content' as const, content: { type: 'text' as const, text: block.text } }))
      const update: SessionUpdate = {
        sessionUpdate: 'tool_call_update',
        toolCallId: message.toolCallId,
        status: isError ? 'failed' : 'completed',
        content,
      }
      inflight.outputTail = previous
        .then(() => inflight.update(update))
        .catch(() => undefined)
    }
  }

  /** Record the mapping through the Host, then mark the session as served here. */
  private async ensure({ sessionId, payload }: { sessionId: string; payload?: Record<string, unknown> }): Promise<void> {
    const createOptions: Record<string, unknown> = { sessionId, ...(payload ?? {}) }
    if (this.agentOptions !== undefined) createOptions.agentOptions = this.agentOptions
    await this.host.ensureSession({ protocol: PROTOCOL, externalId: sessionId }, undefined, createOptions)
    this.known.add(sessionId)
  }
}

/** The control-plane key for one ACP session. */
function hostKey(externalId: string): ProtocolHostKey {
  return { protocol: PROTOCOL, externalId }
}
