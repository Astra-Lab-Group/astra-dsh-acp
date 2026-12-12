# AGENTS.md — astra-dsh-acp

## Scope

The ACP (Agent Client Protocol) adapter over the protocol host, published as
`@astra-lab-group/astra-dsh-acp`. It speaks ACP over stdio and over WebSocket,
and maps ACP sessions, turns and permission requests onto the protocol host's
faces.

## Boundaries

- The protocol host owns the transport-agnostic protocol surface; this package
  owns the ACP binding only.
- Session state comes from `astra-dsh-session`, the published fork-side package.
  Upstream `@deepseek-ai/*` dependencies are the packages the harness also
  carries; the workspace `overrides` redirects `@deepseek-ai/dsh-session` to
  `astra-dsh-session` so one session package is in the program.
- Nothing here is harness-specific: the package builds and tests standalone
  through its own manifest.

## Gates

`pnpm typecheck`, `pnpm build` and `pnpm test` are the gates CI runs, and the
documentation gates live in their own workflow.
