# Aegis Code implementation and rollout plan

Last reviewed: 2026-11-30.

## Status rules

- `[x]` means the stated artifact or action is verified. Source changes marked complete are **local and uncommitted** unless explicitly described as published.
- `[ ]` means pending, partially implemented, blocked, or not validated. Writing a test does not mean it passed.
- **Manual** identifies decisions, permissions, or infrastructure requiring the user, Beacon owners, IT, or security team.
- Update a checkbox only after its acceptance criterion is met. Record the evidence, date, and relevant commit/build/test result when completing a gate.
- Do not commit or push this plan or implementation changes without an explicit request.

## Current baseline

| Item           | Verified state                                                                                                                                                                                                            |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fork           | https://github.com/prajwal-r-kpit/aegis-code                                                                                                                                                                              |
| Visibility     | Public GitHub fork; not yet a company-owned private repository                                                                                                                                                            |
| Upstream       | https://github.com/pingdotgg/t3code                                                                                                                                                                                       |
| Base revision  | `a686952304a5474a5d24fcf498b845baadbed17b`                                                                                                                                                                                |
| Local checkout | `/home/prajwalr2/Documents/code/kpit/aegis-code`                                                                                                                                                                          |
| Publishing     | Rebrand changes are local; no rebrand commit, push, or release                                                                                                                                                            |
| Scope          | Initial desktop/local-browser baseline; mobile and remote rollout deferred                                                                                                                                                |
| Beacon         | Opt-in one-model OpenCode bootstrap implemented with isolated SSO credentials and guarded gateway; 13 synthetic/loopback tests passed; real login/model/agent flow not yet validated                                      |
| Checks         | 2026-11-30: dependency-free local-policy tests 2/2, GNOME identity assertions, 343 tracked changed TS/JS/MJS syntax checks, 24 JSON files, Linux XML and whitespace passed; no fresh compiler/Vitest/native/UI validation |

## 1. Repository and branding

### 1.1 Repository ownership, provenance, and licensing

- [x] Create the user's GitHub fork named `aegis-code` and verify it is a fork of `pingdotgg/t3code`.
- [x] Clone the fork locally and configure `origin` for the fork and `upstream` for the source repository.
- [x] Record the exact upstream base revision above; the current checkout remains at that revision with working-tree changes.
- [x] Preserve original `LICENSE`, `TRADEMARK.md`, third-party notices, and vendored reference sources unchanged.
- [x] Replace the root README with Aegis Code positioning, factual upstream attribution, and an explicit unofficial/unaffiliated notice.
- [x] Update GitHub repository description to identify the unofficial fork.
- [ ] **Manual:** confirm whether the public personal fork is acceptable for company development. If not, create an approved private derivative repository/import; a public GitHub fork cannot simply be made private.
- [ ] **Manual:** approve repository ownership, maintainers, access groups, and where company-specific code may be published.
- [ ] Configure branch protection, required checks, review ownership, secret scanning, and dependency/security alerts for the approved repository.
- [ ] Establish an upstream-update process: review changes, preserve attribution, run regression checks, and pin a tested revision for each release.
- [ ] After review and authorization, commit and push the initial baseline. Record its commit identifier here.

### 1.2 Desktop and web rebrand

