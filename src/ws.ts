/**
 * The `acp-ws` row: ACP over WebSocket for remote callers.
 *
 * The bridge (plugin.ts) owns the host and the stdio half; this row opens the
 * socket half of the same seam. Disabled by default in the bundle — a listener
 * is network-facing, so a profile asks for it explicitly with host, port and
 * token. See the transport design in this package's docs/design.
 *
 * @module @astra-lab-group/astra-dsh-acp/ws
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { AcpServer } from './server.js'
import { serveWs } from './serve.js'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'acp-ws'

/** The bridge publishes the per-connection server factory. */
export const inject = ['acpBridge']

/** Listener configuration; the profile owns the port and the shared secret. */
export interface AcpWsConfig {
  /** Bind address; defaults to loopback. */
  readonly host?: string
  /** TCP port; 0 lets the OS pick an ephemeral port. */
  readonly port: number
  /** Shared secret carried as `authorization: Bearer ...`. Required off loopback. */
  readonly token?: string
}

/** Schemastery configuration for the listener row. */
export const Config: Schema<AcpWsConfig> = Schema.object({
  host: Schema.string(),
  port: Schema.natural(),
  token: Schema.string(),
})

/**
 * Start the listener and tie its lifetime to this fiber.
 * @param ctx - harness context carrying the bridge factory.
 * @param config - bind and token values from the profile row.
 * @returns when the listener is accepting connections.
 */
export async function apply(ctx: Context, config: AcpWsConfig): Promise<void> {
  const bridge = (ctx as unknown as { acpBridge: { createServer: () => AcpServer } }).acpBridge
  const listener = await serveWs(bridge.createServer, config)
  ctx.logger.info(`acp-ws: listening on ${listener.url}`)
  ctx.effect(() => () => {
    void listener.close()
  }, 'acp-ws.listener')
}
