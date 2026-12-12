---
description: "An ACP v1 client for Astra Harness. One implementation over WebSocket and stdio, with session lifecycle, streaming updates and cancellation."
kind: "package-reference"
---

# astra-dsh-acp

English | [中文](README.zh.md)

## Summary


An ACP v1 client for Astra Harness. One implementation over WebSocket and stdio, with session lifecycle, streaming updates and cancellation.

## Table of Contents

- Why this exists
- Usage
- Design notes
- Testing
- Requirements

## Why this exists

DSH speaks ACP over two transports. Rather than let every consumer reimplement framing, session bookkeeping and the update-queue subtleties, this package owns them once and exposes one `AcpClient` either way.

## Usage

```js
import { AcpClient } from 'astra-dsh-acp';

// WebSocket
const client = await AcpClient.open(
  { kind: 'websocket', url: 'ws://localhost:8081/acp/ws' },
  { timeoutMs: 120_000 },
);

// or stdio, through a bridge binary
const client = await AcpClient.open({
  kind: 'stdio',
  options: { command: ['acpremote', 'mirror', 'ws://localhost:8081/acp/ws'] },
});

const session = await client.newSession();
const turn = await client.prompt(session.sessionId, 'hello');
console.log(turn.text, turn.stopReason);

await client.close();
```

`promptStream` is the same call with a per-update callback; `prompt` is built on it and discards the updates.

## Design notes

**One reader per session, never abandoned.** The SDK's update queue hands each value to the earliest promise still waiting. A reader that starts `nextUpdate()` and then gives up on it — the natural way to write a timeout — leaves a promise behind that consumes the next value and drops it. Because the leak lives as long as the session, the damage accumulates: the second turn loses one update, the third loses two. Every unauthorised-looking "agent returns empty after the first turn" bug traces back to this.

So each session has exactly one `SessionPump` that reads in a loop for the session's whole life and fans out to the turn that is listening. Timeouts apply to the turn — the sender and the waiter — never to the read.

**A stop does not end a turn by itself.** The deployed executor resolves the prompt and emits the final `agent_message_chunk` in the same tick, result first. The turn therefore settles one macrotask after the stop, so updates already queued are delivered. A fixed delay would add dead latency to every call; a macrotask costs microseconds.

**Capabilities are checked before use.** Calling `loadSession` on an agent that does not advertise `load` fails locally with a message naming the missing capability, instead of sending a request the agent will reject obscurely.

## Testing

`npm test` runs a deterministic suite against an in-process scripted agent. It needs no running executor, which is the point: the ordering and multi-turn failures it covers are invisible against a live agent that happens to be slow.

`npm run probe`, `npm run probe:stdio` and `npm run probe:gate` exercise a real executor — a live smoke test, not a substitute for the unit suite.

## Requirements

Node 20+. The suite compiles the TypeScript and runs the output, so it does not depend on Node's type-stripping support.

## Dev Note

Developed in-tree: build and test with the repository's standard workflow (`pnpm run build`, `pnpm run test`); see the root README and AGENTS.md for the loop.

## Model Experience

Indirectly, through the ACP sessions this client forwards; the transport and session bookkeeping never enter a request.

#### KV Cache effect

Forwarded prompts and updates land in the harness session as ordinary turns, appending to the prefix without altering earlier tokens.

## Known Limitations and Deferred Work

- **Timeouts belong to the turn** — the single reader per session preserves ordering for the session's life, so a caller that abandons a read must still settle the turn rather than the transport.
- **stdio needs the bridge binary** — the WebSocket path requires no extra process; stdio runs through acpremote.
