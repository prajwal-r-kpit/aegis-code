# Aegis Code fork baseline

This is an initial source rebrand, not an enterprise deployment or a ready-to-publish
release. LICENSE, TRADEMARK.md and third-party notices remain upstream attribution.

Web and desktop display Aegis Code. Desktop application/bundle IDs use
`dev.kpit.aegiscode` (development uses `.dev`), and standard desktop/server data
homes use `~/.aegis-code`. Electron profiles are separate too. There is no automatic
import of T3 Code data; an explicit `T3CODE_HOME` still selects the supplied path.
Do not point a test server at an existing live data directory.

Analytics and provider update checks default off. The example environment does not
configure upstream Clerk or relay services. The server intersects every policy with
an inbound local-only build baseline: desktop/local browser clients only, Connect and
preview tunnels off. Desktop saved exposure settings cannot widen it. This does not
disable outbound SSH/peer connections, hosted clients, or inherited mobile sources,
and is not an OS firewall or execution sandbox.

Explicit telemetry opt-in requires your own ingest host and key; upstream fallback
values are removed and `t3.codes` destinations refused. Non-loopback ingestion must
use HTTPS without URL credentials, queries, or fragments. Generic OTLP export still
needs early-startup policy enforcement. Other cloud/feedback/mobile tracing endpoints and hosted-app fallback URLs
need a separate deployment audit; this baseline is not a guarantee of no network IO.

Desktop packaging and shared CLI release URLs target
`prajwal-r-kpit/aegis-code`; explicit release-repository/feed overrides still work.
The fork must publish compatible release archives and update manifests before
updates can succeed. Desktop artifacts use `Aegis-Code` names; Linux application,
launcher and AppStream identity is `dev.kpit.aegiscode`. CLI archives/executables
remain compatible. Service units/tasks and managed-policy domains/locations are
Aegis-owned; upstream units and policy locations are not migrated or controlled.

## Deliberately unfinished

- Mobile app/store/bundle identities, mobile assets and marketing site branding.
- Standalone installers, npm package publication, AUR metadata and other native capture identities.
  Do not distribute these surfaces beside upstream until collision risks are resolved.
- `@t3tools/*` package/import names, `T3CODE_*` environment variables, CLI `t3`,
  URL/wire schemes, MCP tools and model-facing instruction protocols.
- Signed macOS entitlements, Clerk/GitHub OAuth apps, hosted domains, push services,
  relay deployment and release/signing automation credentials.
- Mobile splash screens, installer backgrounds and native Icon Composer exports.
  Desktop/web raster icons and the wordmark use a provisional Aegis shield/A mark,
  reproducible with `python3 scripts/export-aegis-icons.py`; see `assets/README.md`.
  Native and distributable assets still need design review.

Catalog display values and affected source-derived keys are updated without installing
dependencies. Run the normal offline i18n generation/check with the pinned toolchain
before release, plus focused tests and a real-client visual pass.

Validation on 2026-11-30 passed dependency-free local-policy tests (2/2), TypeScript/
JavaScript syntax checks, JSON/XML parsing and whitespace checks. These are not
compiler, Vitest, native packaging or live-client approval. The temporary pinned
toolchain recorded earlier is absent; active Node is 22.23.0 rather than the required
26.13.1. Native checks remain paused pending IT approval or an approved runner.
