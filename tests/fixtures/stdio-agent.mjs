/**
 * A minimal ACP agent that serves on stdio, for the end-to-end test.
 *
 * It exists to prove the framing path, not the protocol: the in-process suite
 * already covers behaviour. What this adds is a real child process, real pipes,
 * and the real ndjson encoder — the parts a unit test cannot reach.
 *
 * Run with `node <this file>`; it exits when its stdin closes.
 */
import { createServer, serve } from '../../lib/index.js'

const host = {
  capabilities: {
    loadSession: false,
    prompt: { image: false, audio: false, embeddedContext: false },
  },
  info: { name: 'stdio-fixture', version: '0.0.0' },
  async createSession(_sessionId, request) {
    return { cwd: request.cwd }
  },
  async prompt(request) {
    // ACP carries the prompt as content blocks; text arrives as one of them.
    const text = request.prompt
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
    request.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
    return 'end_turn'
  },
  cancel() {},
}

const server = createServer({ host })
serve(server)