- [x] Replace initial desktop/web product names and visible copy with **Aegis Code**, including corresponding source-derived translation catalog entries and test fixtures.
- [x] Replace the web wordmark component with a provisional shield/A mark while preserving its internal component API.
- [x] Generate independent provisional desktop/web PNG and ICO icons for development, nightly, and production variants.
- [x] Add reproducible provisional asset generation: `python3 scripts/export-aegis-icons.py`; document its limitations in `assets/README.md`.
- [x] Set initial desktop application/bundle identity to `dev.kpit.aegiscode` with a development suffix.
- [x] Separate standard desktop/server data homes (`~/.aegis-code`) and Electron profiles from upstream data; avoid automatic upstream credential/profile import.
- [x] Point central desktop download, connector naming, star-prompt, and release links at the fork rather than upstream distributions.
- [x] Document compatibility identifiers intentionally retained: internal `@t3tools/*` imports, `T3CODE_*` configuration, CLI/wire identifiers, and related unfinished surfaces.
- [ ] **Manual:** approve product display name, application identifiers, provisional logo, color palette, and icon usage for the company.
- [ ] Verify names, icons, menus, window titles, About dialog, empty states, Settings, and connection screens in a running desktop and browser client.
- [ ] Run offline translation generation/checks and inspect untranslated or stale product references; do not assume deterministic catalog edits are fully validated.
- [ ] Finish installer artwork, Linux metadata, Windows installer/process identities, policy paths, capture-service identities, and service registration names.
  - [x] 2026-11-30: separate Linux AppStream/executable/launcher identity (`dev.kpit.aegiscode`), desktop artifact names, Aegis-only NSIS process matching, systemd/launchd/Windows task identities, policy files/registry/preferences/templates. Syntax/XML/static checks passed; lifecycle regression tests added but not executed. Artwork/capture identities and packaged coexistence remain pending.
  - [x] 2026-11-30: independent GNOME extension UUID/D-Bus service and desktop capture allowlist; dependency-free assertions accepted both Aegis variants and rejected upstream identity. Linux release CI executable and AppImage PATH cleanup aligned. Full GNOME integration and other native capture/artwork remain unvalidated.
- [ ] Decide how to replace retained CLI command and URL schemes without collisions or broken provider callbacks. Test the coordinated change before distribution.
- [ ] Ensure install/uninstall and updates cannot overwrite, stop, or remove an existing upstream installation or its data.
- [ ] Review native macOS Icon Composer assets and signing entitlements; provisional raster exports are not native release approval.
- [ ] Remove or clearly quarantine inherited mobile/marketing branding before distributing those surfaces.

### 1.3 External services and distribution defaults

- [x] Remove upstream production Clerk and relay values from `.env.example`; omission is the initial cloud-disabled configuration.
- [x] Disable product analytics by default while retaining existing policy/opt-out mechanisms.
- [x] Set provider-update checks off by default, retaining the bundled model manifest for startup.
- [x] Point initial desktop packaging and shared CLI release defaults at `prajwal-r-kpit/aegis-code`, not `pingdotgg/t3code`.
- [x] Add regression coverage for mock update-feed precedence so local mock builds are not redirected to the fork feed. Test execution remains pending.
- [ ] Audit every outbound default: hosted app URLs, relay tracing, analytics fallback hosts/keys, agent feedback, speech, pricing/model metadata, provider registries/downloads, and update mechanisms.
- [ ] Prevent accidental upstream telemetry opt-in from using retained upstream fallback values; require explicitly approved destinations or disable export paths.
  - [x] 2026-11-30: removed product-analytics fallback key/host; opt-in requires both values and refuses upstream `t3.codes`, unsafe transports and URL secrets. Syntax passed; destination regression tests added, not run. Generic OTLP, relay tracing and corporate destination allowlists remain pending.
- [ ] Enforce public relay/cloud disablement through company policy/build configuration, not only an empty example environment file.
  - [x] 2026-11-30: compile-time inbound local-only policy intersects absent/permissive administrator policies; Connect and preview tunnel denied, desktop exposure clamped to loopback and remote advertisements suppressed. Dependency-free intersection tests passed (2/2). Outbound remote/SSH/peer connections, hosted clients and mobile are not comprehensively disabled.
- [ ] Confirm packaged updater metadata and all installer/launcher paths contain no upstream update feed or executable download fallback.
- [ ] Capture startup and representative-operation network traffic and verify only approved destinations are used.
- [ ] Replace provisional GitHub release defaults with an approved internal update feed if company policy requires it.

