# Changelog

All notable changes to this package are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.1.0-alpha.1] — 2026-12-12

### Added

- The first standalone release: the ACP adapter over the protocol host,
  split out of the harness tree with its design notes and its stdio and
  WebSocket end-to-end suites.

  The package keeps the harness's compatibility line: it type-checks against
  `astra-dsh-session@0.1.0-alpha.4` and
  `@astra-lab-group/astra-dsh-protocol-host@0.1.0-alpha.2`, the published
  packages it was developed against.
