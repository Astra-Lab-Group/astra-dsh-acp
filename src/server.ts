/**
 * The ACP server side: an editor's client drives *us*.
 *
 * This module speaks the protocol and nothing else. What a "session" or a
 * "turn" means is decided by the {@link Host} it is handed, so the same server
 * drives an in-memory reference host in tests and a real agent runtime in
 * production. Nothing here imports a host: the coupling is one structural
 * interface, which is what keeps this package publishable on its own.
 *
 * @module
 */

import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { EditorClient, type EditorCapabilities } from './editor.js'
import {
  AGENT_METHODS,
  PROTOCOL_VERSION,
  agent as defineAgent,
  methods,
  type AgentCapabilities,
  type AgentApp,
  type AgentContext,
  type CancelNotification,
  type CloseSessionRequest,
  type ContentBlock,
  type DeleteSessionRequest,
  type ForkSessionRequest,
  type ForkSessionResponse,
  type Implementation,
  type InitializeRequest,
  type InitializeResponse,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type LoadSessionRequest,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type SessionId,
  type SessionUpdate,
  type StopReason,
} from '@agentclientprotocol/sdk'

/** One request the host could not satisfy, surfaced to the client as a JSON-RPC error. */
export class HostError extends Error {
  /** JSON-RPC error code. Negative values are protocol-reserved. */
  readonly code: number

  constructor(message: string, code = -32603) {
    super(message)
    this.name = 'HostError'
    this.code = code
  }
}

export {
  type CloseSessionRequest,
  type DeleteSessionRequest,
  type ForkSessionRequest,
  type ListSessionsRequest,
  type LoadSessionRequest,
  type NewSessionRequest,
  type ResumeSessionRequest,
  type SessionNotification,
  type SessionUpdate,
  type StopReason,
} from '@agentclientprotocol/sdk'

/** What a host is asked to do for one turn. */
export interface TurnRequest {
  /** Session the turn belongs to. */
  readonly sessionId: SessionId
  /** The prompt blocks the client sent. */
  readonly prompt: readonly ContentBlock[]
  /** Additional directories the session was opened with. */
  readonly additionalDirectories: readonly string[]
  /** Reports progress to the client. Never throws. */
  readonly update: (update: SessionUpdate) => void
  /** Aborted when the client cancels, or when the session closes. */
  readonly signal: AbortSignal
  /** The connection, for reverse calls such as `session/request_permission`. */
  readonly client: AgentContext
  /** The editor on the other end, with the capabilities it advertised. */
  readonly editor: EditorClient
}


/** What a host returns when it opens a session. */
export interface HostSession {
  /** The working directory the session is rooted at. */
  readonly cwd: string
}

/**
 * The capabilities a host claims.
 *
 * The server advertises exactly what the host will honour. Claiming a
 * capability the host does not implement is the one bug an editor cannot work
 * around, so this is data rather than a method.
 */
export interface HostCapabilities {
  /** `session/load` replays a stored conversation. Requires {@link Host.loadSession}. */
  readonly loadSession?: boolean
  /** `session/resume` re-attaches without replay. Requires {@link Host.resumeSession}. */
  readonly resumeSession?: boolean
  /** `session/list` enumerates stored sessions. Requires {@link Host.listSessions}. */
  readonly listSessions?: boolean
  /** `session/fork` copies a stored session. Requires {@link Host.forkSession}. */
  readonly forkSession?: boolean
  /** `session/delete` removes a stored session. Requires {@link Host.deleteSession}. */
  readonly deleteSession?: boolean
  /** Whether the host accepts image, audio and embedded-resource prompt blocks. */
  readonly prompt: {
    readonly image?: boolean
    readonly audio?: boolean
    readonly embeddedContext?: boolean
  }
}

/** A stored session, as `session/list` reports it. */
export interface StoredSession {
  readonly sessionId: SessionId
  readonly cwd: string
  readonly title?: string | null
}

/**
 * Everything the ACP server needs from the program behind it.
 *
 * A host is one object per process, not per session: sessions are addressed by
 * id so the host keeps its own storage model. Every optional method is optional
 * because the matching capability may be false; the server refuses to advertise
 * a capability whose method is missing.
 */