**Phase 1 acceptance:** approved repository ownership and branding; no upstream-installation collisions; reviewed outbound-service policy; baseline published only after authorization. This gate is not complete.

## 2. Beacon integration

### 2.1 Protocol and security agreement

- [x] Review `beacon-code/cmd/auth.go` and `internal/beaconplatform/` as the KPIT platform reference: browser SSO, loopback callback, `/verifyToken`, approved clusters, gateway configuration/key retrieval, and model discovery.
- [x] Distinguish the generic OAuth device grant in `internal/beaconauth/` from the KPIT-specific platform path; do not assume their endpoints or grants are interchangeable.
- [ ] **Manual / Beacon owners:** confirm approved authentication flow for desktop, local browser, and any future hosted deployment.
- [ ] **Manual / Beacon owners:** confirm callback registration/allowlisting, supported loopback behavior, state handling, and whether authorization-code/PKCE or device flow is available.
- [ ] **Manual / Beacon owners:** confirm API bases, required API-version header/compatibility version, client identity, cluster entitlement rules, and rate limits.
- [ ] **Manual / Beacon owners:** confirm access/refresh token expiry, rotation, revocation/logout behavior, gateway-key lifetime, and whether credentials are per-user or shared at cluster scope.
- [ ] Agree on a validated identity source and entitlement contract; never authorize from an unverified JWT payload or caller-provided username.
- [ ] Keep employee SSO identity, environment client sessions/RPC scopes, and model-gateway credentials as separate trust boundaries.

### 2.2 Backend authentication lifecycle

An opt-in CLI proof of concept now exists in `apps/server/scripts/beacon-opencode.mjs`.
It uses the sibling reference protocol, not a confirmed enterprise contract, and does
not complete the application-wide lifecycle gates below. See
[one-model setup](docs/operations/07_beacon-model-poc.md).

- [ ] Implement a backend-only Beacon client/token broker using the confirmed protocol, timeout limits, response validation, redaction, and approved HTTPS endpoints.
- [ ] Implement login initiation and cancellation with bounded lifetime and unpredictable, one-use state.
- [ ] Validate callback origin/path/state; reject expired, malformed, duplicate, or mismatched callbacks without accepting their credentials.
- [ ] Prefer a code exchange over credentials in callback URLs where supported. If compatibility requires URL tokens, prevent query logging/referrer leakage and clear the callback promptly.
- [ ] Implement secure, app-owned credential storage, preferably OS credential storage; keep refresh tokens out of renderer state, URLs, logs, and repository files.
- [ ] Implement proactive token refresh and single-flight serialization; coordinate across processes if credentials can be shared.
- [ ] Handle rejected refresh grants, revocation, transient network failures, and reauthentication without retry loops or stale-credential reuse.
- [ ] Implement logout: clear owned credentials and cached gateway keys, cancel pending login, invalidate relevant app access, and invoke server revocation if supported.
- [ ] Prevent logout/refresh in Aegis Code from modifying the separate Beacon/Aegis CLI credential files by default.

### 2.3 Cluster and model access

- [ ] Load approved clusters and expose sanitized cluster metadata only.
- [ ] Implement deterministic single-cluster selection and explicit multi-cluster selection; reject unauthorized saved selections.
- [ ] Resolve cluster gateway endpoints/configuration and fetch keys only in the backend.
- [ ] Sanitize model discovery: IDs, display names, context/output limits, supported tool/image capabilities; never expose raw YAML or embedded keys to clients.
- [ ] Enforce permitted models server-side; do not treat an unavailable/empty entitlement response as unrestricted access.
- [ ] Clear or replace session/model caches when account or cluster changes; prevent credentials leaking between provider instances.
- [ ] Restrict token/key forwarding to approved endpoint origins; validate redirects and configuration-supplied URLs.
- [ ] Handle no approved clusters, denied access, unavailable discovery, expired sessions, unsupported API version, and gateway outages with clear user-visible recovery.

### 2.4 User experience and tests

