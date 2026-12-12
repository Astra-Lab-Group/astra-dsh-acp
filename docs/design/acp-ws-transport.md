# ACP over WebSocket: transport composition

Status: proposed
Scope: where the WebSocket listener lives, how it drives the ACP app, and
what the exposure policy is. The protocol semantics are untouched; this
document only assigns the socket half that `serve.ts` deliberately parked.

## Why this exists

ACP's native shape is local: an editor spawns the process and speaks ndjson
over its standard streams, and `serve()` provides exactly that half. Two
callers now need the other half — the live smoke probe, which must exercise a
remote-shaped client, and remote editing over the fleet network. Our own
module note in `serve.ts` states the boundary: a socket listener is the host's
business, not the protocol's. This document is that business being assigned.

## Decision

- **`serveWs()` lives in this package, beside `serve()`.** The frame
  knowledge (ndjson over an SDK `Stream`), the connection lifetime rules and
  the existing client dialer (`transport.ts`) already live here; a second
  package would only re-export them. The protocol host does not change — it
  remains the control plane and never sees bytes.
- **One app per connection.** The listener accepts a WebSocket and adapts it
  to the SDK `Stream` at message level — one JSON-RPC message per frame, the
  SDK's own ws convention; stdio keeps ndjson lines. Same messages, each
  transport in its native envelope, so no codec forks. The connection is made
  with `createServer()` and `app.connect(stream)` per socket. Each connection gets its own app instance; the harness
  behind it (sessions, agents, approval) is shared, exactly as two stdio
  processes would be.
- **Packaging is a bundle row, disabled by default.** The row (`acp-ws`)
  starts the listener when a profile enables it with `{ host, port, token }`.
  A network-facing listener is network-facing by definition, so it follows
  the same rule as the messaging adapters: off until a profile asks.
- **Exposure defaults to loopback.** `host` defaults to `127.0.0.1`. A
  non-loopback bind requires a non-empty `token`; the client sends it as a
  header and the listener rejects mismatches before the ACP handshake. This is
  the same policy family as the access gate — presence of a credential, not
  session-level authorization, which stays in the bridge and the host.
- **stdio stays the default and unchanged.** `serve()` and the launcher row
  are untouched; `serveWs()` is additive, and no upstream package is modified.

## Why not the alternatives

- **Not the protocol host.** The host owns session and turn semantics; byte
  transport is the server shell around the app. Keeping it out means the host
  stays testable without sockets.
- **Not a separate transport package.** Only this package holds the framing
  and the `Stream` adaptation; splitting would create a second owner for one
  wire format.
- **Not a change to the upstream engine.** The composition consumes the
  official SDK directly (already a dependency); adding a listener needs no
  fork of any `@deepseek-ai` package.

## Probe

The live probe (committed with the implementation under `probes/`) drives
both modes: stdio spawns the profile and pipes its streams; ws starts
`serveWs()` on an ephemeral loopback port, connects the existing client
dialer, and runs one real turn through each path.

## Acceptance criteria

- stdio behavior is unchanged; the existing acp suites stay green.
- ws: one real turn over a loopback listener; a non-loopback bind without a
  token refuses the handshake; the bundle row is disabled by default.
- The probe covers both modes and is runnable from a clean checkout.
