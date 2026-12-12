/**
 * astra-dsh-acp — one ACP implementation for the fleet, both ends.
 *
 * Entry points:
 *   `AcpClient.open({ kind: 'websocket', url })`  — drive an agent on another host
 *   `AcpClient.open({ kind: 'stdio', options })`  — drive an agent as a child process
 *   `createServer({ host })`                      — be the agent others drive
 *
 * Both ends live in one package so they cannot drift: the client and the server
 * are tested against each other, never against their own mocks.
 */

export {
  AcpClient,
  type ClientOptions,
  type Endpoint,
  type OpenedSession,
  type PromptResult,
  type RunOptions,
} from './client.js'

export {
  createServer,
  HostError,
  type AcpServer,
  type Host,
  type HostCapabilities,
  type HostSession,
  type LiveSession,
  type ServerOptions,
  type StoredSession,
  type TurnRequest,
  type CloseSessionRequest,
  type DeleteSessionRequest,
  type ForkSessionRequest,
  type ListSessionsRequest,
  type LoadSessionRequest,
  type NewSessionRequest,
  type ResumeSessionRequest,
  type SessionNotification,
} from './server.js'

export {
  EditorClient,
  EditorUnavailable,
  PermissionRefused,
  STANDARD_PERMISSION_OPTIONS,
  toDecision,
  type EditorCapabilities,
  type EditorClientOptions,
  type PermissionDecision,
} from './editor.js'

export { serve, serveStdio, type StdioServeOptions } from './serve.js'

/**
 * The DSH plugin row. A profile loads this entry, not the client one: the row's
 * `name` must resolve to a module that exports `apply`, and the harness calls
 * it with its own context.
 */
export { name, inject, apply, type AstraAcpConfig } from './plugin.js'
export { DshHost, type DshHostOptions, type ProtocolHostLike, type ProtocolHostKey, type TurnResultLike } from './dsh-host.js'

export {
  openStdioTransport,
  openWebSocketTransport,
  redactUrl,
  type StdioTransportOptions,
  type Transport,
  type WebSocketTransportOptions,
} from './transport.js'

export type {
  ActiveSession,
  ActiveSessionMessage,
  AgentCapabilities,
  ContentBlock,
  McpServer,
  SessionId,
  SessionUpdate,
  StopReason,
} from '@agentclientprotocol/sdk'

export { serveWs, type WsListener, type WsServeOptions } from './serve.js'