- [ ] Add sign-in, sign-out, account status, expiry/relogin, and cluster selection to Settings/onboarding.
- [ ] Preserve environment session/RPC authorization while adding employee login; a successful SSO must not grant every filesystem/terminal method.
- [ ] Add unit/contract tests with redacted fixtures for login, state mismatch, refresh, logout, cluster restrictions, and sanitized discovery.
- [ ] **Manual / Beacon owners:** perform an approved staging-account integration test without copying credentials into chat or test fixtures.

**Phase 2 acceptance:** approved employee can log in, select only entitled clusters/models, survive refresh, and log out; unauthorized/revoked users fail closed; no secrets reach the renderer or logs.

## 3. Agent proof of concept

### 3.1 Select the integration shape

2026-11-30: the bounded proof of concept uses the installed OpenCode agent and existing
Aegis OpenCode provider, with a one-model OpenAI-compatible Beacon gateway relay. No new
adapter or public-provider fallback is introduced. Native executable approval and real
OpenCode/gateway compatibility remain pending.

- [ ] **Manual:** select the agent engine: approved existing agent with a custom gateway, Aegis via an ACP bridge, or a dedicated maintained provider adapter.
- [ ] Confirm agent license, installation source, company usage approval, endpoint configurability, and credential-refresh integration.
- [ ] If using Aegis, implement the required ACP session, streaming, model, approval, and cancellation interface; existing LSP JSON-RPC is not ACP.
- [ ] If using an existing agent, prove it accepts the Beacon gateway API and does not fall back to personal/public provider credentials.
- [ ] Decide whether the agent needs an authenticated local proxy/token broker for credential refresh; restrict binding, routes, destinations, and caller access.
- [ ] Declare only provider capabilities actually enforced; do not emulate unsupported sandbox, rollback, fork, or permission guarantees.

### 3.2 One-agent / one-model end-to-end slice

- [ ] **Manual / Beacon owners:** select one approved tool-capable model and a permitted pilot cluster.
- [ ] Route a real prompt from Aegis Code through the selected agent to the approved model gateway.
- [ ] Verify streamed text and tool-call fragments reconstruct correctly and remain responsive.
- [ ] Verify read, edit, shell, and Git operations respect the selected agent's approvals and company policy.
- [ ] Verify approve/deny/question interactions preserve the agent's actual option IDs and settle correctly.
- [ ] Verify early cancellation, cancellation during tool execution, timeout, and process exit leave no stuck turn or orphaned approval.
- [ ] Exercise refresh during an extended session; test expiry and revoked credentials mid-turn without secret exposure or duplicate writes.
- [ ] Verify model selection cannot bypass cluster/model allowlists or inject an arbitrary destination/key.
- [ ] Verify restart/reconnect resumes or safely settles agent state and retains conversation/worktree consistency.
- [ ] Verify image/file attachments only when supported and allowed; keep attachments outside the workspace where required by provider boundaries.

### 3.3 Auxiliary requests and operational proof

- [ ] Route thread titles, branch names, commit messages, PR descriptions, and other generated text through approved models too.
- [ ] Disable or route prompt enhancement, speech cleanup, compaction, and any secondary generation path through approved endpoints.
- [ ] Validate usage/quota reporting; classify rate limits and credential failures separately from agent failures.
- [ ] Capture redacted real protocol fixtures and replay the critical path through orchestration, adapter, and projections.
- [ ] Record approved agent/model/version, endpoint protocol, successful checks, and known limitations without credentials or company source content.

**Phase 3 acceptance:** one approved agent completes a supervised coding task and auxiliary generation entirely through approved models, including cancellation, refresh, and reconnect failure paths.

## 4. Managed pilot

### 4.1 Company policy and execution isolation

