/**
 * ACP client over either transport.
 *
 * One class, two transports, because the protocol is the same either way — only
 * how bytes move differs. Session lifecycle, cancellation and streaming all live
 * here, so a caller writes the same code whether the agent runs on this host or
 * on another machine.
 *
 * Shape: one app and one connection for the client's lifetime, sessions layered
 * on top. `connectWith` builds a fresh connection each call, so a per-request
 * connection would drop updates arriving while the next request is set up.
 *
 * A turn is a concurrent pair — send the prompt, then drain the session's update
 * queue until `stop`. Awaiting the prompt first and reading updates afterwards
 * loses everything the agent sent before it finished.
 */

import * as acp from '@agentclientprotocol/sdk'
import type { ActiveSession, ActiveSessionMessage, AgentCapabilities, ContentBlock, McpServer, PromptResponse, SessionId, SessionUpdate, StopReason } from '@agentclientprotocol/sdk'
import {
  openStdioTransport,
  openWebSocketTransport,
  type StdioTransportOptions,
  type Transport,
  type WebSocketTransportOptions,
} from './transport.js'

/** Where the agent lives. Exactly one variant. */
export type Endpoint =
  | { readonly kind: 'websocket'; readonly url: string; readonly options?: WebSocketTransportOptions }
  | { readonly kind: 'stdio'; readonly options: StdioTransportOptions }

export interface ClientOptions {
  /** Name this client reports in `initialize`. Appears in the agent's logs. */
  readonly clientName?: string
  /** Default per-turn deadline; 0 or a negative value disables it. */
  readonly timeoutMs?: number
  /** Working directory for new sessions; absolute. */
  readonly cwd?: string
  /** MCP servers handed to every new session. */
  readonly mcpServers?: McpServer[]
}

export interface RunOptions {
  readonly timeoutMs?: number
  /** Abort this turn only; the session stays open. */
  readonly signal?: AbortSignal
}

export interface PromptResult {
  readonly sessionId: SessionId
  readonly stopReason: StopReason
  /** Text the agent produced during this turn. */
  readonly text: string
  /** Tool call titles observed, in order. */
  readonly toolCalls: readonly string[]
  /** Tool calls still incomplete when the turn stopped — a stalled run's clue. */
  readonly incompleteToolCalls: readonly string[]
  /** Permission asks this client declined. */
  readonly declinedRequests: readonly string[]
  readonly aborted: boolean
}

export interface OpenedSession {
  readonly sessionId: SessionId
  readonly capabilities: AgentCapabilities
}

const DEFAULT_TIMEOUT_MS = 120_000

/** Text of a content block, or '' when it is not text. */
function blockText(content: ContentBlock): string {
  return content.type === 'text' ? content.text : ''
}

export class AcpClient {
  private readonly transport: Transport
  private readonly timeoutMs: number
  private readonly cwd: string
  private readonly mcpServers: McpServer[]
  private readonly clientName: string

  private connection: acp.ClientContext | undefined
  private capabilities: AgentCapabilities | undefined
  private readonly sessions = new Map<SessionId, ActiveSession>()
  /** One reader per session; see SessionPump for why it is not per turn. */
  private readonly pumps = new Map<SessionId, SessionPump>()
  private readonly declined = new Set<string>()
  private closed = false

  private constructor(transport: Transport, options: ClientOptions) {
    this.transport = transport
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.cwd = options.cwd ?? process.cwd()
    this.mcpServers = options.mcpServers ?? []
    this.clientName = options.clientName ?? '@astra-lab-group/astra-dsh-acp'
  }

  /** Open a transport and negotiate the protocol. */
  static async open(endpoint: Endpoint, options: ClientOptions = {}): Promise<AcpClient> {
    const transport = endpoint.kind === 'websocket'
      ? await openWebSocketTransport(endpoint.url, {
        // `timeoutMs` is the caller's single dialling budget, but the probe
        // reads its own option off the endpoint. Left unconnected, every
        // websocket dial is capped at the transport's 10 s default however
        // patient the caller is, which is far short of what an SD-WAN path
        // costs on a cold handshake.
        ...(endpoint.options ?? {}),
        ...((endpoint.options?.connectTimeoutMs ?? options.timeoutMs) === undefined
          ? {}
          : { connectTimeoutMs: endpoint.options?.connectTimeoutMs ?? options.timeoutMs }),
      })
      : openStdioTransport(endpoint.options)
    return AcpClient.openWithTransport(transport, options)
  }

