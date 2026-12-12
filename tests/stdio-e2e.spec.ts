/**
 * End-to-end: a real child process serves ACP over its own stdio.
 *
 * The in-process suite proves the two halves agree. This proves the half that
 * matters in an editor: an actual spawned process, framed as ndjson on real
 * pipes, driven by the client that ships in this package. It is the test that
 * catches a Node-stream/Web-stream mismatch, which unit tests cannot.
 *
 *   npm test
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { AcpClient } from '../src/client.ts'

const here = dirname(fileURLToPath(import.meta.url))

/** The fixture that serves ACP on stdio, run from source so no build step is needed. */
const fixture = resolve(here, 'fixtures', 'stdio-agent.mjs')

/** Opens the fixture as a child process and always tears it down. */
async function withAgent<T>(body: (client: AcpClient) => Promise<T>): Promise<T> {
  const client = await AcpClient.open({
    kind: 'stdio',
    options: { command: [process.execPath], args: [fixture] },
  })
  try {
    return await body(client)
  } finally {
    await client.close()
  }
}

test('a spawned agent answers a prompt over real stdio pipes', async () => {
  await withAgent(async (client) => {
    const { sessionId } = await client.newSession(process.cwd())
    const result = await client.prompt(sessionId, 'hello over pipes')

    assert.equal(result.stopReason, 'end_turn')
    assert.equal(result.text, 'hello over pipes')
  })
})

test('a spawned agent returns a session id', async () => {
  await withAgent(async (client) => {
    const { sessionId } = await client.newSession(process.cwd())
    assert.ok(sessionId.length > 0)
  })
})
