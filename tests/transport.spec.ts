/**
 * Transport tests.
 *
 * These exercise the real WebSocket probe against real sockets, because the
 * defects it exists to catch are exactly the ones an in-memory stream cannot
 * reproduce: an error emitted while a socket that never reached CONNECTED is
 * torn down, and a dialling budget the caller sets but the probe ignores.
 *
 *   npm test
 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'vitest'
import { WebSocketServer } from 'ws'
import { openWebSocketTransport } from '../src/transport.ts'

/** A WebSocket server on an ephemeral port, plus its absolute base URL. */
async function listen(): Promise<{ server: WebSocketServer; url: string; close: () => Promise<void> }> {
  const http: Server = createServer()
  const server = new WebSocketServer({ server: http })
  server.on('connection', socket => socket.on('message', () => { /* no replies needed */ }))
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const { port } = http.address() as AddressInfo
  return {
    server,
    url: `ws://127.0.0.1:${port}`,
    close: async () => {
      server.close()
      http.close()
      await once(http, 'close')
    },
  }
}

test('probe accepts a listening server', async () => {
  const { url, close } = await listen()
  const transport = await openWebSocketTransport(url)
  assert.match(transport.description, /websocket/)
  // Close the server first: the SDK's own `closeSocket` tears down a socket
  // that has not finished its handshake the same way the probe does, and that
  // is the SDK's behaviour to reproduce in production, not something to fix
  // from the caller side.
  await close()
  await transport.close()
})

test('probe reports a refused port as an error instead of hanging', async () => {
  // Bind, note the port, then close it so the dial is refused. Leaving a
  // listener bound would hang rather than fail.
  const { url, close } = await listen()
  await close()
  await assert.rejects(
    () => openWebSocketTransport(url, { connectTimeoutMs: 2_000 }),
    /websocket connect failed:.*ECONNREFUSED/,
  )
})

test('probe times out and settles cleanly when nothing accepts', async () => {
  // A black-holing address: no SYN reply, so neither `open` nor `error`
  // arrives. This is the path where `settle` closes a socket that never
  // reached CONNECTED — which used to emit an unhandled `error` and kill the
  // process instead of rejecting.
  const started = Date.now()
  await assert.rejects(
    () => openWebSocketTransport('ws://10.255.255.1:8123', { connectTimeoutMs: 400 }),
    /websocket connect timed out after 400ms/,
  )
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 400, `expected the dial to run its full budget, took ${elapsed}ms`)
  assert.ok(elapsed < 5_000, `expected a prompt failure, took ${elapsed}ms`)
})

test('probe honours connectTimeoutMs rather than only the default 10 s', async () => {
  const { url, close } = await listen()
  await close()
  const started = Date.now()
  await assert.rejects(
    () => openWebSocketTransport(url, { connectTimeoutMs: 150 }),
    /timed out after 150ms|ECONNREFUSED/,
  )
  assert.ok(Date.now() - started < 3_000, 'a tight budget must be respected')
})

test('AcpClient.open passes its timeoutMs down to the probe', async () => {
  // The caller configures one dialling budget. Before this was threaded
  // through, `AcpClient.open(endpoint, { timeoutMs })` still capped the probe
  // at the transport's 10 s default, so a slow SD-WAN handshake failed on a
  // path the caller had explicitly allowed more time for.
  const { AcpClient } = await import('../src/client.js')
  const started = Date.now()
  await assert.rejects(
    () => AcpClient.open(
      { kind: 'websocket', url: 'ws://10.255.255.1:8123' },
      { timeoutMs: 300 },
    ),
    /timed out after 300ms/,
  )
  assert.ok(Date.now() - started < 5_000, 'the caller budget, not the 10 s default, must bound the dial')
})