  /**
   * Negotiate over a transport the caller already owns.
   *
   * Exists so a test can drive the client over an in-memory stream without
   * inventing a socket, and so a caller with its own transport (an SSH tunnel,
   * a unix socket) is not forced through the two built-in variants.
   */
  static async openWithTransport(transport: Transport, options: ClientOptions = {}): Promise<AcpClient> {
    const client = new AcpClient(transport, options)
    try {
      await client.connect()
      return client
    } catch (err) {
      await client.close()
      throw err
    }
  }

  /**
   * Establish the single connection this client uses for everything.
   *
   * `connectWith` resolves once the exchange completes, so the context is
   * captured from the callback and the lifetime is kept open by a deferred that
   * `close()` resolves. Awaiting `connectWith` here would return only after the
   * agent disconnected.
   */
  private async connect(): Promise<void> {
    const app = acp.client({ name: this.clientName }).onRequest(
      acp.methods.client.session.requestPermission,
      (ctx) => {
        // No permission surface here. `cancelled` is the protocol's decline:
        // answering nothing blocks the agent's turn forever, and choosing an
        // option would approve an action nobody ever saw.
        const title = (ctx.params as { toolCall?: { title?: string } }).toolCall?.title ?? 'session/request_permission'
        this.declined.add(title)
        return { outcome: { outcome: 'cancelled' as const } }
      },
    )

    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => { release = resolve })

    const ready = new Promise<acp.ClientContext>((resolve, reject) => {
      void app.connectWith(this.transport.stream, async (context) => {
        resolve(context)
        await held
      }).catch(reject)
    })

