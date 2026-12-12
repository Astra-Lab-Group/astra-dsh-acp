# ACP adapter on the Protocol Host

Status: implemented
Scope: how `astra-dsh-acp` serves editors through the Protocol Host. The
package keeps its both-ends shape (client drives remote agents, server is the
agent others drive); this document covers where the server's `Host` seam meets
the harness (`dsh-host.ts`).

## Baselines

Decided in this order; earlier sources win on conflict:

1. the ACP specification — the capability boundary, not any implementation;
2. the harness capability needs (what a DSH orchestrator exposes to editors);
3. the constellation blueprint (peer discovery, identity);
4. the Hermes gateway (reference for session sweeping and platform adapters);
5. the DSH official ACP package, as reference only.

## Planes

The server's `Host` seam in `server.ts` is the only place the protocol meets
the harness: capabilities are data, session ids are minted by the server, and
`prompt` resolves at the turn's terminal state.

- **Control plane** — creation, prompting, cancellation, close, delete: routed
  through the injected Protocol Host (`protocolHost`, declared structurally;
  the package imports no host code).
- **Data plane** — the ACP update stream (message chunks, thought chunks, tool
  calls): projected from the harness's native event plane.

The outbound `AcpClient` never touches the Host: it drives other agents, so
there is nothing to map.

## Control plane

`dsh-host.ts` is a translator, not an owner. The session mapping and the turn
machinery live in the Protocol Host; the bridge holds no agent handles:

| Concern | Mechanism |
|:--|:--|
| session creation | `host.ensureSession({ protocol: 'acp', externalId: sessionId }, undefined, { sessionId, cwd, agentOptions })` — the caller-chosen id rides the per-call payload, so the ACP session id and the harness session id stay equal |
| turn execution | `host.prompt` resolves at the turn's terminal state; the stop reason maps from the result's `state` |
| cancellation | `host.cancel`, triggered by both the `session/cancel` method and the prompt's abort signal |
| close | `host.closeSession` — teardown (descendant drain, log flush, agent dispose) is the Host backend's |
| delete | `host.deleteSession` for mapped ids, then the direct persistence delete — ids the Host never mapped, ones created by another control surface, stay deletable, and idempotency lives in the persistence delete |
| resume and listing | persistence is validated directly (exists, not a subagent, cwd match); resume then records itself through `ensureSession`, so the mapping stays the Host's alone |

## Turn settlement

A turn ends in exactly one of the Host's four states, and each has one wire
outcome:

- `completed` → `end_turn`; `cancelled` → `cancelled`; `max_tokens` →
  `max_tokens`;
- `failed` → a JSON-RPC error carrying the result's `errorMessage` — the
  harness's own failure detail, never a normal-looking stop reason;
- an unrecognised state → `end_turn`, the conservative default.

A prompt may carry several text blocks and resource links; they flatten into
the one text message the Host carries, in wire order, joined by a blank line.
Image, audio and embedded-context blocks are refused — nothing is advertised
that the Host would reject. A client cancellation settles the prompt as
`cancelled` even if the turn completed in the meantime.

## Streaming

Updates ride the harness's native event plane, which the Host deliberately
does not carry. The bridge projects `assistant/message`, `tool/call` and
`tool/result` events for the session it is prompting, correlates them to the
turn learned from the first `turn/start` after admission, chains conversions
onto an ordered tail so a slow projection cannot let a later update overtake
an earlier one, and drains that tail before the stop reason is returned — the
client has seen every chunk by the time `session/prompt` resolves. A delivery
failure is contained at the projection: the turn has already committed its
history by the time an update is sent.

## Host contract

Two host contract decisions carry this design:

- **`ensureSession(key, firstPrompt?, createOptions?)`** — ACP's `session/new`
  carries a per-session `cwd`, so the creation payload cannot live in a
  registration-time factory alone: an explicit `createOptions` argument
  overrides the factory for that one creation, and the caller-chosen session
  id rides inside it.
- **`TurnResult.errorMessage`** — a `failed` turn must reach the editor with
  the harness's message, so the result carries it.

## Capability honesty

`HostCapabilities` is advertised from data. The load/resume/list/fork/delete
members are real harness persistence capabilities, and the prompt capabilities
reflect what the Host accepts. Nothing is claimed that the Host would refuse.

`session/delete` is the one member that depends on the composed runtime rather
than on the protocol: the distribution ships a persistence surface that can
delete, an older composition does not. `DshHost` probes the surface
structurally and advertises the capability only when the operation exists — a
distribution is free to compose a harness this package has never seen.

`deleteSession` tears a live session down through the `closeSession` flow
(descendant drain, log flush, agent dispose) and only then removes the
persistence artifacts, so a delete can never race a write handle. Sessions the
host does not hold open go straight to the persistence delete, which is where
idempotency lives.

## Storage policy

The session mapping lives in the Protocol Host (its own durable store, with
`lastActiveAt` activity tracking); this package keeps no second copy. What the
bridge tracks locally is per editor connection, and is not a mapping: the set
of session ids this connection serves, used to exclude its own sessions from
`session/list` and to refuse prompts the wire never opened. It dies with the
connection, exactly like the sessions it names.

Beyond the mapping, task and session records live in harness persistence.
Retention and sweeping are decided with the future session sweeper (see
`protocol-host.md`), not here.

## Non-goals (v1)

- Filesystem methods (`fs/read_text_file`, `fs/write_text_file`) — deferred
  until a client needs them; not advertised meanwhile.
- Terminal-oriented modes beyond model selection.
- Outbound changes: the client half is already the fleet's ACP client.

## Acceptance criteria

- Every DshHost create/prompt/cancel/close/delete path routes through the
  Host; the (protocol, externalId) mapping has no second copy anywhere.
- The capability advertisement claims only what the runtime surface offers;
  `session/delete` follows the probed persistence surface, not the build.
- Updates are drained before the stop reason is returned, and only the
  prompt's own turn produces updates.
- Editor-driven prompts advance `lastActiveAt` in the Host's store.
- A profile without the Host plugin cannot start the bridge: `protocolHost`
  is an inject, so the composition gate refuses before any mapping exists.
