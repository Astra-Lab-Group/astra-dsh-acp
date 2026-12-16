# Changelog

All notable changes to this package are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.1.0-alpha.3] — 2026-12-16

### Fixed

- The upstream edges return to the harness base line: `@deepseek-ai/dsh-agent`,
  `@deepseek-ai/dsh-session-persistence` and `@deepseek-ai/dsh-util-crypto` are
  `0.2.2-rc.3` again, and `astra-dsh-session` is `0.1.0-alpha.7`. The
  `^0.2.3-alpha.4` ranges named a line the harness does not ship, so a harness
  on `0.2.2-rc.3` pulled a second upstream copy or refused the package.
- The manifest declares the upstream window it was verified against
  (`upstream.compat >=0.2.2-rc.3 <=0.2.2-rc.5`).

## [0.1.0-alpha.1] — 2026-12-12

### Added

- The first standalone release: the ACP adapter over the protocol host,
  split out of the harness tree with its design notes and its stdio and
  WebSocket end-to-end suites.

  The package keeps the harness's compatibility line: it type-checks against
  `astra-dsh-session@0.1.0-alpha.4` and
  `@astra-lab-group/astra-dsh-protocol-host@0.1.0-alpha.2`, the published
  packages it was developed against.