    try {
      this.connection = await ready
      const initialized = await this.connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      })
      this.capabilities = initialized.agentCapabilities
    } catch (err) {
      release()
      throw err
    }
    this.releaseHeld = release
  }

  private releaseHeld: () => void = () => {}

  private require(): acp.ClientContext {
    if (this.connection === undefined) {
      throw new Error('ACP client is not connected (open() failed or close() was called)')
    }
    return this.connection
  }

  get agentCapabilities(): AgentCapabilities | undefined { return this.capabilities }
  get isOpen(): boolean { return this.connection !== undefined && !this.closed }
  get sessionCount(): number { return this.sessions.size }
  get endpointDescription(): string { return this.transport.description }

  /** Permission asks declined by this client, in arrival order. */
  get declinedRequests(): readonly string[] { return [...this.declined] }

  /** Create a session rooted at `cwd` (absolute; defaults to the client's). */
  async newSession(cwd: string = this.cwd, mcpServers: McpServer[] = this.mcpServers): Promise<OpenedSession> {
    const session = await this.require().buildSession({ cwd, mcpServers }).start()
    this.sessions.set(session.sessionId, session)
    return { sessionId: session.sessionId, capabilities: this.capabilities ?? {} }
  }

  /**
   * Re-open a session the agent still holds, without replaying its history.
   *
   * Requires the agent to advertise `resume`. A session the agent no longer has
   * fails with the agent's own error rather than becoming a new session under
   * a reused id — which would lose context without a trace.
   */
  async resumeSession(sessionId: SessionId, cwd: string = this.cwd, mcpServers: McpServer[] = this.mcpServers): Promise<OpenedSession> {
    this.requireFeature('resume', 'resumeSession')
    await this.require().request(acp.methods.agent.session.resume, { sessionId, cwd, mcpServers })
    const session = await this.require().buildSession({ cwd, mcpServers }).start()
    this.sessions.set(session.sessionId, session)
    return { sessionId: session.sessionId, capabilities: this.capabilities ?? {} }
  }

  /**
   * Load a stored session, replaying its conversation.
   *
   * This is the reconnect path: ACP does not replay transport messages, so
   * after a dropped socket, loading the session is the only way back into the
   * same conversation. Requires `load`.
   */
  async loadSession(sessionId: SessionId, cwd: string = this.cwd, mcpServers: McpServer[] = this.mcpServers): Promise<OpenedSession> {
    this.requireFeature('load', 'loadSession')
    await this.require().request(acp.methods.agent.session.load, { sessionId, cwd, mcpServers })
    const session = await this.require().buildSession({ cwd, mcpServers }).start()
    this.sessions.set(session.sessionId, session)
    return { sessionId: session.sessionId, capabilities: this.capabilities ?? {} }
  }

  /** Forget a session and stop its reader; every removal path goes through here. */
  private forget(sessionId: SessionId): void {
    this.pumps.get(sessionId)?.stop(new Error(`ACP session ${sessionId} was released`))
    this.pumps.delete(sessionId)
    this.sessions.get(sessionId)?.dispose()
    this.sessions.delete(sessionId)
  }

  async closeSession(sessionId: SessionId): Promise<void> {
    this.requireFeature('close', 'closeSession')
    await this.require().request(acp.methods.agent.session.close, { sessionId })
    this.forget(sessionId)
  }

  /** Send one turn and collect its text. */
  async prompt(sessionId: SessionId, prompt: string, options: RunOptions = {}): Promise<PromptResult> {
    return this.runTurn(sessionId, prompt, undefined, options)
  }

  /** Prompt while delivering each update as it arrives. */
  async promptStream(
    sessionId: SessionId,
    prompt: string,
    onUpdate: (update: SessionUpdate) => void,
    options: RunOptions = {},
  ): Promise<PromptResult> {
    return this.runTurn(sessionId, prompt, onUpdate, options)
  }

  /**
   * Drive one turn.
   *
   * Nothing here abandons a pending read. `nextUpdate()` hands the next value to
   * the earliest caller still waiting, so racing a read against a timeout and
   * then dropping the loser silently transfers the *following* update to a
   * promise nobody inspects — which is how a second turn ends up with no text.
   *
   * Instead each session gets one long-lived pump that reads in order and
   * delivers to whoever is listening. A turn is then just "send the prompt, wait
   * for the pump to report stop", and ordering is the SDK's problem again.
   */
  private async runTurn(
    sessionId: SessionId,
    prompt: string,
    onUpdate: ((update: SessionUpdate) => void) | undefined,
    options: RunOptions,
  ): Promise<PromptResult> {
    const session = this.sessions.get(sessionId)
    if (session === undefined) {
      throw new Error(`unknown ACP session ${sessionId}: open it first with newSession()/loadSession()/resumeSession()`)
    }

    const text: string[] = []
    const toolCalls: string[] = []
    const incomplete = new Set<string>()
    const declined = [...this.declined]

    const deadlineMs = options.timeoutMs ?? this.timeoutMs
    const controller = new AbortController()
    let timedOut = false
    let timer: NodeJS.Timeout | undefined

    let response: PromptResponse | undefined
    let failure: unknown
    let settled = false
    let finish: (() => void) | undefined
    const settle = (): void => {
      if (settled) return
      settled = true
      finish?.()
    }

    const abort = (): void => {
      controller.abort()
      // The agent must stop too. Aborting only locally leaves it generating
      // into a session nobody reads — which still costs tokens.
      void this.connection?.notify(acp.methods.agent.session.cancel, { sessionId })
    }
    options.signal?.addEventListener('abort', abort, { once: true })
    if (deadlineMs > 0) {
      timer = setTimeout(() => { timedOut = true; abort(); settle() }, deadlineMs)
    }

    const pump = this.pumpOf(sessionId, session)
    // The agent may emit the prompt result before its last chunk (the wire
    // capture of the deployed executor shows exactly that). So a stop does not
    // end the turn by itself: it schedules the end one macrotask later, giving
    // any update already sitting in the queue a chance to be delivered first.
    // A macrotask rather than a fixed delay, so a well-behaved agent pays
    // microseconds and a misordered one still gets its text.
    let endScheduled = false
    const unsubscribe = pump.subscribe({
      onMessage: (message) => {
        if (message.kind === 'stop') {
          response = message.response
          if (!endScheduled) {
            endScheduled = true
            setImmediate(settle)
          }
          return
        }
        const update = message.notification.update
        onUpdate?.(update)
        if (update.sessionUpdate === 'agent_message_chunk') text.push(blockText(update.content))
        if (update.sessionUpdate === 'tool_call') {
          toolCalls.push(update.title)
          incomplete.add(update.toolCallId)
        }
        if (update.sessionUpdate === 'tool_call_update') incomplete.delete(update.toolCallId)
      },
      onError: (err) => {
        failure = err
        settle()
      },
    })

    try {
      const pending = session.prompt(prompt, { cancellationSignal: controller.signal })
      // The pump delivers the same completion as a stop message; the promise
      // only needs its rejection observed so it is not an unhandled rejection.
      void pending.catch(() => { /* reported through the pump */ })
      await new Promise<void>((resolve) => { finish = resolve })
    } finally {
      unsubscribe()
      if (timer !== undefined) clearTimeout(timer)
      options.signal?.removeEventListener('abort', abort)
    }

    if (failure !== undefined) throw failure
    if (timedOut) {
      throw new Error(
        `ACP turn timed out after ${deadlineMs}ms on ${this.transport.description}; `
        + `the session is still open — retry on ${sessionId} rather than re-opening it`,
      )
    }
    if (response === undefined) {
      throw new Error(`ACP turn on ${sessionId} ended without a stop message (${this.transport.description})`)
    }
    return {
      sessionId,
      stopReason: response.stopReason,
      text: text.join(''),
      toolCalls,
      incompleteToolCalls: [...incomplete],
      declinedRequests: declined,
      aborted: controller.signal.aborted,
    }
  }

  /**
   * The pump that owns this session's update queue, created on first use.
   *
   * One per session, for the session's whole life: a new pump per turn would
   * reintroduce the abandoned-read leak this exists to prevent.
   */
  private pumpOf(sessionId: SessionId, session: ActiveSession): SessionPump {
    let pump = this.pumps.get(sessionId)
    if (pump === undefined) {
      pump = new SessionPump(session)
      this.pumps.set(sessionId, pump)
    }
    return pump
  }

  private requireFeature(feature: 'load' | 'resume' | 'close', method: string): void {
    if (this.capabilities === undefined) {
      throw new Error(`ACP ${method} needs a completed initialize (client is not connected)`)
    }
    const caps = this.capabilities as { sessionCapabilities?: Record<string, unknown> }
    if (caps.sessionCapabilities?.[feature] === undefined) {
      throw new Error(`ACP ${method} requires the agent to advertise session capability "${feature}"; it did not`)
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const [sessionId] of this.sessions) this.forget(sessionId)
    this.sessions.clear()
    this.releaseHeld()
    this.connection = undefined
    await this.transport.close()
  }
}

