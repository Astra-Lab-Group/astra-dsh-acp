/**
 * End-to-end: a real WebSocket listener serves ACP, driven by the shipped client.
 *
 * The in-process suite proves the two halves agree. This proves the half that
 * matters for remote editing: a real listener, real sockets, and the real
 * ndjson encoder — the same framing path stdio-e2e covers over pipes.
 *
 *   npm test
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import { WebSocket } from 'ws'
import { AcpClient } from '../src/client.ts'
import { createServer } from '../src/server.ts'
import { serveWs } from '../src/serve.ts'
import type { AcpServer } from '../src/server.ts'
import type { NewSessionRequest, SessionId } from '@agentclientprotocol/sdk'

const here = dirname(fileURLToPath(import.meta.url))

/** The fixture that serves ACP on a WebSocket, run from source so no build step is needed. */
const fixture = resolve(here, 'fixtures', 'ws-agent.mjs')

/**
 * A factory that must never run: policy tests fail before the handshake.
 */
const unusedServer = (): AcpServer => {
  throw new Error('the server factory must not run')
}

/**
 * A factory for the one test that completes a handshake.
 *
 * The factory IS called once the upgrade succeeds — that is what the listener
 * does with a connection it accepted — so a probe that only asserts the
 * handshake must not count on it staying unused. This host answers nothing;
 * the probe closes before it can matter.
 */
const idleServer = (): AcpServer =>
  createServer({
    host: {
      capabilities: { loadSession: false, prompt: { image: false, audio: false, embeddedContext: false } },
      info: { name: 'handshake-probe', version: '0.0.0' },
      createSession: (_sessionId: SessionId, request: NewSessionRequest) => Promise.resolve({ cwd: request.cwd }),
      prompt: () => Promise.resolve('end_turn'),
      cancel: () => undefined,
    },
  })

/** Opens the fixture's listener as a client and always tears it down. */
async function withAgent<T>(body: (client: AcpClient) => Promise<T>): Promise<T> {
  const child = spawn(process.execPath, [fixture], { stdio: ['ignore', 'pipe', 'inherit'] })
  const url = await new Promise<string>((resolveUrl, reject) => {
    let buffer = ''
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += String(chunk)
      for (const line of buffer.split('\n')) {
        if (!line.trim().startsWith('{')) continue
        try {
          resolveUrl((JSON.parse(line) as { url: string }).url)
        } catch {
          // partial line; wait for more
        }
      }
    })
    child.once('exit', code => reject(new Error(`ws fixture exited with ${String(code)}`)))
  })
  try {
    const client = await AcpClient.open({ kind: 'websocket', url })
    try {
      return await body(client)
    } finally {
      await client.close()
    }
  } finally {
    child.kill()
  }
}

test('a listening agent answers a prompt over WebSocket', async () => {
  await withAgent(async (client) => {
    const { sessionId } = await client.newSession(process.cwd())
    const result = await client.prompt(sessionId, 'hello over ws')

    assert.equal(result.stopReason, 'end_turn')
    assert.equal(result.text, 'hello over ws')
  })
})

test('a listening agent returns a session id', async () => {
  await withAgent(async (client) => {
    const { sessionId } = await client.newSession(process.cwd())
    assert.ok(sessionId.length > 0)
  })
})

test('a non-loopback bind without a token is refused at startup', async () => {
  await assert.rejects(
    () => serveWs(unusedServer, { host: '0.0.0.0', port: 0 }),
    /token/,
  )
})

test('a wrong token is rejected at the handshake', async () => {
  const listener = await serveWs(unusedServer, { port: 0, token: 'right' })
  try {
    const probe = new WebSocket(listener.url, { headers: { authorization: 'Bearer wrong' } })
    const status = await new Promise<number | undefined>((resolveStatus) => {
      probe.on('unexpected-response', (_request, response) => resolveStatus(response.statusCode))
      probe.on('open', () => resolveStatus(undefined))
      probe.on('error', () => resolveStatus(undefined))
    })
    assert.equal(status, 401)
    probe.terminate()
  } finally {
    await listener.close()
  }
})

test('the right token completes the handshake', async () => {
  const listener = await serveWs(idleServer, { port: 0, token: 'right' })
  try {
    const probe = new WebSocket(listener.url, { headers: { authorization: 'Bearer right' } })
    const opened = await new Promise<boolean>((resolveOpen) => {
      probe.on('open', () => resolveOpen(true))
      probe.on('unexpected-response', () => resolveOpen(false))
      probe.on('error', () => resolveOpen(false))
    })
    assert.equal(opened, true)
    probe.terminate()
  } finally {
    await listener.close()
  }
})
