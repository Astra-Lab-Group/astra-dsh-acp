/**
 * Transports for ACP.
 *
 * Both are ordinary `Stream`s — the SDK's own type — so everything above this
 * file is transport-agnostic. That is the whole design: `AcpClient` never asks
 * which one it got, and a new transport (HTTP, a unix socket) is a new file
 * here rather than a branch in the client.
 */

import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import { WebSocket } from 'ws'
import { ndJsonStream, type Stream } from '@agentclientprotocol/sdk'
import { createWebSocketStream, MemoryAcpCookieStore } from '@agentclientprotocol/sdk/experimental/ws-client'

export interface WebSocketTransportOptions {
  /** Subprotocols to request. */
  readonly protocols?: string[]
  /** Extra headers for the upgrade request (auth, tracing). */
  readonly headers?: Record<string, string>
  /** Upgrade timeout; an unreachable agent otherwise hangs forever. */
  readonly connectTimeoutMs?: number
}

export interface StdioTransportOptions {
  /** Command to run; the first element is the executable. */
  readonly command: readonly string[]
  /** Working directory for the child. */
  readonly cwd?: string
  /** Extra environment for the child, merged over the current environment. */
  readonly env?: Record<string, string>
  /** Arguments only, when `command` is a single executable path. */
  readonly args?: readonly string[]
}

export interface Transport {
  readonly stream: Stream
  /** Stop the transport and release whatever it holds (child process, socket). */
  close(): Promise<void>
  /** Human-readable description used in logs; never contains credentials. */
  readonly description: string
}

/**
 * ACP over WebSocket.
 *
 * Reconnect is deliberately *not* hidden here: ACP v1 requires a fresh
 * `initialize` + `session/load` after the socket drops, and only the client
 * knows which session to reload. A transport that silently reconnected would
 * hand back a stream that looks alive but lost every in-flight message.
 */
export async function openWebSocketTransport(
  url: string,
  options: WebSocketTransportOptions = {},
): Promise<Transport> {
  const cookieStore = new MemoryAcpCookieStore()

  // Probe reachability first so a refused connection surfaces as a clear error
  // at open() rather than as a mysterious stall on the first request.
  await probeWebSocket(url, options)

  const stream = createWebSocketStream(url, {
    WebSocket,
    ...(options.protocols !== undefined ? { protocols: options.protocols } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {}),
    cookieStore,
  })

  // The stream's own reader closes on a dropped socket. No extra bookkeeping
  // here: the SDK's connection rejects pending requests when the stream ends,
  // which is verified by the transport-failure test rather than assumed.

  return {
    stream,
    description: `websocket ${redactUrl(url)}`,
    async close() {
      try { await stream.writable.close() } catch { /* already closed */ }
    },
  }
}

/**
 * Wait until a socket either opens or fails. The probe socket is closed at once:
 * it exists only to turn "connection refused" into an error the caller can act
 * on, and ACP has no room for two connections to one session.
 */
function probeWebSocket(url: string, options: WebSocketTransportOptions): Promise<void> {
  const timeout = options.connectTimeoutMs ?? 10_000
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, options.protocols ?? [], {
      ...(options.headers !== undefined ? { headers: options.headers } : {}),
    })
    const settle = (err?: Error): void => {
      clearTimeout(timer)
      // Replace the listeners before closing: `ws` emits an `error` event when
      // a socket that never reached CONNECTED is closed, and a listener
      // registered at construction would turn that into an unhandled 'error'
      // that kills the process. The probe reports one outcome, so nothing may
      // follow the close.
      socket.removeAllListeners()
      socket.on('error', () => { /* expected on a not-yet-open socket */ })
      try { socket.close() } catch { /* already closed */ }
      if (err) reject(err); else resolve()
    }
    const timer = setTimeout(() => settle(new Error(`websocket connect timed out after ${timeout}ms: ${redactUrl(url)}`)), timeout)
    socket.once('open', () => settle())
    socket.once('error', (err: Error) => settle(new Error(`websocket connect failed: ${err.message} (${redactUrl(url)})`)))
  })
}

/**
 * ACP over stdio: spawn an agent and speak ndjson on its pipes.
 *
 * stderr is inherited rather than piped. An agent that explains its own failure
 * on stderr must reach the operator's log; swallowing it turns a clear startup
 * error into a silent hang.
 */
export function openStdioTransport(options: StdioTransportOptions): Transport {
  const [executable, ...leadingArgs] = options.command
  if (executable === undefined || executable === '') {
    throw new Error('stdio transport requires a command (the first element is the executable)')
  }
  const args = [...leadingArgs, ...(options.args ?? [])]
  const child: ChildProcessByStdio<Writable, Readable, null> = spawn(executable, args, {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    env: { ...process.env, ...(options.env ?? {}) },
    stdio: ['pipe', 'pipe', 'inherit'],
  })

  let exited: Error | undefined
  child.once('error', (err: Error) => { exited = new Error(`agent process failed to start: ${err.message}`) })
  child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
    if (exited === undefined && code !== 0 && code !== null) {
      exited = new Error(`agent process exited with code ${code}`)
    } else if (exited === undefined && signal !== null) {
      exited = new Error(`agent process was killed by ${signal}`)
    }
  })

  const stream = ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  )

  return {
    stream: stream as Stream,
    description: `stdio ${executable}${args.length > 0 ? ` ${args.join(' ')}` : ''}`,
    async close() {
      try { await stream.writable.close() } catch { /* already closed */ }
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM')
        // Escalate only if it ignores the term; a stubborn agent must not
        // outlive the session that started it.
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } resolve() }, 5_000)
          child.once('exit', () => { clearTimeout(timer); resolve() })
        })
      }
    },
  }
}

/** Strip credentials and query strings: descriptions land in logs. */
export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw)
    return `${u.protocol}//${u.host}${u.pathname}`
  } catch {
    return '<unparseable url>'
  }
}