/** Callbacks a turn registers with a session's pump. */
interface PumpListener {
  readonly onMessage: (message: ActiveSessionMessage) => void
  readonly onError: (error: unknown) => void
}

/**
 * The single reader for one session's update queue.
 *
 * The SDK's queue hands each value to the earliest promise still waiting, so a
 * reader that starts a `nextUpdate()` and then gives up on it — the obvious way
 * to implement a timeout — leaves a promise in the queue that consumes the next
 * value and drops it. Text disappears one update per abandoned read, and since
 * the leak persists for the session's lifetime the damage accumulates turn by
 * turn: the second turn loses one update, the third loses two.
 *
 * The fix is to never abandon a read. One pump owns the queue for the session's
 * whole life, awaits `nextUpdate()` in a loop, and fans out to whichever turn is
 * listening. Anything that needs a timeout times out the *turn* — the sender and
 * the waiter — while the pump keeps reading, so a late update lands in a session
 * that is still coherent rather than a dying promise.
 */
class SessionPump {
  private readonly listeners = new Set<PumpListener>()
  private running = false
  private stopped = false

  constructor(private readonly session: ActiveSession) {}

  get isRunning(): boolean { return this.running }

  /** Register a listener and make sure the loop is turning. */
  subscribe(listener: PumpListener): () => void {
    this.listeners.add(listener)
    this.start()
    return () => { this.listeners.delete(listener) }
  }

  /** Stop reading and reject anything still waiting. */
  stop(error: unknown): void {
    this.stopped = true
    for (const listener of this.listeners) listener.onError(error)
    this.listeners.clear()
  }

  private start(): void {
    if (this.running || this.stopped) return
    this.running = true
    void this.loop()
  }

  private async loop(): Promise<void> {
    try {
      for (;;) {
        // Deliberately unbounded: this read is never cancelled, which is the
        // whole point. The session ends it by failing the queue on dispose.
        const message = await this.session.nextUpdate()
        if (this.stopped) return
        for (const listener of this.listeners) listener.onMessage(message)
      }
    } catch (err) {
      // A disposed session rejects the pending read; that is a normal shutdown,
      // not a fault worth surfacing as an agent failure.
      if (this.stopped) return
      this.stopped = true
      this.running = false
      for (const listener of this.listeners) listener.onError(err)
      this.listeners.clear()
    }
  }
}
