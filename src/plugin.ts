/**
 * The DSH plugin entry point: the row a profile inserts where the official
 * bridge sits.
 *
 * This file owns wiring and nothing else — it hands the harness's services to
 * {@link DshHost}, asks {@link createServer} for a protocol server, binds that
 * to stdio, and tears everything down when the connection ends. Every
 * protocol-level decision lives in `./server.ts`, which is also what the
 * in-memory host in the test suite drives.
 *
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { Session, SessionEvent } from '@astra-lab-group/astra-dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createServer } from './server.js'
import { serve } from './serve.js'
import { DshHost, type DshHostOptions, type ProtocolHostLike } from './dsh-host.js'

/**
 * The harness approval waterfall's answer vocabulary.
 *
 * Declared here rather than imported: the types live in the approval package,
 * which a bridge does not otherwise depend on, and the event itself is
 * registered by cordis at runtime. `unavailable` means no answerer claimed the
 * request, so the policy in force decides.
 */
type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** One tool call awaiting a decision (structural copy of the harness shape). */
interface ApprovalRequestEvent {
  readonly agent: Agent
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly signal?: AbortSignal
}

/** Stable Cordis plugin name. */
export const name = 'astra-acp'

/**
 * Services this bridge needs from the harness.
 *
 * `acpAppStartup` is what makes `dsh --profile acp` work unchanged: the
 * launcher row publishes it, and waiting on it means help and a failed parse
 * start no transport.
 */
export const inject = ['acpAppStartup', 'protocolHost', 'sessionPersistence']

/** Plugin configuration. */
export interface AstraAcpConfig {
  /** Name and version reported to the client. */
  readonly info?: DshHostOptions['info']
  /**
   * Provider adapter every ACP-created session uses.
   *
   * A session with neither a provider nor a recorded model selection cannot
   * make a request, so a profile that leaves this out fails on its first
   * prompt instead of silently falling back.
   */
  readonly provider?: string
  /** Model id interpreted by {@link AstraAcpConfig.provider}. */
  readonly model?: string
}

/**
 * Config schema handed to Cordis.
 *
 * Without an exported `Config`, Cordis validates the row against an empty
 * schema and silently drops every field — which is how a profile that sets
 * `provider`/`model` ends up with a session that cannot serve a prompt.
 */
export const Config: Schema<AstraAcpConfig> = Schema.object({
  provider: Schema.string(),
  model: Schema.string(),
})

/**
 * Mount the automation-only ACP server over this process's stdio.
 *
 * @param ctx - harness context carrying the agent registry and session log.
 * @param config - identification and model selection reported to the client.
 */
export function apply(ctx: Context, config: AstraAcpConfig = {}): void {
  // The composition gate is the inject list: a profile without the protocol
  // host plugin never reaches this line, so the bridge cannot silently create
  // a second session mapping.
  const protocolHost = (ctx as unknown as { protocolHost: ProtocolHostLike }).protocolHost
  const options = Object.fromEntries(
    Object.entries({ ...config, protocolHost }).filter(([, value]) => value !== undefined),
  ) as unknown as DshHostOptions
  const host = new DshHost(ctx, options)
  const server = createServer({ host })

  // The socket half (the acp-ws row) builds its per-connection servers over
  // this same host, so every transport shares one session and event seam.
  ctx.provide('acpBridge', { createServer: () => createServer({ host }) })

  // The harness reports its own lifecycle; the host only projects the data
  // plane (ACP updates). The turn itself belongs to the Protocol Host, so the
  // inbox-claim and agent-error listeners the pre-adoption bridge needed are
  // gone with the turn machinery they fed.
  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    host.onSessionEvent(session, event)
  })

  const connection = serve(server)

  /**
   * Route a tool approval through the editor.
   *
   * The harness's approval surface is a waterfall: a listener either claims the
   * request by returning an outcome or delegates with `next()`. This bridge
   * claims only requests belonging to a session it owns *and* carrying a tool
   * call id — a permission prompt without one has no ACP tool call to attach
   * to, so it is left for whoever mounted the approval policy.
   *
   * One-shot options only. `allow_always` would turn a single click into a
   * durable grant the editor never agreed to manage, and the bridge has no
   * store to record it in.
   */
  const onApproval = (
    request: ApprovalRequestEvent,
    next: () => Promise<ApprovalOutcome>,
  ): Promise<ApprovalOutcome> => {
    const sessionId = String(request.agent.session.id)
    const editor = server.editorFor(sessionId)
    if (editor === undefined || request.callId === undefined) return next()
    // Updates produced before the prompt must be on the wire first, or the
    // editor shows a permission dialog for a tool call it has never seen.
    return editor
      .requestPermission({
        sessionId,
        toolCall: { toolCallId: String(request.callId) },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      })
      .then(decision =>
        decision.kind === 'cancelled' ? 'cancelled' : decision.optionId === 'allow-once' ? 'allowed-once' : 'rejected',
      )
      .catch(() => next())
  }

  // The event name is only known to the harness; `as never` is how a plugin
  // listens to one whose types the plugin does not ship.
  ctx.on('approval/request' as never, onApproval as never)

  let quiescing: Promise<void> | undefined
  const quiesce = (): Promise<void> => {
    if (quiescing !== undefined) return quiescing
    quiescing = (async () => {
      const failures: unknown[] = []
      for (const [sessionId] of server.sessions) {
        try {
          await host.closeSession(sessionId)
        } catch (error: unknown) {
          failures.push(error)
        }
      }
      if (failures.length > 0) {
        const detail = failures.map(failure => String(failure)).join('; ')
        throw new AggregateError(failures, `ACP teardown failed for ${failures.length} session(s): ${detail}`)
      }
    })()
    return quiescing
  }

  void connection.closed
    .catch(() => undefined)
    .then(quiesce)
    .catch(() => undefined)

  ctx.effect(() => quiesce, 'astra-acp.connection')
}
