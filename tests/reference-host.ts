/**
 * An in-memory {@link Host}, so the server can be tested without an agent.
 *
 * It is not a stub in the "returns canned data" sense: it honours the full
 * lifecycle the server implements, including load, resume, list, fork and
 * delete. That is what lets the suite assert the protocol is actually
 * exercised rather than merely accepted.
 *
 * @module
 */

import type { ContentBlock, StopReason } from '@agentclientprotocol/sdk'
import type {
  DeleteSessionRequest,
  ForkSessionRequest,
  Host,
  HostCapabilities,
  HostSession,
  ListSessionsRequest,
  LoadSessionRequest,
  NewSessionRequest,
  ResumeSessionRequest,
  StoredSession,
  TurnRequest,
} from '../src/server.ts'

/** One stored turn, so a replayed session is distinguishable from an empty one. */
export interface RecordedTurn {
  /** The prompt text the client sent. */
  readonly prompt: string
  /** The reply the host produced. */
  readonly response: string
}

/** How a reference host is built. */
export interface ReferenceHostOptions {
  /** Capabilities to claim. Defaults to every lifecycle capability this host implements. */
  readonly capabilities?: Partial<HostCapabilities>
  /** Name and version reported to the client. */
  readonly info?: { name: string; version: string }
  /**
   * Given the prompt text, whether the turn should stay in flight until
   * cancelled. Used to test cancellation without racing the turn: every other
   * prompt completes at once, so no test waits on an un-cancelled hold.
   */
  readonly holdWhen?: (prompt: string) => boolean
}

/** The reference host, with the transcript table exposed for assertions. */
export interface ReferenceHost extends Host {
  /** Turns recorded per session, in order. */
  readonly transcripts: Map<string, readonly RecordedTurn[]>
}

/**
 * Builds an in-memory host that answers every prompt with its own text.
 *
 * Echoing makes a replayed session verifiable: a loaded session must replay
 * what it stored, not invent a fresh answer.
 *
 * @param options - capability overrides, identification, and hold behaviour.
 * @returns a host with every lifecycle method implemented.
 */
export function createReferenceHost(options: ReferenceHostOptions = {}): ReferenceHost {
  const transcripts = new Map<string, RecordedTurn[]>()

  const capabilities: HostCapabilities = {
    loadSession: true,
    resumeSession: true,
    listSessions: true,
    forkSession: true,
    deleteSession: true,
    prompt: { image: false, audio: false, embeddedContext: false },
    ...options.capabilities,
  }

  const textOf = (blocks: readonly ContentBlock[]): string =>
    blocks
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map(block => block.text)
      .join('')

  return {
    capabilities,
    info: options.info ?? { name: 'reference-host', version: '0.0.0' },
    transcripts,

    async createSession(sessionId: string, request: NewSessionRequest): Promise<HostSession> {
      // Register the session immediately, with an empty transcript. A session
      // exists from the moment it is opened: `list` must see it and `delete`
      // must find it before any prompt has run.
      transcripts.set(sessionId, [])
      return { cwd: request.cwd }
    },

    async prompt(request: TurnRequest): Promise<StopReason> {
      const text = textOf(request.prompt)

      if (options.holdWhen?.(text) === true) {
        await new Promise<void>((resolve) => {
          if (request.signal.aborted) {
            resolve()
            return
          }
          request.signal.addEventListener('abort', () => resolve(), { once: true })
        })
        return 'cancelled'
      }

      const entry = transcripts.get(request.sessionId) ?? []
      entry.push({ prompt: text, response: text })
      transcripts.set(request.sessionId, entry)
      request.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
      return 'end_turn'
    },

    cancel(): void {
      // Cancellation reaches the turn through its AbortSignal.
    },

    closeSession(sessionId: string): void {
      // Closing ends the live session, not the stored conversation. The record
      // must survive so `session/load` can replay it, which is the whole point
      // of having a load at all.
      void sessionId
    },

    async loadSession(_sessionId: string, request: LoadSessionRequest): Promise<HostSession> {
      if (!transcripts.has(request.sessionId)) {
        throw new Error(`Unknown session: ${request.sessionId}`)
      }
      return { cwd: request.cwd }
    },

    async resumeSession(_sessionId: string, request: ResumeSessionRequest): Promise<HostSession> {
      if (!transcripts.has(request.sessionId)) {
        throw new Error(`Unknown session: ${request.sessionId}`)
      }
      return { cwd: request.cwd }
    },

    async listSessions(_request: ListSessionsRequest): Promise<readonly StoredSession[]> {
      return [...transcripts.keys()].map(sessionId => ({ sessionId, cwd: '/' }))
    },

    async forkSession(request: ForkSessionRequest): Promise<string> {
      const source = transcripts.get(request.sessionId)
      if (source === undefined) {
        throw new Error(`Unknown session: ${request.sessionId}`)
      }
      const forkId = `${request.sessionId}:fork`
      transcripts.set(forkId, [...source])
      return forkId
    },

    async deleteSession(request: DeleteSessionRequest): Promise<void> {
      transcripts.delete(request.sessionId)
    },
  }
}
