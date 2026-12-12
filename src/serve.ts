/**
 * Binding a server to a transport: the listening half.
 *
 * The client half dials out (a child process, or a URL); this half waits. Stdio
 * is the case that matters for an editor integration — the editor spawns this
 * process and speaks ACP over its standard streams — so that is what the
 * package provides. A socket listener was once deferred as the host's
 * business; this module carries that half too ({@link serveWs}) for remote
 * callers and the live probe. {@link createServer} hands back an app, and
 * anything that can produce a `Stream` can drive it.
 *
 * @module
 */

import { createServer as createHttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable, Writable } from 'node:stream'
import { ndJsonStream } from '@agentclientprotocol/sdk'
import { WebSocketServer, type RawData, type WebSocket } from 'ws'
import type { AgentApp, AgentConnection, AnyMessage, Stream } from '@agentclientprotocol/sdk'
import type { AcpServer } from './server.js'

/** How the server is attached to stdio. */
export interface StdioServeOptions {
  /** Where protocol messages are read from. Defaults to `process.stdin`. */
  readonly input?: NodeJS.ReadableStream
  /** Where protocol messages are written to. Defaults to `process.stdout`. */
  readonly output?: NodeJS.WritableStream
}

/**
 * Serves ACP over a pair of Node streams, framed as ndjson.
 *
 * The streams are converted to the Web Streams the SDK speaks; passing Node
 * streams straight in compiles but silently never delivers a message.
 *
 * The caller owns the streams' lifetime: closing them ends the connection, and
 * this function does not close `process.stdout` on your behalf.
 *
 * @param server - a server from {@link createServer}.
 * @param options - the streams to use.
 * @returns the live connection.
 */
export function serve(server: AcpServer, options: StdioServeOptions = {}): AgentConnection {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const stream: Stream = ndJsonStream(
    Writable.toWeb(output as Writable) as WritableStream<Uint8Array>,
    Readable.toWeb(input as Readable) as ReadableStream<Uint8Array>,
  )
  return server.app.connect(stream)
}

/**
 * Serves ACP on this process's stdio.
 *
 * This is the shape an editor expects: it spawns the agent and talks over the
 * pipes, so nothing may be written to stdout except protocol messages. A caller
 * that needs to log must write to stderr.
 *
 * @param app - the agent app to serve.
 * @returns the live connection.
 */
export function serveStdio(app: AgentApp): AgentConnection {
  return serve({ app, sessions: new Map(), editorFor: () => undefined })
}


/** Options for the WebSocket listening half. */
export interface WsServeOptions {
  /** Bind address; defaults to loopback (127.0.0.1). */
  readonly host?: string
  /** TCP port; 0 lets the OS pick an ephemeral port (tests, probes). */
  readonly port: number
  /** Shared secret carried as `authorization: Bearer ...`. Required off loopback. */
  readonly token?: string
}

/** A live WebSocket listener. */
export interface WsListener {
  /** Absolute ws:// URL clients dial, including the bound port. */
  readonly url: string
  /** Stops accepting connections and closes every live one. */
  close(): Promise<void>
}

/** Loopback is the only bind that may omit the token. */
function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost'
}

/**
 * One JSON-RPC message per WebSocket frame.
 *
 * This is the SDK's ws convention: the experimental ws client sends
 * `JSON.stringify(message)` with no newline, so the socket carries messages,
 * not bytes — ndjson stays the stdio framing. Same messages either way; each
 * transport speaks its own native envelope.
 */
function socketMessageStream(socket: WebSocket): Stream {
  const pending: AnyMessage[] = []
  let wake: (() => void) | undefined
  let ended = false
  const wakeReader = (): void => {
    const resume = wake
    wake = undefined
    resume?.()
  }
  const readable = new ReadableStream<AnyMessage>({
    async pull(controller) {
      while (pending.length === 0 && !ended) {
        await new Promise<void>((resolve) => { wake = resolve })
      }
      const next = pending.shift()
      if (next === undefined) controller.close()
      else controller.enqueue(next)
    },
  })
  const finish = (): void => {
    ended = true
    wakeReader()
  }
  socket.on('message', (data: RawData) => {
    try {
      pending.push(JSON.parse(Array.isArray(data) ? Buffer.concat(data).toString() : String(data)) as AnyMessage)
      wakeReader()
    } catch {
      socket.close(1007, 'invalid JSON-RPC frame')
    }
  })
  socket.on('close', finish)
  socket.on('error', finish)
  const writable = new WritableStream<AnyMessage>({
    write(message) {
      socket.send(JSON.stringify(message))
    },
  })
  return { readable, writable }
}

/**
 * Serves ACP over a WebSocket listener.
 *
 * One app instance per connection: each socket gets its own {@link AcpServer}
 * over the shared host, exactly as two spawned stdio processes would share the
 * harness behind them. The handshake carries `authorization: Bearer <token>`
 * when a token is configured, and a non-loopback bind without one is refused
 * at startup rather than at first contact.
 *
 * @param makeServer - builds the per-connection server (the shared host lives inside).
 * @param options - bind address, port, and optional token.
 * @returns the live listener with its bound URL.
 */
export async function serveWs(
  makeServer: () => AcpServer,
  options: WsServeOptions,
): Promise<WsListener> {
  const host = options.host ?? '127.0.0.1'
  if (!isLoopbackHost(host) && (options.token === undefined || options.token === '')) {
    throw new Error('acp-ws: refusing a non-loopback bind without a token')
  }
  const wss = new WebSocketServer({ noServer: true })
  const httpServer = createHttpServer()
  httpServer.on('upgrade', (request, socket, head) => {
    if (options.token !== undefined && request.headers.authorization !== `Bearer ${options.token}`) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      const connection = makeServer().app.connect(socketMessageStream(ws))
      void connection.closed.catch(() => undefined).then(() => {
        if (ws.readyState === ws.OPEN) ws.close()
      })
    })
  })
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(options.port, host, () => resolve())
  })
  const address = httpServer.address() as AddressInfo
  const urlHost = host.includes(':') ? `[${host}]` : host
  return {
    url: `ws://${urlHost}:${address.port}`,
    close: () => new Promise<void>((resolve) => {
      for (const client of wss.clients) client.terminate()
      wss.close(() => {
        httpServer.close(() => resolve())
      })
    }),
  }
}