export interface Host {
  /** Capabilities to advertise. Read once, during `initialize`. */
  readonly capabilities: HostCapabilities
  /** Name and version reported to the client. */
  readonly info: Implementation
  /**
   * Open a session rooted at `cwd`.
   *
   * The id is minted by the server and passed in, so the host can key its own
   * storage without inventing an identifier the protocol will not use.
   */
  createSession(sessionId: SessionId, request: NewSessionRequest): Promise<HostSession>
  /** Run one turn to completion. */
  prompt(request: TurnRequest): Promise<StopReason>
  /** Stop the turn running in `sessionId`, if any. Idempotent. */
  cancel(sessionId: SessionId): void
  /** Release the session. Idempotent. */
  closeSession?(sessionId: SessionId): Promise<void> | void
  /** Replay a stored session before `session/load` returns. */
  loadSession?(sessionId: SessionId, request: LoadSessionRequest): Promise<HostSession>
  /** Re-attach to a stored session without replaying it. */
  resumeSession?(sessionId: SessionId, request: ResumeSessionRequest): Promise<HostSession>
  /** Stored sessions, for `session/list`. */
  listSessions?(request: ListSessionsRequest): Promise<readonly StoredSession[]>
  /** Copy a stored session under a new id. */
  forkSession?(request: ForkSessionRequest): Promise<SessionId>
  /** Delete a stored session. */
  deleteSession?(request: DeleteSessionRequest): Promise<void>
}

/** How the server is built. */
export interface ServerOptions {
  /** The program behind the protocol. */
  readonly host: Host
}

/** One live session on the server side. */
export interface LiveSession {
  /** The host-side view. */
  readonly session: HostSession
  /** Aborts the running turn, if any. */
  controller?: AbortController | undefined
  /** Roots this session was opened with, beyond `cwd`. */
  readonly additionalDirectories: readonly string[]
  /** The editor on the other end, while a turn is running. */
  editor?: EditorClient | undefined
}

/** The server, as the rest of the program sees it. */
export interface AcpServer {
  /** The app. Call `connect(stream)` to bind a transport, or `connect(clientApp)` in tests. */
  readonly app: AgentApp
  /** Sessions currently open, by id. */
  readonly sessions: Map<SessionId, LiveSession>
  /**
   * The editor bound to a live session, if a turn is running on it.
   *
   * Reverse calls (notably `session/request_permission`) arrive from the
   * harness rather than from the client's request stream, so they cannot read
   * the turn's own context. This is where they find the connection to ask.
   */
  editorFor(sessionId: SessionId): EditorClient | undefined
}

/**
 * Builds the ACP server.
 *
 * Wire `connection` to a transport (`ndJsonStream` over stdio, or a socket) and
 * the client on the other end drives the host through the protocol.
 *
 * Capabilities are advertised from what the host actually implements: a host
 * that omits `listSessions` is advertised without `session/list`, so a client
 * never calls a method that would fail.
 *
 * @param options - the host to drive.
 * @returns the connection and the live session table.
 */