- [ ] **Manual / IT:** approve target operating systems, initial pilot cohort, execution location, and supported installation method.
- [ ] Keep desktop/local-browser deployment first; remote access, public sharing, relay, and mobile remain disabled until separately approved.
  - Inbound server baseline is now enforced in source, including UI policy summary and existing pre-bind/pairing/Connect guards. It is not an OS firewall, provider sandbox, outbound egress policy or complete mobile quarantine.
- [ ] Define an administrator-owned managed policy with provider allowlists, locked launch settings, and safe default/maximum permission modes.
- [ ] Pin approved absolute agent executable paths and required endpoint/environment settings; do not rely on a user-controlled `PATH` as an enforcement boundary.
- [ ] Restrict arbitrary ACP registry agents, custom providers, hooks/scripts, webhook tasks, browser-cookie import, preview tunnels, and guest links as appropriate.
- [ ] Enforce approved telemetry/observability and update destinations; do not put credentials in readable policy files.
- [ ] Define filesystem/terminal restrictions through OS/agent sandbox controls. T3 project organization is not a filesystem sandbox.
- [ ] If hosted execution is later selected, use isolated per-user OS/container/VM environments; never run all employees under one shared execution account.
- [ ] Verify policy enforcement for desktop, browser, direct RPC, MCP, scheduled tasks, and saved settings.
- [ ] Define approved repository, attachment, log, conversation retention, and cleanup policies.

### 4.2 Build, signing, and internal updates

- [ ] Install the approved pinned toolchain and OS-specific packaging dependencies.
- [ ] Configure reproducible company CI builds with versioning, checksums, dependency provenance/SBOM, and retained license notices.
- [ ] **Manual / IT:** obtain Windows signing and/or macOS signing/notarization approval and identities; store credentials only in the approved secrets manager/CI.
- [ ] Produce signed installers for each pilot platform and validate install, launch, upgrade, rollback, and uninstall.
- [ ] Deploy an approved internal update feed, compatible manifests/archives, release notes, and staged rollout controls.
- [ ] Verify updater authentication, transport, artifact integrity/signatures, downgrade policy, and recovery from interrupted updates.
- [ ] Resolve retained service/protocol/CLI/policy identities before installing alongside upstream applications.
- [ ] Distribute policy and installers via approved device-management tooling; verify administrator ownership/permissions.

### 4.3 Pilot operations and expansion gate

- [ ] **Manual / security:** obtain executable/build/agent approval from endpoint-security owners before generating or running flagged binaries.
- [ ] Pilot on a small managed cohort with support ownership, incident escalation, rollback instructions, and explicit success criteria.
- [ ] Collect approved diagnostics and user feedback without prompts/source/secrets leaving permitted systems.
- [ ] Exercise employee offboarding/revocation and confirm access is removed within the agreed lifetime.
- [ ] Review stability, memory/startup performance, task outcomes, approval behavior, and support incidents.
- [ ] **Manual:** approve production rollout only after pilot/security gates pass.
- [ ] Create a separate approved design/security/identity plan before enabling remote or mobile access.

**Phase 4 acceptance:** signed, managed, recoverable local deployment on approved machines; enforced policy; documented support/offboarding; pilot sign-off recorded.

## 5. Validation and release gates

### 5.1 Checks already performed

- [x] `git diff --check` passed for the current implementation working tree.
- [x] Parsed 22 changed JSON files successfully during initial rebrand validation.
- [x] Verified 36 generated/changed PNG and ICO files and deterministic provisional icon exports.
- [x] Ran JavaScript syntax checks for desktop and npm launcher files.
- [x] Verified protected license/trademark/third-party and vendored-reference paths were unchanged.
- [x] Attempted the required lint/typecheck commands and recorded the blocker: `vp: command not found`. This is not a passing check.

### 5.2 Toolchain and application verification

