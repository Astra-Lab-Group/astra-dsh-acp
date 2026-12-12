/**
 * A minimal ACP agent that serves on a WebSocket, for the end-to-end test.
 *
 * It exists to prove the framing path, not the protocol: the in-process suite
 * already covers behaviour. What this adds is a real listener, real sockets,
 * and the real ndjson encoder over the wire — the parts a unit test cannot
 * reach. The stdio fixture proves the same over pipes.
 *
 * Prints `{"url": ...}` on stdout once listening; exits when killed.
 */
import { createServer, serveWs } from '../../lib/index.js'

const host = {
  capabilities: {
    loadSession: false,
    prompt: { image: false, audio: false, embeddedContext: false },
  },
  info: { name: 'ws-fixture', version: '0.0.0' },
  async createSession(_sessionId, request) {
    return { cwd: request.cwd }
  },
  async prompt(request) {
    const text = request.prompt
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
    request.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
    return 'end_turn'
  },
  cancel() {},
}

const listener = await serveWs(() => createServer({ host }), { host: '127.0.0.1', port: 0 })
console.log(JSON.stringify({ url: listener.url }))