export function createServer(options: ServerOptions): AcpServer {
  const { host } = options
  const sessions = new Map<SessionId, LiveSession>()
  // Set during `initialize`; every reverse call later consults it.
  let editorCapabilities: EditorCapabilities | undefined

  const supports = (method: keyof Host): boolean => typeof host[method] === 'function'

  const capabilities = (): AgentCapabilities => {
    const caps: AgentCapabilities = {
      loadSession: host.capabilities.loadSession === true && supports('loadSession'),
      promptCapabilities: {
        image: host.capabilities.prompt.image === true,
        audio: host.capabilities.prompt.audio === true,
        embeddedContext: host.capabilities.prompt.embeddedContext === true,
      },
    }

    const sessionCapabilities: NonNullable<AgentCapabilities['sessionCapabilities']> = {}
    if (host.capabilities.resumeSession === true && supports('resumeSession')) {
      sessionCapabilities.resume = {}
    }
    if (host.capabilities.listSessions === true && supports('listSessions')) {
      sessionCapabilities.list = {}
    }
    if (host.capabilities.forkSession === true && supports('forkSession')) {
      sessionCapabilities.fork = {}
    }
    if (host.capabilities.deleteSession === true && supports('deleteSession')) {
      sessionCapabilities.delete = {}
    }
    if (Object.keys(sessionCapabilities).length > 0) {
      caps.sessionCapabilities = sessionCapabilities
    }

    return caps
  }

  /** Registers a session, whether it is new or replayed. */
  const enrol = (sessionId: SessionId, session: HostSession, additionalDirectories: readonly string[]): void => {
    sessions.set(sessionId, { session, additionalDirectories })
  }

  /** Runs a turn for a registered session. */
  const runTurn = async (ctx: { params: PromptRequest; client: AgentContext; signal: AbortSignal }): Promise<PromptResponse> => {
    const live = sessions.get(ctx.params.sessionId)
    if (live === undefined) {
      throw new HostError(`Unknown session: ${ctx.params.sessionId}`, -32602)
    }
    if (live.controller !== undefined) {
      throw new HostError(`Session ${ctx.params.sessionId} is already running a turn`, -32600)
    }

    const controller = new AbortController()
    live.controller = controller
    // A client that goes away mid-turn aborts the work rather than orphaning it.
    const forwardAbort = (): void => controller.abort()
    ctx.signal.addEventListener('abort', forwardAbort, { once: true })

    const update = (payload: SessionUpdate): void => {
      void ctx.client
        .notify(methods.client.session.update, { sessionId: ctx.params.sessionId, update: payload })
        .catch(() => {
          // The client may be gone; the turn still ends with a stop reason.
        })
    }

    try {
      // Held for the turn's lifetime, so a reverse call that arrives from the
      // harness mid-turn — a tool asking for permission — can find the editor.
      live.editor = new EditorClient({
        context: ctx.client,
        ...(editorCapabilities === undefined ? {} : { capabilities: editorCapabilities }),
      })
      const stopReason = await host.prompt({
        sessionId: ctx.params.sessionId,
        prompt: ctx.params.prompt,
        additionalDirectories: live.additionalDirectories,
        update,
        signal: controller.signal,
        client: ctx.client,
        editor: live.editor,
      })
      return { stopReason }
    } catch (error) {
      if (controller.signal.aborted) return { stopReason: 'cancelled' }
      throw error instanceof HostError ? error : new HostError(String(error))
    } finally {
      ctx.signal.removeEventListener('abort', forwardAbort)
      live.controller = undefined
      live.editor = undefined
    }
  }

  const app = defineAgent()
    .onRequest(AGENT_METHODS.initialize, (ctx: { params: InitializeRequest }): InitializeResponse => {
      // Recorded here because every reverse call later consults it, and the
      // client only advertises once, at the start of the connection.
      const advertised = ctx.params.clientCapabilities
      editorCapabilities = {
        fs: {
          readTextFile: advertised?.fs?.readTextFile === true,
          writeTextFile: advertised?.fs?.writeTextFile === true,
        },
        terminal: advertised?.terminal === true,
      }
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: capabilities(),
        agentInfo: host.info,
        // Echoed back so a client can tell which version won the negotiation.
        _meta: { requestedProtocolVersion: ctx.params.protocolVersion },
      }
    })

    .onRequest(AGENT_METHODS.session_new, async (ctx: { params: NewSessionRequest }): Promise<NewSessionResponse> => {
      const sessionId = randomUUID()
      const additionalDirectories = ctx.params.additionalDirectories ?? []
      const session = await host.createSession(sessionId, ctx.params)
      enrol(sessionId, session, additionalDirectories)
      return { sessionId }
    })

    .onRequest(AGENT_METHODS.session_load, async (ctx: { params: LoadSessionRequest }): Promise<void> => {
      if (host.loadSession === undefined) {
        throw new HostError('session/load is not supported by this host', -32601)
      }
      const session = await host.loadSession(ctx.params.sessionId, ctx.params)
      enrol(ctx.params.sessionId, session, ctx.params.additionalDirectories ?? [])
    })

    .onRequest(AGENT_METHODS.session_resume, async (ctx: { params: ResumeSessionRequest }): Promise<ResumeSessionResponse> => {
      if (host.resumeSession === undefined) {
        throw new HostError('session/resume is not supported by this host', -32601)
      }
      const session = await host.resumeSession(ctx.params.sessionId, ctx.params)
      enrol(ctx.params.sessionId, session, ctx.params.additionalDirectories ?? [])
      return {}
    })

    .onRequest(AGENT_METHODS.session_list, async (ctx: { params: ListSessionsRequest }): Promise<ListSessionsResponse> => {
      if (host.listSessions === undefined) {
        throw new HostError('session/list is not supported by this host', -32601)
      }
      const stored = await host.listSessions(ctx.params)
      return { sessions: stored.map(s => ({ ...s })) }
    })

    .onRequest(AGENT_METHODS.session_fork, async (ctx: { params: ForkSessionRequest }): Promise<ForkSessionResponse> => {
      if (host.forkSession === undefined) {
        throw new HostError('session/fork is not supported by this host', -32601)
      }
      const sessionId = await host.forkSession(ctx.params)
      return { sessionId }
    })

    .onRequest(AGENT_METHODS.session_delete, async (ctx: { params: DeleteSessionRequest }): Promise<void> => {
      if (host.deleteSession === undefined) {
        throw new HostError('session/delete is not supported by this host', -32601)
      }
      await host.deleteSession(ctx.params)
      sessions.delete(ctx.params.sessionId)
    })

    .onRequest(AGENT_METHODS.session_close, async (ctx: { params: CloseSessionRequest }): Promise<void> => {
      const live = sessions.get(ctx.params.sessionId)
      live?.controller?.abort()
      sessions.delete(ctx.params.sessionId)
      await host.closeSession?.(ctx.params.sessionId)
    })

    .onRequest(AGENT_METHODS.session_prompt, runTurn)

    .onNotification(AGENT_METHODS.session_cancel, (ctx: { params: CancelNotification }): void => {
      const live = sessions.get(ctx.params.sessionId)
      if (live === undefined) return
      live.controller?.abort()
      host.cancel(ctx.params.sessionId)
    })

  return { app, sessions, editorFor: sessionId => sessions.get(sessionId)?.editor }
}