- [x] Obtain user authorization for toolchain/dependency setup and install isolated Node `26.13.1`, pnpm `12.14.0`, and Vite+ `1.8.0`. Global Node/pnpm remain unchanged; corporate executable approval is still pending.
- [x] Complete frozen-lockfile dependency installation: 1,774 packages, supply-chain checks passed, root prepare completed, tracked lockfile unchanged. Temporary toolchain: `/tmp/aegis-code-toolchain.WvOJOk/node_modules/.bin`.
  - 2026-11-30: this temporary directory no longer exists. Active Node is `22.23.0`, while `package.json` requires `26.13.1`; do not interpret the historical installation as a currently usable approved toolchain.
- [ ] Run `vp run check:changed` for the complete rebrand/integration branch.
- [ ] Run focused lint: `vp lint <changed-files>`; resolve findings, not just command failures.
  - [x] Lint `apps/web/src/branding.ts` and `apps/web/src/components/T3Wordmark.tsx`: zero warnings/errors after replacing the hard-coded SVG title with the product-name constant.
- [ ] Run affected package typechecks: `vp run --filter <package> typecheck`.
  - [x] Desktop command returned a cached successful result with non-blocking schema suggestions; this is not a fresh compiler run.
  - [ ] Web typecheck: interrupted under pnpm, npm, and direct Vite+ launch. Stop retries until IT approves the native toolchain or an approved CI runner is available; no compiler failure is established.
- [ ] Run focused tests: `vp test run <test-files>`; include branding/profile isolation, analytics defaults, settings, connector links, packaging/mock feeds, and later Beacon/provider tests.
  - [x] 2026-11-30: `node --experimental-strip-types --test packages/shared/src/aegisLocalOnlyPolicy.node-test.ts` passed 2/2. Dependency-backed lifecycle, policy, packaging and analytics tests remain unrun.
- [ ] Run upstream i18n validation (`vp run i18n:check`) and relevant asset checks. Provisional Python exports must not be claimed to pass native `icons:check`.
- [ ] Perform a live desktop/local-browser UI pass using an isolated Aegis development data directory and the free replay provider where possible.
- [ ] Build intended desktop artifacts and run platform-specific packaging/install smoke checks on approved systems.
  - [x] Check Linux installation availability: host is `x86_64`; no local AppImage/release artifact or published fork release was found.
  - [ ] Obtain an approved Linux build machine/CI runner and executable approval before packaging. Installing dependencies alone does not produce an installable application.
- [ ] Configure CI-owned broader checks/full suite after approval; do not run unrestricted repo-wide suites locally by default.

### 5.3 Security and resilience matrix

- [ ] Auth failures: denied login, mismatched/replayed callback, expiry, invalid/revoked refresh token, unsupported API version, network/TLS failures.
- [ ] Entitlements: no clusters, unauthorized cluster/model, stale saved selection, identity spoofing, discovery failure.
- [ ] Secret leakage: renderer/devtools/RPC responses, logs, stack traces, telemetry, callback URLs, persisted config, crash reports, update metadata, fixtures.
- [ ] Token/key destination controls: untrusted configured host, redirects, cross-provider/account reuse, local-proxy abuse.
- [ ] Reconnect/restart: dropped socket, server/agent crash, token refresh race, interrupted tool execution, pending approval recovery.
- [ ] Permission enforcement: direct RPC/MCP calls, scheduled/background tasks, custom executable/launch overrides, policy tampering, filesystem reach.
- [ ] Distribution: upstream installation coexistence, updater feed correctness, artifact integrity, interrupted install/update, rollback/uninstall data ownership.
- [ ] Network egress: startup, normal coding task, generated titles/commits, feedback, diagnostics, provider checks, updates, and disabled cloud features.
- [ ] Performance: startup, streamed rendering, long threads, cancellation latency, memory, and idle resource usage against a recorded baseline.

### 5.4 Final sign-off

- [ ] Record passing commands, platform/tool versions, dates, fixture/build IDs, and commit/release identifiers for each release candidate.
- [ ] **Manual / Beacon owners:** approve authentication and gateway use.
- [ ] **Manual / security:** approve credential handling, egress, execution policy, endpoint binaries, and incident/offboarding behavior.
- [ ] **Manual / IT:** approve signed deployment, update hosting, device policy, support, and rollback.
- [ ] **Manual / product owner:** approve branding, supported scope, pilot results, and known limitations.
- [ ] Publish only the approved, validated release; keep unfinished remote/mobile features unavailable.

## Immediate next actions

1. Confirm public-personal repository versus approved private company repository.
2. Obtain corporate approval or an approved runner with Node 26.13.1 for lint/typecheck/Vitest/i18n/live UI/Linux packaging; the previous temporary toolchain is absent.
3. Approve the branding/application identities and select the agent integration approach.
4. Obtain Beacon protocol/callback/API-version and gateway authorization confirmation.
5. Implement backend authentication and the one-agent/one-model proof of concept before production packaging.

## 2026-11-30 implementation review

- Initial branding/assets/default data isolation remain local and uncommitted at the recorded base revision. Source audit found no Beacon client/token broker, cluster discovery or agent integration, and no Beacon reference source in this checkout.
- Implemented the unblocked installer/service/policy identity separation and inbound local-only restrictions described above, plus product-analytics destination validation. Added regression coverage without claiming unexecuted tests passed.
- Remaining code work includes other native capture identities/artwork, coordinated CLI/URL schemes and signing/keychain identities, early OTLP policy enforcement, complete outbound-default audit/allowlists, hosted/mobile/outbound remote quarantine, and Beacon/agent integration after its contract is confirmed.
- Manual repository/security/IT/product approvals, credentials, approved endpoints/model/agent, real staging tests, signed builds and pilot sign-off cannot be supplied by source edits. No commit, push, release, repository-permission change or dependency reinstall was performed.

## Evidence record

### In-app Beacon implementation follow-up

- 2026-11-30: implemented backend-managed Beacon authentication and typed,
  `providers:manage`-guarded RPCs with environment Provider Settings integration.
  Credentials stay backend-only; the standalone bootstrap remains opt-in.
- Reviewed frontend environment selection, read-only/permission gating, fixed SSO
  URL opening, owned bounded sign-in polling/cancellation, entitlement/model selection,
  and sign-out. Authenticated relay failures now retain model retry/sign-out controls
  without asking for a new login; fixed status copy is GT-wrapped.
- `node --experimental-strip-types --test` on the backend service, platform runtime,
  protocol, and client `beaconFlow` Node suites passed **22/22** (20 backend, 2 client).
  The standalone script Node suite passed **13/13**. All use synthetic credentials,
  mocked upstream/children or loopback only; no installed agent or live Beacon call.
- Syntax-only parsing of 17 contract/backend/client-runtime/script files passed without
  importing application/native dependencies; TSX/full types were not checked.
  Targeted `git diff --check` passed. Active runtime remains Node `22.23.0`, not the
  required `26.13.1`; these results do not establish supported-runtime compatibility.
- Browser regression tests were added/reviewed but not executed. Vitest, formatter/lint,
  full/native typechecks, real-client/WebSocket validation, installed OpenCode and live
  SSO/gateway/model validation remain pending corporate approval.
- GT is unavailable in the current checkout. Beacon catalogs were not regenerated or
  hand-edited; run approved offline `i18n:generate` and `i18n:check` when the pinned
  toolchain/dependencies are restored. Non-English translation completion is unverified.
- Pending sign-in ownership is session-scoped; authenticated account/provider management
  is environment-wide under `providers:manage`. Remote-browser loopback reachability,
  upstream revocation, execution/egress controls and all retained unresolved identities
  remain separate approval/compatibility gates. All changes remain uncommitted/unpushed.

### One-model bootstrap follow-up

- 2026-11-30: re-read actual reference sources in sibling `../beacon-code`; implemented
  `login`, `logout`, sanitized `models`, harmless `probe`, and foreground isolated `serve`.
- Private Aegis-owned credential file, state/callback validation, single-flight refresh,
  fail-closed authenticated cluster/model discovery, independent relay token, exact-model
  guard, no-redirect HTTPS forwarding, cancellation and sanitized errors implemented.
- `node --test apps/server/scripts/beacon-opencode.node-test.mjs`: **13/13 passed**.
  `node --check apps/server/scripts/beacon-opencode.mjs` passed. Synthetic credentials,
  mocked upstream/fake child and loopback only; no real model or installed agent launched.
- Own-store `models` check returned **Not logged in. Run login first.** The combined tool
  command was subsequently terminated before final whitespace validation; not a live
  gateway success. Browser SSO is required before choosing and probing an entitled model.
- Remaining: real SSO/model probe, streamed supervised tool use through Aegis UI, native
  checks/agent execution approval, OS keyring, cross-process refresh coordination and live
  gateway-key rotation/revocation. Logout requires stopping active bridge processes first.

| Date       | Evidence                                              | Result / limitation                                                                                                                                                                   |
| ---------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-11-25 | GitHub repository lookup                              | Public user fork confirmed; `origin`/`upstream` remotes verified                                                                                                                      |
| 2026-11-25 | `git rev-parse HEAD`                                  | Base revision `a686952304a5474a5d24fcf498b845baadbed17b`; rebrand not committed                                                                                                       |
| 2026-11-25 | Initial dependency-free validation                    | Whitespace, changed JSON, icons/reproducibility, launcher syntax passed                                                                                                               |
| 2026-11-25 | Vite+ lint/typecheck attempts                         | Blocked: `vp` absent; no application test or typecheck pass claimed                                                                                                                   |
| 2026-11-25 | Isolated pinned toolchain and frozen-lockfile install | Completed with 1,774 packages; no tracked lockfile change                                                                                                                             |
| 2026-11-25 | Two-file branding lint                                | Passed: zero warnings/errors after SVG title fix                                                                                                                                      |
| 2026-11-25 | Desktop typecheck                                     | Cached success replayed; non-blocking suggestions, no fresh compiler validation                                                                                                       |
| 2026-11-25 | Web/branch-check attempts                             | Interrupted; user attributes SIGKILL to corporate endpoint security; native checks/builds paused                                                                                      |
| 2026-11-25 | Linux artifact/release lookup                         | No installable local AppImage or fork release found; installation blocked pending approved build                                                                                      |
| 2026-11-30 | Source/plan audit                                     | Baseline remains at recorded revision; 456 preexisting modified files; Beacon implementation/reference source absent                                                                  |
| 2026-11-30 | Local-only intersection Node tests                    | 2/2 passed; absent/permissive policy cannot enable inbound remote/Connect/tunnels; narrower restrictions preserved                                                                    |
| 2026-11-30 | Dependency-free validation                            | 343 tracked changed TS/JS/MJS syntax checks, 24 changed JSON files, Linux AppStream XML and `git diff --check` passed; no typecheck or full-app runtime proof                         |
| 2026-11-30 | GNOME capture isolation                               | Direct dependency-free assertions accepted both Aegis capture identities and rejected upstream; no live GNOME desktop proof                                                           |
| 2026-11-30 | Packaging audit subtask                               | Failed after partial edits due tool response size; partial CI/PATH/GNOME changes reviewed and syntax/identity checks passed; comprehensive downstream packaging audit remains pending |
| 2026-11-30 | Toolchain availability                                | Temporary toolchain absent; active Node 22.23.0 differs from required 26.13.1; native lint/typecheck/Vitest/builds remain paused                                                      |
| 2026-11-30 | Launcher test-runner attempt                          | `node --test` failed to initialize the Vitest-authored launcher test; wrong runner, not a product-test pass or established application defect                                         |

Implementation caveats: [fork baseline](docs/operations/06_aegis-fork.md), [provisional assets](assets/README.md), [upstream development checks](docs/operations/00_development.md), and [managed policy reference](docs/user/managed-policy.md).
